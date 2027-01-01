import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BoosterContentsReport,
  CatalogMaintenanceStore,
  CatalogReadStore,
  DatabaseConnection,
  RulingsReport,
} from "@mtg-tool/data";
import type { CatalogUpdateCheck } from "@mtg-tool/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as deckKitData from "../../../packages/deck-kit/lib/data.mjs";
import { buildApp } from "./app.js";
import type { CatalogAutoRefreshSetting } from "./catalog-auto-refresh.js";

const CARD_SCHEMA_VERSION = (deckKitData as typeof deckKitData & { CARD_SCHEMA_VERSION: number }).CARD_SCHEMA_VERSION;
const DAY_MS = 24 * 60 * 60 * 1000;
const bulkUrl = "https://api.scryfall.com/bulk-data";
const tagsUrl = "https://fixture.test/oracle-tags.jsonl";
const active = {
  snapshotId: "30000000-0000-4000-8000-000000000789",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: "2026-11-01T00:00:00.000Z",
  retrievedAt: "2026-11-01T00:01:00.000Z",
  contentSha256: "a".repeat(64),
  distinctCardNames: 2,
};
const boosterFile = {
  format: 1,
  mtgjsonDate: "2026-12-24",
  mtgjsonVersion: "5.3.0+old",
  savedAt: "2026-12-24T00:00:00.000Z",
  setsWithBoosters: ["fdn"],
  printings: { fdn: { "1": "c" } },
};
const previousMeta = {
  schemaVersion: CARD_SCHEMA_VERSION,
  fields: ["oracle_id", "name"],
  source: "https://data.scryfall.io/oracle-cards/fixture.json",
  updated_at: "2026-12-28T00:00:00.000Z",
  fetched_at: "2026-12-28T00:00:01.000Z",
  count: 1,
  printings: { count: 3, excluded: 0, bytes: 10 },
  oracle_tags: null,
  refs: { fetched_at: "2026-12-28T00:00:01.000Z", decks: 2, cedh: 0, bytes: 1 },
  forge_lists: null,
  forge_refs: null,
};

let root: string | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let enabled: boolean;
let checks: number;
let refreshes: number;
let check: () => Promise<CatalogUpdateCheck>;
let refresh: () => Promise<{ snapshotId: string; reusedActiveSnapshot: boolean }>;
let fetchCalls: ReturnType<typeof vi.fn>;
let boosterFetch: ReturnType<typeof vi.fn>;
let rulingsFetch: ReturnType<typeof vi.fn>;
let replacedCards: ReturnType<typeof vi.fn>;
const originalForgeHome = process.env.FORGE_HOME;

