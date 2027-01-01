import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  type BoosterContentsReport,
  type CatalogRefreshReport,
  type FetchBoosterContentsOptions,
  fetchBoosterContents,
  openDatabase,
  readBoosterContents,
  SCRYFALL_USER_AGENT,
  useBoosterContents,
} from "@mtg-tool/data";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";

const bulkUrl = "https://api.scryfall.com/bulk-data";
const downloadUrl = "https://fixture.test/oracle.json";
const tagsUrl = "https://fixture.test/oracle-tags.jsonl";
const pfirpfelUrl = "https://codeload.github.com/pfirpfel/commander-decks/tar.gz/refs/heads/main";
const cedhUrl =
  "https://raw.githubusercontent.com/cEDH-Decklist-Database/cEDH-Decklist-Database/main/_data/database.json";
const deckListUrl = "https://mtgjson.com/api/v5/DeckList.json";
const deckUrl = "https://mtgjson.com/api/v5/decks/fixture-precon.json";
const kitUserAgent = "mtg-deck-kit/0.1";
const boosterMetaUrl = "https://mtgjson.com/api/v5/Meta.json";
const boosterSheetUrl = "https://mtgjson.com/api/v5/csv/setBoosterSheetCards.csv.gz";
const boosterIdentifiersUrl = "https://mtgjson.com/api/v5/csv/cardIdentifiers.csv.gz";
const boosterSheetHeader = "setCode,boosterName,sheetName,cardUuid,cardWeight";
const boosterIdentifierHeader = "uuid,scryfallId,extra";
const cards = [
  {
    oracle_id: "30000000-0000-4000-8000-000000000001",
    name: "Fixture Captain",
    type_line: "Legendary Creature — Human",
    legalities: { commander: "legal" },
    color_identity: ["W"],
  },
  {
    oracle_id: "30000000-0000-4000-8000-000000000002",
    name: "Fixture Plains",
    type_line: "Basic Land — Plains",
    legalities: { commander: "legal" },
    color_identity: ["W"],
  },
];

let root: string;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const originalForgeHome = process.env.FORGE_HOME;

afterEach(async () => {
  await useBoosterContents(null);
  await app?.close();
  vi.unstubAllGlobals();
  if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
  else process.env.FORGE_HOME = originalForgeHome;
  if (root) await rm(root, { recursive: true, force: true });
});

function fixtureRefsTar() {
  const data = Buffer.from("1 Sol Ring\n\n1 Fixture Captain\n", "utf8");
  const header = Buffer.alloc(512);
  header.write("commander-decks-main/paper/Fixture.txt", 0, 100, "utf8");
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("0", 156, "ascii");
  const padding = (512 - (data.length % 512)) % 512;
  const tar = Buffer.concat([header, data, padding ? Buffer.alloc(padding) : Buffer.alloc(0), Buffer.alloc(1024)]);
  return gzipSync(tar);
}

