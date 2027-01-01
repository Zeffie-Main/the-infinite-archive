// IA70 package A route proof: explicit enrollment guards, persisted-folder
// binding, managed-replacement response mapping, and unchanged one-time behavior
// when the folder is not enrolled. Everything here is an authored fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { CatalogMaintenanceStore, ManagedBackupRunContext } from "@mtg-tool/data";
import type { ManagedBackupEnrollmentStatus, ManagedBackupLocation } from "@mtg-tool/shared";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { buildApp } from "./app.js";
import type { ManagedBackupEnrollmentService } from "./routes/maintenance.js";
import type { StorageObservationProvider } from "./storage-observation.js";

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
let headers: Record<string, string>;
let backupCalls: Array<{
  destination: string;
  review: unknown;
  options: { signal?: AbortSignal; managedContext?: ManagedBackupRunContext; onVerifying?: () => void } | undefined;
}>;
let backupResult: Awaited<ReturnType<CatalogMaintenanceStore["backup"]>>;
let backupFailure: Error | undefined;
let backupGate: Promise<void> | undefined;
let backupStarted: (() => void) | undefined;
let reviewGate: Promise<void> | undefined;
let reviewStarted: (() => void) | undefined;
let enrollmentStatus: ManagedBackupEnrollmentStatus;
let managedContext: ManagedBackupRunContext | undefined;
let contextError: Error | undefined;
let contextCalls: string[];
let enrollCalls: number;
let unenrollCalls: number;
let candidateLocation: ManagedBackupLocation;
let candidateLocationCalls: string[];
let autoBackupEnabled: boolean;
let autoBackupFailure: Error | undefined;
let observationAbort: (() => void) | undefined;
let contextGate: Promise<void> | undefined;
let contextEntered: (() => void) | undefined;

function emptyContext(): ManagedBackupRunContext {
  return {
    enrollment: "managed-selection",
    selection: {
      format: "mtg-tool-application-selection-v1",
      path: join(root, "application-selection.json"),
      sha256: "a".repeat(64),
    },
    stateDirectory: join(root, ".application-selection.json.managed-backups"),
    destinationDirectory: join(root, "configured"),
    quarantineRoot: join(root, "Project Trash", "SAFE TO DELETE"),
    protectedFiles: [{ path: join(root, "checkpoint.json"), sha256: "b".repeat(64), role: "source" }],
  };
}

beforeEach(async () => {
  await mkdir(fixtureParent, { recursive: true });
  artifact = await beginArtifact({
    root: projectRoot,
    path: join(fixtureParent, `backup-managed-${randomUUID()}`),
    kind: "verification",
    group: "IA70-backup-managed-route",
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "apps/api/src/backup-managed.test.ts",
      purpose: "Authored enrollment route guards and managed replacement response fixture",
      byteBudget: 8 * 1024 * 1024,
      releaseWhen: "producer-closed",
    },
  });
  root = artifact.path;
  await mkdir(join(root, "configured"));
  backupCalls = [];
  backupResult = {
    backupPath: join(root, "configured", "legacy.bundle"),
    databaseSha256: "c".repeat(64),
    bundleFormat: "mtg-tool-catalog-composition-backup-v1",
    bundleId: "d".repeat(64),
  };
  backupFailure = undefined;
  backupGate = undefined;
  backupStarted = undefined;
  reviewGate = undefined;
  reviewStarted = undefined;
  enrollmentStatus = {
    supported: true,
    enrolled: false,
    destinationDirectory: join(root, "configured"),
    quarantineRoot: join(root, "Project Trash", "SAFE TO DELETE"),
  };
  managedContext = undefined;
  contextError = undefined;
  contextCalls = [];
  enrollCalls = 0;
  unenrollCalls = 0;
  candidateLocation = "unknown";
  candidateLocationCalls = [];
  autoBackupEnabled = false;
  autoBackupFailure = undefined;
  observationAbort = undefined;
  contextGate = undefined;
  contextEntered = undefined;

  const store: CatalogMaintenanceStore = {
    status: async () => ({ availability: "healthy", active: null }),
    refresh: async () => {
      throw new Error("Not part of this test");
    },
    reviewBackupDestination: async (directory) => {
      reviewStarted?.();
      if (reviewGate) await reviewGate;
      return Object.freeze({
        directory,
        capacity: { ...capacity },
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    },
    backup: async (destination, review, options) => {
      backupCalls.push({ destination, review, options });
      backupStarted?.();
      if (backupGate) await backupGate;
      if (backupFailure) throw backupFailure;
      return backupResult;
    },
  };
  const enrollment: ManagedBackupEnrollmentService = {
    status: async () => enrollmentStatus,
    enroll: async () => {
      enrollCalls += 1;
      return enrollmentStatus;
    },
    unenroll: async () => {
      unenrollCalls += 1;
      return enrollmentStatus;
    },
    contextFor: async (destination) => {
      contextCalls.push(destination);
      contextEntered?.();
      if (contextGate) await contextGate;
      if (contextError) throw contextError;
      return managedContext;
    },
    backupLocation: async (destination) => {
      candidateLocationCalls.push(destination);
      return candidateLocation;
    },
    autoBackupStatus: async () => ({ supported: true, enabled: autoBackupEnabled }),
    setAutoBackup: async (enabled) => {
      if (autoBackupFailure) throw autoBackupFailure;
      autoBackupEnabled = enabled;
      return { supported: true, enabled };
    },
  };
  const observationProvider: StorageObservationProvider = (signal) =>
    new Promise((_resolve, reject) => {
      observationAbort = () => reject(signal.reason ?? new Error("observation cancelled"));
      signal.addEventListener("abort", observationAbort, { once: true });
    });
  const setBackupDirectory = Object.assign(async (_directory: string) => undefined, {
    getManagedBackupContext: async () => {
      const { quarantineRoot: _quarantineRoot, ...descriptor } = emptyContext();
      return descriptor;
    },
  });
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: store,
    backupDirectory: join(root, "configured"),
    setBackupDirectory,
    managedBackupEnrollment: enrollment,
    storageObservationProvider: observationProvider,
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
  });
  const health = await app.inject({ url: "/api/health", headers: { host: "127.0.0.1:4310" } });
  headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4310",
    "x-mtg-tool-write-token": health.json().writeToken,
  };
});
afterEach(async (context) => {
  observationAbort?.();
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
    const target = resolve(fixtureRoot);
    assert(target.startsWith(resolve(fixtureParent) + sep) && basename(target).startsWith("backup-managed-"));
    await assertFixtureQuarantined(id, target);
  }
}, 180_000);

