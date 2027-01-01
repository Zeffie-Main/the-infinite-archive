// Explicitly injected production-format stores and reviewed source modes; no private application selector.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parentPort, Worker } from "node:worker_threads";
import {
  type CatalogRefreshProgress,
  catalogRefreshProgressSchema,
  type CatalogUpdateCheck,
  type ManagedBackupRetirement,
  managedBackupRetirementSchema,
} from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { z } from "zod";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { checkScryfallCatalog } from "../src/catalog-check.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import type {
  BackupDestinationReview,
  CatalogMaintenanceStore,
  ManagedBackupRunContext,
} from "../src/catalog-maintenance-store.js";
import {
  blockProductionActivation,
  type ComponentSetAsideInput,
  cancelProductionActivation,
  completeProductionCompositionSmoke,
  completeProductionPreviousRecovery,
  type ProductionCompositionInput,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  publishVerifiedProductionComposition,
  readComponentSetAsides,
  readProductionActivationSnapshot,
  readProductionComposition,
  readRetiredComponentIds,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import {
  createProductionCandidateCache,
  type ProductionCandidateManifest,
  productionCandidateIdentity,
} from "../src/catalog-production-candidate.js";
import { openProductionCompositionReadStore, productionCandidateFromRead } from "../src/catalog-production-composition-read-store.js";
import type { ProductionLegacyReadStoreOptions } from "../src/catalog-production-read-store.js";
import type { CatalogReadStore } from "../src/catalog-read-store.js";
import {
  catalogStartupValidationProofForWorker,
  validateCatalogReferenceControl,
} from "../src/catalog-reference-control.js";
import { countCatalogCardNames } from "../src/catalog-search.js";
import {
  knownNormalizationVersion,
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
} from "../src/catalog-source.js";
import type { VerifiedCatalogFileLease } from "../src/catalog-verified-files.js";
import { type RefreshCommanderFactsOptions, refreshCommanderFacts } from "../src/commander-facts-refresh.js";
import { commanderFactsStatus } from "../src/commander-facts-store.js";
import {
  conversionCapacityDetailsSchema,
  InsufficientConversionCapacityError,
} from "../src/conversion-capacity.js";
import * as schema from "../src/schema.js";
import { absoluteLocalConversionPath, plainPath } from "./catalog-conversion-safety.js";
import { readInventory, reconcile as reconcileManagedBackup } from "./catalog-managed-backup.js";
import { buildProductionCandidate, openProductionCandidateInput, type ProductionCandidateOptions } from "./catalog-production-candidate.js";
import {
  captureRegisteredProductionClosure,
  createProductionCompositionBackup,
  type ProductionBackupReviewSource,
  probeProductionCompositionBackupDestinationWithFingerprint,
  productionBackupReviewSourceSchema,
  readRegisteredCandidateManifest,
  reuseProductionBackupReviewSource,
} from "./catalog-production-composition-backup.js";
import {
  CATALOG_REFRESH_STEP_TOTAL,
  type LatestProductionSourceOptions,
  prepareCachedProductionCandidate,
  prepareLatestProductionCandidate,
} from "./catalog-production-latest-source.js";
import {
  copyProductionManagedBackup,
  type ProductionManagedBackupResult,
  verifyProductionManagedBackup,
} from "./catalog-production-managed-backup.js";
import { deleteRetiredComponentFiles, planProductionRetention } from "./catalog-production-retention.js";

export interface ProductionRefreshConfiguration {
  candidate: Omit<ProductionCandidateOptions, "signal" | "fault">;
  source?: "latest-scryfall";
}
type ProductionRulesDataLimits = Pick<RefreshCommanderFactsOptions, "minimumRecords" | "maximumDownloadBytes" | "maximumLineBytes" | "maximumUncompressedBytes">;
export type ProductionRulesDataConfiguration = { workingDirectory: string } & (
  | (ProductionRulesDataLimits & { source?: never; archive: NonNullable<RefreshCommanderFactsOptions["archive"]> })
  | (Required<ProductionRulesDataLimits> & { source: "latest-scryfall"; archive?: never })
);
type Handle = Omit<ProductionLegacyReadStoreOptions, "onInventoryValidation">;
export type ProductionMaintenanceJob =
  | { kind: "refresh"; handle: Handle; configuration: ProductionRefreshConfiguration; cachedOnly?: boolean }
  | { kind: "rules-data"; handle: Handle; configuration: ProductionRulesDataConfiguration }
  | { kind: "backup"; handle: Handle; destination: string }
  | {
      kind: "managed-backup";
      handle: Handle;
      destination: string;
      context: ManagedBackupRunContext;
    }
  | { kind: "backup-review"; handle: Handle; directory: string; target: string }
  | { kind: "recover"; handle: Handle };
const refreshResult = z.strictObject({ snapshotId: z.string().min(1), reusedActiveSnapshot: z.boolean() });
const backupResult = z.strictObject({
  backupPath: z.string().min(1),
  databaseSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  bundleFormat: z.literal("mtg-tool-catalog-composition-backup-v1"),
  bundleId: z.string().regex(/^[0-9a-f]{64}$/u),
});
const managedBackupResult = z.strictObject({
  backupPath: z.string().min(1).max(4096),
  databaseSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  bundleFormat: z.literal("mtg-tool-catalog-composition-backup-v1"),
  bundleId: z.string().regex(/^[0-9a-f]{64}$/u),
  managedReplacement: managedBackupRetirementSchema,
});
const backupReviewResult = z.strictObject({
  capacity: conversionCapacityDetailsSchema,
  source: productionBackupReviewSourceSchema,
});
const recoveredResult = z.strictObject({ recovered: z.literal(true) });
type ProductionMaintenanceOptions = Parameters<CatalogMaintenanceStore["refresh"]>[0] & {
  /** Managed backups only: called once when the copy is finished and full verification begins. */
  onVerifying?: () => void;
  onPerformanceStage?: (stage: string, milliseconds: number) => void;
  /** Refresh only: component files the calling process has fully checked and still guards. */
  verifiedCatalogKeys?: readonly string[];
};
type Result =
  | z.infer<typeof refreshResult>
  | z.infer<typeof backupResult>
  | z.infer<typeof managedBackupResult>
  | z.infer<typeof backupReviewResult>
  | z.infer<typeof recoveredResult>;
interface DirectoryIdentity {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}
const backupReviewLifetimeMs = 5 * 60 * 1000;
/** Internal test seam: reports which path produced a successful review. */
export interface ProductionMaintenanceDiagnostics {
  onBackupReviewSource?: (source: "worker" | "cache") => void;
  onPerformanceStage?: (stage: string, milliseconds: number) => void;
}
async function directoryIdentity(directory: string): Promise<DirectoryIdentity> {
  const info = await lstat(directory, { bigint: true });
  assert(info.isDirectory() && !info.isSymbolicLink(), "Backup destination must be a plain directory");
  return { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
}
const windowsHost = process.platform === "win32";
const systemDirectories = (
  windowsHost
    ? ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].map((name) => process.env[name])
    : ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/sbin", "/sys", "/usr"]
)
  .filter((value): value is string => !!value)
  .map((value) => (windowsHost ? resolve(value).toLowerCase() : resolve(value)));
/** A user-chosen backup folder may be any plain local directory except the OS write domain. */
function assertUserChosenBackupDirectory(directory: string) {
  const canonical = windowsHost ? directory.toLowerCase() : directory;
  // Fail closed: a stripped environment must not turn the system-directory rule into a no-op.
  assert(systemDirectories.length > 0, `${windowsHost ? "Windows system" : "System"} directories are unknown; cannot review a backup folder`);
  assert(dirname(canonical) !== canonical, "Backup folder cannot be a drive root");
  for (const systemDirectory of systemDirectories) {
    const offset = relative(systemDirectory, canonical);
    assert(
      offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset),
      `Backup folder cannot be inside a ${windowsHost ? "Windows " : ""}system directory`,
    );
  }
}
function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}
function observeStartup(observer: ProductionMaintenanceOptions["onPerformanceStage"], stage: string, started: number) {
  try { observer?.(stage, performance.now() - started); } catch { /* Diagnostic only. */ }
}
function openUser(handle: Handle, observer?: ProductionMaintenanceOptions["onPerformanceStage"], owner = "maintenance") {
  assert.equal(handle.userPath, resolve(handle.userPath), "Canonical production path required");
  assert.equal(handle.legacy.identity.path, join(dirname(handle.userPath), "components", "legacy-catalog.sqlite"));
  const openStarted = performance.now();
  let db: Database.Database;
  try { db = new Database(handle.userPath, { fileMustExist: true }); }
  finally { observeStartup(observer, `${owner}-user-open`, openStarted); }
  try {
    const validationStarted = performance.now();
    try { validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db), handle.startupValidation); }
    finally { observeStartup(observer, `${owner}-user-validation`, validationStarted); }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
