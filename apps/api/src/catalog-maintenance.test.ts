import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CatalogMaintenanceStore, CatalogReadStore } from "@mtg-tool/data";
import { apiHealthSchema, catalogStatusResponseSchema, backupStatusResponseSchema } from "@mtg-tool/shared";
import {
  configureCollectionReaderFixture,
  createApplicationReaderFixture,
} from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { probeSyntheticRetirement } from "../../../packages/data/scripts/catalog-coordinated-backup.js";
import { createSyntheticCatalogMaintenanceStore } from "../../../packages/data/scripts/catalog-application-maintenance.js";
import { buildApp } from "./app.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let headers: Record<string, string>;
let acquisitions: number;
let releases: number;
let store: CatalogReadStore;
let availability: "healthy" | "pending-smoke" | "blocked";
let maintenance: CatalogMaintenanceStore;
let catalogCheck: {
  result: "current" | "update-available" | "unknown";
  checkedAt: string;
  message: string;
} | null;
let finish: () => void;
let reject: (error: Error) => void;
let work: Promise<void>;
let calls: string[];
function deferred() {
  work = new Promise<void>((resolve, fail) => {
    finish = resolve;
    reject = fail;
  });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-api-maintenance-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, configureCollectionReaderFixture);
  acquisitions = releases = 0;
  availability = "healthy";
  calls = [];
  catalogCheck = null;
  deferred();
  const verified = createSyntheticCatalogReadStore(fixture.handle);
  store = {
    async acquire() {
      acquisitions++;
      const lease = await verified.acquire();
      return {
        ...lease,
        release() {
          releases++;
          lease.release();
        },
      };
    },
  };
  maintenance = {
    async status() {
      return { active: null, availability, check: catalogCheck };
    },
    async check() {
      calls.push("check");
      catalogCheck = {
        result: "update-available",
        checkedAt: "2026-10-02T12:00:00.000Z",
        message: "A newer card list is available. Refresh full card and price data to install it.",
      };
      return catalogCheck;
    },
    async refresh(options) {
      calls.push("refresh");
      options.onProgress?.({
        phase: "activating",
        phaseStartedAt: "2026-10-01T00:00:00.000Z",
        lastProgressAt: "2026-10-01T00:00:00.000Z",
      });
      await work;
      return { snapshotId: "coordinated-source", reusedActiveSnapshot: false };
    },
    async backup(destination) {
      calls.push("backup");
      await work;
      return {
        backupPath: destination,
        databaseSha256: "a".repeat(64),
        bundleFormat: "fixture-bundle-v1",
        bundleId: "b".repeat(64),
      };
    },
  };
});
afterEach(async () => {
  finish();
  await app?.close();
  fixture?.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(".." + sep) && !child.includes(sep) && child.startsWith("mtg-api-maintenance-test-"));
  async function writable(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await writable(file);
      else await chmod(file, 0o600);
    }
  }
  await writable(root);
  await rm(root, { recursive: true, force: true });
});
async function setup(extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
  app = await buildApp({
    catalogReadStore: store,
    catalogMaintenanceStore: maintenance,
    backupDirectory: join(root, "backups"),
    serveWeb: false,
    imageCacheDirectory: false,
    ...extra,
  });
  const health = await app.inject({ url: "/api/health" });
  headers = {
    origin: "http://127.0.0.1:4310",
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.json().writeToken,
  };
}
async function settled(url: string, attempts = 30) {
  for (let count = 0; count < attempts; count++) {
    const result = await app.inject({ url });
    const state = result.json().refresh ?? result.json().backup ?? result.json().hydrate;
    if (state.state !== "running") return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Maintenance did not settle");
}

it("guards maintenance before invoking the store and never acquires a request reader", async () => {
  await setup();
  for (const url of [
    "/api/catalog/refresh",
    "/api/catalog/check",
    "/api/system/backup",
    "/api/media/hydrate/collection",
  ]) {
    const denied = await app.inject({
      method: "POST",
      url,
      headers: { origin: "https://attacker.example" },
      payload: {},
    });
    expect(denied.statusCode).toBe(403);
    const tokenless = await app.inject({
      method: "POST",
      url,
      headers: { ...headers, "x-mtg-tool-write-token": "wrong" },
      payload: {},
    });
    expect(tokenless.statusCode).toBe(403);
    const notJson = await app.inject({
      method: "POST",
      url,
      headers: { ...headers, "content-type": "text/plain" },
      payload: "{}",
    });
    expect(notJson.statusCode).toBe(415);
  }
  expect(calls).toEqual([]);
  expect(acquisitions).toBe(0);
});

it("runs the metadata-only check and returns its result in the catalog status", async () => {
  await setup();
  const response = await app.inject({ method: "POST", url: "/api/catalog/check", headers, payload: {} });
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const accepted = catalogStatusResponseSchema.parse(response.json());
  expect(accepted.check).toEqual({
    result: "update-available",
    checkedAt: "2026-10-02T12:00:00.000Z",
    message: "A newer card list is available. Refresh full card and price data to install it.",
  });
  expect(calls).toEqual(["check"]);
  expect((await app.inject({ url: "/api/catalog/status" })).json().check).toEqual(accepted.check);
  // The check is metadata-only: no refresh, backup or reader work was started.
  expect(acquisitions).toBe(0);
});

it("runs refresh and coordinated backup through real HTTP handlers and actual workers", async () => {
  const bytes = gzipSync(
    await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)),
  );
  const archive = join(root, "archive.gz");
  await writeFile(archive, bytes, { flag: "wx" });
  maintenance = createSyntheticCatalogMaintenanceStore(fixture.handle, {
    preparationDirectory: join(root, "prepared"),
    candidate: {
      kind: "authored-offline-synthetic-archive",
      directory: join(root, "build"),
      generationId: "http-worker-candidate",
      compressedFilePath: archive,
      compressedSha256: createHash("sha256").update(bytes).digest("hex"),
      batchSize: 2,
      retrievedAt: "2026-10-01T00:00:00.000Z",
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Offline HTTP fixture",
        updated_at: "2026-10-01T00:00:00.000Z",
        compressed_size: bytes.length,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-http.gz",
      },
    },
  });
  await setup();
  expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
    202,
  );
  // Each phase is a real worker behind HTTP: keep the poll deadline well clear of
  // the loaded-PC duration instead of letting ~18s of attempts expire first.
  const refreshed = await settled("/api/catalog/status", 3000);
  expect(refreshed.state).toBe("succeeded");
  expect((await app.inject({ url: "/api/health" })).json().catalog.snapshotId).toBe(refreshed.snapshotId);
  expect((await app.inject({ url: "/api/cards/search?q=Island" })).statusCode).toBe(200);
  expect((await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode).toBe(202);
  const backedUp = await settled("/api/system/backup/status", 3000);
  expect(backedUp.error).toBeUndefined();
  backupStatusResponseSchema.parse({ backup: backedUp });
  apiHealthSchema.parse((await app.inject({ url: "/api/health" })).json());
  catalogStatusResponseSchema.parse((await app.inject({ url: "/api/catalog/status" })).json());
  expect(backedUp).toMatchObject({
    state: "succeeded",
    bundleFormat: "mtg-tool-synthetic-coordinated-backup-v1",
  });
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  // Real workers and HTTP handlers take far longer while concurrent gates share the
  // CPU; the timeout is only a hang guard.
}, 120_000);

