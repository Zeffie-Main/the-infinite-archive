import { randomUUID } from "node:crypto";
import { lstat, readdir, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type AppStorageDiskUse,
  type ManagedBackupStorageObservation,
  type ManagedBackupStorageResult,
  type ManagedBackupStorageStatus,
  managedBackupStorageResultSchema,
} from "@mtg-tool/shared";

export const STORAGE_OBSERVATION_UNCONFIGURED_REASON =
  "Managed backup storage observation is not configured for this installation";

const INVALID_SUMMARY_ERROR = "Managed storage observation returned an invalid summary";
const FALLBACK_FAILURE = "Managed storage observation failed";
const MAX_ERROR_LENGTH = 500;

/**
 * Trusted startup-bound observer. The provider owns filesystem/Core access and
 * child-process settlement; this process only coordinates one bounded job and
 * revalidates the shared report. It never receives a path or context.
 */
export type StorageObservationProvider = (signal: AbortSignal) => Promise<ManagedBackupStorageResult>;

/**
 * The app-owned folders the trusted wiring already knows. The controller never
 * discovers these from the environment, the selection file or renderer input.
 */
export interface AppStorageLayout {
  /** The user store file; its `-wal` and `-shm` sidecars count with it. */
  userStore: string;
  catalogComponents: string;
  media: string;
  rulesStaging: string;
  /** The app-owned store root whose remaining files make up "other". */
  storeRoot: string;
  /**
   * The backup folder selected at measurement time, or null when unknown. When
   * it sits inside the store root its bytes are excluded from "other" so the
   * same sets are not counted as both "backups" and "other".
   */
  currentBackupDirectory?: () => string | null;
  /** Volume root whose free space is reported. */
  driveRoot: string;
}

/**
 * Read-only measurement of one trusted layout. A missing, linked or unreadable
 * path is `null` (unknown); only a readable empty folder is zero.
 */
export async function measureAppStorage(layout: AppStorageLayout, signal?: AbortSignal): Promise<AppStorageDiskUse> {
  const [userStore, catalog, media, rules, other, driveFreeBytes] = await Promise.all([
    measureUserStore(layout.userStore, signal),
    measureDirectory(layout.catalogComponents, signal),
    measureDirectory(layout.media, signal),
    measureDirectory(layout.rulesStaging, signal),
    measureOther(layout, signal),
    measureDriveFree(layout.driveRoot),
  ]);
  // The backup total belongs to the provider's current folder, not this layout;
  // the controller fills it from the categories of the result it publishes.
  return { driveFreeBytes, kinds: { userStore, catalog, media, rules, backups: null, other } };
}

type StorageObservationStart =
  | { readonly status: "started"; readonly jobId: string }
  | { readonly status: "busy" }
  | { readonly status: "unsupported"; readonly reason: string }
  | { readonly status: "closed" };

type StorageObservationCancel =
  | { readonly status: "requested" }
  | { readonly status: "idle" }
  | { readonly status: "unsupported"; readonly reason: string }
  | { readonly status: "closed" };

export interface StorageObservationController {
  /** The current process-local observation state, without the support envelope. */
  readonly state: ManagedBackupStorageObservation;
  /** The strict shared status DTO returned by GET /api/system/storage/status. */
  readonly status: ManagedBackupStorageStatus;
  /** The owned job settlement promise, if a job is active. */
  readonly task: Promise<void> | undefined;
  isRunning(): boolean;
  start(): StorageObservationStart;
  cancel(): StorageObservationCancel;
  /** Abort the owned job and wait for the provider/child to settle. */
  close(): Promise<void>;
}