async function setup(
  cache: "existing" | "missing",
  feed: "valid" | "unavailable",
  config: { failTags?: boolean; staleTags?: boolean; pendingCards?: boolean } = {},
) {
  root = await mkdtemp(join(tmpdir(), "mtg-catalog-kit-"));
  const directory = join(root, "kit");
  const cardsPath = join(directory, "cards.json");
  const previous = Buffer.from(JSON.stringify(cards.slice(0, 1)));
  const previousTags = Buffer.from('{"tags":{"old":[]}}\n');
  process.env.FORGE_HOME = join(root, "forge");
  let activationSignal: AbortSignal | undefined;
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    const headers = new Headers(options?.headers);
    const signal = options?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    const requestSignal = signal as AbortSignal;
    if (url === bulkUrl) {
      expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
      expect(headers.get("accept")).toBe("application/json");
      return Response.json({
        data: [
          { type: "oracle_cards", download_uri: downloadUrl },
          { type: "oracle_tags", download_uri: tagsUrl, updated_at: "2026-12-01T00:00:00Z" },
        ],
      });
    }
    if (url === downloadUrl) {
      expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
      expect(headers.get("accept")).toBe("application/json");
      if (config.pendingCards) {
        return new Promise<Response>((_resolve, reject) => {
          const rejectAborted = () => reject(new DOMException("The operation was aborted.", "AbortError"));
          if (requestSignal.aborted) rejectAborted();
          else requestSignal.addEventListener("abort", rejectAborted, { once: true });
        });
      }
      return feed === "valid"
        ? new Response(`[\n${cards.map((card) => JSON.stringify(card)).join(",\n")}\n]`)
        : new Response(null, { status: 500 });
    }
    if (url === tagsUrl) {
      expect(signal).not.toBe(activationSignal);
      expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
      expect(headers.get("accept")).toBe("application/json");
      return config.failTags
        ? new Response(null, { status: 500 })
        : new Response(
            `${JSON.stringify({
              id: "tag-mana",
              slug: "mana-producer",
              taggings: [{ oracle_id: cards[0].oracle_id }],
            })}\n`,
          );
    }
    if (url === pfirpfelUrl) {
      expect(headers.get("user-agent")).toBe(kitUserAgent);
      expect(headers.get("accept")).toBe("application/json");
      return new Response(fixtureRefsTar());
    }
    if (url === cedhUrl) {
      expect(headers.get("user-agent")).toBe(kitUserAgent);
      expect(headers.get("accept")).toBe("application/json");
      return Response.json([]);
    }
    if (url === deckListUrl) {
      expect(headers.get("user-agent")).toBe(kitUserAgent);
      expect(headers.get("accept")).toBe("application/json");
      return Response.json({
        data: [
          {
            type: "Commander Deck",
            releaseDate: "2024-01-01",
            name: "Fixture Precon",
            fileName: "fixture-precon",
          },
        ],
      });
    }
    if (url === deckUrl) {
      expect(headers.get("user-agent")).toBe(kitUserAgent);
      expect(headers.get("accept")).toBe("application/json");
      return Response.json({
        data: {
          name: "Fixture Precon",
          commander: [{ name: "Fixture Captain" }],
          mainBoard: [{ name: "Sol Ring", count: 1 }],
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  app = await buildApp({
    catalogDatabasePath: join(root, "catalog.sqlite"),
    deckKitCardDataDir: directory,
    serveWeb: false,
    imageCacheDirectory: false,
    async fetchRulings() {
      throw new Error("rulings unavailable");
    },
    async refreshRunner({ signal }) {
      activationSignal = signal;
      return {
        activation: { snapshotId: "fixture-catalog", reusedActiveSnapshot: false },
      } as CatalogRefreshReport;
    },
  });
  if (cache === "existing") {
    await mkdir(directory);
    await writeFile(cardsPath, previous);
  }
  if (config.staleTags) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "oracle-tags.json"), previousTags);
  }
  const server = app;
  const { writeToken } = (await server.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const deck = await server.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Kit fixture" } });
  expect(deck.statusCode, deck.body).toBe(201);
  const checks = async () => {
    const response = await server.inject(`/api/decks/${deck.json().document.deckId}/checks`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const refresh = async () => {
    const response = await server.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
    expect(response.statusCode, response.body).toBe(202);
    let refreshState: Record<string, unknown> = {};
    await vi.waitFor(
      async () => {
        const status = await server.inject("/api/catalog/status");
        refreshState = status.json().refresh;
        expect(refreshState).toMatchObject({ state: "succeeded", snapshotId: "fixture-catalog" });
      },
      { timeout: 30_000 },
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      bulkUrl,
      downloadUrl,
      tagsUrl,
      pfirpfelUrl,
      cedhUrl,
      deckListUrl,
      deckUrl,
      boosterMetaUrl,
    ]);
    return refreshState;
  };
  return {
    directory,
    cardsPath,
    previous,
    previousTags,
    checks,
    refresh,
    headers,
    fetch,
    server,
    rulingsPath: join(root, "rulings.sqlite"),
  };
}

it("downloads the oracle cache after a successful refresh and enables deck checks", async () => {
  const { directory, cardsPath, checks, refresh } = await setup("missing", "valid");
  expect(await checks()).toEqual({ status: "missing-card-cache" });
  const refreshState = await refresh();
  expect(refreshState.deckData).toEqual({
    state: "done",
    sources: [
      { source: "cards", status: "updated" },
      { source: "tags", status: "updated" },
      { source: "refs", status: "updated" },
      { source: "forge-lists", status: "not-installed" },
      { source: "boosters", status: "missing" },
      { source: "rulings", status: "missing" },
    ],
  });
  await vi.waitFor(
    async () => {
      expect(JSON.parse(await readFile(cardsPath, "utf8"))).toMatchObject(cards);
      expect(JSON.parse(await readFile(join(directory, "meta.json"), "utf8"))).toMatchObject({
        count: cards.length,
        printings: null,
        oracle_tags: {
          source: "Scryfall Tagger oracle_tags",
          updated_at: "2026-12-01T00:00:00Z",
          count: expect.any(Number),
        },
        refs: { decks: 2, cedh: 0 },
        forge_lists: null,
        forge_refs: null,
      });
      expect(await checks()).toMatchObject({ status: "ok" });
    },
    { timeout: 30_000 },
  );
  expect((await readdir(directory)).sort()).toEqual([
    "cards.json",
    "meta.json",
    "oracle-tags.json",
    "precons",
    "refs.json",
  ]);
});

it.each(["existing", "missing"] as const)("keeps refresh succeeded and the %s cache on HTTP 500", async (cache) => {
  const { directory, cardsPath, previous, checks, refresh } = await setup(cache, "unavailable");
  const refreshState = await refresh();
  expect(refreshState.deckData).toEqual({
    state: "done",
    sources: [
      { source: "cards", status: cache === "existing" ? "kept" : "missing" },
      { source: "tags", status: "updated" },
      { source: "refs", status: "updated" },
      { source: "forge-lists", status: "not-installed" },
      { source: "boosters", status: "missing" },
      { source: "rulings", status: "missing" },
    ],
  });
  const entries = await readdir(directory);
  expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);
  expect(entries).not.toContain("meta.json");
  if (cache === "existing") {
    expect(await readFile(cardsPath)).toEqual(previous);
  } else {
    expect(existsSync(cardsPath)).toBe(false);
    expect(await checks()).toEqual({ status: "missing-card-cache" });
  }
});

it.each(["existing", "missing"] as const)(
  "keeps refresh succeeded and reports a failed tags source as %s",
  async (freshness) => {
    const { directory, previousTags, refresh } = await setup("missing", "valid", {
      failTags: true,
      staleTags: freshness === "existing",
    });
    const refreshState = await refresh();
    expect(refreshState.state).toBe("succeeded");
    expect(refreshState.deckData).toEqual({
      state: "done",
      sources: [
        { source: "cards", status: "updated" },
        { source: "tags", status: freshness === "existing" ? "kept" : "missing" },
        { source: "refs", status: "updated" },
        { source: "forge-lists", status: "not-installed" },
        { source: "boosters", status: "missing" },
        { source: "rulings", status: "missing" },
      ],
    });
    if (freshness === "existing") {
      expect(await readFile(join(directory, "oracle-tags.json"))).toEqual(previousTags);
    } else {
      expect(existsSync(join(directory, "oracle-tags.json"))).toBe(false);
    }
  },
);

it.each(["kept", "missing"] as const)(
  "keeps the card update succeeded and reports a failed rulings download as %s",
  async (outcome) => {
    const { refresh, rulingsPath } = await setup("missing", "valid");
    if (outcome === "kept") await writeFile(rulingsPath, "OLD RULINGS");
    const refreshState = await refresh();
    expect(refreshState.state).toBe("succeeded");
    expect(refreshState.deckData).toEqual({
      state: "done",
      sources: [
        { source: "cards", status: "updated" },
        { source: "tags", status: "updated" },
        { source: "refs", status: "updated" },
        { source: "forge-lists", status: "not-installed" },
        { source: "boosters", status: "missing" },
        { source: "rulings", status: outcome },
      ],
    });
    if (outcome === "kept") expect(await readFile(rulingsPath, "utf8")).toBe("OLD RULINGS");
    else expect(existsSync(rulingsPath)).toBe(false);
  },
);

it("aborts the bulk-list and card request signals when the refresh is cancelled while cards are pending", async () => {
  const { headers, fetch, server } = await setup("missing", "valid", { pendingCards: true });
  const start = await server.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
  expect(start.statusCode, start.body).toBe(202);
  await vi.waitFor(
    () => {
      expect(fetch.mock.calls.some(([url]) => url === downloadUrl)).toBe(true);
    },
    { timeout: 30_000 },
  );
  const requestFor = (url: string) => (fetch.mock.calls.find(([callUrl]) => callUrl === url)?.[1] ?? {}) as RequestInit;
  const bulkSignal = requestFor(bulkUrl).signal;
  const cardSignal = requestFor(downloadUrl).signal;
  expect(bulkSignal).toBeInstanceOf(AbortSignal);
  expect(cardSignal).toBeInstanceOf(AbortSignal);
  expect(bulkSignal?.aborted).toBe(false);
  expect(cardSignal?.aborted).toBe(false);
  const cancel = await server.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} });
  expect(cancel.statusCode, cancel.body).toBe(202);
  expect(cardSignal?.aborted).toBe(true);
  expect(bulkSignal?.aborted).toBe(true);
  await vi.waitFor(
    async () => {
      const status = await server.inject("/api/catalog/status");
      expect(status.json().refresh).toMatchObject({
        state: "succeeded",
        deckData: {
          state: "done",
          sources: [
            { source: "cards", status: "missing" },
            { source: "tags", status: "missing" },
            { source: "refs", status: "missing" },
            { source: "forge-lists", status: "missing" },
            { source: "boosters", status: "missing" },
            { source: "rulings", status: "missing" },
          ],
        },
      });
    },
    { timeout: 30_000 },
  );
});