const enroll = (payload: unknown = { confirm: true }, requestHeaders: Record<string, string> = headers) =>
  app.inject({ method: "POST", url: "/api/system/backup/managed/enroll", headers: requestHeaders, payload });
const unenroll = (payload: unknown = { confirm: true }) =>
  app.inject({ method: "POST", url: "/api/system/backup/managed/unenroll", headers, payload });
const startBackup = (payload: unknown = {}) =>
  app.inject({ method: "POST", url: "/api/system/backup", headers, payload });
async function terminalStatus() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await app.inject({ url: "/api/system/backup/status" });
    if (response.json().backup.state !== "running") return response.json();
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("Authored backup did not settle");
}

it("guards enrollment with the loopback chain and requires explicit confirmation", async () => {
  const status = await app.inject({ url: "/api/system/backup/managed/status" });
  expect(status.statusCode).toBe(200);
  expect(status.headers["cache-control"]).toBe("no-store");
  expect(status.json()).toMatchObject({ supported: true, enrolled: false, automaticRetirement: true });

  expect(
    (await app.inject({ method: "POST", url: "/api/system/backup/managed/enroll", payload: { confirm: true } }))
      .statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/managed/enroll",
        headers: { ...headers, origin: "https://example.invalid" },
        payload: { confirm: true },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/managed/enroll",
        headers: { ...headers, "content-type": "text/plain" },
        payload: "{}",
      })
    ).statusCode,
  ).toBe(415);
  expect((await enroll({})).statusCode).toBe(400);
  expect((await enroll({ confirm: false })).statusCode).toBe(400);
  expect((await enroll({ confirm: true, destinationDirectory: join(root, "elsewhere") })).statusCode).toBe(400);
  expect((await enroll({ confirm: "true" })).statusCode).toBe(400);
  expect(enrollCalls).toBe(0);

  const accepted = await enroll();
  expect(accepted.statusCode).toBe(200);
  expect(accepted.headers["cache-control"]).toBe("no-store");
  expect(enrollCalls).toBe(1);
  // The route takes no path: the trusted service binds the persisted folder.
  // The status read that preceded this call resolved the configured folder.
  expect(contextCalls).toEqual([join(root, "configured")]);

  expect((await unenroll({})).statusCode).toBe(400);
  expect((await unenroll()).statusCode).toBe(200);
  expect(unenrollCalls).toBe(1);
});