export function createStorageObservationController(
  provider: StorageObservationProvider | undefined,
  now: () => Date,
  layout?: AppStorageLayout,
): StorageObservationController {
  let observation: ManagedBackupStorageObservation = { state: "idle" };
  let activeJobId: string | undefined;
  let abort: AbortController | undefined;
  let task: Promise<void> | undefined;
  let cancelRequested = false;
  let closed = false;

  const status = (): ManagedBackupStorageStatus =>
    provider
      ? { supported: true, observation }
      : {
          supported: false,
          reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON,
          observation: { state: "idle" },
        };

  function start(): StorageObservationStart {
    if (closed) return { status: "closed" };
    if (!provider) return { status: "unsupported", reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON };
    if (activeJobId !== undefined) return { status: "busy" };

    const jobId = randomUUID();
    const controller = new AbortController();
    activeJobId = jobId;
    abort = controller;
    cancelRequested = false;
    // A new job never publishes the previous job's result while it runs.
    observation = {
      state: "running",
      jobId,
      startedAt: readNow(now),
      cancelRequested: false,
    };

    // Invoke the trusted provider before returning so an immediate cancel or
    // close reaches the signal its owned child is already observing.
    let invocation: Promise<ManagedBackupStorageResult>;
    try {
      invocation = provider(controller.signal);
    } catch (error) {
      invocation = Promise.reject(error);
    }
    const settled = invocation.then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    const work = Promise.resolve().then(async () => {
      let next: ManagedBackupStorageObservation;
      const outcome = await settled;
      if (activeJobId !== jobId) return;
      if (outcome.ok) {
        if (cancelRequested || controller.signal.aborted) {
          next = { state: "cancelled", completedAt: readNow(now) };
        } else {
          // Measure after the provider has read its backup folder so the
          // layout's current-folder getter skips exactly that folder.
          const measured = layout
            ? await measureAppStorage(layout, controller.signal).catch(() => undefined)
            : undefined;
          const providerResult = managedBackupStorageResultSchema.safeParse(outcome.result);
          if (!providerResult.success) {
            next = { state: "failed", error: INVALID_SUMMARY_ERROR, completedAt: readNow(now) };
          } else {
            // The provider measures the app's own sets in the folder selected
            // now, so this total follows a folder change with no stale path.
            const result = measured
              ? {
                  ...providerResult.data,
                  diskUse: {
                    ...measured,
                    kinds: { ...measured.kinds, backups: backupCategoryTotal(providerResult.data) },
                  },
                }
              : providerResult.data;
            next = { state: "succeeded", result, completedAt: readNow(now) };
          }
        }
      } else {
        next =
          cancelRequested || controller.signal.aborted
            ? { state: "cancelled", completedAt: readNow(now) }
            : { state: "failed", error: boundedFailure(outcome.error), completedAt: readNow(now) };
      }
      if (activeJobId !== jobId) return;
      observation = next;
      activeJobId = undefined;
      abort = undefined;
      task = undefined;
      cancelRequested = false;
    });
    task = work;
    return { status: "started", jobId };
  }

  function cancel(): StorageObservationCancel {
    if (closed) return { status: "closed" };
    if (!provider) return { status: "unsupported", reason: STORAGE_OBSERVATION_UNCONFIGURED_REASON };
    if (activeJobId === undefined || abort === undefined) return { status: "idle" };
    if (!cancelRequested) {
      cancelRequested = true;
      if (observation.state === "running") observation = { ...observation, cancelRequested: true };
      abort.abort();
    }
    // Deliberately keep the running state: cancellation is only published once
    // the provider or its owned child actually settles.
    return { status: "requested" };
  }

  async function close(): Promise<void> {
    if (!closed) {
      closed = true;
      abort?.abort();
    }
    await task;
  }

  return {
    get state() {
      return observation;
    },
    get status() {
      return status();
    },
    get task() {
      return task;
    },
    isRunning() {
      return activeJobId !== undefined;
    },
    start,
    cancel,
    close,
  };
}

function boundedFailure(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return (message || FALLBACK_FAILURE).slice(0, MAX_ERROR_LENGTH);
}

function readNow(now: () => Date): string {
  try {
    const value = now();
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  } catch {
    // A faulty clock must not strand a running job or reject its settlement.
  }
  return new Date().toISOString();
}

async function measureDriveFree(driveRoot: string): Promise<number | null> {
  try {
    const stats = await statfs(driveRoot);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

async function measureUserStore(userStore: string, signal?: AbortSignal): Promise<number | null> {
  signal?.throwIfAborted();
  let total: number;
  try {
    const info = await lstat(userStore);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    total = info.size;
  } catch {
    return null;
  }
  // SQLite sidecars belong to the user store even when the main file is quiet.
  for (const suffix of ["-wal", "-shm"] as const) {
    try {
      const info = await lstat(`${userStore}${suffix}`);
      if (info.isSymbolicLink() || !info.isFile()) return null;
      total += info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return total;
}

async function measureDirectory(directory: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return await sumDirectory(directory, signal);
  } catch {
    return null;
  }
}

async function sumDirectory(root: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const entries = await readdir(root, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(root, entry.name);
    // A link could leave the app's own storage or loop; report the kind unknown
    // rather than counting bytes that are not its own.
    if (entry.isSymbolicLink()) throw new Error("A linked folder cannot be measured");
    if (entry.isDirectory()) {
      total += await sumDirectory(path, signal);
      continue;
    }
    if (entry.isFile()) total += (await lstat(path)).size;
  }
  return total;
}

async function measureOther(layout: AppStorageLayout, signal?: AbortSignal): Promise<number | null> {
  const skipped = new Set(
    [
      layout.catalogComponents,
      layout.media,
      layout.rulesStaging,
      layout.userStore,
      `${layout.userStore}-wal`,
      `${layout.userStore}-shm`,
    ].map(normalizePath),
  );
  try {
    const currentBackupDirectory = layout.currentBackupDirectory?.() ?? null;
    if (currentBackupDirectory) skipped.add(normalizePath(currentBackupDirectory));
    const info = await lstat(layout.storeRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return await sumOther(layout.storeRoot, skipped, signal);
  } catch {
    return null;
  }
}

async function sumOther(root: string, skipped: Set<string>, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const entries = await readdir(root, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(root, entry.name);
    if (skipped.has(normalizePath(path))) continue;
    if (entry.isSymbolicLink()) throw new Error("A linked folder cannot be measured");
    if (entry.isDirectory()) total += await sumOther(path, skipped, signal);
    else if (entry.isFile()) total += (await lstat(path)).size;
  }
  return total;
}

function normalizePath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** The app's own backup sets in the provider's current folder; unrelated files are never summed. */
function backupCategoryTotal(result: ManagedBackupStorageResult): number {
  const { currentRecovery, pendingRetirement, interruptedCandidates, managedMetadata } = result.categories;
  return currentRecovery.bytes + pendingRetirement.bytes + interruptedCandidates.bytes + managedMetadata.bytes;
}