const boosterPrintingId = "20000000-0000-4000-8000-000000000011";
const boosterSecondPrintingId = "20000000-0000-4000-8000-000000000012";

function boosterFixtureFetch(options: {
  sheetRows?: string[];
  identifierRows?: string[];
  meta?: unknown;
  hashOverride?: { url: string; value: string };
}) {
  const meta = options.meta ?? { meta: { date: "2026-12-25", version: "5.3.0+api" } };
  const sheetBytes = gzipSync(
    Buffer.from(
      [boosterSheetHeader, ...(options.sheetRows ?? ["fdn,draft,sheet,card-1,1", "fdn,collector,sheet,card-2,1"])].join(
        "\n",
      ),
      "utf8",
    ),
  );
  const identifierBytes = gzipSync(
    Buffer.from(
      [
        boosterIdentifierHeader,
        ...(options.identifierRows ?? [
          `card-1,${boosterPrintingId},fixture`,
          `card-2,${boosterSecondPrintingId},fixture`,
        ]),
      ].join("\n"),
      "utf8",
    ),
  );
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const hashFor = (url: string, bytes: Buffer) =>
    options.hashOverride?.url === url ? options.hashOverride.value : sha256(bytes);
  return async (url: string): Promise<Response> => {
    if (url === boosterMetaUrl) return Response.json(meta);
    if (url === boosterSheetUrl) return new Response(sheetBytes);
    if (url === `${boosterSheetUrl}.sha256`) return new Response(`${hashFor(boosterSheetUrl, sheetBytes)}\n`);
    if (url === boosterIdentifiersUrl) return new Response(identifierBytes);
    if (url === `${boosterIdentifiersUrl}.sha256`)
      return new Response(`${hashFor(boosterIdentifiersUrl, identifierBytes)}\n`);
    throw new Error(`unexpected booster fetch ${url}`);
  };
}