const setting: CatalogAutoRefreshSetting = {
  async read() {
    return enabled;
  },
  async write(next) {
    enabled = next;
  },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  enabled = true;
  checks = 0;
  refreshes = 0;
  check = async () => ({
    result: "current",
    checkedAt: "2026-12-29T00:00:00.000Z",
    message: "The card list is current.",
  });
  refresh = async () => ({ snapshotId: "30000000-0000-4000-8000-000000000999", reusedActiveSnapshot: false });
  replacedCards = vi.fn(async () => undefined);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
  else process.env.FORGE_HOME = originalForgeHome;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function open(
  options: {
    tagsPresent?: boolean;
    boosterPresent?: boolean;
    rulingsPresent?: boolean;
    withBoosterPath?: boolean;
    cardsPresent?: boolean;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    rulingsFetchImpl?: (input: { path: string; signal?: AbortSignal }) => Promise<RulingsReport>;
  } = {},
) {
  root = await mkdtemp(join(tmpdir(), "mtg-catalog-extras-"));
  process.env.FORGE_HOME = join(root, "missing-forge");
  const deckKitDir = join(root, "deck-kit");
  await mkdir(deckKitDir, { recursive: true });
  if (options.cardsPresent !== false) {
    await writeFile(join(deckKitDir, "cards.json"), '[{"oracle_id":"fixture-1","name":"Fixture Captain"}]\n');
  }
  await writeFile(join(deckKitDir, "meta.json"), `${JSON.stringify(previousMeta, null, 2)}\n`);
  if (options.tagsPresent) await writeFile(join(deckKitDir, "oracle-tags.json"), '{"tags":{}}\n');
  const boosterPath = join(root, "booster-contents.json");
  if (options.boosterPresent) await writeFile(boosterPath, JSON.stringify(boosterFile));
  const rulingsPath = join(root, "rulings.sqlite");
  if (options.rulingsPresent) await writeFile(rulingsPath, "OLD RULINGS");
  const tagsLine = `${JSON.stringify({
    id: "tag-ramp",
    slug: "mana-producer",
    taggings: [{ oracle_id: "fixture-1" }],
  })}\n`;
  const cardLine = `${JSON.stringify({
    oracle_id: "fixture-1",
    name: "Fixture Captain",
    type_line: "Legendary Creature — Human",
    legalities: { commander: "legal" },
    color_identity: ["W"],
  })}\n`;
  const defaultFetch = async (url: string) => {
    if (url === bulkUrl) {
      return Response.json({
        data: [
          { type: "oracle_cards", download_uri: "https://fixture.test/oracle.json" },
          { type: "oracle_tags", download_uri: tagsUrl, updated_at: "2026-12-01T00:00:00Z" },
        ],
      });
    }
    if (url === tagsUrl) return new Response(tagsLine);
    if (url === "https://fixture.test/oracle.json") return new Response(`[\n${cardLine}]`);
    throw new Error(`unexpected fetch ${url}`);
  };
  fetchCalls = vi.fn(options.fetchImpl ?? defaultFetch);
  vi.stubGlobal("fetch", fetchCalls);
  boosterFetch = vi.fn(async ({ path, signal }: { path: string; signal?: AbortSignal }) => {
    signal?.throwIfAborted();
    await writeFile(path, JSON.stringify(boosterFile));
    return {} as BoosterContentsReport;
  });
  rulingsFetch = vi.fn(
    options.rulingsFetchImpl ??
      (async ({ path, signal }: { path: string; signal?: AbortSignal }) => {
        signal?.throwIfAborted();
        await writeFile(path, "RULINGS");
        return {} as RulingsReport;
      }),
  );
  const store: CatalogMaintenanceStore = {
    async status() {
      return { active, availability: "healthy" };
    },
    async check() {
      checks += 1;
      return check();
    },
    async refresh() {
      refreshes += 1;
      return refresh();
    },
    async backup() {
      throw new Error("unexpected backup");
    },
  };
  const reader = {
    async acquire() {
      return { connection: {} as DatabaseConnection, release() {} };
    },
  } as unknown as CatalogReadStore;
  app = await buildApp({
    catalogReadStore: reader,
    catalogMaintenanceStore: store,
    backupDirectory: join(root, "backups"),
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: deckKitDir,
    ...(options.withBoosterPath
      ? {
          boosterContentsPath: boosterPath,
          fetchBoosterContents: boosterFetch as never,
          fetchRulings: rulingsFetch as never,
        }
      : {}),
    automaticCatalogCheck: { intervalMs: DAY_MS },
    catalogAutoRefresh: setting,
    onCardDataReplaced: replacedCards as never,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await vi.advanceTimersByTimeAsync(0);
  return { root, deckKitDir, boosterPath, rulingsPath };
}

const status = async () => (await app!.inject({ url: "/api/catalog/status" })).json();

it("fetches only the missing tags, booster and rulings once, keeps meta, and does not touch the active snapshot", async () => {
  const { deckKitDir, boosterPath, rulingsPath } = await open({ withBoosterPath: true });
  await vi.waitFor(
    async () => {
      const body = await status();
      expect(body.refresh).toMatchObject({ state: "succeeded", deckData: { state: "done" } });
    },
    { timeout: 30_000 },
  );
  const body = await status();
  expect(body.active.snapshotId).toBe(active.snapshotId);
  expect(body.refresh).toEqual({
    state: "succeeded",
    startedAt: expect.any(String),
    completedAt: expect.any(String),
    deckData: {
      state: "done",
      sources: [
        { source: "tags", status: "updated" },
        { source: "boosters", status: "updated" },
        { source: "rulings", status: "updated" },
      ],
    },
  });
  expect(body.refresh.snapshotId).toBeUndefined();
  expect(body.refresh.reusedActiveSnapshot).toBeUndefined();
  expect(body.refresh.origin).toBeUndefined();
  expect(fetchCalls.mock.calls.map(([url]) => url)).toEqual([bulkUrl, tagsUrl]);
  expect(boosterFetch).toHaveBeenCalledTimes(1);
  expect(rulingsFetch).toHaveBeenCalledTimes(1);
  expect(await readFile(rulingsPath, "utf8")).toBe("RULINGS");
  expect(replacedCards).not.toHaveBeenCalled();
  const meta = JSON.parse(await readFile(join(deckKitDir, "meta.json"), "utf8")) as Record<string, unknown>;
  for (const key of [
    "schemaVersion",
    "fields",
    "source",
    "updated_at",
    "fetched_at",
    "count",
    "printings",
    "refs",
    "forge_lists",
    "forge_refs",
  ]) {
    expect(meta[key], key).toEqual(previousMeta[key as keyof typeof previousMeta]);
  }
  expect(meta.oracle_tags).toMatchObject({ source: "Scryfall Tagger oracle_tags", count: expect.any(Number) });
  expect(await readFile(join(deckKitDir, "oracle-tags.json"), "utf8")).toContain("mana-producer");
  expect(JSON.parse(await readFile(boosterPath, "utf8"))).toMatchObject({ format: 1 });
  const completedAt = body.refresh.completedAt;
  await vi.advanceTimersByTimeAsync(DAY_MS * 3);
  expect(checks).toBe(4);
  expect(refreshes).toBe(0);
  expect(fetchCalls).toHaveBeenCalledTimes(2);
  expect(boosterFetch).toHaveBeenCalledTimes(1);
  expect((await status()).refresh.completedAt).toBe(completedAt);
});

it("fetches only the missing booster when the role tags already exist", async () => {
  const {
    root: directory,
    deckKitDir,
    boosterPath,
  } = await open({
    tagsPresent: true,
    withBoosterPath: true,
  });
  const metaBefore = await readFile(join(deckKitDir, "meta.json"));
  await vi.waitFor(
    async () => {
      const body = await status();
      expect(body.refresh).toMatchObject({ state: "succeeded", deckData: { state: "done" } });
    },
    { timeout: 30_000 },
  );
  const body = await status();
  expect(body.refresh.deckData).toEqual({
    state: "done",
    sources: [
      { source: "boosters", status: "updated" },
      { source: "rulings", status: "updated" },
    ],
  });
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).toHaveBeenCalledTimes(1);
  expect(rulingsFetch).toHaveBeenCalledTimes(1);
  expect(replacedCards).not.toHaveBeenCalled();
  expect(await readFile(join(deckKitDir, "meta.json"))).toEqual(metaBefore);
  expect(JSON.parse(await readFile(boosterPath, "utf8"))).toMatchObject({ format: 1 });
  expect(directory).toBeTruthy();
});

it("reports a failed rulings download as missing and keeps the extras run succeeded", async () => {
  const { rulingsPath } = await open({
    tagsPresent: true,
    boosterPresent: true,
    withBoosterPath: true,
    rulingsFetchImpl: async () => {
      throw new Error("rulings failed");
    },
  });
  await vi.waitFor(
    async () => {
      const body = await status();
      expect(body.refresh).toMatchObject({ state: "succeeded", deckData: { state: "done" } });
    },
    { timeout: 30_000 },
  );
  const body = await status();
  expect(body.refresh.deckData).toEqual({
    state: "done",
    sources: [{ source: "rulings", status: "missing" }],
  });
  expect(existsSync(rulingsPath)).toBe(false);
  expect(replacedCards).not.toHaveBeenCalled();
});

it("does nothing when automatic updates are off", async () => {
  enabled = false;
  await open({ withBoosterPath: true });
  await vi.advanceTimersByTimeAsync(0);
  expect((await status()).refresh.state).toBe("idle");
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).not.toHaveBeenCalled();
});

it("does nothing when nothing is missing", async () => {
  await open({ tagsPresent: true, boosterPresent: true, rulingsPresent: true, withBoosterPath: true });
  await vi.advanceTimersByTimeAsync(0);
  expect((await status()).refresh.state).toBe("idle");
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).not.toHaveBeenCalled();
  expect(rulingsFetch).not.toHaveBeenCalled();
});

