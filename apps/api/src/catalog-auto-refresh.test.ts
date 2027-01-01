import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CatalogMaintenanceStore, CatalogReadStore } from "@mtg-tool/data";
import type { CatalogUpdateCheck } from "@mtg-tool/shared";
import { buildApp } from "./app.js";
import { createCatalogAutoRefreshSetting, type CatalogAutoRefreshSetting } from "./catalog-auto-refresh.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const headers = { origin: "http://127.0.0.1:4310", "content-type": "application/json" };
const active = {
  snapshotId: "30000000-0000-4000-8000-000000000789",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: "2026-11-01T00:00:00.000Z",
  retrievedAt: "2026-11-01T00:01:00.000Z",
  contentSha256: "a".repeat(64),
  distinctCardNames: 2,
};
const newer: CatalogUpdateCheck = {
  result: "update-available",
  checkedAt: "2026-12-01T00:00:00.000Z",
  message: "Newer.",
};

let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let enabled: boolean;
let checks: number;
let refreshes: number;
let check: () => Promise<CatalogUpdateCheck>;
let refresh: () => Promise<{ snapshotId: string; reusedActiveSnapshot: boolean }>;
let availability: "healthy" | "blocked";
let verification: Promise<void> | undefined;

const setting: CatalogAutoRefreshSetting = {
  async read() {
    return enabled;
  },
  async write(next) {
    enabled = next;
  },
};

async function open() {
  const store: CatalogMaintenanceStore = {
    async status() {
      return { active, availability };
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
  const reader: CatalogReadStore = {
    async acquire() {
      throw new Error("unexpected reader");
    },
    verificationStatus: () => ({ state: verification ? "running" : "verified", completedAt: null }),
    verifyNow: () => verification!,
  };
  app = await buildApp({
    catalogReadStore: reader,
    catalogMaintenanceStore: store,
    backupDirectory: "fixture",
    serveWeb: false,
    imageCacheDirectory: false,
    automaticCatalogCheck: { intervalMs: DAY_MS },
    catalogAutoRefresh: setting,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await vi.advanceTimersByTimeAsync(0);
}
const status = async () => (await app!.inject({ url: "/api/catalog/status" })).json();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  enabled = true;
  checks = 0;
  refreshes = 0;
  availability = "healthy";
  verification = undefined;
  check = async () => newer;
  refresh = async () => ({ snapshotId: "30000000-0000-4000-8000-000000000999", reusedActiveSnapshot: false });
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.useRealTimers();
});

it("refreshes once at start when an update is available, and never again on later checks", async () => {
  await open();
  expect(refreshes).toBe(1);
  expect((await status()).refresh).toMatchObject({ state: "succeeded", reusedActiveSnapshot: false });
  await vi.advanceTimersByTimeAsync(DAY_MS * 3);
  expect(checks).toBe(4);
  expect(refreshes).toBe(1);
});

it("waits for the first start's data check instead of losing the update for a day", async () => {
  let finishVerification!: () => void;
  verification = new Promise((resolve) => {
    finishVerification = () => {
      verification = undefined;
      resolve();
    };
  });
  await open();
  expect(checks).toBe(0);
  finishVerification();
  await vi.waitFor(() => expect(refreshes).toBe(1));
  expect(checks).toBe(1);
});

it("does not refresh when the setting is off", async () => {
  enabled = false;
  await open();
  expect(checks).toBe(1);
  expect(refreshes).toBe(0);
  expect((await status()).refresh.state).toBe("idle");
});

it("does not refresh when the card list is current or the check is offline", async () => {
  for (const result of ["current", "unknown"] as const) {
    refreshes = 0;
    check = async () => ({ ...newer, result });
    await open();
    expect(refreshes).toBe(0);
    expect((await status()).refresh.state).toBe("idle");
    await app!.close();
  }
  app = undefined;
  // An offline check that throws is also a silent no-op.
  check = async () => {
    throw new Error("offline");
  };
  await open();
  expect(refreshes).toBe(0);
  expect((await status()).refresh.state).toBe("idle");
});

it("skips the start-up refresh when the catalog is not healthy", async () => {
  availability = "blocked";
  await open();
  expect(refreshes).toBe(0);
});

it("leaves a refresh the user started during the check as the only run", async () => {
  let finishCheck!: (value: CatalogUpdateCheck) => void;
  let finishRefresh!: () => void;
  check = () => new Promise((resolve) => (finishCheck = resolve));
  refresh = () =>
    new Promise((resolve) => {
      finishRefresh = () => resolve({ snapshotId: active.snapshotId, reusedActiveSnapshot: true });
    });
  await open();
  const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
  const manual = () =>
    app!.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: { ...headers, "x-mtg-tool-write-token": token },
      payload: {},
    });
  expect((await manual()).statusCode).toBe(202);
  finishCheck(newer);
  await vi.advanceTimersByTimeAsync(0);
  expect(refreshes).toBe(1);
  finishRefresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(refreshes).toBe(1);
});

it("refuses a manual refresh while the start-up refresh runs", async () => {
  let finishRefresh!: () => void;
  refresh = () =>
    new Promise((resolve) => {
      finishRefresh = () => resolve({ snapshotId: active.snapshotId, reusedActiveSnapshot: true });
    });
  await open();
  expect((await status()).refresh.state).toBe("running");
  const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
  const manual = await app!.inject({
    method: "POST",
    url: "/api/catalog/refresh",
    headers: { ...headers, "x-mtg-tool-write-token": token },
    payload: {},
  });
  expect(manual.statusCode).toBe(409);
  finishRefresh();
});

it("keeps the previous catalog and does not retry after a failed start-up refresh", async () => {
  refresh = async () => {
    throw new Error("download failed");
  };
  await open();
  expect(refreshes).toBe(1);
  const body = await status();
  expect(body.refresh).toMatchObject({ state: "failed", error: "download failed" });
  expect(body.active).toMatchObject({ snapshotId: active.snapshotId });
  await vi.advanceTimersByTimeAsync(DAY_MS * 2);
  expect(refreshes).toBe(1);
});

it("reads and saves the setting through guarded routes", async () => {
  enabled = false;
  check = async () => ({ ...newer, result: "current" });
  await open();
  const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
  expect((await app!.inject({ url: "/api/catalog/auto-refresh" })).json()).toEqual({ supported: true, enabled: false });
  const post = (payload: unknown, writeToken?: string) =>
    app!.inject({
      method: "POST",
      url: "/api/catalog/auto-refresh",
      headers: { ...headers, ...(writeToken ? { "x-mtg-tool-write-token": writeToken } : {}) },
      payload: payload as object,
    });
  expect((await post({ enabled: true })).statusCode).toBe(403);
  expect((await post({ enabled: "yes" }, token)).statusCode).toBe(400);
  expect(enabled).toBe(false);
  expect((await post({ enabled: true }, token)).json()).toEqual({ supported: true, enabled: true });
  expect(enabled).toBe(true);
});

it("persists the choice in a file: on by default, off after being turned off, off if damaged", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-refresh-"));
  try {
    const path = join(directory, "nested", "catalog-auto-refresh.json");
    const file = createCatalogAutoRefreshSetting(path);
    expect(await file.read()).toBe(true);
    await file.write(false);
    expect(await createCatalogAutoRefreshSetting(path).read()).toBe(false);
    await file.write(true);
    expect(await createCatalogAutoRefreshSetting(path).read()).toBe(true);
    await writeFile(path, "{not json");
    expect(await file.read()).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