// Protects #520: the folder chooser can ask for a candidate's volume relation
// before enrollment; the read is loopback-guarded, no-store and writes nothing.
it("reports a candidate folder's volume read-only and keeps the loopback guard", async () => {
  const candidate = join(root, "candidate");
  const location = (directory?: string, requestHeaders: Record<string, string> = {}) =>
    app.inject({
      url: `/api/system/backup/destination/location${directory === undefined ? "" : `?directory=${encodeURIComponent(directory)}`}`,
      headers: requestHeaders,
    });

  candidateLocation = "same-volume";
  const same = await location(candidate);
  expect(same.statusCode).toBe(200);
  expect(same.headers["cache-control"]).toBe("no-store");
  expect(same.json()).toEqual({ backupLocation: "same-volume" });
  expect(candidateLocationCalls).toEqual([candidate]);

  candidateLocation = "different-volume";
  expect((await location(candidate)).json()).toEqual({ backupLocation: "different-volume" });

  candidateLocation = "unknown";
  expect((await location(candidate)).json()).toEqual({ backupLocation: "unknown" });

  // Missing, empty and extra query parameters are refused, not guessed.
  expect((await location()).statusCode).toBe(400);
  expect((await location("")).statusCode).toBe(400);
  expect((await app.inject({ url: "/api/system/backup/destination/location?directory=x&extra=y" })).statusCode).toBe(
    400,
  );
  // The loopback host guard still applies to this read.
  expect((await location(candidate, { host: "example.invalid" })).statusCode).toBe(403);
  expect(candidateLocationCalls).toHaveLength(3);
  // A read never enrolls.
  expect(enrollCalls).toBe(0);
});

it("reports automatic retirement only when the configured folder's context resolves", async () => {
  expect((await app.inject({ url: "/api/system/backup/managed/status" })).json()).toMatchObject({
    automaticRetirement: true,
  });
  // No resolved Trash root means the UI must keep the ordinary controls.
  enrollmentStatus = { supported: true, enrolled: false, destinationDirectory: join(root, "configured") };
  expect((await app.inject({ url: "/api/system/backup/managed/status" })).json()).toMatchObject({
    automaticRetirement: false,
  });
});

it("surfaces a refused context to status and the manual start", async () => {
  enrollmentStatus = {
    supported: true,
    enrolled: true,
    destinationDirectory: join(root, "configured"),
    quarantineRoot: join(root, "Project Trash", "SAFE TO DELETE"),
    enrolledAt: "2026-10-22T12:00:00.000Z",
  };
  contextError = new Error(
    "The saved replacement setting predates folder identity checks. Stop managing the old folder first.",
  );
  const status = await app.inject({ url: "/api/system/backup/managed/status" });
  expect(status.json()).toMatchObject({
    supported: true,
    enrolled: true,
    automaticRetirement: false,
    reason: contextError.message,
  });
  const refused = await startBackup();
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toBe(contextError.message);
  expect(backupCalls).toHaveLength(0);
});

it("exposes automatic backup off by default and changes it only through the guarded write", async () => {
  const initial = await app.inject({ url: "/api/system/backup/auto/status" });
  expect(initial.statusCode).toBe(200);
  expect(initial.json()).toMatchObject({ supported: true, enabled: false, state: "idle" });

  expect(
    (await app.inject({ method: "POST", url: "/api/system/backup/auto", payload: { enabled: true } })).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/auto",
        headers,
        payload: { enabled: "true" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/auto",
        headers,
        payload: { enabled: true, extra: true },
      })
    ).statusCode,
  ).toBe(400);
  expect(autoBackupEnabled).toBe(false);

  const enabled = await app.inject({
    method: "POST",
    url: "/api/system/backup/auto",
    headers,
    payload: { enabled: true },
  });
  expect(enabled.statusCode).toBe(200);
  expect(enabled.json()).toEqual({ supported: true, enabled: true });
  expect((await app.inject({ url: "/api/system/backup/auto/status" })).json()).toMatchObject({ enabled: true });
});

it("answers a full disk while saving automatic backup with the shared 507 body", async () => {
  autoBackupFailure = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const response = await app.inject({
    method: "POST",
    url: "/api/system/backup/auto",
    headers,
    payload: { enabled: true },
  });
  expect(response.statusCode).toBe(507);
  expect(response.json()).toEqual({ error: "Your disk is full; nothing was changed", code: "disk-full" });
  expect(autoBackupEnabled).toBe(false);

  // Other persistence failures keep their existing 409 mapping.
  autoBackupFailure = new Error("The saved backup replacement setting is unreadable; enroll the folder again.");
  const refused = await app.inject({
    method: "POST",
    url: "/api/system/backup/auto",
    headers,
    payload: { enabled: true },
  });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toBe(autoBackupFailure.message);
});

