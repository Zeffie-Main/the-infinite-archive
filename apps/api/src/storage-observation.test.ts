import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import {
  type ManagedBackupStorageResult,
  managedBackupStorageResultSchema,
  managedBackupStorageScope,
  managedBackupStorageStatusSchema,
} from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { registerStorageObservationRoutes } from "./routes/storage-observation.js";
import {
  type AppStorageLayout,
  createStorageObservationController,
  measureAppStorage,
  STORAGE_OBSERVATION_UNCONFIGURED_REASON,
  type StorageObservationProvider,
} from "./storage-observation.js";

const HOST = "127.0.0.1:4310";
const ORIGIN = `http://${HOST}`;
const JOB_ID = "3b40bfef-58e2-4b47-9ee2-95224762f27d";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function storageResult(
  marker = "a",
  observedAt = "2026-10-21T12:00:00.000Z",
  categoryBytes = 4,
): ManagedBackupStorageResult {
  const category = { containers: 1, files: 2, directories: 3, bytes: categoryBytes };
  return {
    scope: managedBackupStorageScope,
    enrolled: true,
    observedAt,
    snapshotKey: marker.repeat(64),
    currentPinId: `pin-${marker}`,
    retirementPending: false,
    interrupted: false,
    currentVerifiedAt: "2026-10-21T11:00:00.000Z",
    categories: {
      currentRecovery: category,
      pendingRetirement: category,
      interruptedCandidates: category,
      managedMetadata: category,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const fixedNow = () => new Date("2026-10-21T12:00:00.000Z");
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("storage observation controller", () => {
  it("reports an honest unsupported state without a configured provider", async () => {
    const controller = createStorageObservationController(undefined, fixedNow);
    expect(managedBackupStorageStatusSchema.parse(controller.status)).toEqual({
      supported: false,
      reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON,
      observation: { state: "idle" },
    });
    expect(controller.start()).toEqual({
      status: "unsupported",
      reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON,
    });
    expect(controller.cancel()).toEqual({
      status: "unsupported",
      reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON,
    });
    expect(controller.isRunning()).toBe(false);
    await controller.close();
  });

  it("reports idle support without invoking the provider", async () => {
    const provider = vi.fn<StorageObservationProvider>(async () => storageResult());
    const controller = createStorageObservationController(provider, fixedNow);
    expect(provider).not.toHaveBeenCalled();
    expect(controller.status).toEqual({ supported: true, observation: { state: "idle" } });
    expect(controller.state).toEqual({ state: "idle" });
    expect(controller.task).toBeUndefined();
    await controller.close();
    expect(provider).not.toHaveBeenCalled();
  });

  it("publishes one running job and revalidates the provider result on success", async () => {
    const gate = deferred<ManagedBackupStorageResult>();
    let clock = new Date("2026-10-21T12:00:00.000Z");
    const provider = vi.fn<StorageObservationProvider>(() => gate.promise);
    const controller = createStorageObservationController(provider, () => clock);

    expect(controller.start().status).toBe("started");
    expect(controller.status).toEqual({
      supported: true,
      observation: {
        state: "running",
        jobId: expect.stringMatching(UUID_PATTERN),
        startedAt: "2026-10-21T12:00:00.000Z",
        cancelRequested: false,
      },
    });
    managedBackupStorageStatusSchema.parse(controller.status);
    expect(controller.isRunning()).toBe(true);
    expect(controller.task).toBeInstanceOf(Promise);

    clock = new Date("2026-10-21T12:01:00.000Z");
    const result = storageResult();
    gate.resolve(result);
    await controller.task;

    expect(controller.status).toEqual({
      supported: true,
      observation: { state: "succeeded", result, completedAt: "2026-10-21T12:01:00.000Z" },
    });
    expect(controller.isRunning()).toBe(false);
    expect(controller.task).toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("refuses a duplicate job and clears the previous result when a later job starts", async () => {
    const first = deferred<ManagedBackupStorageResult>();
    const second = deferred<ManagedBackupStorageResult>();
    let call = 0;
    const provider = vi.fn<StorageObservationProvider>(() => (call++ === 0 ? first.promise : second.promise));
    const controller = createStorageObservationController(provider, fixedNow);

    expect(controller.start().status).toBe("started");
    expect(controller.start()).toEqual({ status: "busy" });
    first.resolve(storageResult("a"));
    await controller.task;
    const succeeded = controller.status;
    expect(succeeded).toMatchObject({ supported: true, observation: { state: "succeeded" } });

    expect(controller.start().status).toBe("started");
    expect(controller.status).toMatchObject({ supported: true, observation: { state: "running" } });
    expect(controller.status).not.toHaveProperty("observation.result");
    second.resolve(storageResult("b"));
    await controller.task;
    expect(controller.status).toEqual({
      supported: true,
      observation: {
        state: "succeeded",
        result: storageResult("b"),
        completedAt: "2026-10-21T12:00:00.000Z",
      },
    });
  });

  it("reports a bounded failure and never republishes a previous result", async () => {
    let call = 0;
    const provider: StorageObservationProvider = async () => {
      call += 1;
      if (call === 1) return storageResult();
      throw new Error("x".repeat(700));
    };
    const controller = createStorageObservationController(provider, fixedNow);
    controller.start();
    await controller.task;
    expect(controller.status).toMatchObject({ supported: true, observation: { state: "succeeded" } });

    controller.start();
    await controller.task;
    const status = controller.status;
    expect(status).toMatchObject({
      supported: true,
      observation: { state: "failed", completedAt: expect.any(String) },
    });
    if (status.supported && status.observation.state === "failed") {
      expect(status.observation.error).toHaveLength(500);
      expect(status.observation).not.toHaveProperty("result");
    }
    managedBackupStorageStatusSchema.parse(status);
  });

  it("fails closed when the provider returns a malformed summary", async () => {
    const provider: StorageObservationProvider = async () =>
      ({ ...storageResult(), snapshotKey: "not-a-hash" }) as unknown as ManagedBackupStorageResult;
    const controller = createStorageObservationController(provider, fixedNow);
    controller.start();
    await controller.task;
    const status = controller.status;
    expect(status).toMatchObject({ supported: true, observation: { state: "failed" } });
    if (status.supported && status.observation.state === "failed") {
      expect(status.observation.error).toMatch(/invalid summary/iu);
      expect(status.observation).not.toHaveProperty("result");
    }
    managedBackupStorageStatusSchema.parse(status);
  });

  it("keeps cancelRequested on the running state until the provider actually settles", async () => {
    const gate = deferred<ManagedBackupStorageResult>();
    let signal: AbortSignal | undefined;
    const provider: StorageObservationProvider = (abortSignal) => {
      signal = abortSignal;
      return gate.promise;
    };
    const controller = createStorageObservationController(provider, fixedNow);
    controller.start();
    expect(controller.cancel()).toEqual({ status: "requested" });
    expect(signal?.aborted).toBe(true);
    expect(controller.status).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: true },
    });
    await Promise.resolve();
    expect(controller.isRunning()).toBe(true);
    expect(controller.status).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: true },
    });

    // The provider ignores the abort and resolves late: the late result is not
    // published, and the terminal state is cancelled rather than succeeded.
    gate.resolve(storageResult());
    await controller.task;
    expect(controller.status).toEqual({
      supported: true,
      observation: { state: "cancelled", completedAt: "2026-10-21T12:00:00.000Z" },
    });
    expect(controller.cancel()).toEqual({ status: "idle" });
  });

  it("settles cancellation from a provider rejection without an unhandled rejection", async () => {
    const provider: StorageObservationProvider = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("owned child closed")), { once: true });
      });
    const controller = createStorageObservationController(provider, fixedNow);
    controller.start();
    expect(controller.cancel()).toEqual({ status: "requested" });
    await controller.task;
    expect(controller.status).toMatchObject({ supported: true, observation: { state: "cancelled" } });
    await controller.close();
  });

  it("aborts on close and waits for provider settlement before resolving", async () => {
    let release!: () => void;
    const childClosed = new Promise<void>((done) => {
      release = done;
    });
    let aborted = false;
    const provider: StorageObservationProvider = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            void childClosed.then(() => reject(new Error("owned child closed")));
          },
          { once: true },
        );
      });
    const controller = createStorageObservationController(provider, fixedNow);
    controller.start();

    let closed = false;
    const closing = controller.close().then(() => {
      closed = true;
    });
    expect(aborted).toBe(true);
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(controller.isRunning()).toBe(true);
    release();
    await closing;
    expect(closed).toBe(true);
    expect(controller.isRunning()).toBe(false);
    expect(controller.status).toMatchObject({ supported: true, observation: { state: "cancelled" } });
    await controller.close();
  });
});

