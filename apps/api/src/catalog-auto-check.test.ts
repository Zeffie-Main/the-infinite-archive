import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CatalogMaintenanceStore, CatalogReadStore } from "@mtg-tool/data";
import type { CatalogUpdateCheck } from "@mtg-tool/shared";
import { buildApp } from "./app.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const active = {
  snapshotId: "30000000-0000-4000-8000-000000000789",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: "2026-11-01T00:00:00.000Z",
  retrievedAt: "2026-11-01T00:01:00.000Z",
  contentSha256: "a".repeat(64),
  distinctCardNames: 2,
};

let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let calls: number;
let lastCheck: CatalogUpdateCheck | null;
let check: () => Promise<CatalogUpdateCheck>;
let refresh: (() => Promise<{ snapshotId: string; reusedActiveSnapshot: boolean }>) | undefined;
let listeningWhenChecked: boolean[];

function maintenanceStore(): CatalogMaintenanceStore {
  return {
    async status() {
      return { active, availability: "healthy", check: lastCheck };
    },
    async check() {
      calls += 1;
      listeningWhenChecked.push(app?.server.listening ?? false);
      lastCheck = await check();
      return lastCheck;
    },
    async refresh() {
      if (!refresh) throw new Error("unexpected refresh");
      return refresh();
    },
    async backup() {
      throw new Error("unexpected backup");
    },
  };
}

async function open() {
  const reader: CatalogReadStore = {
    async acquire() {
      throw new Error("unexpected reader");
    },
  };
  app = await buildApp({
    catalogReadStore: reader,
    catalogMaintenanceStore: maintenanceStore(),
    backupDirectory: "fixture",
    serveWeb: false,
    imageCacheDirectory: false,
    automaticCatalogCheck: { intervalMs: DAY_MS },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  // The hook schedules its first check from warm-up's microtask.
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  // The scheduler is the only timer under test; leaving Fastify's request timers
  // real keeps app.inject working while the fake interval is advanced.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  calls = 0;
  lastCheck = null;
  refresh = undefined;
  listeningWhenChecked = [];
  check = async () => ({
    result: "current",
    checkedAt: "2026-12-01T00:00:00.000Z",
    message: "The card list is current.",
  });
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.useRealTimers();
});

it("serves status while the first automatic check is still waiting", async () => {
  check = () => new Promise<CatalogUpdateCheck>(() => {});
  await open();
  expect(calls).toBe(1);
  expect(listeningWhenChecked).toEqual([true]);
  const response = await app!.inject({ url: "/api/catalog/status" });
  expect(response.statusCode).toBe(200);
  expect(response.json().active).toMatchObject({ snapshotId: active.snapshotId });
});

it("checks once at ready and once per interval, reporting offline as unknown", async () => {
  check = async () => ({ result: "unknown", checkedAt: "2026-12-01T00:00:00.000Z", message: "Source offline." });
  await open();
  expect(calls).toBe(1);
  expect((await app!.inject({ url: "/api/catalog/status" })).json().check).toMatchObject({ result: "unknown" });
  await vi.advanceTimersByTimeAsync(DAY_MS - 1);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toBe(2);
  expect((await app!.inject({ url: "/api/catalog/status" })).json().check).toMatchObject({ result: "unknown" });
});

it("keeps the active catalog when the check throws", async () => {
  check = async () => {
    throw new Error("provider down");
  };
  await open();
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(0);
  const response = await app!.inject({ url: "/api/catalog/status" });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ active: { snapshotId: active.snapshotId }, availability: "healthy" });
  expect(response.json().check).toBeNull();
});

it("skips a tick while the previous check is still in flight", async () => {
  let finish!: (value: CatalogUpdateCheck) => void;
  check = () => new Promise<CatalogUpdateCheck>((resolve) => (finish = resolve));
  await open();
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(calls).toBe(1);
  finish({ result: "current", checkedAt: "2026-12-01T00:00:00.000Z", message: "The card list is current." });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(calls).toBe(2);
});

it("skips a tick while a catalog refresh is running", async () => {
  let finishRefresh!: () => void;
  refresh = () =>
    new Promise((resolve) => {
      finishRefresh = () => resolve({ snapshotId: active.snapshotId, reusedActiveSnapshot: true });
    });
  await open();
  expect(calls).toBe(1);
  const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
  const started = await app!.inject({
    method: "POST",
    url: "/api/catalog/refresh",
    headers: { origin: "http://127.0.0.1:4310", "content-type": "application/json", "x-mtg-tool-write-token": token },
    payload: {},
  });
  expect(started.statusCode).toBe(202);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(calls).toBe(1);
  finishRefresh();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(calls).toBe(2);
});

it("clears the interval on close", async () => {
  await open();
  expect(calls).toBe(1);
  await app!.close();
  app = undefined;
  await vi.advanceTimersByTimeAsync(DAY_MS * 2);
  expect(calls).toBe(1);
});