it("guards the automatic-backup routes with the same loopback chain and no-store status", async () => {
  const status = await app.inject({ url: "/api/system/backup/auto/status" });
  expect(status.headers["cache-control"]).toBe("no-store");
  expect(
    (await app.inject({ url: "/api/system/backup/auto/status", headers: { host: "example.invalid" } })).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/auto",
        headers: { host: "example.invalid", origin: "http://127.0.0.1:4310" },
        payload: { enabled: true },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/auto",
        headers: { ...headers, origin: "https://example.invalid" },
        payload: { enabled: true },
      })
    ).statusCode,
  ).toBe(403);
  const staleToken = await app.inject({
    method: "POST",
    url: "/api/system/backup/auto",
    headers: { ...headers, "x-mtg-tool-write-token": "stale" },
    payload: { enabled: true },
  });
  expect(staleToken.statusCode).toBe(403);
  expect(staleToken.json().error).toMatch(/write token/u);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup/auto",
        headers: { ...headers, "content-type": "text/plain" },
        payload: "{}",
      })
    ).statusCode,
  ).toBe(415);
  const accepted = await app.inject({
    method: "POST",
    url: "/api/system/backup/auto",
    headers,
    payload: { enabled: true },
  });
  expect(accepted.statusCode).toBe(200);
  expect(accepted.headers["cache-control"]).toBe("no-store");
});

it("refuses enrollment while a backup, folder review or storage observation runs", async () => {
  let releaseBackup!: () => void;
  backupGate = new Promise<void>((done) => {
    releaseBackup = done;
  });
  const backupBegan = new Promise<void>((done) => {
    backupStarted = done;
  });
  expect((await startBackup()).statusCode).toBe(202);
  await backupBegan;
  expect((await enroll()).statusCode).toBe(409);
  releaseBackup();
  expect((await terminalStatus()).backup.state).toBe("succeeded");

  let releaseReview!: () => void;
  reviewGate = new Promise<void>((done) => {
    releaseReview = done;
  });
  const reviewBegan = new Promise<void>((done) => {
    reviewStarted = done;
  });
  const review = app.inject({
    method: "POST",
    url: "/api/system/backup/destination/review",
    headers,
    payload: { directory: join(root, "configured") },
  });
  await reviewBegan;
  expect((await enroll()).statusCode).toBe(409);
  releaseReview();
  expect((await review).statusCode).toBe(200);
  reviewGate = undefined;
  reviewStarted = undefined;

  const observe = await app.inject({
    method: "POST",
    url: "/api/system/storage/observe",
    headers,
    payload: {},
  });
  expect(observe.statusCode).toBe(202);
  expect((await enroll()).statusCode).toBe(409);
  observationAbort?.();
  for (let attempt = 0; attempt < 20; attempt++) {
    const status = await app.inject({ url: "/api/system/storage/status" });
    if (status.json().observation.state !== "running") break;
    await new Promise((done) => setTimeout(done, 5));
  }
  expect(enrollCalls).toBe(0);
});

it("treats a backup start as running while its enrolled context is still being resolved", async () => {
  let releaseContext!: () => void;
  contextGate = new Promise<void>((done) => {
    releaseContext = done;
  });
  const entered = new Promise<void>((done) => {
    contextEntered = done;
  });
  managedContext = emptyContext();
  const first = startBackup();
  await entered;
  // The slot is claimed before the first await, so these cannot interleave.
  expect((await enroll()).statusCode).toBe(409);
  expect((await unenroll()).statusCode).toBe(409);
  expect((await startBackup()).statusCode).toBe(409);
  expect(enrollCalls).toBe(0);
  expect(unenrollCalls).toBe(0);
  releaseContext();
  expect((await first).statusCode).toBe(202);
  expect((await terminalStatus()).backup.state).toBe("succeeded");
  expect(backupCalls).toHaveLength(1);
});

