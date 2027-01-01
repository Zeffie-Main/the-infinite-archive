import type { CatalogMaintenanceStore, ManagedBackupRunContext } from "@mtg-tool/data";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { scheduleAutomaticBackup } from "./automatic-backup.js";
import { createAutomaticBackupCheck } from "./automatic-backup-production.js";
import type { ManagedBackupContextResolution } from "./managed-backup-retirement.js";
import { registerMaintenanceRoutes, type MaintenanceDeps } from "./routes/maintenance.js";
import type { BackupControls } from "./routes/shared.js";

// The automatic start is a maintenance-route control, not a second backup path.
// These fixtures prove it refuses before claiming the slot when another writer
// already owns one.
function setup(
  backupOverrides: Partial<BackupControls> = {},
  enrollmentReason?: string,
  overrides: {
    managedContext?: ManagedBackupRunContext;
    automaticContext?: ManagedBackupRunContext;
    refusal?: string;
    backup?: CatalogMaintenanceStore["backup"];
  } = {},
) {
  const backup: BackupControls = {
    state: { state: "idle" },
    task: undefined,
    automatic: { state: "idle" },
    ...backupOverrides,
  };
  const deps: MaintenanceDeps = {
    catalog: undefined,
    now: () => new Date("2026-10-25T12:00:00.000Z"),
    backup,
    backupRunner: async () => {
      throw new Error("Not part of this test");
    },
    backupDirectory: "C:\\fixtures\\backups",
    maintenanceStore: {
      status: async () => ({ availability: "healthy", active: null }),
      refresh: async () => {
        throw new Error("Not part of this test");
      },
      backup:
        overrides.backup ??
        (async () => {
          throw new Error("Not part of this test");
        }),
    },
    otherMaintenanceRunning: () => false,
    managedBackupContextResolver: async (destination): Promise<ManagedBackupContextResolution> => {
      if (overrides.refusal) return { state: "refused", reason: overrides.refusal };
      if (overrides.managedContext?.destinationDirectory === destination)
        return { state: "resolved", context: overrides.managedContext, automatic: false };
      if (overrides.automaticContext?.destinationDirectory === destination)
        return { state: "resolved", context: overrides.automaticContext, automatic: true };
      return { state: "none" };
    },
    managedBackupEnrollment: {
      status: async () => ({
        supported: true,
        enrolled: true,
        destinationDirectory: "C:\\fixtures\\backups",
        ...(enrollmentReason ? { reason: enrollmentReason } : {}),
      }),
      enroll: async () => ({ supported: true, enrolled: true }),
      unenroll: async () => ({ supported: true, enrolled: false }),
      contextFor: async () => overrides.managedContext,
      autoBackupStatus: async () => ({ supported: true, enabled: true }),
      setAutoBackup: async (enabled) => ({ supported: true, enabled }),
    },
  };
  const app = Fastify({ logger: false });
  return { app, controls: registerMaintenanceRoutes(app, deps) };
}

it("refuses automatic start while a manual backup is running", async () => {
  const { app, controls } = setup({ task: Promise.resolve() });
  await expect(controls.startAutomaticBackup()).resolves.toEqual({
    accepted: false,
    reason: "A verified backup is already running",
  });
  await app.close();
});

it("refuses automatic start while a backup folder review is running", async () => {
  const { app, controls } = setup({ reviewTask: Promise.resolve() });
  await expect(controls.startAutomaticBackup()).resolves.toEqual({
    accepted: false,
    reason: "Wait for the backup folder review before starting a backup",
  });
  await app.close();
});

it("refuses automatic start while an enrollment change is running", async () => {
  const { app, controls } = setup({ enrollmentTask: Promise.resolve() });
  await expect(controls.startAutomaticBackup()).resolves.toEqual({
    accepted: false,
    reason: "Wait for the backup folder enrollment change before starting a backup",
  });
  await app.close();
});

it("skips with the resolver's refusal instead of taking another retention path", async () => {
  const { app, controls } = setup({}, undefined, { refusal: "Stop managing the old folder first." });
  await expect(controls.startAutomaticBackup()).resolves.toEqual({
    accepted: false,
    reason: "Stop managing the old folder first.",
  });
  expect((await app.inject({ url: "/api/system/backup/status" })).json().backup.state).toBe("idle");
  await app.close();
});

it("uses the enrollment status reason when the enrolled folder is unavailable", async () => {
  const reason = "Replacement is on for D:\\old. Stop managing it first, then choose the new folder.";
  const { app, controls } = setup({}, reason);
  await expect(controls.startAutomaticBackup()).resolves.toEqual({ accepted: false, reason });
  await app.close();
});

