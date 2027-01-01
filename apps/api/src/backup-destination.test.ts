import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { CatalogMaintenanceStore } from "@mtg-tool/data";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { buildApp } from "./app.js";

const { artifactStatus, beginArtifact, finishArtifact, maintainArtifacts, projectRoot } = await import(
  "../../../scripts/artifacts.mjs"
);
const fixtureParent = join(projectRoot, ".local", "managed-artifacts");

async function assertFixtureQuarantined(id: string, source: string) {
  // Quarantine into the Desktop Trash needs Windows delete access; elsewhere the fixture is retained.
  if (process.platform !== "win32") return;
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((candidate) => candidate.id === id);
  assert.equal(entry?.state, "quarantined", "Fixture registry entry must be quarantined");
  assert.equal(entry?.destination, entry?.disposition?.currentPath);
  assert(entry?.batch, "Fixture registry entry must have a batch");
  await assert.rejects(lstat(source), { code: "ENOENT" });
  assert.equal((await lstat(entry.destination)).isDirectory(), true);
  const manifest = JSON.parse(await readFile(join(entry.batch, "manifest.json"), "utf8"));
  const receipt = manifest.entries.find((candidate: { id?: string }) => candidate.id === id);
  assert.equal(receipt?.id, id);
  assert.equal(receipt?.seal, entry.seal);
  assert.equal(receipt?.destination, entry.destination);
  assert.equal(receipt?.decision, "SAFE TO DELETE");
  assert.equal(receipt?.state, "quarantined");
}

const capacity = {
  availableBytes: "536870912",
  requiredAdditionalBytes: "268443648",
  sourceBytes: 1024,
  estimate: "8x-input-plus-256MiB-not-a-reservation" as const,
  sufficient: true,
};
let root: string;
let artifact: Awaited<ReturnType<typeof beginArtifact>> | undefined;
const finishedFixtures: Array<{ id: string; root: string }> = [];
let app: Awaited<ReturnType<typeof buildApp>>;
let store: CatalogMaintenanceStore;
let headers: Record<string, string>;
let now: number;
let issued: Awaited<ReturnType<NonNullable<CatalogMaintenanceStore["reviewBackupDestination"]>>>;
let issuedReviews: Set<object>;
let destinations: string[];
let receivedReviews: unknown[];
let setDirectoryCalls: string[];
let setDirectoryFailure: Error | undefined;
let finishReview: (() => void) | undefined;

beforeEach(async () => {
  await mkdir(fixtureParent, { recursive: true });
  artifact = await beginArtifact({
    root: projectRoot,
    path: join(fixtureParent, `backup-destination-${randomUUID()}`),
    kind: "verification",
    group: "D101-backup-destination-test",
    lifecycle: {
      ownerTicket: "D101",
      producer: "apps/api/src/backup-destination.test.ts",
      purpose: "Authored backup destination API test fixture",
      byteBudget: 8 * 1024 * 1024,
      releaseWhen: "producer-closed",
    },
  });
  root = artifact.path;
  await mkdir(join(root, "alternate"));
  now = Date.now();
  issuedReviews = new Set();
  destinations = [];
  receivedReviews = [];
  setDirectoryCalls = [];
  setDirectoryFailure = undefined;
  finishReview = undefined;
  store = {
    status: async () => ({ availability: "healthy", active: null }),
    refresh: async () => {
      throw new Error("Not part of this test");
    },
    reviewBackupDestination: async (directory) => {
      issued = Object.freeze({
        directory,
        capacity: { ...capacity },
        expiresAt: new Date(now + 300_000).toISOString(),
      });
      issuedReviews.add(issued);
      return issued;
    },
    backup: async (destination, review) => {
      if (review) expect(issuedReviews.has(review)).toBe(true);
      destinations.push(destination);
      receivedReviews.push(review);
      return {
        backupPath: destination,
        databaseSha256: "a".repeat(64),
        bundleFormat: "fixture-bundle-v1",
        bundleId: "b".repeat(64),
      };
    },
  };
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: store,
    backupDirectory: join(root, "configured"),
    setBackupDirectory: async (directory) => {
      setDirectoryCalls.push(directory);
      if (setDirectoryFailure) throw setDirectoryFailure;
    },
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
    now: () => new Date(now),
  });
  const health = await app.inject({ url: "/api/health", headers: { host: "127.0.0.1:4310" } });
  headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4310",
    "x-mtg-tool-write-token": health.json().writeToken,
  };
});
afterEach(async (context) => {
  finishReview?.();
  try {
    await app?.close();
  } finally {
    if (artifact) {
      const passed = context.task.result?.state === "pass";
      await finishArtifact(projectRoot, artifact.id, passed ? "passed" : "failed");
      finishedFixtures.push({ id: artifact.id, root });
    }
  }
});
afterAll(async () => {
  if (!finishedFixtures.length) return;
  const maintenance = await maintainArtifacts(projectRoot, () => {});
  assert.equal(maintenance.error, undefined);
  for (const { id, root: fixtureRoot } of finishedFixtures) {
    if (process.platform === "win32")
      assert.notEqual(
        maintenance.results?.find((entry) => entry.id === id)?.action,
        "blocked",
        "Fixture disposition must not be blocked",
      );
    const target = resolve(fixtureRoot);
    assert(target.startsWith(resolve(fixtureParent) + sep) && basename(target).startsWith("backup-destination-"));
    await assertFixtureQuarantined(id, target);
  }
}, 180_000);
const review = (directory = join(root, "alternate")) =>
  app.inject({ method: "POST", url: "/api/system/backup/destination/review", headers, payload: { directory } });