async function startBoosterRoute(
  options: {
    existingFile?: string;
    fixture?: Parameters<typeof boosterFixtureFetch>[0];
    fetchBoosterContentsImpl?: (input: FetchBoosterContentsOptions) => Promise<BoosterContentsReport>;
    deckKitDirIsFile?: boolean;
  } = {},
) {
  root = await mkdtemp(join(tmpdir(), "mtg-catalog-boosters-"));
  const boosterPath = join(root, "booster-contents.json");
  if (options.existingFile !== undefined) await writeFile(boosterPath, options.existingFile);
  const deckKitDir = join(root, "kit");
  if (options.deckKitDirIsFile) await writeFile(deckKitDir, "not a directory");
  process.env.FORGE_HOME = join(root, "forge");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 500 })),
  );
  const fixtureFetch = boosterFixtureFetch(options.fixture ?? {});
  app = await buildApp({
    catalogDatabasePath: join(root, "catalog.sqlite"),
    deckKitCardDataDir: deckKitDir,
    boosterContentsPath: boosterPath,
    fetchBoosterContents:
      options.fetchBoosterContentsImpl ??
      ((input) => fetchBoosterContents({ ...input, fetch: fixtureFetch, minimumResolvedPrintings: 1 })),
    async fetchRulings() {
      throw new Error("rulings unavailable");
    },
    serveWeb: false,
    imageCacheDirectory: false,
    async refreshRunner() {
      return {
        activation: { snapshotId: "fixture-catalog", reusedActiveSnapshot: false },
      } as CatalogRefreshReport;
    },
  });
  const seed = openDatabase(join(root, "catalog.sqlite"));
  try {
    seed.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('booster-snapshot', 'fixture', 'all_cards', '2026-12-24T00:00:00.000Z', 'known', NULL,
        '2026-12-24T00:00:01.000Z', '${"b".repeat(64)}', 'fixture-v1', 'active');
    `);
    const insertPrinting = seed.sqlite.prepare(`
      INSERT INTO printings (printing_id, oracle_id_state, oracle_id_reason, name, set_code, collector_number,
        language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES (?, 'unknown', 'not-in-source', 'Fixture', ?, ?, 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'booster-snapshot')
    `);
    insertPrinting.run(boosterPrintingId, "fdn", "1");
    insertPrinting.run(boosterSecondPrintingId, "fdn", "2");
  } finally {
    seed.close();
  }
  const server = app;
  const { writeToken } = (await server.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const refresh = async () => {
    const response = await server.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
    expect(response.statusCode, response.body).toBe(202);
    let refreshState: Record<string, unknown> = {};
    await vi.waitFor(
      async () => {
        const status = await server.inject("/api/catalog/status");
        refreshState = status.json().refresh;
        expect(refreshState).toMatchObject({ state: "succeeded", snapshotId: "fixture-catalog" });
      },
      { timeout: 30_000 },
    );
    return refreshState;
  };
  return { boosterPath, headers, refresh, server };
}

it("loads booster contents at start and again after a card update for Card filters", async () => {
  const swapped = JSON.stringify({
    format: 1,
    mtgjsonDate: "2026-12-24",
    mtgjsonVersion: "5.3.0+old",
    savedAt: "2026-12-24T00:00:00.000Z",
    setsWithBoosters: ["fdn"],
    printings: { fdn: { "1": "c", "2": "r" } },
  });
  const { server, refresh } = await startBoosterRoute({ existingFile: swapped });
  const seed = openDatabase(join(root, "catalog.sqlite"));
  const oracleId = "10000000-0000-4000-8000-000000000061";
  try {
    seed.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, 'Booster Fixture', 'normal', '[]', 1, 'booster-snapshot')`,
      )
      .run(oracleId);
    seed.sqlite
      .prepare(
        "UPDATE printings SET oracle_id = ?, oracle_id_state = 'known', oracle_id_reason = NULL WHERE set_code = 'fdn'",
      )
      .run(oracleId);
  } finally {
    seed.close();
  }
  const boosterIds = (filters: Array<Record<string, unknown>>) =>
    server
      .inject({
        method: "GET",
        url: `/api/cards/directory?groupPrintings=0&filters=${encodeURIComponent(JSON.stringify(filters))}`,
      })
      .then((response) => {
        expect(response.statusCode, response.body).toBe(200);
        return (response.json() as { cards: Array<{ printingId: string }> }).cards.map((card) => card.printingId);
      });
  expect(await boosterIds([{ kind: "booster", value: "regular" }])).toEqual([boosterSecondPrintingId]);
  expect(await boosterIds([{ kind: "booster", value: "collector" }])).toEqual([boosterPrintingId]);
  await refresh();
  expect(await boosterIds([{ kind: "booster", value: "regular" }])).toEqual([boosterPrintingId]);
  expect(await boosterIds([{ kind: "booster", value: "collector" }])).toEqual([boosterSecondPrintingId]);
});