describe("app storage measurement", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function authoredLayout(): Promise<{ root: string; layout: AppStorageLayout }> {
    const root = await mkdtemp(join(tmpdir(), "ia739-storage-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    const media = join(root, "media");
    // A user-picked folder the layout no longer receives; its unrelated file
    // must not appear in any kind.
    const chosenBackups = join(root, "chosen-backups");
    await mkdir(join(storeRoot, "components", "legacy"), { recursive: true });
    await mkdir(join(storeRoot, "rules-data-staging"), { recursive: true });
    await mkdir(join(media, "cards"), { recursive: true });
    await mkdir(join(chosenBackups, "set"), { recursive: true });
    await writeFile(join(storeRoot, "user.sqlite"), Buffer.alloc(11));
    await writeFile(join(storeRoot, "user.sqlite-wal"), Buffer.alloc(7));
    await writeFile(join(storeRoot, "components", "legacy", "catalog.sqlite"), Buffer.alloc(13));
    await writeFile(join(storeRoot, "rules-data-staging", "rules.json"), Buffer.alloc(17));
    await writeFile(join(storeRoot, "other.json"), Buffer.alloc(19));
    await writeFile(join(media, "cards", "a.jpg"), Buffer.alloc(23));
    await writeFile(join(chosenBackups, "set", "unrelated.bin"), Buffer.alloc(29));
    return {
      root,
      layout: {
        userStore: join(storeRoot, "user.sqlite"),
        catalogComponents: join(storeRoot, "components"),
        media,
        rulesStaging: join(storeRoot, "rules-data-staging"),
        storeRoot,
        driveRoot: parse(storeRoot).root,
      },
    };
  }

  async function tree(root: string): Promise<string[]> {
    const entries = await readdir(root, { withFileTypes: true });
    const lines: string[] = [];
    for (const entry of entries) {
      const path = join(root, entry.name);
      const info = await lstat(path);
      lines.push(`${path}:${info.size}:${info.mtimeMs}`);
      if (entry.isDirectory()) lines.push(...(await tree(path)));
    }
    return lines.sort();
  }

  it("sums each authored kind to the byte and reports the drive's free space", async () => {
    const { layout } = await authoredLayout();
    const diskUse = await measureAppStorage(layout);
    // backups is the provider's current-folder total, so a direct measurement
    // without a provider result reports it unknown rather than guessing a path.
    expect(diskUse.kinds).toEqual({ userStore: 18, catalog: 13, media: 23, rules: 17, backups: null, other: 19 });
    expect(diskUse.driveFreeBytes).toBeGreaterThan(0);
  });

  it("reports a missing or unreadable kind as unknown, never zero", async () => {
    const { root, layout } = await authoredLayout();
    const missing = await measureAppStorage({ ...layout, catalogComponents: join(root, "absent") });
    expect(missing.kinds.catalog).toBeNull();
    const fileShaped = await measureAppStorage({ ...layout, media: layout.userStore });
    expect(fileShaped.kinds.media).toBeNull();
    const missingStore = await measureAppStorage({ ...layout, storeRoot: join(root, "absent") });
    expect(missingStore.kinds.other).toBeNull();
    const missingDrive = await measureAppStorage({ ...layout, driveRoot: join(root, "absent") });
    expect(missingDrive.driveFreeBytes).toBeNull();
  });

  it("writes nothing while measuring", async () => {
    const { root, layout } = await authoredLayout();
    const before = await tree(root);
    await measureAppStorage(layout);
    expect(await tree(root)).toEqual(before);
  });

  it("derives the backup total from the provider's current-folder categories, not the folder's files", async () => {
    const { layout } = await authoredLayout();
    const controller = createStorageObservationController(async () => storageResult(), fixedNow, layout);
    expect(controller.start().status).toBe("started");
    await controller.task;
    expect(controller.status).toMatchObject({
      supported: true,
      observation: {
        state: "succeeded",
        result: {
          // Four categories of 4 bytes each; the 29-byte unrelated file in the
          // user-picked backup folder is never counted.
          diskUse: { kinds: { userStore: 18, catalog: 13, media: 23, rules: 17, backups: 16, other: 19 } },
        },
      },
    });
    managedBackupStorageStatusSchema.parse(controller.status);
  });

  it("skips a selected backup folder nested inside the store root", async () => {
    const { layout } = await authoredLayout();
    const backups = join(layout.storeRoot, "backups");
    await mkdir(join(backups, "set"), { recursive: true });
    await writeFile(join(backups, "set", "recovery.bin"), Buffer.alloc(31));
    const controller = createStorageObservationController(async () => storageResult(), fixedNow, {
      ...layout,
      currentBackupDirectory: () => backups,
    });
    expect(controller.start().status).toBe("started");
    await controller.task;
    expect(controller.status).toMatchObject({
      supported: true,
      observation: {
        state: "succeeded",
        result: {
          // The nested set's 31 bytes belong to "backups", not "other".
          diskUse: { kinds: { userStore: 18, catalog: 13, media: 23, rules: 17, backups: 16, other: 19 } },
        },
      },
    });
  });

  it("skips only the newly selected nested backup folder after a change", async () => {
    const { layout } = await authoredLayout();
    const first = join(layout.storeRoot, "backups", "first");
    const second = join(layout.storeRoot, "backups", "second");
    await mkdir(join(first, "set"), { recursive: true });
    await writeFile(join(first, "set", "old.bin"), Buffer.alloc(31));
    let currentBackupDirectory = first;
    let call = 0;
    const provider: StorageObservationProvider = async () =>
      call++ === 0
        ? storageResult("a", "2026-10-21T12:00:00.000Z", 4)
        : storageResult("b", "2026-10-21T12:01:00.000Z", 8);
    const controller = createStorageObservationController(provider, fixedNow, {
      ...layout,
      currentBackupDirectory: () => currentBackupDirectory,
    });

    controller.start();
    await controller.task;
    expect(controller.status).toMatchObject({
      observation: { result: { diskUse: { kinds: { backups: 16, other: 19 } } } },
    });

    await mkdir(join(second, "set"), { recursive: true });
    await writeFile(join(second, "set", "new.bin"), Buffer.alloc(37));
    currentBackupDirectory = second;
    controller.start();
    await controller.task;
    expect(controller.status).toMatchObject({
      observation: {
        result: {
          // 32 bytes of managed sets in the newly selected folder; the 31-byte
          // file left in the old folder is ordinary "other" now.
          diskUse: { kinds: { backups: 32, other: 50 } },
        },
      },
    });
  });

  it("leaves other unchanged when the selected backup folder is unknown", async () => {
    const { layout } = await authoredLayout();
    const diskUse = await measureAppStorage({ ...layout, currentBackupDirectory: () => null });
    expect(diskUse.kinds.other).toBe(19);
  });
});

describe("storage observation routes on an isolated Fastify instance", () => {
  function buildRouteApp(controller: ReturnType<typeof createStorageObservationController>, other = () => false) {
    const app = Fastify({ logger: false });
    registerStorageObservationRoutes(app, { controller, otherMaintenanceRunning: other });
    apps.push(app);
    return app;
  }

  it("serves a cheap status and refuses unsupported, malformed and busy starts", async () => {
    const provider = vi.fn<StorageObservationProvider>(async () => storageResult());
    const controller = createStorageObservationController(provider, fixedNow);
    const app = buildRouteApp(controller);
    expect((await app.inject({ url: "/api/system/storage/status" })).json()).toEqual({
      supported: true,
      observation: { state: "idle" },
    });
    expect(provider).not.toHaveBeenCalled();
    expect(
      (await app.inject({ method: "POST", url: "/api/system/storage/observe", payload: { path: "C:\\secret" } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: "/api/system/storage/observe", payload: { extra: true } })).statusCode,
    ).toBe(400);

    const unsupported = buildRouteApp(createStorageObservationController(undefined, fixedNow));
    const unsupportedStart = await unsupported.inject({
      method: "POST",
      url: "/api/system/storage/observe",
      payload: {},
    });
    expect(unsupportedStart.statusCode).toBe(501);
    expect(unsupportedStart.json().error).toBe(STORAGE_OBSERVATION_UNCONFIGURED_REASON);
    expect(
      (await unsupported.inject({ method: "POST", url: "/api/system/storage/observe/cancel", payload: {} })).statusCode,
    ).toBe(501);

    let release!: (value: ManagedBackupStorageResult) => void;
    const gate = new Promise<ManagedBackupStorageResult>((done) => {
      release = done;
    });
    const busyProvider: StorageObservationProvider = () => gate;
    const busyController = createStorageObservationController(busyProvider, fixedNow);
    const busy = buildRouteApp(busyController);
    expect((await busy.inject({ method: "POST", url: "/api/system/storage/observe", payload: {} })).statusCode).toBe(
      202,
    );
    expect((await busy.inject({ method: "POST", url: "/api/system/storage/observe", payload: {} })).statusCode).toBe(
      409,
    );
    release(storageResult());
    await busyController.task;

    let blocked = true;
    const blockedApp = buildRouteApp(createStorageObservationController(provider, fixedNow), () => blocked);
    expect(
      (await blockedApp.inject({ method: "POST", url: "/api/system/storage/observe", payload: {} })).statusCode,
    ).toBe(409);
    blocked = false;
    expect(
      (await blockedApp.inject({ method: "POST", url: "/api/system/storage/observe", payload: {} })).statusCode,
    ).toBe(202);
    await blockedApp.close();
  });

  it("keeps the running state after cancel and reports the eventual cancellation", async () => {
    const gate = deferred<ManagedBackupStorageResult>();
    const provider: StorageObservationProvider = () => gate.promise;
    const controller = createStorageObservationController(provider, fixedNow);
    const app = buildRouteApp(controller);
    const started = await app.inject({ method: "POST", url: "/api/system/storage/observe", payload: {} });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: false },
    });
    const cancelled = await app.inject({ method: "POST", url: "/api/system/storage/observe/cancel", payload: {} });
    expect(cancelled.statusCode).toBe(202);
    expect(cancelled.json()).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: true },
    });
    expect((await app.inject({ url: "/api/system/storage/status" })).json()).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: true },
    });
    gate.resolve(storageResult());
    await controller.task;
    expect((await app.inject({ url: "/api/system/storage/status" })).json()).toMatchObject({
      supported: true,
      observation: { state: "cancelled" },
    });
    expect(
      (await app.inject({ method: "POST", url: "/api/system/storage/observe/cancel", payload: {} })).statusCode,
    ).toBe(409);
  });
});