const start = (payload: unknown = {}) => app.inject({ method: "POST", url: "/api/system/backup", headers, payload });
async function terminalStatus() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await app.inject({ url: "/api/system/backup/status" });
    if (response.json().backup.state !== "running") return response.json();
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("Authored backup did not settle");
}

it("uses the original Core review object once and leaves the configured folder unchanged", async () => {
  const response = await review();
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json().capacity).toEqual(capacity);
  const reviewId = response.json().reviewId;
  expect((await start({ destinationReviewId: reviewId })).statusCode).toBe(202);
  const status = await terminalStatus();
  expect(status.backup.state).toBe("succeeded");
  expect(status.backup.destinationDirectory).toBe(join(root, "alternate"));
  expect(destinations[0]).toMatch(/\.bundle$/u);
  expect(receivedReviews[0]).toBe(issued);
  expect((await start({ destinationReviewId: reviewId })).statusCode).toBe(409);
  expect((await start()).statusCode).toBe(202);
  await terminalStatus();
  expect(destinations[1]?.startsWith(join(root, "configured") + sep)).toBe(true);
  expect(receivedReviews[1]).toBeUndefined();
  expect(setDirectoryCalls).toEqual([]);
});

it("refuses expired or forged review tokens and raw path Apply inputs", async () => {
  const response = await review();
  now += 300_001;
  expect((await start({ destinationReviewId: response.json().reviewId })).statusCode).toBe(409);
  expect((await start({ destinationReviewId: "3b40bfef-58e2-4b47-9ee2-95224762f27d" })).statusCode).toBe(409);
  expect((await start({ destinationDirectory: join(root, "alternate") })).statusCode).toBe(400);
  expect(destinations).toEqual([]);
  expect(setDirectoryCalls).toEqual([]);
});

it("retains exact capacity refusal metadata without treating malformed numbers as facts", async () => {
  store.backup = async () => {
    throw Object.assign(new Error("Not enough free space"), {
      capacity: { ...capacity, availableBytes: "1", sufficient: false },
    });
  };
  expect((await start()).statusCode).toBe(202);
  const failed = await terminalStatus();
  expect(failed.backup.capacity.availableBytes).toBe("1");
  expect(failed.backup.state).toBe("failed");
  store.backup = async () => {
    throw Object.assign(new Error("Bad metadata"), { capacity: { ...capacity, availableBytes: "unknown" } });
  };
  expect((await start()).statusCode).toBe(202);
  expect((await terminalStatus()).backup.capacity).toBeUndefined();
});