it("reports copying then verifying for one managed run and drops the phase once terminal", async () => {
  managedContext = emptyContext();
  let releaseBackup!: () => void;
  backupGate = new Promise<void>((done) => {
    releaseBackup = done;
  });
  const started = new Promise<void>((done) => {
    backupStarted = done;
  });
  expect((await startBackup()).statusCode).toBe(202);
  await started;
  const copying = await app.inject({ url: "/api/system/backup/status" });
  expect(copying.json().backup).toMatchObject({ state: "running", managed: true, phase: "copying" });

  const onVerifying = backupCalls[0]?.options?.onVerifying;
  expect(onVerifying).toBeTypeOf("function");
  onVerifying!();
  const verifying = await app.inject({ url: "/api/system/backup/status" });
  expect(verifying.json().backup).toMatchObject({ state: "running", phase: "verifying" });

  // The brief second copy stays unmeasured: the observation refuses while the
  // backup owns the writer, so no pending-retirement or interrupted-candidate
  // storage warning can be published for it.
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/storage/observe",
        headers,
        payload: {},
      })
    ).statusCode,
  ).toBe(409);
  expect((await app.inject({ url: "/api/system/storage/status" })).json().observation.state).toBe("idle");

  releaseBackup();
  const succeeded = await terminalStatus();
  expect(succeeded.backup.state).toBe("succeeded");
  expect(succeeded.backup).not.toHaveProperty("phase");

  // A late callback from a finished run must never re-label the terminal state.
  onVerifying!();
  expect((await app.inject({ url: "/api/system/backup/status" })).json().backup).not.toHaveProperty("phase");

  managedContext = emptyContext();
  backupFailure = new Error("authored copy failure");
  expect((await startBackup()).statusCode).toBe(202);
  const failed = await terminalStatus();
  expect(failed.backup.state).toBe("failed");
  expect(failed.backup).not.toHaveProperty("phase");
});

it("runs the enrolled persisted folder through managed replacement and keeps unenrolled folders one-time", async () => {
  managedContext = emptyContext();
  const quarantinePath = join(root, "Project Trash", "SAFE TO DELETE", "managed-retired-predecessor-1");
  const receiptPath = join(root, "state", "custody", "retirement-predecessor-1.json");
  const managedBundle = join(root, "configured", "managed-backup-1", "bundle");
  backupResult = {
    backupPath: managedBundle,
    databaseSha256: "e".repeat(64),
    bundleFormat: "mtg-tool-catalog-composition-backup-v1",
    bundleId: "f".repeat(64),
    managedReplacement: {
      status: "retired",
      safeToDelete: true,
      quarantinePath,
      receiptPath,
    },
  };
  expect((await startBackup()).statusCode).toBe(202);
  const replaced = await terminalStatus();
  expect(replaced.backup.state).toBe("succeeded");
  expect(replaced.backup.managed).toBe(true);
  expect(replaced.backup.destinationDirectory).toBe(join(root, "configured"));
  expect(replaced.backup.databaseSha256).toBe("e".repeat(64));
  expect(replaced.backup.bundleFormat).toBe("mtg-tool-catalog-composition-backup-v1");
  expect(replaced.backup.managedReplacement).toEqual({
    status: "retired",
    safeToDelete: true,
    quarantinePath,
    receiptPath,
  });
  expect(contextCalls).toEqual([join(root, "configured")]);
  expect(backupCalls).toHaveLength(1);
  expect(backupCalls[0]?.options?.managedContext).toEqual(managedContext);
  expect(backupCalls[0]?.review).toBeUndefined();

  // #71 Phase 1: the configured folder is retired automatically even when the
  // user never enrolled it. No prompt or second retention path is involved.
  managedContext = undefined;
  backupResult = {
    backupPath: managedBundle,
    databaseSha256: "e".repeat(64),
    bundleFormat: "mtg-tool-catalog-composition-backup-v1",
    bundleId: "f".repeat(64),
    managedReplacement: {
      status: "retired",
      safeToDelete: true,
      quarantinePath,
      receiptPath,
    },
  };
  expect((await startBackup()).statusCode).toBe(202);
  const automatic = await terminalStatus();
  expect(automatic.backup.state).toBe("succeeded");
  expect(automatic.backup.managed).toBe(true);
  expect(automatic.backup.managedReplacement).toEqual({
    status: "retired",
    safeToDelete: true,
    quarantinePath,
    receiptPath,
  });
  expect(contextCalls).toEqual([join(root, "configured"), join(root, "configured")]);
  expect(backupCalls).toHaveLength(2);
  expect(backupCalls[1]?.options?.managedContext).toEqual(emptyContext());
  expect(backupCalls[1]?.review).toBeUndefined();

  // A one-time reviewed folder is never adopted into automatic retirement.
  const review = await app.inject({
    method: "POST",
    url: "/api/system/backup/destination/review",
    headers,
    payload: { directory: join(root, "configured") },
  });
  expect(review.statusCode).toBe(200);
  backupResult = {
    backupPath: join(root, "configured", "one-time.bundle"),
    databaseSha256: "1".repeat(64),
    schemaVersion: 14,
  };
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/system/backup",
        headers,
        payload: { destinationReviewId: review.json().reviewId },
      })
    ).statusCode,
  ).toBe(202);
  const oneTime = await terminalStatus();
  expect(oneTime.backup.state).toBe("succeeded");
  expect(oneTime.backup.managed).toBeUndefined();
  expect(oneTime.backup.managedReplacement).toBeUndefined();
  expect(oneTime.backup.schemaVersion).toBe(14);
  expect(backupCalls).toHaveLength(3);
  expect(backupCalls[2]?.review).toBeDefined();
  expect(backupCalls[2]?.options?.managedContext).toBeUndefined();
});