it("serializes refresh and backup starts, returns a truthful bundle receipt and no-store", async () => {
  await setup();
  expect((await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode).toBe(202);
  expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
    409,
  );
  finish();
  const backup = await settled("/api/system/backup/status");
  expect(backup).toMatchObject({ state: "succeeded", bundleFormat: "fixture-bundle-v1", bundleId: "b".repeat(64) });
  expect(backup.fileName).toMatch(/\.bundle$/u);
  expect("schemaVersion" in backup).toBe(false);
  expect((await app.inject({ url: "/api/system/backup/status" })).headers["cache-control"]).toBe("no-store");
  deferred();
  const starts = await Promise.all(
    [1, 2].map(() => app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })),
  );
  expect(starts.map((result) => result.statusCode).sort()).toEqual([202, 409]);
  expect((await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} })).statusCode).toBe(409);
  finish();
  expect(await settled("/api/catalog/status")).toMatchObject({ state: "succeeded", snapshotId: "coordinated-source" });
  expect(calls).toEqual(["backup", "refresh"]);
  expect(acquisitions).toBe(0);
});

it.each(["pending-smoke", "blocked"] as const)(
  "keeps status, health and cancellation reachable while %s",
  async (state) => {
    await setup();
    await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
    availability = state;
    expect((await app.inject({ url: "/api/health" })).json().catalogAvailability).toBe(state);
    expect((await app.inject({ url: "/api/catalog/status" })).json().availability).toBe(state);
    apiHealthSchema.parse((await app.inject({ url: "/api/health" })).json());
    catalogStatusResponseSchema.parse((await app.inject({ url: "/api/catalog/status" })).json());
    expect((await app.inject({ url: "/api/system/backup/status" })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} })).statusCode,
    ).toBe(202);
    finish();
    expect((await settled("/api/catalog/status")).state).toBe("succeeded");
    expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
      503,
    );
  },
);

it.each([false, true])("distinguishes aborted failure from a committed failure (%s)", async (activationCommitted) => {
  await setup();
  await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
  await app.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} });
  reject(Object.assign(new Error("smoke failed"), { activationCommitted }));
  const status = await settled("/api/catalog/status");
  expect(status.state).toBe(activationCommitted ? "failed" : "cancelled");
  expect(status.error).toBe(activationCommitted ? "smoke failed" : undefined);
});

it("holds a separate image job lease after 202 and releases it on cancellation", async () => {
  let began!: () => void;
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const fetcher = async (_input: unknown, init?: RequestInit) => {
    began();
    return new Promise<Response>((_resolve, fail) => {
      if (init?.signal?.aborted) fail(new Error("cancelled"));
      else init?.signal?.addEventListener("abort", () => fail(new Error("cancelled")), { once: true });
    });
  };
  await setup({ imageCacheDirectory: join(root, "images"), imageFetcher: fetcher as typeof fetch });
  expect(
    (await app.inject({ method: "POST", url: "/api/media/hydrate/collection", headers, payload: {} })).statusCode,
  ).toBe(202);
  await started;
  expect(acquisitions).toBe(1);
  expect(releases).toBe(0);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
  await app.inject({ method: "POST", url: "/api/media/hydrate/collection/cancel", headers, payload: {} });
  expect((await settled("/api/media/status")).state).toBe("cancelled");
  expect(releases).toBe(1);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