it("keeps existing layouts usable when alternate-folder review is unsupported", async () => {
  delete store.reviewBackupDestination;
  expect((await app.inject({ url: "/api/system/backup/status" })).json().destinationReviewSupported).toBe(false);
  expect((await review()).statusCode).toBe(501);
  expect((await start()).statusCode).toBe(202);
  expect((await terminalStatus()).backup.state).toBe("succeeded");
});

it("protects review with the same local origin, token and JSON guards", async () => {
  const endpoint = "/api/system/backup/destination/review";
  expect((await app.inject({ method: "POST", url: endpoint, payload: { directory: root } })).statusCode).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: endpoint,
        headers: { ...headers, origin: "https://example.invalid" },
        payload: { directory: root },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (await app.inject({ method: "POST", url: endpoint, headers, payload: { directory: root, skipValidation: true } }))
      .statusCode,
  ).toBe(400);
});

it("saves a reviewed folder only for an explicit saved-folder backup and reuses it", async () => {
  const capability = await app.inject({ url: "/api/system/backup/destination/capability" });
  expect(capability.json()).toEqual({
    persistenceSupported: true,
    configuredDirectory: join(root, "configured"),
  });
  const response = await review();
  expect(setDirectoryCalls).toEqual([]);
  expect((await start({ destinationReviewId: response.json().reviewId, persistDestination: true })).statusCode).toBe(
    202,
  );
  const status = await terminalStatus();
  expect(status.backup.state).toBe("succeeded");
  expect(setDirectoryCalls).toEqual([join(root, "alternate")]);
  expect(destinations[0]?.startsWith(join(root, "alternate") + sep)).toBe(true);
  expect((await start()).statusCode).toBe(202);
  await terminalStatus();
  expect(destinations[1]?.startsWith(join(root, "alternate") + sep)).toBe(true);
  expect((await app.inject({ url: "/api/system/backup/destination/capability" })).json().configuredDirectory).toBe(
    join(root, "alternate"),
  );
});

it("does not create a backup when saving the reviewed folder fails and keeps the old folder", async () => {
  setDirectoryFailure = new Error("selection is read-only");
  const response = await review();
  expect((await start({ destinationReviewId: response.json().reviewId, persistDestination: true })).statusCode).toBe(
    202,
  );
  const failed = await terminalStatus();
  expect(failed.backup.state).toBe("failed");
  expect(failed.backup.error).toMatch(/could not be saved; no backup was created/u);
  expect(destinations).toEqual([]);
  expect(setDirectoryCalls).toEqual([join(root, "alternate")]);
  expect((await app.inject({ url: "/api/system/backup/destination/capability" })).json().configuredDirectory).toBe(
    join(root, "configured"),
  );
  setDirectoryFailure = undefined;
  expect((await start()).statusCode).toBe(202);
  await terminalStatus();
  expect(destinations[0]?.startsWith(join(root, "configured") + sep)).toBe(true);
});

it("keeps an explicit one-time fallback when folder persistence is unsupported", async () => {
  await app.close();
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: store,
    backupDirectory: join(root, "configured"),
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
    now: () => new Date(now),
  });
  const health = await app.inject({ url: "/api/health", headers: { host: "127.0.0.1:4310" } });
  headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4310",
    "x-mtg-tool-write-token": health.json().writeToken,
  };
  const capability = await app.inject({ url: "/api/system/backup/destination/capability" });
  expect(capability.json()).toEqual({
    persistenceSupported: false,
    configuredDirectory: join(root, "configured"),
  });
  const response = await review();
  const reviewId = response.json().reviewId;
  expect((await start({ destinationReviewId: reviewId, persistDestination: true })).statusCode).toBe(501);
  expect(destinations).toEqual([]);
  expect(setDirectoryCalls).toEqual([]);
  expect((await start({ destinationReviewId: reviewId })).statusCode).toBe(202);
  await terminalStatus();
  expect(destinations[0]?.startsWith(join(root, "alternate") + sep)).toBe(true);
  expect((await start()).statusCode).toBe(202);
  await terminalStatus();
  expect(destinations[1]?.startsWith(join(root, "configured") + sep)).toBe(true);
});