it("fetches only the missing rulings after a new install and does not count it as cards replaced", async () => {
  const { deckKitDir } = await open({ tagsPresent: true, boosterPresent: true, withBoosterPath: true });
  const metaBefore = await readFile(join(deckKitDir, "meta.json"));
  await vi.waitFor(
    async () => {
      const body = await status();
      expect(body.refresh).toMatchObject({ state: "succeeded", deckData: { state: "done" } });
    },
    { timeout: 30_000 },
  );
  const body = await status();
  expect(body.refresh.deckData).toEqual({
    state: "done",
    sources: [{ source: "rulings", status: "updated" }],
  });
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).not.toHaveBeenCalled();
  expect(rulingsFetch).toHaveBeenCalledTimes(1);
  expect(replacedCards).not.toHaveBeenCalled();
  expect(await readFile(join(deckKitDir, "meta.json"))).toEqual(metaBefore);
});

it("does nothing when the automatic check is offline or unknown", async () => {
  check = async () => ({
    result: "unknown",
    checkedAt: "2026-12-29T00:00:00.000Z",
    message: "Source offline.",
  });
  await open({ withBoosterPath: true });
  await vi.advanceTimersByTimeAsync(0);
  expect((await status()).refresh.state).toBe("idle");
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).not.toHaveBeenCalled();
});