// #71: the automatic run is the same managed job as a manual one, so it keeps the
// verified successor and reports only the coordinator's retirement of the
// predecessor. It never creates a one-time copy or a second retention path.
it("runs the automatic backup through managed replacement and reports deletion of the previous backup", async () => {
  const managedContext: ManagedBackupRunContext = {
    enrollment: "managed-selection",
    selection: {
      format: "mtg-tool-application-selection-v1",
      path: "C:\\fixtures\\selection.json",
      sha256: "a".repeat(64),
    },
    stateDirectory: "C:\\fixtures\\selection.managed-backups",
    destinationDirectory: "C:\\fixtures\\backups",
    quarantineRoot: "C:\\fixtures\\Project Trash",
    protectedFiles: [],
  };
  const backupCalls: Array<Parameters<CatalogMaintenanceStore["backup"]>> = [];
  let entered!: () => void;
  const started = new Promise<void>((done) => {
    entered = done;
  });
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const { app, controls } = setup({}, undefined, {
    managedContext,
    backup: async (...args) => {
      backupCalls.push(args);
      entered();
      await gate;
      return {
        backupPath: "C:\\fixtures\\backups\\managed-backup-1\\bundle",
        databaseSha256: "b".repeat(64),
        bundleFormat: "mtg-tool-catalog-composition-backup-v1",
        bundleId: "c".repeat(64),
        managedReplacement: { status: "deleted" },
      };
    },
  });

  await expect(controls.startAutomaticBackup()).resolves.toEqual({ accepted: true });
  await started;
  expect(backupCalls).toHaveLength(1);
  expect(backupCalls[0]?.[1]).toBeUndefined();
  expect(backupCalls[0]?.[2]?.managedContext).toEqual(managedContext);
  // The automatic start holds the one backup slot, so no competing run or
  // one-time folder can add another copy alongside the verified successor.
  await expect(controls.startAutomaticBackup()).resolves.toEqual({
    accepted: false,
    reason: "A verified backup is already running",
  });

  release();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const backup = (await app.inject({ url: "/api/system/backup/status" })).json().backup;
    if (backup.state !== "running") {
      expect(backup).toMatchObject({
        state: "succeeded",
        managed: true,
        managedReplacement: { status: "deleted" },
      });
      await app.close();
      return;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("Automatic managed backup did not settle");
});

// #71 Phase 1: automatic retirement does not depend on a saved enrollment record.
// The configured folder's trusted context is enough; the same coordinator retires
// the predecessor and one-time folders remain untouched.
it("runs the automatic backup through automatic retirement when nothing is enrolled", async () => {
  const automaticContext: ManagedBackupRunContext = {
    enrollment: "managed-selection",
    selection: {
      format: "mtg-tool-application-selection-v1",
      path: "C:\\fixtures\\selection.json",
      sha256: "a".repeat(64),
    },
    stateDirectory: "C:\\fixtures\\selection.managed-backups",
    destinationDirectory: "C:\\fixtures\\backups",
    quarantineRoot: "C:\\fixtures\\Project Trash\\SAFE TO DELETE",
    protectedFiles: [{ path: "C:\\fixtures\\checkpoint.json", sha256: "b".repeat(64), role: "source" }],
  };
  const backupCalls: Array<Parameters<CatalogMaintenanceStore["backup"]>> = [];
  const { app, controls } = setup({}, undefined, {
    automaticContext,
    backup: async (...args) => {
      backupCalls.push(args);
      return {
        backupPath: "C:\\fixtures\\backups\\managed-backup-1\\bundle",
        databaseSha256: "b".repeat(64),
        bundleFormat: "mtg-tool-catalog-composition-backup-v1",
        bundleId: "c".repeat(64),
        managedReplacement: {
          status: "retired",
          safeToDelete: true,
          quarantinePath: "C:\\fixtures\\Project Trash\\SAFE TO DELETE\\managed-retired-predecessor-1",
          receiptPath: "C:\\fixtures\\selection.managed-backups\\custody\\retirement-predecessor-1.json",
        },
      };
    },
  });

  await expect(controls.startAutomaticBackup()).resolves.toEqual({ accepted: true });
  expect(backupCalls).toHaveLength(1);
  expect(backupCalls[0]?.[1]).toBeUndefined();
  expect(backupCalls[0]?.[2]?.managedContext).toEqual(automaticContext);

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const backup = (await app.inject({ url: "/api/system/backup/status" })).json().backup;
    if (backup.state !== "running") {
      expect(backup).toMatchObject({
        state: "succeeded",
        managed: true,
        managedReplacement: { status: "retired", safeToDelete: true },
      });
      await app.close();
      return;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("Automatic retirement backup did not settle");
});

it("runs the real scheduler gate when a stale enrollment names another folder", async () => {
  const destination = "C:\\fixtures\\backups";
  const automaticContext: ManagedBackupRunContext = {
    enrollment: "managed-selection",
    selection: {
      format: "mtg-tool-application-selection-v1",
      path: "C:\\fixtures\\selection.json",
      sha256: "a".repeat(64),
    },
    stateDirectory: "C:\\fixtures\\selection.managed-backups",
    destinationDirectory: destination,
    quarantineRoot: "C:\\fixtures\\Project Trash\\SAFE TO DELETE",
    protectedFiles: [{ path: "C:\\fixtures\\checkpoint.json", sha256: "b".repeat(64), role: "source" }],
  };
  let backupStarted!: () => void;
  const started = new Promise<void>((done) => {
    backupStarted = done;
  });
  const backupCalls: Array<Parameters<CatalogMaintenanceStore["backup"]>> = [];
  const { app, controls } = setup({}, undefined, {
    automaticContext,
    backup: async (...args) => {
      backupCalls.push(args);
      backupStarted();
      return {
        backupPath: "C:\\fixtures\\backups\\managed-backup-1\\bundle",
        databaseSha256: "b".repeat(64),
        bundleFormat: "mtg-tool-catalog-composition-backup-v1",
        bundleId: "c".repeat(64),
        managedReplacement: {
          status: "retired",
          safeToDelete: true,
          quarantinePath: "C:\\fixtures\\Project Trash\\SAFE TO DELETE\\managed-retired-predecessor-1",
          receiptPath: "C:\\fixtures\\selection.managed-backups\\custody\\retirement-predecessor-1.json",
        },
      };
    },
  });
  const check = createAutomaticBackupCheck({
    // The same enabled setting the old enrollment used; the resolver now applies
    // it to the configured folder instead of the old one.
    autoBackupStatus: async () => ({ supported: true, enabled: true }),
    status: async () => ({ supported: true, reason: "Replacement is on for C:\\fixtures\\old." }),
    resolveContext: async (requested) =>
      requested === destination ? { state: "resolved", context: automaticContext, automatic: true } : { state: "none" },
    destinationDirectory: destination,
    readSummary: async () => ({ currentVerifiedAt: null }),
  });
  const scheduled = scheduleAutomaticBackup({
    delayMs: 1,
    check,
    start: (signal) => controls.startAutomaticBackup(signal),
    report: () => {},
  });
  await started;
  expect(backupCalls).toHaveLength(1);
  expect(backupCalls[0]?.[2]?.managedContext).toEqual(automaticContext);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const backup = (await app.inject({ url: "/api/system/backup/status" })).json().backup;
    if (backup.state !== "running") {
      expect(backup).toMatchObject({
        state: "succeeded",
        managed: true,
        managedReplacement: { status: "retired", safeToDelete: true },
      });
      scheduled.cancel();
      await app.close();
      return;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  scheduled.cancel();
  await app.close();
  throw new Error("Scheduler automatic backup did not settle");
});

it("does not start when the production check is refused, and surfaces the reason", async () => {
  const reason = "The saved replacement setting predates folder identity checks.";
  let summaries = 0;
  const check = createAutomaticBackupCheck({
    autoBackupStatus: async () => ({ supported: true, enabled: true }),
    status: async () => ({ supported: true }),
    resolveContext: async () => ({ state: "refused", reason }),
    destinationDirectory: "C:\\fixtures\\backups",
    readSummary: async () => {
      summaries += 1;
      return { currentVerifiedAt: null };
    },
  });
  let starts = 0;
  const scheduled = scheduleAutomaticBackup({
    delayMs: 1,
    check,
    start: async () => {
      starts += 1;
      return { accepted: true };
    },
    report: () => {},
  });
  await new Promise((done) => setTimeout(done, 25));
  scheduled.cancel();
  expect(starts).toBe(0);
  expect(summaries).toBe(0);
  await expect(check(new AbortController().signal)).resolves.toEqual({ enabled: true, due: false, reason });
});

it("does not start when the production check has no managed context", async () => {
  // Distinct from the production fallback string so the assertion proves the
  // status reason was surfaced, not the default.
  const reason = "The backup folder is outside the automatic-retirement scope.";
  let summaries = 0;
  const check = createAutomaticBackupCheck({
    autoBackupStatus: async () => ({ supported: true, enabled: true }),
    status: async () => ({ supported: true, reason }),
    resolveContext: async () => ({ state: "none" }),
    destinationDirectory: "C:\\fixtures\\backups",
    readSummary: async () => {
      summaries += 1;
      return { currentVerifiedAt: null };
    },
  });
  let starts = 0;
  const scheduled = scheduleAutomaticBackup({
    delayMs: 1,
    check,
    start: async () => {
      starts += 1;
      return { accepted: true };
    },
    report: () => {},
  });
  await new Promise((done) => setTimeout(done, 25));
  scheduled.cancel();
  expect(starts).toBe(0);
  expect(summaries).toBe(0);
  await expect(check(new AbortController().signal)).resolves.toEqual({ enabled: true, due: false, reason });
});