it("reports an unsupported enrollment capability without creating anything", async () => {
  await app.close();
  app = await buildApp({
    catalogReadStore: {
      acquire: async () => {
        throw new Error("Maintenance routes must not borrow a request lease");
      },
    },
    catalogMaintenanceStore: {
      status: async () => ({ availability: "healthy", active: null }),
      refresh: async () => {
        throw new Error("Not part of this test");
      },
      backup: async () => ({
        backupPath: join(root, "configured", "legacy.bundle"),
        databaseSha256: "1".repeat(64),
        schemaVersion: 14,
      }),
    },
    backupDirectory: join(root, "configured"),
    imageCacheDirectory: false,
    commanderRulesProfileArtifact: false,
  });
  const health = await app.inject({ url: "/api/health", headers: { host: "127.0.0.1:4310" } });
  headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4310",
    "x-mtg-tool-write-token": health.json().writeToken,
  };
  const status = await app.inject({ url: "/api/system/backup/managed/status" });
  expect(status.json()).toMatchObject({ supported: false });
  expect((await enroll()).statusCode).toBe(501);
  expect((await unenroll()).statusCode).toBe(501);
  expect(enrollCalls).toBe(0);
  expect(unenrollCalls).toBe(0);
});

// Protects #1932: a deleted or unplugged saved folder is named, never quietly recreated.
it("names a missing saved folder before writing and does not make it again", async () => {
  const folder = join(root, "configured");
  await rm(folder, { recursive: true });
  const refused = await startBackup();
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toBe(
    `The backup folder ${folder} is missing. Nothing was written; put the folder back or use another folder.`,
  );
  await assert.rejects(lstat(folder), { code: "ENOENT" });
  expect(backupCalls).toEqual([]);

  // The refusal releases the single backup slot.
  await mkdir(folder);
  expect((await startBackup()).statusCode).toBe(202);
  const status = await terminalStatus();
  expect(status.backup.state).toBe("succeeded");
  expect(status.configuredDirectory).toBe(folder);
});

it.skipIf(process.platform !== "win32")("refuses a read-only folder at review and leaves no probe behind", async () => {
  const folder = join(root, "read-only");
  await mkdir(folder);
  const review = () =>
    app.inject({
      method: "POST",
      url: "/api/system/backup/destination/review",
      headers,
      payload: { directory: folder },
    });
  // S-1-1-0 is Everyone; AD and WD deny making folders and files.
  execFileSync("icacls", [folder, "/deny", "*S-1-1-0:(AD,WD)"], { stdio: "ignore" });
  try {
    const refused = await review();
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({
      error: `The backup folder ${folder} is read-only for this app. Nothing was saved; choose another folder.`,
    });
  } finally {
    execFileSync("icacls", [folder, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  }
  expect(await readdir(folder)).toEqual([]);
  expect((await review()).statusCode).toBe(200);
  expect(await readdir(folder)).toEqual([]);
});

it("reports a failed backup's missing or refused path in plain words", async () => {
  for (const [message, plain] of [
    ["ENOENT: no such file or directory, lstat 'D:\\Anna's backups'", "D:\\Anna's backups is missing."],
    ["EPERM: operation not permitted, rename 'D:\\a' -> 'D:\\b'", "This app is not allowed to use D:\\b."],
    [
      "Copy failed. EPERM: operation not permitted, fsync",
      "Copy failed. This app is not allowed to use a needed file.",
    ],
  ] as const) {
    backupFailure = new Error(message);
    expect((await startBackup()).statusCode).toBe(202);
    expect((await terminalStatus()).backup.error).toBe(plain);
  }
});