async function buildStorageApp(provider?: StorageObservationProvider) {
  const app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: false,
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
    ...(provider ? { storageObservationProvider: provider } : {}),
  });
  apps.push(app);
  const health = await app.inject({ url: "/api/health", headers: { host: HOST } });
  return {
    app,
    headers: {
      host: HOST,
      origin: ORIGIN,
      "content-type": "application/json",
      "x-mtg-tool-write-token": health.json().writeToken as string,
    },
  };
}

describe("storage observation routes wired into buildApp", () => {
  it("keeps the status read cheap, no-store and behind the central read guards", async () => {
    const provider = vi.fn<StorageObservationProvider>(async () => storageResult());
    const { app } = await buildStorageApp(provider);
    const status = await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } });
    expect(status.statusCode).toBe(200);
    expect(status.headers["cache-control"]).toBe("no-store");
    expect(status.json()).toEqual({ supported: true, observation: { state: "idle" } });
    expect(provider).not.toHaveBeenCalled();

    expect((await app.inject({ url: "/api/system/storage/status", headers: { host: "example.com" } })).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          url: "/api/system/storage/status",
          headers: { host: HOST, origin: "https://example.com" },
        })
      ).statusCode,
    ).toBe(403);
    expect((await app.inject({ url: "/api/system/storage/status?x=1&x=2", headers: { host: HOST } })).statusCode).toBe(
      400,
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it("applies origin, token, JSON, query and empty-body guards before starting", async () => {
    const provider = vi.fn<StorageObservationProvider>(async () => storageResult());
    const { app, headers } = await buildStorageApp(provider);
    const endpoint = "/api/system/storage/observe";
    const start = (payload: unknown = {}, overrides: Record<string, string> = {}) =>
      app.inject({ method: "POST", url: endpoint, headers: { ...headers, ...overrides }, payload });

    expect((await app.inject({ method: "POST", url: endpoint, payload: {} })).statusCode).toBe(403);
    expect((await start({}, { host: "example.com" })).statusCode).toBe(403);
    expect((await start({}, { origin: "https://example.com" })).statusCode).toBe(403);
    expect((await start({}, { "x-mtg-tool-write-token": "not-the-token" })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: endpoint,
          headers: { host: HOST, origin: ORIGIN, "x-mtg-tool-write-token": headers["x-mtg-tool-write-token"] },
          payload: "{}",
        })
      ).statusCode,
    ).toBe(415);
    expect((await start("{}", { "content-type": "text/plain" })).statusCode).toBe(415);
    const { origin: _origin, ...withoutOrigin } = headers;
    expect(
      (
        await app.inject({
          method: "POST",
          url: endpoint,
          headers: withoutOrigin,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect((await start({ path: "C:\\private" })).statusCode).toBe(400);
    expect((await start({ directory: "D:\\backups" })).statusCode).toBe(400);
    expect((await start("null")).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${endpoint}?path=C%3A%5Cprivate`,
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    expect(provider).not.toHaveBeenCalled();
  });

  it("starts one job, rejects a duplicate, and honors cancellation only after settlement", async () => {
    const gate = deferred<ManagedBackupStorageResult>();
    let signal: AbortSignal | undefined;
    const provider: StorageObservationProvider = (abortSignal) => {
      signal = abortSignal;
      return gate.promise;
    };
    const { app, headers } = await buildStorageApp(provider);
    const start = await app.inject({ method: "POST", url: "/api/system/storage/observe", headers, payload: {} });
    expect(start.statusCode).toBe(202);
    expect(start.headers["cache-control"]).toBe("no-store");
    expect(start.json()).toMatchObject({
      supported: true,
      observation: { state: "running", cancelRequested: false },
    });
    const jobId = start.json().observation.jobId as string;
    expect(jobId).toMatch(UUID_PATTERN);

    expect(
      (await app.inject({ method: "POST", url: "/api/system/storage/observe", headers, payload: {} })).statusCode,
    ).toBe(409);
    const cancel = await app.inject({
      method: "POST",
      url: "/api/system/storage/observe/cancel",
      headers,
      payload: {},
    });
    expect(cancel.statusCode).toBe(202);
    expect(cancel.headers["cache-control"]).toBe("no-store");
    expect(signal?.aborted).toBe(true);
    expect(cancel.json()).toMatchObject({
      supported: true,
      observation: { state: "running", jobId, cancelRequested: true },
    });
    expect((await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } })).json()).toMatchObject({
      supported: true,
      observation: { state: "running", jobId, cancelRequested: true },
    });

    gate.resolve(storageResult());
    await vi.waitFor(async () => {
      expect((await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } })).json()).toMatchObject({
        supported: true,
        observation: { state: "cancelled" },
      });
    });
  });

  it("reports an honest unsupported capability and refuses starts without a provider", async () => {
    const { app, headers } = await buildStorageApp();
    const status = await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({
      supported: false,
      reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON,
      observation: { state: "idle" },
    });
    const start = await app.inject({ method: "POST", url: "/api/system/storage/observe", headers, payload: {} });
    expect(start.statusCode).toBe(501);
    expect(start.json().error).toBe(STORAGE_OBSERVATION_UNCONFIGURED_REASON);
  });

  it("drains an active job when the application closes", async () => {
    let release!: () => void;
    const childClosed = new Promise<void>((done) => {
      release = done;
    });
    let aborted = false;
    const provider: StorageObservationProvider = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            void childClosed.then(() => reject(new Error("owned child closed")));
          },
          { once: true },
        );
      });
    const { app, headers } = await buildStorageApp(provider);
    expect(
      (await app.inject({ method: "POST", url: "/api/system/storage/observe", headers, payload: {} })).statusCode,
    ).toBe(202);
    let closed = false;
    const closing = app.close().then(() => {
      closed = true;
    });
    await vi.waitFor(() => {
      expect(aborted).toBe(true);
    });
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
  });
});

// The shared DTO remains the only accepted successful result; the API never
// widens it with a path, cleanup authority or fresh-verification claim.
it("projects a revalidated shared result through the strict status schema", () => {
  const result = managedBackupStorageResultSchema.parse(storageResult());
  expect(
    managedBackupStorageStatusSchema.parse({
      supported: true,
      observation: { state: "succeeded", result, completedAt: "2026-10-21T12:01:00.000Z" },
    }),
  ).toMatchObject({ supported: true, observation: { state: "succeeded", result } });
});

it("storage jobs stay reachable without native reader admission and serialize maintenance in both directions", async () => {
  const gate = deferred<ManagedBackupStorageResult>();
  const refreshGate = deferred<{ snapshotId: string; reusedActiveSnapshot: boolean }>();
  const acquire = vi.fn(async () => {
    throw new Error("Native reader admission must not run for storage jobs");
  });
  let availability: "blocked" | "healthy" = "blocked";
  const maintenance = {
    status: async () => ({ active: null, availability }),
    refresh: () => refreshGate.promise,
    refreshRulesData: async () => ({ snapshotId: JOB_ID, reusedActiveSnapshot: true }),
    reviewBackupDestination: async () => {
      throw new Error("Review must remain blocked");
    },
    backup: async () => {
      throw new Error("Backup must remain blocked");
    },
  };
  const app = await buildApp({
    serveWeb: false,
    catalogReadStore: { acquire },
    catalogMaintenanceStore: maintenance,
    backupDirectory: "C:\\authored-storage-unused",
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
    storageObservationProvider: () => gate.promise,
  });
  apps.push(app);
  const health = await app.inject({ url: "/api/health", headers: { host: HOST } });
  const headers = {
    host: HOST,
    origin: ORIGIN,
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.json().writeToken as string,
  };
  const post = (url: string) => app.inject({ method: "POST", url, headers, payload: {} });
  expect((await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } })).statusCode).toBe(200);
  expect((await post("/api/system/storage/observe")).statusCode).toBe(202);
  expect((await post("/api/catalog/refresh")).statusCode).toBe(409);
  expect((await post("/api/rules-data/refresh")).statusCode).toBe(409);
  expect((await post("/api/system/backup")).statusCode).toBe(409);
  expect((await post("/api/system/backup/destination/review")).statusCode).toBe(409);
  expect((await post("/api/system/storage/observe/cancel")).statusCode).toBe(202);
  expect((await post("/api/system/backup")).statusCode).toBe(409);
  gate.resolve(storageResult());
  await vi.waitFor(async () =>
    expect((await app.inject({ url: "/api/system/storage/status", headers: { host: HOST } })).json()).toMatchObject({
      observation: { state: "cancelled" },
    }),
  );
  availability = "healthy";
  expect((await post("/api/catalog/refresh")).statusCode).toBe(202);
  try {
    expect((await post("/api/system/storage/observe")).statusCode).toBe(409);
  } finally {
    refreshGate.resolve({ snapshotId: JOB_ID, reusedActiveSnapshot: true });
  }
  expect(acquire).not.toHaveBeenCalled();
});