it("saves and verifies booster contents after the card data step updates", async () => {
  const { boosterPath, refresh } = await startBoosterRoute();
  const refreshState = await refresh();
  expect(refreshState.deckData).toMatchObject({
    state: "done",
    sources: [
      { source: "cards", status: "missing" },
      { source: "tags", status: "missing" },
      { source: "refs", status: "missing" },
      { source: "forge-lists", status: "not-installed" },
      { source: "boosters", status: "updated" },
      { source: "rulings", status: "missing" },
    ],
  });
  const lookup = await readBoosterContents(boosterPath);
  expect(lookup.format).toBe(1);
  expect(lookup.kindOf("fdn", "1")).toBe("regular");
  expect(lookup.kindOf("fdn", "2")).toBe("collector");
  const raw = JSON.parse(await readFile(boosterPath, "utf8"));
  expect(raw).toMatchObject({
    format: 1,
    mtgjsonDate: "2026-12-25",
    mtgjsonVersion: "5.3.0+api",
    setsWithBoosters: ["fdn"],
    printings: { fdn: { "1": "r", "2": "c" } },
  });
});

it.each(["kept", "missing"] as const)(
  "reports booster contents failure as %s and keeps the card update succeeded",
  async (outcome) => {
    const { boosterPath, refresh } = await startBoosterRoute({
      ...(outcome === "kept" ? { existingFile: "OLD BOOSTERS" } : {}),
      fixture: { hashOverride: { url: boosterSheetUrl, value: "0".repeat(64) } },
    });
    const refreshState = await refresh();
    expect(refreshState.deckData).toMatchObject({
      state: "done",
      sources: [
        { source: "cards", status: "missing" },
        { source: "tags", status: "missing" },
        { source: "refs", status: "missing" },
        { source: "forge-lists", status: "not-installed" },
        { source: "boosters", status: outcome },
        { source: "rulings", status: "missing" },
      ],
    });
    if (outcome === "kept") expect(await readFile(boosterPath, "utf8")).toBe("OLD BOOSTERS");
    else expect(existsSync(boosterPath)).toBe(false);
    expect((await readdir(root)).some((name) => name.endsWith(".tmp"))).toBe(false);
  },
);