it("serializes concurrent saved-folder starts to one job", async () => {
  const originalBackup = store.backup;
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let backupCalls = 0;
  let started!: () => void;
  const began = new Promise<void>((done) => {
    started = done;
  });
  store.backup = async (destination, review) => {
    backupCalls += 1;
    started();
    await gate;
    return originalBackup(destination, review);
  };
  const first = await review();
  const second = await review();
  const results = await Promise.all([
    start({ destinationReviewId: first.json().reviewId, persistDestination: true }),
    start({ destinationReviewId: second.json().reviewId, persistDestination: true }),
  ]);
  expect(results.map((result) => result.statusCode).sort()).toEqual([202, 409]);
  await began;
  expect(backupCalls).toBe(1);
  expect(setDirectoryCalls).toHaveLength(1);
  release();
  const settled = await terminalStatus();
  expect(settled.backup.state, settled.backup.error).toBe("succeeded");
  expect(destinations).toHaveLength(1);
});

it("cancels an in-flight folder review and accepts an immediate retry without a nonce", async () => {
  const original = store.reviewBackupDestination!;
  let started!: () => void;
  const began = new Promise<void>((done) => {
    started = done;
  });
  let sawAbort!: () => void;
  const aborted = new Promise<void>((done) => {
    sawAbort = done;
  });
  store.reviewBackupDestination = (directory, options) => {
    if (!options?.signal) return original(directory, options);
    started();
    return new Promise((_resolve, reject) => {
      options.signal!.addEventListener(
        "abort",
        () => {
          sawAbort();
          reject(options.signal!.reason ?? new Error("aborted"));
        },
        { once: true },
      );
    });
  };
  // `inject` does not close request.raw on its signal, so exercise the real
  // loopback socket path that a browser abort produces.
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const health = await (await fetch(`${base}/api/health`)).json();
  const controller = new AbortController();
  const pending = fetch(`${base}/api/system/backup/destination/review`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base,
      "x-mtg-tool-write-token": health.writeToken,
    },
    body: JSON.stringify({ directory: join(root, "alternate") }),
    signal: controller.signal,
  });
  await began;
  controller.abort();
  await expect(pending).rejects.toThrow();
  await aborted;
  // The aborted request produced no review id; the retry must not see a stale
  // reviewTask and answer 409.
  expect(issuedReviews.size).toBe(0);
  store.reviewBackupDestination = original;
  const retry = await review();
  expect(retry.statusCode).toBe(200);
  expect(retry.json().reviewId).toMatch(/^[0-9a-f-]{36}$/u);
});

it("completes a slow folder review over a real socket without cancelling it", async () => {
  // `inject` never emits request/response close events, so only a real socket
  // proves a healthy request is not mistaken for a client disconnect.
  const original = store.reviewBackupDestination!;
  store.reviewBackupDestination = async (directory, options) => {
    await new Promise((done) => setTimeout(done, 150));
    return original(directory, options);
  };
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const health = await (await fetch(`${base}/api/health`)).json();
  const response = await fetch(`${base}/api/system/backup/destination/review`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base,
      "x-mtg-tool-write-token": health.writeToken,
    },
    body: JSON.stringify({ directory: join(root, "alternate") }),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).reviewId).toMatch(/^[0-9a-f-]{36}$/u);
  store.reviewBackupDestination = original;
});

it("drains an in-flight folder review before application close and refuses duplicate work", async () => {
  let started!: () => void;
  const began = new Promise<void>((done) => {
    started = done;
  });
  const pending = new Promise<void>((done) => {
    finishReview = done;
  });
  const original = store.reviewBackupDestination!;
  store.reviewBackupDestination = async (directory) => {
    started();
    await pending;
    return original(directory);
  };
  const request = review().then((value) => value);
  await began;
  expect((await review()).statusCode).toBe(409);
  expect((await start()).statusCode).toBe(409);
  let closed = false;
  const close = app.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  finishReview!();
  await request;
  await close;
  expect(closed).toBe(true);
});