it("does not start beside another maintenance job", async () => {
  let finishCheck!: (value: CatalogUpdateCheck) => void;
  let finishRefresh!: () => void;
  check = () => new Promise((resolve) => (finishCheck = resolve));
  refresh = () =>
    new Promise((resolve) => {
      finishRefresh = () => resolve({ snapshotId: active.snapshotId, reusedActiveSnapshot: false });
    });
  await open({ withBoosterPath: true });
  const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
  const manual = await app!.inject({
    method: "POST",
    url: "/api/catalog/refresh",
    headers: {
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    },
    payload: {},
  });
  expect(manual.statusCode).toBe(202);
  finishCheck({ result: "current", checkedAt: "2026-12-29T00:00:00.000Z", message: "The card list is current." });
  await vi.advanceTimersByTimeAsync(0);
  expect(refreshes).toBe(1);
  expect((await status()).refresh.state).toBe("running");
  expect(fetchCalls).not.toHaveBeenCalled();
  expect(boosterFetch).not.toHaveBeenCalled();
  expect(rulingsFetch).not.toHaveBeenCalled();
  finishRefresh();
  await vi.waitFor(
    async () => {
      expect((await status()).refresh).toMatchObject({ state: "succeeded", snapshotId: active.snapshotId });
    },
    { timeout: 30_000 },
  );
  // The manual full refresh owns the slot; no extras-only run happened beside it.
  expect(boosterFetch).toHaveBeenCalledTimes(1);
  expect(rulingsFetch).toHaveBeenCalledTimes(1);
});

it("fetches every deck-builder source when cards.json is missing and reports its replacement", async () => {
  const { deckKitDir, boosterPath } = await open({ cardsPresent: false, withBoosterPath: true });
  await vi.waitFor(
    async () => {
      const body = await status();
      expect(body.refresh).toMatchObject({ state: "succeeded", deckData: { state: "done" } });
    },
    { timeout: 30_000 },
  );
  const body = await status();
  expect(body.refresh.deckData.sources.map((row: { source: string }) => row.source)).toEqual([
    "cards",
    "tags",
    "refs",
    "forge-lists",
    "boosters",
    "rulings",
  ]);
  const urls = fetchCalls.mock.calls.map(([url]) => url);
  expect(urls).toContain(bulkUrl);
  expect(urls).toContain("https://fixture.test/oracle.json");
  expect(urls).toContain(tagsUrl);
  expect(urls).toContain("https://codeload.github.com/pfirpfel/commander-decks/tar.gz/refs/heads/main");
  expect(replacedCards).toHaveBeenCalledTimes(1);
  expect(await readFile(join(deckKitDir, "cards.json"), "utf8")).toContain("Fixture Captain");
  expect(JSON.parse(await readFile(boosterPath, "utf8"))).toMatchObject({ format: 1 });
  expect(rulingsFetch).toHaveBeenCalledTimes(1);
});

it("reports a thrown card-refresh error as succeeded with failed deck data", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  replacedCards.mockRejectedValueOnce(new Error("profile refresh failed"));
  await open({ cardsPresent: false });
  await vi.waitFor(
    async () => {
      expect((await status()).refresh).toMatchObject({
        state: "succeeded",
        deckData: { state: "failed" },
      });
    },
    { timeout: 30_000 },
  );
  expect(replacedCards).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith("Deck-kit card cache refresh failed", "profile refresh failed");
});

it.each(["rejected on abort", "resolved after abort"] as const)(
  "cancels the extras run when the fetch is %s",
  async (behaviour) => {
    let release!: (response: Response) => void;
    const fetchImpl = (url: string, init?: RequestInit) => {
      if (url !== bulkUrl) return Promise.reject(new Error(`unexpected fetch ${url}`));
      if (behaviour === "rejected on abort") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
      }
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    };
    await open({ fetchImpl });
    const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
    const headers = {
      origin: "http://127.0.0.1:4310",
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    await vi.waitFor(() => expect(fetchCalls).toHaveBeenCalled(), { timeout: 30_000 });
    const cancelled = await app!.inject({
      method: "POST",
      url: "/api/catalog/refresh/cancel",
      headers,
      payload: {},
    });
    expect(cancelled.statusCode, cancelled.body).toBe(202);
    if (behaviour === "resolved after abort") {
      release(
        Response.json({
          data: [{ type: "oracle_tags", download_uri: tagsUrl, updated_at: "2026-12-01T00:00:00Z" }],
        }),
      );
    }
    await vi.waitFor(
      async () => {
        const refresh = (await status()).refresh;
        expect(refresh.state).toBe("cancelled");
        expect(refresh.deckData).toBeUndefined();
      },
      { timeout: 30_000 },
    );
  },
);