it("aborts the booster fetch with the refresh signal and reports it as a failed source", async () => {
  let boosterStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    boosterStarted = resolve;
  });
  let boosterSignal: AbortSignal | undefined;
  const { boosterPath, headers, server } = await startBoosterRoute({
    fetchBoosterContentsImpl: async ({ signal }) => {
      boosterSignal = signal;
      boosterStarted();
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    },
  });
  const start = await server.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
  expect(start.statusCode, start.body).toBe(202);
  await started;
  expect(boosterSignal).toBeInstanceOf(AbortSignal);
  expect(boosterSignal?.aborted).toBe(false);
  const cancel = await server.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} });
  expect(cancel.statusCode, cancel.body).toBe(202);
  expect(boosterSignal?.aborted).toBe(true);
  await vi.waitFor(
    async () => {
      const status = await server.inject("/api/catalog/status");
      expect(status.json().refresh).toMatchObject({
        state: "succeeded",
        snapshotId: "fixture-catalog",
        deckData: {
          state: "done",
          sources: expect.arrayContaining([{ source: "boosters", status: "missing" }]),
        },
      });
    },
    { timeout: 30_000 },
  );
  expect(existsSync(boosterPath)).toBe(false);
});

it("does not run the booster step when the card data step itself fails", async () => {
  const fetchBoosterContentsImpl = vi.fn(async () => {
    throw new Error("must not be called");
  });
  const { server, headers } = await startBoosterRoute({
    deckKitDirIsFile: true,
    fetchBoosterContentsImpl,
  });
  const response = await server.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
  expect(response.statusCode, response.body).toBe(202);
  let refreshState: Record<string, unknown> = {};
  await vi.waitFor(
    async () => {
      const status = await server.inject("/api/catalog/status");
      refreshState = status.json().refresh;
      expect(refreshState).toMatchObject({ state: "succeeded", snapshotId: "fixture-catalog" });
    },
    { timeout: 30_000 },
  );
  expect(refreshState.deckData).toEqual({ state: "failed" });
  expect(fetchBoosterContentsImpl).not.toHaveBeenCalled();
});