async function capturedClosure(db: Database.Database, handle: Handle, verifiedKeys?: ReadonlySet<string>) {
  const result = await captureRegisteredProductionClosure(db, handle.userPath, handle, () => {
    const snapshot = readProductionActivationSnapshot(db);
    const composition = readProductionComposition(db, snapshot.head.activeSetId!);
    return { snapshot, composition };
  }, verifiedKeys);
  return { ...result.captured, closure: result.closure };
}
function compositionInput(captured: Awaited<ReturnType<typeof capturedClosure>>): ProductionCompositionInput {
  // Smoke recomputes the member union from component order; keep the stored order so an intact
  // pending head completes instead of looking changed.
  const order = new Map(captured.composition.members.map((member, index) => [member.generationId, index]));
  // A pending set already leaves out the versions it is about to retire.
  const components = captured.closure.components
    .filter((component) => order.has(component.generationId))
    .sort((left, right) => order.get(left.generationId)! - order.get(right.generationId)!);
  for (const member of captured.composition.members)
    assert(
      components.some((component) => component.generationId === member.generationId),
      "Registered composition member is missing from the verified closure",
    );
  return { components, ...captured.composition, legacySourceSnapshotId: undefined };
}
/** A full store is checked before the long build, so an update that can't fit never starts. */
async function assertRoomForUpdate(db: Database.Database, handle: Handle, verifiedKeys?: ReadonlySet<string>) {
  const { activeSetId } = readProductionActivationSnapshot(db).head;
  if (readProductionComposition(db, activeSetId!).members.length < 10) return;
  const { closure, composition } = await capturedClosure(db, handle, verifiedKeys);
  try {
    // shortcut: ignores what only the new version could release, plan it with the new version if that ever refuses wrongly.
    const plan = planProductionRetention({
      db,
      userPath: handle.userPath,
      composition,
      components: closure.components,
    });
    assertRetentionFits(plan.components.length + 1);
  } finally {
    closure.close();
  }
}
function assertRetentionFits(versions: number) {
  assert(
    versions <= 10,
    "This card update can't be added: what you saved still needs too many older card database versions. Your current card data was not changed.",
  );
}
/** Report the coordinator's verified replacement outcome. */
function mapManagedRetirement(result: ProductionManagedBackupResult): ManagedBackupRetirement {
  const retirement = result.retirement;
  if (retirement.status === "deleted" || retirement.status === "absent") return { status: retirement.status };
  if (retirement.status === "retired")
    return {
      status: "retired",
      safeToDelete: true,
      quarantinePath: retirement.receipt.destinationPath,
      receiptPath: retirement.receipt.receiptPath,
    };
  if (retirement.status === "pending")
    return {
      status: "pending",
      safeToDelete: false,
      reason: retirement.notice.trim().slice(0, 500) || "The previous backup is pending removal",
      sourcePath: retirement.sourcePath,
    };
  return { status: "none" };
}
export type ProductionComponentProbe = (input: {
  root: string;
  generationId: string;
  manifest: ProductionCandidateManifest;
}) => Promise<void>;
/** Full verification of one component's bytes, SQLite integrity and manifest; never a startup stamp. */
async function defaultComponentProbe(input: Parameters<ProductionComponentProbe>[0]): Promise<void> {
  // Surface absence as ENOENT before the native guard wraps a missing path in its own error.
  const info = await lstat(join(input.root, "components", input.generationId, "catalog.sqlite"));
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Component is not a plain single-link file");
  const cache = createProductionCandidateCache(input.manifest);
  try {
    const lease = await cache.acquire(
      productionCandidateIdentity(join(input.root, "components", input.generationId), input.manifest),
    );
    lease.release();
  } finally {
    cache.close();
  }
}
/** Only verification and absence may justify setting a component aside; permission, lock and I/O keep the block. */
export function classifyComponentProbeError(error: unknown): "absent" | "corrupt" | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "absent";
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return "corrupt";
  if (code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EIO" || code === "EMFILE" || code === "ENFILE")
    return undefined;
  if (error instanceof assert.AssertionError) return "corrupt";
  if (error instanceof Error && /database disk image is malformed|file is not a database|integrity check/i.test(error.message))
    return "corrupt";
  return undefined;
}
interface SetAsideEligibility {
  generationId: string;
  receiptSha256: string;
}
/** Only a never-served pending set whose previous set has succeeded smoke evidence is eligible. */
function setAsideEligibility(
  db: Database.Database,
  snapshot: ReturnType<typeof readProductionActivationSnapshot>,
): SetAsideEligibility | undefined {
  if (
    snapshot.head.state !== "pending-smoke" ||
    !snapshot.head.activeSetId ||
    !snapshot.head.jobId ||
    !snapshot.head.previousSetId
  )
    return undefined;
  const job = db
    .prepare("SELECT state,set_id FROM catalog_activation_jobs WHERE job_id=?")
    .get(snapshot.head.jobId) as { state: string; set_id: string } | undefined;
  if (job?.state !== "pending-smoke" || job.set_id !== snapshot.head.activeSetId) return undefined;
  const failed = db
    .prepare("SELECT generation_id FROM catalog_dependency_sets WHERE set_id=?")
    .get(snapshot.head.activeSetId) as { generation_id: string } | undefined;
  if (!failed || failed.generation_id === "legacy-baseline") return undefined;
  if (!db.prepare("SELECT 1 FROM catalog_activation_jobs WHERE set_id=? AND state='succeeded'").get(snapshot.head.previousSetId))
    return undefined;
  const composition = readProductionComposition(db, snapshot.head.activeSetId);
  if (composition.currentGenerationId !== failed.generation_id) return undefined;
  const receipt = db
    .prepare("SELECT receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
    .get(failed.generation_id) as { receipt_sha256: string } | undefined;
  assert(receipt, "Failed set current component is not registered");
  return { generationId: failed.generation_id, receiptSha256: receipt.receipt_sha256 };
}
async function optionalLstat(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
/** Rename the whole generation directory into the store's own quarantine; never unlink a component. */
async function quarantineComponent(
  root: string,
  generationId: string,
): Promise<Pick<ComponentSetAsideInput, "observedState" | "observedSizeBytes" | "observedMtimeNs">> {
  const source = join(root, "components", generationId);
  const quarantine = join(root, "set-aside", generationId);
  const sourceFile = await optionalLstat(join(source, "catalog.sqlite"));
  if (sourceFile) {
    assert(
      sourceFile.isFile() && !sourceFile.isSymbolicLink() && sourceFile.nlink === 1n,
      "Set-aside source is not a plain single-link file",
    );
    const sourceDirectory = await lstat(source, { bigint: true });
    assert(
      sourceDirectory.isDirectory() && !sourceDirectory.isSymbolicLink(),
      "Set-aside source is not a plain directory",
    );
    assert(!(await optionalLstat(quarantine)), "Set-aside quarantine already exists");
    const parent = join(root, "set-aside");
    if (!(await optionalLstat(parent))) await mkdir(parent);
    const parentInfo = await lstat(parent, { bigint: true });
    assert(parentInfo.isDirectory() && !parentInfo.isSymbolicLink(), "Set-aside quarantine directory is unsafe");
    await rename(source, quarantine);
    return {
      observedState: "present",
      observedSizeBytes: String(sourceFile.size),
      observedMtimeNs: String(sourceFile.mtimeNs),
    };
  }
  const moved = await optionalLstat(join(quarantine, "catalog.sqlite"));
  if (moved) {
    assert(
      moved.isFile() && !moved.isSymbolicLink() && moved.nlink === 1n,
      "Set-aside quarantine is not a plain single-link file",
    );
    return {
      observedState: "present",
      observedSizeBytes: String(moved.size),
      observedMtimeNs: String(moved.mtimeNs),
    };
  }
  return { observedState: "absent", observedSizeBytes: null, observedMtimeNs: null };
}
/** A capture failure is set aside only when the failed set's current component alone fails full verification. */
async function setAsideCorruptPendingComponent(
  db: Database.Database,
  handle: Handle,
  snapshot: ReturnType<typeof readProductionActivationSnapshot>,
  probe: ProductionComponentProbe,
): Promise<boolean> {
  const eligibility = setAsideEligibility(db, snapshot);
  if (!eligibility) return false;
  const manifest = readRegisteredCandidateManifest(db, eligibility.generationId);
  let observedState: "absent" | "corrupt" | undefined;
  try {
    await probe({ root: dirname(handle.userPath), generationId: eligibility.generationId, manifest });
  } catch (error) {
    observedState = classifyComponentProbeError(error);
  }
  if (!observedState) return false;
  const observed = await quarantineComponent(dirname(handle.userPath), eligibility.generationId);
  const message = "A corrupt card-data file was set aside; launched the previous card list";
  const blocked = blockProductionActivation(db, snapshot, message, {
    message,
    generationId: eligibility.generationId,
    receiptSha256: eligibility.receiptSha256,
    quarantinePath: `set-aside/${eligibility.generationId}`,
    ...observed,
  });
  const captured = await capturedClosure(db, handle);
  try {
    completeProductionPreviousRecovery(db, blocked, captured.closure.components, message);
  } finally {
    captured.closure.close();
  }
  return true;
}
export async function recoverProductionComposition(
  handle: Handle,
  observer?: ProductionMaintenanceOptions["onPerformanceStage"],
  probe: ProductionComponentProbe = defaultComponentProbe,
): Promise<void> {
  const db = openUser(handle, observer, "recovery");
  let captured: Awaited<ReturnType<typeof capturedClosure>> | undefined;
  try {
    const snapshot = readProductionActivationSnapshot(db);
    if (snapshot.head.state === "pending-smoke") {
      let captureError: unknown;
      try {
        captured = await capturedClosure(db, handle);
      } catch (error) {
        captureError = error;
      }
      if (!captured) {
        if (await setAsideCorruptPendingComponent(db, handle, snapshot, probe)) return;
        throw captureError;
      }
      const input = compositionInput(captured);
      if (input.components.find((component) => component.generationId === input.currentGenerationId)?.kind === "legacy") {
        input.legacySourceSnapshotId = db
          .prepare("SELECT source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
          .pluck()
          .get(captured.snapshot.head.activeSetId!) as string;
      }
      try {
        completeProductionCompositionSmoke(db, captured.snapshot, input);
      } catch (error) {
        const failed = readProductionActivationSnapshot(db);
        if (failed.head.state !== "pending-smoke") throw error;
        const blocked = blockProductionActivation(
          db,
          failed,
          "Production startup smoke failed; explicit recovery required",
        );
        if (!blocked.head.previousSetId) throw error;
        try {
          completeProductionPreviousRecovery(
            db,
            blocked,
            captured.closure.components,
            "Production startup smoke failed; launched the previous card list",
          );
        } catch {
          const current = readProductionActivationSnapshot(db);
          if (current.head.state === "pending-smoke")
            blockProductionActivation(db, current, "Production startup smoke failed; explicit recovery required");
          throw error;
        }
      }
    } else if (snapshot.head.state === "blocked") {
      // A validated record plus a succeeded previous set retries the same fallback once per start.
      const record = readComponentSetAsides(db).find((entry) => entry.failedSetId === snapshot.head.activeSetId);
      if (
        record &&
        snapshot.head.previousSetId &&
        db
          .prepare("SELECT 1 FROM catalog_activation_jobs WHERE set_id=? AND state='succeeded'")
          .get(snapshot.head.previousSetId)
      ) {
        captured = await capturedClosure(db, handle);
        completeProductionPreviousRecovery(
          db,
          snapshot,
          captured.closure.components,
          "Production startup found a set-aside component; launched the previous card list",
        );
      }
    }
  } finally {
    captured?.closure.close();
    db.close();
  }
}
export async function refreshProductionComposition(
  handle: Handle,
  configuration: ProductionRefreshConfiguration,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: CatalogRefreshProgress) => void;
    onPerformanceStage?: (stage: string, milliseconds: number) => void;
    cachedOnly?: boolean;
    verifiedCatalogKeys?: readonly string[];
    fault?: (point: "after-build" | "after-closure" | "after-preparation" | "after-switch" | "after-smoke") => void;
  } = {},
) {
  assert(!configuration.source, "Latest source must be prepared before candidate construction");
  const db = openUser(handle);
  let captured: Awaited<ReturnType<typeof capturedClosure>> | undefined;
  let candidateLease: VerifiedCatalogFileLease<object> | undefined;
  let prepared: ReturnType<typeof prepareProductionCompositionActivation> | undefined;
  let pending: ReturnType<typeof switchProductionActivation> | undefined;
  let input: ProductionCompositionInput | undefined;
  let completed = false;
  let phase: CatalogRefreshProgress["phase"] | undefined;
  let phaseStartedAt = "";
  const stepFor = {
    staging: 2,
    rebuilding: 3,
    packing: 4,
    inspecting: 5,
    linking: 6,
    validating: 7,
    activating: 7,
  } as const;
  const progress = (
    next: keyof typeof stepFor,
    counter?: CatalogRefreshProgress["counter"],
  ) => {
    const now = new Date().toISOString();
    if (phase !== next) {
      phase = next;
      phaseStartedAt = now;
    }
    try {
      options.onProgress?.({
        phase,
        phaseStartedAt,
        lastProgressAt: now,
        step: { current: stepFor[next], total: CATALOG_REFRESH_STEP_TOTAL },
        ...(counter === undefined ? {} : { counter }),
      });
    } catch {
      /* diagnostic observer */
    }
  };
  try {
    options.signal?.throwIfAborted();
    const beforeBuild = readProductionActivationSnapshot(db);
    assert.equal(beforeBuild.head.state, "healthy", "Production refresh requires a healthy selection");
    const configured = structuredClone(configuration.candidate);
    assert.equal(
      resolve(configured.directory),
      join(dirname(handle.userPath), "components", configured.generationId),
      "Candidate destination is outside the owned component store",
    );
    assert(
      !readRetiredComponentIds(db).has(configured.generationId),
      "Candidate is already historical or has an open activation",
    );
    const verifiedKeys = options.verifiedCatalogKeys && new Set(options.verifiedCatalogKeys);
    await assertRoomForUpdate(db, handle, verifiedKeys);
    options.signal?.throwIfAborted();
    const buildStarted = performance.now();
    progress("staging", { completed: 0, total: configured.bulkItem.compressed_size, unit: "bytes" });
    const built = await buildProductionCandidate(
      { ...configured, signal: options.signal },
      {
        retainProof: true,
        onRecordsStaged: (_records, bytes) =>
          progress("staging", { completed: bytes, total: configured.bulkItem.compressed_size, unit: "bytes" }),
        onStep: (step, counter) =>
          progress(step, counter === undefined ? undefined : { ...counter, unit: "records" }),
        onStage: options.onPerformanceStage,
      },
    );
    candidateLease = built.proof;
    observeStartup(options.onPerformanceStage, "candidate-build-total", buildStarted);
    assert(candidateLease, "Candidate builder did not retain its verified proof");
    options.fault?.("after-build");
    await setImmediate();
    options.signal?.throwIfAborted();
    for (let attempt = 0; ; attempt++) {
      const closureStarted = performance.now();
      progress("linking");
      captured = await capturedClosure(db, handle, verifiedKeys);
      observeStartup(options.onPerformanceStage, "closure-capture", closureStarted);
      options.fault?.("after-closure");
      options.signal?.throwIfAborted();
      assert.deepEqual(captured.snapshot.head, beforeBuild.head, "Catalog selection changed during candidate build");
      assert.equal(captured.snapshot.reference.gateState, "healthy", "Production writer gate unavailable");
      assert.equal(
        captured.snapshot.reference.gateRevision,
        beforeBuild.reference.gateRevision,
        "Catalog writer gate changed during refresh",
      );
      const alreadyRegistered = captured.closure.components.find((c) => c.generationId === built.manifest.generationId);
      if (alreadyRegistered) {
        assert.equal(alreadyRegistered.kind, "candidate", "Generation ID reused for a legacy component");
        assert(alreadyRegistered.kind === "candidate");
        assert.deepEqual(alreadyRegistered.manifest, built.manifest, "Generation ID reused for different content");
        if (captured.composition.currentGenerationId === built.manifest.generationId) {
          const reader = await openProductionCompositionReadStore(handle);
          try {
            const read = await reader.acquire();
            read.release();
          } finally {
            reader.close();
          }
          assert.deepEqual(readProductionActivationSnapshot(db), captured.snapshot, "Stale unchanged refresh");
          completed = true;
          return { snapshotId: built.manifest.source.snapshotId, reusedActiveSnapshot: true };
        }
        const priorJobs = db
          .prepare(`SELECT j.state FROM catalog_activation_jobs j
            JOIN catalog_dependency_sets s ON s.set_id=j.set_id WHERE s.generation_id=?`)
          .pluck()
          .all(built.manifest.generationId);
        assert(
          priorJobs.length > 0 && priorJobs.every((state) => state === "cancelled"),
          "Candidate is already historical or has an open activation",
        );
      }
      input = {
        ...planProductionRetention({
          db,
          userPath: handle.userPath,
          composition: captured.composition,
          components: captured.closure.components,
          next: {
            kind: "candidate",
            generationId: built.manifest.generationId,
            manifest: built.manifest,
            lease: candidateLease,
          },
        }),
        currentGenerationId: built.manifest.generationId,
      };
      assertRetentionFits(input.components.length);
      try {
        progress("validating", { completed: built.manifest.inspection.records, unit: "records" });
        assert.deepEqual(
          readProductionActivationSnapshot(db),
          captured.snapshot,
          "Stale production preparation",
        );
        const prepareStarted = performance.now();
        prepared = prepareProductionCompositionActivation(db, input);
        observeStartup(options.onPerformanceStage, "activation-prepare", prepareStarted);
        assert.deepEqual(readProductionActivationSnapshot(db), captured.snapshot, "Stale production preparation");
        options.fault?.("after-preparation");
        await setImmediate();
        options.signal?.throwIfAborted();
        progress("activating");
        if (options.cachedOnly) {
          const publishStarted = performance.now();
          publishVerifiedProductionComposition(db, prepared, input);
          observeStartup(options.onPerformanceStage, "activation-publish", publishStarted);
        } else {
          const switchStarted = performance.now();
          pending = switchProductionActivation(db, prepared);
          observeStartup(options.onPerformanceStage, "activation-switch", switchStarted);
          options.fault?.("after-switch");
          // A committed switch must complete smoke even if cancellation arrives.
          const smokeStarted = performance.now();
          completeProductionCompositionSmoke(db, pending, input);
          observeStartup(options.onPerformanceStage, "activation-smoke", smokeStarted);
          options.fault?.("after-smoke");
        }
      } catch (error) {
        if (
          pending ||
          attempt !== 0 ||
          !(error instanceof assert.AssertionError) ||
          error.operator !== "deepStrictEqual" ||
          !isDeepStrictEqual(error.expected, captured.snapshot)
        )
          throw error;
        const latest = readProductionActivationSnapshot(db);
        const { referenceEpoch } = latest.reference;
        if (
          BigInt(referenceEpoch) <= BigInt(captured.snapshot.reference.referenceEpoch) ||
          !isDeepStrictEqual(latest, {
            ...captured.snapshot,
            reference: { ...captured.snapshot.reference, referenceEpoch },
          })
        )
          throw error;
        // The sealed candidate is still guarded. Recapture the closure and remap every live reference.
        if (prepared) {
          const stale = prepared;
          prepared = undefined;
          cancelProductionActivation(db, stale);
        }
        captured.closure.close();
        captured = undefined;
        continue;
      }
      completed = true;
      return { snapshotId: built.manifest.source.snapshotId, reusedActiveSnapshot: false };
    }
  } catch (error) {
    if (pending) {
      try {
        if (readProductionActivationSnapshot(db).head.state === "pending-smoke")
          completeProductionCompositionSmoke(db, pending, input!);
      } catch {
        if (readProductionActivationSnapshot(db).head.state === "pending-smoke")
          blockProductionActivation(db, pending, "Production refresh smoke failed; explicit recovery required");
      }
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { activationCommitted: true });
    }
    if (prepared) cancelProductionActivation(db, prepared);
    throw error;
  } finally {
    candidateLease?.release();
    captured?.closure.close();
    if (completed) await deleteRetiredComponentFiles(db, handle.userPath);
    db.close();
  }
}
/** A validated terminal receipt and clean exit are both required. */
export function runProductionMaintenanceWorker(
  job: ProductionMaintenanceJob,
  options: ProductionMaintenanceOptions = {},
) {
  options.signal?.throwIfAborted();
  return new Promise<Result>((resolveResult, reject) => {
    const sourceRuntime = import.meta.url.endsWith(".ts");
    // Only the startup recovery owner may consume the admission proof; a later
    // refresh, backup or manual recovery job always validates its own connection.
    const startupValidation =
      job.kind === "recover" ? catalogStartupValidationProofForWorker(job.handle.startupValidation) : undefined;
    // Backup, recovery and rules-data keep their own full checks.
    const verifiedCatalogKeys = job.kind === "refresh" ? options.verifiedCatalogKeys : undefined;
    const workerJob = structuredClone(job);
    delete workerJob.handle.startupValidation;
    const worker = new Worker(
      `const {workerData}=require('node:worker_threads');
      ${sourceRuntime ? "import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);})" : "import(workerData.entry)"}.catch(error=>{throw error;});`,
      {
        eval: true,
        ...(sourceRuntime ? {} : { execArgv: [] }),
        workerData: {
          entry: new URL(`./catalog-production-maintenance-worker.${sourceRuntime ? "ts" : "js"}`, import.meta.url).href,
          job: workerJob,
          ...(startupValidation ? { startupValidation } : {}),
          ...(verifiedCatalogKeys?.length ? { verifiedCatalogKeys } : {}),
        },
      },
    );
    let result: Result | undefined,
      failure: Error | undefined,
      terminal = false;
    const cancel = () => worker.postMessage("cancel");
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    worker.on("message", (message: unknown) => {
      if (terminal || !message || typeof message !== "object") return;
      const value = message as {
        kind?: unknown;
        progress?: unknown;
        result?: unknown;
        error?: unknown;
        capacity?: unknown;
        activationCommitted?: unknown;
        stage?: unknown;
        milliseconds?: unknown;
      };
      if (value.kind === "performance" && typeof value.stage === "string" && typeof value.milliseconds === "number") {
        try { options.onPerformanceStage?.(value.stage, value.milliseconds); } catch { /* Diagnostic only. */ }
      } else if (value.kind === "verifying") {
        try {
          options.onVerifying?.();
        } catch {
          /* diagnostic observer */
        }
      } else if (value.kind === "progress") {
        const parsed = catalogRefreshProgressSchema.safeParse(value.progress);
        if (parsed.success) {
          try {
            options.onProgress?.(parsed.data);
          } catch {
            /* diagnostic observer */
          }
        }
      } else if (value.kind === "result") {
        terminal = true;
        const parsed = (
          job.kind === "refresh" || job.kind === "rules-data"
            ? refreshResult
            : job.kind === "backup"
              ? backupResult
              : job.kind === "managed-backup"
                ? managedBackupResult
                : job.kind === "backup-review"
                  ? backupReviewResult
                  : recoveredResult
        ).safeParse(value.result);
        if (parsed.success) result = parsed.data;
        else failure = new Error("Invalid production worker receipt");
      } else if (value.kind === "error") {
        terminal = true;
        const capacity =
          value.capacity === undefined ? undefined : conversionCapacityDetailsSchema.safeParse(value.capacity);
        const base =
          capacity?.success && !capacity.data.sufficient
            ? new InsufficientConversionCapacityError(capacity.data)
            : new Error(typeof value.error === "string" ? value.error : "Production worker failed");
        failure = Object.assign(base, { activationCommitted: value.activationCommitted === true });
      }
    });
    worker.on("error", (error) => {
      failure = error;
    });
    worker.on("exit", (code) => {
      options.signal?.removeEventListener("abort", cancel);
      if (code !== 0 || failure || !result)
        reject(failure ?? new Error(`Production worker stopped (${code}) before completion; recovery may be required`));
      else resolveResult(result);
    });
  });
}
export async function executeProductionMaintenanceJob(
  job: ProductionMaintenanceJob,
  options: ProductionMaintenanceOptions = {},
): Promise<Result> {
  if (job.kind === "refresh") {
    const configuration = job.configuration.source === "latest-scryfall"
      ? { candidate: await prepareLatestProductionCandidate(job.handle.userPath, job.configuration.candidate, options) }
      : job.configuration;
    return refreshProductionComposition(job.handle, configuration, { ...options, cachedOnly: job.cachedOnly });
  }
  if (job.kind === "rules-data") {
    const db = openUser(job.handle);
    let archiveGuard: ReturnType<typeof openCatalogFileGuard> | undefined;
    try {
      if (job.configuration.archive) archiveGuard = openCatalogFileGuard(job.configuration.archive.path);
      const head = readProductionActivationSnapshot(db).head;
      assert.equal(head.state, "healthy", "Rules-data refresh requires a healthy selection");
      const result = await refreshCommanderFacts({ ...job.configuration, ...options,
        main: { sqlite: db, db: drizzle(db, { schema }), close() {} },
        beforeActivation() {
          archiveGuard?.assertHeld();
          const current = readProductionActivationSnapshot(db);
          assert.deepEqual(current.head, head, "Catalog selection changed during rules refresh");
          assert.equal(current.reference.gateState, "healthy", "Production writer gate unavailable");
        },
      });
      return { snapshotId: result.snapshotId, reusedActiveSnapshot: result.reusedActiveSnapshot };
    } finally { archiveGuard?.close(); db.close(); }
  }
  if (job.kind === "recover") {
    await recoverProductionComposition(job.handle, options.onPerformanceStage);
    return { recovered: true };
  }
  if (job.kind === "backup-review") {
    return await probeProductionCompositionBackupDestinationWithFingerprint(
      { ...job.handle, destinationDirectory: job.target },
      options.signal,
    );
  }
  if (job.kind === "managed-backup") {
    const inventory = await readInventory(job.context);
    if (inventory.journal?.stage !== "created") {
      // Finish any pending predecessor or abandoned candidate before copying another backup.
      const settled = await reconcileManagedBackup(job.context, {}, { signal: options.signal });
      if (settled.status === "pending")
        throw new Error(`A previous managed backup needs attention before another can run. ${settled.notice}`);
      // Refuse before any candidate container is created: a short drive would
      // otherwise leave an abandoned candidate for every attempt.
      const { capacity } = await probeProductionCompositionBackupDestinationWithFingerprint(
        { ...job.handle, destinationDirectory: join(job.context.destinationDirectory, `${randomUUID()}.bundle`) },
        options.signal,
      );
      if (!capacity.sufficient) throw new InsufficientConversionCapacityError(capacity);
      await copyProductionManagedBackup(job.context, job.handle, { signal: options.signal });
    }
    // A copied candidate cannot carry the caller's callback across the worker boundary.
    if (options.onVerifying) options.onVerifying();
    else parentPort?.postMessage({ kind: "verifying" });
    const result = await verifyProductionManagedBackup(job.context, job.handle, { signal: options.signal });
    return {
      backupPath: result.productionBackup.backupPath,
      databaseSha256: result.productionBackup.databaseSha256,
      bundleFormat: result.productionBackup.bundleFormat,
      bundleId: result.productionBackup.bundleId,
      managedReplacement: mapManagedRetirement(result),
    };
  }
  assert.equal(job.kind, "backup", "Unsupported production maintenance job");
  const manifest = await createProductionCompositionBackup({
    ...job.handle,
    destinationDirectory: job.destination,
    signal: options.signal,
  });
  return {
    backupPath: job.destination,
    databaseSha256: manifest.userSha256,
    bundleFormat: manifest.format,
    bundleId: catalogEvidenceSha256(manifest),
  };
}
export function createProductionCatalogMaintenanceStore(
  handleInput: Handle,
  configurationInput?: ProductionRefreshConfiguration,
  rulesConfigurationInput?: ProductionRulesDataConfiguration,
  // Application-owned reader: reuse its guarded proof; maintenance never closes it.
  readerForStatus?: () => CatalogReadStore,
  latestSourceOptions?: Pick<LatestProductionSourceOptions, "client" | "now">,
  diagnostics?: ProductionMaintenanceDiagnostics,
): CatalogMaintenanceStore & { close(): void; prepareStatusConnection(): void } {
  const handle = structuredClone(handleInput),
    configuration = structuredClone(configurationInput);
  if (handleInput.startupValidation) handle.startupValidation = handleInput.startupValidation;
  const rulesConfiguration = structuredClone(rulesConfigurationInput);
  let readerPromise: ReturnType<typeof openProductionCompositionReadStore> | undefined;
  let closed = false;
  let statusDatabase: Database.Database | undefined;
  let statusSchemaVersion: unknown;
  // One bounded entry: the review cache is keyed by the measured source
  // fingerprint, never by destination, and expires with the review seal lifetime.
  let reviewSourceCache: { source: ProductionBackupReviewSource; expiresAtMs: number } | undefined;
  // The production store's identity metadata is immutable, so a check lives for
  // this running session only and retires when its snapshot is no longer active.
  let lastCheck: { snapshotId: string; check: CatalogUpdateCheck } | null = null;
  const invalidateReviewSource = () => {
    reviewSourceCache = undefined;
  };
  // Store-private one-time seals; no caller can mint or extend this authority.
  const reviews = new WeakMap<
    BackupDestinationReview,
    { directory: string; identity: DirectoryIdentity; expiresAtMs: number }
  >();
  const available = () => assert(!closed, "Production maintenance store closed");
  // Full schema/integrity validation belongs to connection startup, as it does
  // for ordinary readers. Status still checks the live schema and identity.
  const statusUser = () => {
    available();
    if (!statusDatabase) {
      statusDatabase = openUser(handle, diagnostics?.onPerformanceStage, "status");
      statusSchemaVersion = statusDatabase.pragma("schema_version", { simple: true });
    }
    assert.equal(statusDatabase.pragma("schema_version", { simple: true }), statusSchemaVersion,
      "Production maintenance user schema changed since startup");
    assert.equal(readProductionActivationSnapshot(statusDatabase).reference.storeId, handle.controls.storeId,
      "Production maintenance user store identity changed");
    return statusDatabase;
  };
  const readOwner = async () => {
    available();
    if (!readerForStatus) {
      readerPromise ??= openProductionCompositionReadStore(handle).catch(error => {
        readerPromise = undefined;
        throw error;
      });
    }
    const reader = readerForStatus ? readerForStatus() : await readerPromise!;
    available();
    return reader;
  };
  async function readActiveSource() {
    const lease = await (await readOwner()).acquire();
    try {
      return lease.connection.sqlite.prepare(`
        SELECT id, source_schema, content_sha256, provider_updated_at
        FROM source_snapshots WHERE id=? AND provider=? AND feed=?
      `).get(lease.sourceSnapshotId, SCRYFALL_CATALOG_PROVIDER, SCRYFALL_ALL_CARDS_FEED) as
        | { id: string; source_schema: string; content_sha256: string; provider_updated_at: string | null }
        | undefined;
    } finally {
      lease.release();
    }
  }
  const isOlderSchema = (sourceSchema: string) =>
    sourceSchema !== SCRYFALL_CATALOG_SOURCE_SCHEMA &&
    knownNormalizationVersion(sourceSchema, "scryfall-card-object-v", SCRYFALL_CATALOG_SOURCE_SCHEMA);
  async function unchangedRefresh(configuration: ProductionRefreshConfiguration, options: Parameters<CatalogMaintenanceStore["refresh"]>[0]) {
    options.signal?.throwIfAborted();
    if (!readerForStatus && !readerPromise) return undefined;
    const snapshot = readProductionActivationSnapshot(statusUser());
    assert.equal(snapshot.head.state, "healthy", "Production refresh requires a healthy selection");
    const selected = statusUser().prepare("SELECT generation_id FROM catalog_dependency_sets WHERE set_id=?")
      .get(snapshot.head.activeSetId!) as { generation_id: string };
    if (selected.generation_id !== configuration.candidate.generationId) return undefined;
    const reader = await readOwner();
    const lease = await reader.acquire();
    try {
      available();
      const current = productionCandidateFromRead(lease, handle.userPath);
      if (!current || current.manifest.generationId !== configuration.candidate.generationId) return undefined;
      const before = readProductionActivationSnapshot(statusUser());
      assert.equal(before.head.state, "healthy", "Production refresh requires a healthy selection");
      assert.deepEqual(
        [before.reference.storeId, before.reference.referenceEpoch, before.reference.gateRevision,
          before.head.activeSetId, before.head.sequence, before.reference.gateState],
        [lease.storeId, lease.referenceEpoch, lease.gateRevision, lease.dependencySetId, lease.activationSequence, "healthy"],
        "Stale unchanged refresh response",
      );
      assert.equal(resolve(configuration.candidate.directory),
        join(dirname(handle.userPath), "components", current.manifest.generationId),
        "Candidate destination is outside the owned component store");
      assert.equal(current.identity.path, join(resolve(configuration.candidate.directory), "catalog.sqlite"),
        "Configured archive does not identify the current guarded candidate");
      const now = new Date().toISOString();
      try { options.onProgress?.({ phase: "validating", phaseStartedAt: now, lastProgressAt: now }); }
      catch { /* diagnostic observer */ }
      const requested = await openProductionCandidateInput({ ...configuration.candidate, signal: options.signal });
      try {
        assert.equal(current.manifest.fingerprint, requested.fingerprint, "Published candidate input/version mismatch");
        assert.deepEqual(current.manifest.source, requested.source, "Current candidate source differs from configured archive");
        requested.archiveGuard.assertHeld();
        // No caller-provided manifest or receipt substitutes for the live guarded proof.
        productionCandidateFromRead(lease, handle.userPath);
        available();
        options.signal?.throwIfAborted();
        assert.deepEqual(readProductionActivationSnapshot(statusUser()), before, "Stale unchanged refresh");
        return { snapshotId: current.manifest.source.snapshotId, reusedActiveSnapshot: true };
      } finally { requested.archiveGuard.close(); }
    } finally { lease.release(); }
  }
  return {
    // Initialize this owner's independent native connection before catalog scans.
    // This performs the full validator; it supplies no reusable proof to peers.
    prepareStatusConnection() {
      statusUser();
    },
    async reviewBackupDestination(directory, options = {}) {
      const signal = options.signal;
      available();
      signal?.throwIfAborted();
      const requested = absoluteLocalConversionPath(directory);
      await plainPath(requested, "directory");
      signal?.throwIfAborted();
      const canonical = await realpath(requested);
      assert.equal(canonical.toLowerCase(), requested.toLowerCase(), "Backup review path is not canonical");
      assertUserChosenBackupDirectory(canonical);
      const target = join(canonical, `${randomUUID()}.bundle`);
      const before = await directoryIdentity(canonical);
      signal?.throwIfAborted();
      let capacity: Awaited<ReturnType<typeof reuseProductionBackupReviewSource>>;
      const cached = reviewSourceCache;
      if (cached && Date.now() < cached.expiresAtMs) {
        // A hit still re-proves destination path/overlap/absence, every cheap
        // source identity and fresh capacity; only worker startup and DB open
        // are skipped.
        capacity = await reuseProductionBackupReviewSource(
          { ...handle, destinationDirectory: target },
          cached.source,
          signal,
        );
        if (capacity) diagnostics?.onBackupReviewSource?.("cache");
      }
      if (!capacity) {
        signal?.throwIfAborted();
        // Native closure work runs in the maintenance worker so HTTP is not blocked.
        const result = backupReviewResult.parse(
          await runProductionMaintenanceWorker(
            { kind: "backup-review", handle, directory: canonical, target },
            { signal },
          ),
        );
        capacity = result.capacity;
        reviewSourceCache = {
          source: result.source,
          expiresAtMs: Date.now() + backupReviewLifetimeMs,
        };
        diagnostics?.onBackupReviewSource?.("worker");
      }
      signal?.throwIfAborted();
      const after = await directoryIdentity(canonical);
      assert(sameDirectoryIdentity(before, after), "Backup destination changed during review");
      available();
      signal?.throwIfAborted();
      const expiresAtMs = Date.now() + backupReviewLifetimeMs;
      const review: BackupDestinationReview = Object.freeze({
        directory: canonical,
        capacity: Object.freeze({ ...capacity }),
        expiresAt: new Date(expiresAtMs).toISOString(),
      });
      // Public view is frozen; internal identity/expiry metadata is a private clone.
      reviews.set(review, { directory: canonical, identity: { ...after }, expiresAtMs });
      return review;
    },
    close() {
      closed = true;
      invalidateReviewSource();
      if (statusDatabase?.open) statusDatabase.close();
      void readerPromise?.then(
        (reader) => reader.close(),
        () => undefined,
      );
    },
    async recover() {
      available();
      invalidateReviewSource();
      await runProductionMaintenanceWorker(
        { kind: "recover", handle },
        { onPerformanceStage: diagnostics?.onPerformanceStage },
      );
    },
    async status() {
      available();
      const snapshot = readProductionActivationSnapshot(statusUser());
      if (snapshot.head.state !== "healthy")
        return {
          active: null,
          availability: snapshot.head.state === "unselected" ? "unavailable" : snapshot.head.state,
          check: null,
        };
      try {
        const reader = await readOwner();
        const lease = await reader.acquire();
        try {
          const row = lease.connection.sqlite
            .prepare(`SELECT provider,feed,provider_updated_at,retrieved_at,content_sha256
            FROM source_snapshots WHERE id=?`)
            .get(lease.sourceSnapshotId) as {
            provider: string;
            feed: string;
            provider_updated_at: string | null;
            retrieved_at: string;
            content_sha256: string;
          };
          assert(row, "Missing authoritative maintenance source");
          return {
            availability: "healthy",
            active: {
              snapshotId: lease.sourceSnapshotId,
              provider: row.provider,
              feed: row.feed,
              providerUpdatedAt: row.provider_updated_at,
              retrievedAt: row.retrieved_at,
              contentSha256: row.content_sha256,
              distinctCardNames: countCatalogCardNames(lease.connection),
            },
            check: lastCheck && lastCheck.snapshotId === lease.sourceSnapshotId ? lastCheck.check : null,
          };
        } finally {
          lease.release();
        }
      } catch (error) {
        const snapshot = readProductionActivationSnapshot(statusUser());
        if (snapshot.head.state !== "healthy")
          return {
            active: null,
            availability: snapshot.head.state === "unselected" ? "unavailable" : snapshot.head.state,
            check: null,
          };
        throw error;
      }
    },
    async check() {
      available();
      // Read the pins through the guarded reader, then release it before the one
      // network request so a check never holds a catalog lease.
      const reader = await readOwner();
      const lease = await reader.acquire();
      let pins: { snapshotId: string; providerUpdatedAt: string | null } | null;
      try {
        const row = lease.connection.sqlite
          .prepare("SELECT id,provider_updated_at FROM source_snapshots WHERE id=?")
          .get(lease.sourceSnapshotId) as { id: string; provider_updated_at: string | null } | undefined;
        pins = row ? { snapshotId: row.id, providerUpdatedAt: row.provider_updated_at } : null;
      } finally {
        lease.release();
      }
      available();
      const check = await checkScryfallCatalog({
        active: pins,
        ...(latestSourceOptions?.client ? { client: latestSourceOptions.client } : {}),
        ...(latestSourceOptions?.now ? { now: latestSourceOptions.now } : {}),
      });
      if (pins) lastCheck = { snapshotId: pins.snapshotId, check };
      return check;
    },
    async needsNormalizationRestage() {
      const active = await readActiveSource();
      return !!active && isOlderSchema(active.source_schema);
    },
    async refresh(options) {
      available();
      invalidateReviewSource();
      assert(configuration, options.cachedOnly
        ? "The active catalog has no configured cached archive"
        : "Production refresh requires an explicitly configured verified archive");
      assert.equal(readProductionActivationSnapshot(statusUser()).head.state, "healthy", "Production refresh requires a healthy selection");
      let requested = configuration;
      if (options.cachedOnly) {
        const active = await readActiveSource();
        assert(active, "Active catalog source is unavailable");
        if (!isOlderSchema(active.source_schema)) return { snapshotId: active.id, reusedActiveSnapshot: true };
        const candidate = configuration.candidate;
        requested = { candidate: await prepareCachedProductionCandidate(handle.userPath, {
          ...candidate,
          ...(configuration.source ? { minimumRecords: candidate.minimumRecords ?? 100_000 } : {}),
        }, active, options.signal) };
      } else if (configuration.source === "latest-scryfall") {
        const downloadStarted = performance.now();
        requested = { candidate: await prepareLatestProductionCandidate(handle.userPath, configuration.candidate, { ...latestSourceOptions, ...options }) };
        observeStartup(diagnostics?.onPerformanceStage, "refresh-download", downloadStarted);
      }
      available();
      options.signal?.throwIfAborted();
      const unchanged = await unchangedRefresh(requested, options);
      if (unchanged) return refreshResult.parse(unchanged);
      // Only a reader that already exists can vouch for files; never open one for this.
      const reader = readerForStatus || readerPromise ? await readOwner() : undefined;
      return refreshResult.parse(
        await runProductionMaintenanceWorker({
          kind: "refresh", handle, configuration: requested, cachedOnly: options.cachedOnly,
        }, {
          ...options,
          onPerformanceStage: diagnostics?.onPerformanceStage,
          verifiedCatalogKeys: reader?.verifiedCatalogKeys?.(),
        }),
      );
    },
    async rulesStatus() {
      available();
      const db = statusUser();
      const result = commanderFactsStatus({ sqlite: db, db: drizzle(db, { schema }), close() {} });
      return { ...result, supported: result.supported && !!rulesConfiguration };
    },
    async refreshRulesData(options) {
      available();
      invalidateReviewSource();
      assert(rulesConfiguration, "Rules-data refresh requires an explicitly configured Oracle source");
      return refreshResult.parse(await runProductionMaintenanceWorker({ kind: "rules-data", handle, configuration: rulesConfiguration }, options));
    },
    async backup(destination, review, options = {}) {
      available();
      invalidateReviewSource();
      // Cancellation must win before a one-time reviewed directory is consumed.
      options.signal?.throwIfAborted();
      if (options.managedContext) {
        assert(review === undefined, "Managed replacement cannot use a one-time folder review");
        const target = absoluteLocalConversionPath(destination);
        assert.equal(
          dirname(target).toLowerCase(),
          options.managedContext.destinationDirectory.toLowerCase(),
          "Managed replacement destination is outside the enrolled folder",
        );
        available();
        options.signal?.throwIfAborted();
        return managedBackupResult.parse(
          await runProductionMaintenanceWorker(
            { kind: "managed-backup", handle, destination: target, context: options.managedContext },
            options,
          ),
        );
      }
      let target = destination;
      if (review !== undefined) {
        const sealed = reviews.get(review);
        assert(sealed, "Backup destination review is not valid for this maintenance store");
        assert(Date.now() < sealed.expiresAtMs, "Backup destination review expired");
        target = absoluteLocalConversionPath(destination);
        assert.equal(
          dirname(target).toLowerCase(),
          sealed.directory.toLowerCase(),
          "Backup destination is outside the reviewed directory",
        );
        // Claim synchronously before the first await: concurrent callers may not
        // both pass the same live seal and launch independent backups.
        reviews.delete(review);
        await plainPath(sealed.directory, "directory");
        assert(
          sameDirectoryIdentity(await directoryIdentity(sealed.directory), sealed.identity),
          "Backup destination directory changed after review",
        );
      }
      available();
      // Revalidate the reviewed directory before dispatch, then hand the exact
      // signal to the worker owner; it alone cancels and settles its child work.
      options.signal?.throwIfAborted();
      return backupResult.parse(await runProductionMaintenanceWorker({ kind: "backup", handle, destination: target }, options));
    },
  };
}
