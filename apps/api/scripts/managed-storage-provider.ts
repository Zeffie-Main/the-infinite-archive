// Trusted startup adapter for managed-backup storage observation and explicit
// folder enrollment.
//
// This module owns no renderer-supplied paths and never cleans or moves backup
// payloads itself. It binds the exact launched selection getter, derives the
// quarantine location on the destination volume, and persists only the user's
// enrollment choice. The managed coordinator owns publication and retirement.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { ManagedBackupRunContext } from "@mtg-tool/data";
import type {
  ManagedBackupEnrollmentStatus,
  ManagedBackupLocation,
  ManagedBackupStorageResult,
} from "@mtg-tool/shared";
import { z } from "zod";
import { type ManagedBackupContext, readManagedLastVerifiedAt } from "../../../packages/data/scripts/catalog-managed-backup.js";
import { readManagedBackupStorageSummary } from "../../../packages/data/scripts/catalog-managed-backup-inventory-worker.js";
import {
  type ManagedBackupVolumeStat,
  managedBackupVolumeLocation,
} from "../../../packages/data/scripts/catalog-managed-backup-volume.js";
import { plainFolderError } from "../src/backup-folder.js";
import type { AutomaticBackupSetting } from "../src/routes/shared.js";
import type { AppStorageLayout, StorageObservationProvider } from "../src/storage-observation.js";

const DESKTOP_ARGUMENTS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "[Environment]::GetFolderPath('Desktop')",
] as const;
const DESKTOP_TIMEOUT_MS = 15_000;
const DESKTOP_OUTPUT_LIMIT = 16 * 1024;
const TRASH_DIRECTORY_NAME = "Project Trash";
// D105: every move goes inside this one child of the Trash root so the user can
// select and delete a single folder.
const SAFE_TO_DELETE_DIRECTORY_NAME = "SAFE TO DELETE";
const ENROLLMENT_FORMAT = "mtg-tool-managed-backup-enrollment-v1" as const;
const ENROLLMENT_SUFFIX = ".managed-backup-enrollment.json";

export type SelectedBackupDirectorySetter = ((directory: string) => Promise<void>) & {
  getManagedBackupContext?(): Promise<Omit<ManagedBackupContext, "quarantineRoot">>;
  readonly selectionPath?: string;
};

export interface ManagedStorageProviderOptions {
  /** Trusted resolver; tests inject a pure fixture root. Receives the destination and returns the Trash root; the provider appends SAFE TO DELETE. */
  getQuarantineRoot?: (destinationDirectory: string) => string | Promise<string>;
  /** Reports the folder the provider read for this job, so the layout can skip it in "other". */
  onSelectedBackupDirectory?: (directory: string) => void;
}

export interface ManagedBackupEnrollmentOptions {
  /** Trusted resolver; tests inject a pure fixture root. Receives the destination and returns the Trash root; the provider appends SAFE TO DELETE. */
  resolveQuarantineRoot?: (destinationDirectory: string) => string | Promise<string>;
  now?: () => Date;
  /** Injected device reader for the volume warning; production reads `lstat().dev`. */
  volumeStat?: ManagedBackupVolumeStat;
}

export interface ManagedBackupEnrollmentService {
  status(): Promise<ManagedBackupEnrollmentStatus>;
  enroll(): Promise<ManagedBackupEnrollmentStatus>;
  unenroll(): Promise<ManagedBackupEnrollmentStatus>;
  contextFor(destinationDirectory: string): Promise<ManagedBackupRunContext | undefined>;
  /** Read-only volume comparison for a candidate folder the user has not enrolled. */
  backupLocation(destinationDirectory: string): Promise<ManagedBackupLocation>;
  autoBackupStatus(): Promise<AutomaticBackupSetting>;
  setAutoBackup(enabled: boolean): Promise<AutomaticBackupSetting>;
}

const destinationIdentitySchema = z.strictObject({
  dev: z.string().regex(/^\d+$/u),
  ino: z.string().regex(/^\d+$/u),
  birthtimeNs: z.string().regex(/^\d+$/u),
});
type DestinationIdentity = z.infer<typeof destinationIdentitySchema>;
const enrollmentRecordSchema = z.strictObject({
  format: z.literal(ENROLLMENT_FORMAT),
  version: z.literal(1),
  selectionPath: z.string().min(1).max(4096),
  destinationDirectory: z.string().min(1).max(4096),
  // Older records have only the path. New records also bind the folder's own
  // identity so reusing a path for a different folder is never a silent match.
  destinationIdentity: destinationIdentitySchema.optional(),
  quarantineRoot: z.string().min(1).max(4096),
  enrolledAt: z.string().refine((value) => Number.isFinite(Date.parse(value)), "Invalid enrollment time"),
  // Same record and format; absent means the default "off".
  autoBackup: z.boolean().optional(),
});
type EnrollmentRecord = z.infer<typeof enrollmentRecordSchema>;

function replacementInUse(folder: string): string {
  return `Replacement is on for ${folder}. Stop managing it first, then choose the new folder.`;
}
function sameDestinationIdentity(left: DestinationIdentity, right: DestinationIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}
async function readDestinationIdentity(path: string): Promise<DestinationIdentity> {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("The backup folder is not a plain local directory.");
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}

/**
 * The trusted app-owned folders already known by the selected production launch.
 * The controller receives this layout; it never derives paths itself. The
 * backup total is not a layout path: the provider measures the app's own sets
 * in the folder selected now.
 */
export function managedStorageLayout(options: {
  userStorePath: string;
  mediaDirectory: string;
  /** The provider's folder for the current job; null until it has read one. */
  currentBackupDirectory?: () => string | null;
}): AppStorageLayout {
  const storeRoot = dirname(options.userStorePath);
  return {
    userStore: options.userStorePath,
    catalogComponents: join(storeRoot, "components"),
    media: options.mediaDirectory,
    rulesStaging: join(storeRoot, "rules-data-staging"),
    storeRoot,
    ...(options.currentBackupDirectory ? { currentBackupDirectory: options.currentBackupDirectory } : {}),
    driveRoot: volumeRoot(options.userStorePath),
  };
}

/**
 * Build the read-only provider only when the exact launched selection exposes
 * its trusted descriptor getter. The quarantine location is derived per
 * destination when a job starts; creation performs no OS or filesystem work.
 */
export async function createManagedStorageObservationProvider(
  setter: SelectedBackupDirectorySetter | undefined,
  options: ManagedStorageProviderOptions = {},
): Promise<StorageObservationProvider | undefined> {
  if (!setter || typeof setter.getManagedBackupContext !== "function") return undefined;
  // A custom trusted resolver is the only supported route outside Windows; no
  // home-directory Desktop guess is made.
  if (!options.getQuarantineRoot && process.platform !== "win32") return undefined;

  // Capture the exact function and receiver at creation. Later property changes
  // on the setter cannot retarget a running or later job.
  const readDescriptor = setter.getManagedBackupContext.bind(setter);
  const resolveQuarantineRoot =
    options.getQuarantineRoot ?? ((destination: string) => resolveManagedQuarantineRoot(destination));

  return async function managedStorageObservationProvider(signal: AbortSignal): Promise<ManagedBackupStorageResult> {
    if (signal.aborted) throw abortError(signal);
    const descriptor = await readDescriptor();
    if (signal.aborted) throw abortError(signal);
    options.onSelectedBackupDirectory?.(descriptor.destinationDirectory);

    let quarantineRoot: string;
    try {
      const resolved = await resolveQuarantineRoot(descriptor.destinationDirectory);
      if (typeof resolved !== "string" || resolved.length === 0 || resolved.includes("\0"))
        throw new Error("The trusted quarantine root is not a usable path");
      quarantineRoot = safeToDeleteDirectory(resolved);
    } catch (error) {
      throw capabilityError(error);
    }
    if (signal.aborted) throw abortError(signal);

    // Clone caller-owned data, then add only the trusted root. The renderer cannot
    // supply enrollment, cleanup authority or a quarantine location.
    const context: ManagedBackupContext = {
      ...structuredClone(descriptor),
      quarantineRoot,
    };
    return readManagedBackupStorageSummary(context, { signal });
  };
}

/**
 * Persist one explicit enrollment for the current persisted selected folder.
 * Changing the selection later leaves the record, its state and every backup in
 * place; enrolling the new folder is refused until the old one is explicitly
 * released, and the release never reads the released folder or its pin.
 */
export function createManagedBackupEnrollmentService(
  setter: SelectedBackupDirectorySetter | undefined,
  options: ManagedBackupEnrollmentOptions = {},
): ManagedBackupEnrollmentService | undefined {
  if (!setter || typeof setter.getManagedBackupContext !== "function") return undefined;
  if (!options.resolveQuarantineRoot && process.platform !== "win32") return undefined;

  const readDescriptor = setter.getManagedBackupContext.bind(setter);
  const resolveQuarantineRoot =
    options.resolveQuarantineRoot ?? ((destination: string) => resolveManagedQuarantineRoot(destination));
  const now = options.now ?? (() => new Date());
  let active = false;
  // The selection path is known without reading the backup folder, so a release
  // still works when that folder (or its pin) is gone, even right after a restart.
  const knownSelectionPath = setter.selectionPath ? localAbsolute(setter.selectionPath, "Selection file") : undefined;

  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (active) throw new Error("A backup folder enrollment change is already in progress");
    active = true;
    try {
      return await work();
    } finally {
      active = false;
    }
  }

  async function readRecord(recordPath: string, selectionPath: string): Promise<EnrollmentRecord | undefined> {
    let info;
    try {
      info = await lstat(recordPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("The saved backup replacement setting is not a plain file; enroll the folder again.");
    if (!samePath(await realpath(recordPath), recordPath))
      throw new Error("The saved backup replacement setting traverses a link; enroll the folder again.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(recordPath, "utf8"));
    } catch {
      throw new Error("The saved backup replacement setting is unreadable; enroll the folder again.");
    }
    const record = enrollmentRecordSchema.safeParse(parsed);
    if (!record.success || !samePath(record.data.selectionPath, selectionPath))
      throw new Error("The saved backup replacement setting is invalid; enroll the folder again.");
    localAbsolute(record.data.destinationDirectory, "Saved backup destination");
    localAbsolute(record.data.quarantineRoot, "Saved Trash folder");
    return record.data;
  }

  async function writeRecord(recordPath: string, record: EnrollmentRecord): Promise<void> {
    let existing;
    try {
      existing = await lstat(recordPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw new Error("The saved backup replacement setting is not a plain file; refusing to replace it.");
    const temporary = `${recordPath}.${randomUUID()}.pending`;
    try {
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
      await rename(temporary, recordPath);
    } catch (error) {
      // The record is written before the rename, so a full disk must unlink it here.
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async function removeRecord(recordPath: string): Promise<void> {
    let info;
    try {
      info = await lstat(recordPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("The saved backup replacement setting is not a plain file; it was not changed.");
    await unlink(recordPath);
  }

  function recordPathFor(selectionPath: string): string {
    return join(dirname(selectionPath), `.${basename(selectionPath)}${ENROLLMENT_SUFFIX}`);
  }

  function enrolledStatus(record: EnrollmentRecord): ManagedBackupEnrollmentStatus {
    return {
      supported: true,
      enrolled: true,
      destinationDirectory: record.destinationDirectory,
      quarantineRoot: displayQuarantineRoot(record),
      enrolledAt: record.enrolledAt,
    };
  }

  /** Where replaced backups would go; a path decision only, nothing is created or read. */
  async function predictedQuarantine(destination: string): Promise<{ quarantineRoot?: string }> {
    try {
      return { quarantineRoot: safeToDeleteDirectory(await resolveQuarantineRoot(destination)) };
    } catch {
      return {};
    }
  }

  async function readStatus(): Promise<ManagedBackupEnrollmentStatus> {
    let descriptor: Omit<ManagedBackupContext, "quarantineRoot">;
    let selectionPath: string;
    try {
      descriptor = await readDescriptor();
      selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
    } catch (error) {
      // Deleted, unplugged or otherwise unreadable folders must not trap an
      // existing enrollment. Report it from the saved record so it can be released.
      if (knownSelectionPath) {
        try {
          const record = await readRecord(recordPathFor(knownSelectionPath), knownSelectionPath);
          if (record)
            return {
              supported: true,
              enrolled: true,
              destinationDirectory: record.destinationDirectory,
              quarantineRoot: record.quarantineRoot,
              enrolledAt: record.enrolledAt,
              reason: `The selected backup folder is unavailable: ${plainFolderError(error)} Stop managing ${record.destinationDirectory} first if you want to choose another folder.`,
            };
        } catch {
          // Fall through to the ordinary unavailable status.
        }
      }
      return {
        supported: true,
        enrolled: false,
        reason: `The selected backup folder is unavailable: ${plainFolderError(error)}`,
      };
    }
    let record: EnrollmentRecord | undefined;
    try {
      record = await readRecord(recordPathFor(selectionPath), selectionPath);
    } catch (error) {
      return {
        supported: true,
        enrolled: false,
        destinationDirectory: descriptor.destinationDirectory,
        reason: plainFolderError(error),
      };
    }
    if (!record)
      return {
        supported: true,
        enrolled: false,
        destinationDirectory: descriptor.destinationDirectory,
        ...(await predictedQuarantine(descriptor.destinationDirectory)),
      };
    // The saved record is the managed folder even when a different folder is now
    // selected. Report that folder and the exact action that releases it.
    if (!samePath(record.destinationDirectory, descriptor.destinationDirectory))
      return { ...enrolledStatus(record), reason: replacementInUse(record.destinationDirectory) };
    if (!record.destinationIdentity)
      return {
        ...enrolledStatus(record),
        reason: `The saved replacement setting predates folder identity checks. Stop managing ${record.destinationDirectory} first, then enroll it again.`,
      };
    try {
      if (!sameDestinationIdentity(record.destinationIdentity, await readDestinationIdentity(descriptor.destinationDirectory)))
        return { ...enrolledStatus(record), reason: replacementInUse(record.destinationDirectory) };
    } catch (error) {
      return {
        ...enrolledStatus(record),
        reason: `The backup folder could not be verified: ${plainFolderError(error)} Stop managing ${record.destinationDirectory} first if you want to choose another folder.`,
      };
    }
    let quarantineRoot: string;
    try {
      quarantineRoot = safeToDeleteDirectory(await resolveQuarantineRoot(descriptor.destinationDirectory));
    } catch (error) {
      return {
        ...enrolledStatus(record),
        reason: `The Trash folder could not be resolved: ${plainFolderError(error)} Stop managing ${record.destinationDirectory} first if you want to choose another folder.`,
      };
    }
    if (!matchesQuarantineRoot(record.quarantineRoot, quarantineRoot))
      return {
        supported: true,
        enrolled: false,
        destinationDirectory: descriptor.destinationDirectory,
        quarantineRoot,
        reason: "The backup folder's Trash location changed; enroll it again.",
      };
    return enrolledStatus(record);
  }

  // The live store sits beside the enrolled selection's pinned source file.
  // A missing descriptor or source leaves the relation explicitly unknown.
  async function backupLocationFor(destinationDirectory: string): Promise<ManagedBackupLocation> {
    try {
      const descriptor = await readDescriptor();
      const source = descriptor.protectedFiles.find((file) => file.role === "source");
      if (!source) return "unknown";
      return await managedBackupVolumeLocation(dirname(source.path), destinationDirectory, options.volumeStat);
    } catch {
      return "unknown";
    }
  }

  async function lastVerifiedAtFor(): Promise<string | undefined> {
    try {
      return await readManagedLastVerifiedAt(await readDescriptor());
    } catch {
      // An unreadable folder or record leaves the date unknown.
      return undefined;
    }
  }

  async function status(): Promise<ManagedBackupEnrollmentStatus> {
    const current = await readStatus();
    if (!current.supported || !current.destinationDirectory) return current;
    const lastVerifiedAt = await lastVerifiedAtFor();
    return {
      ...current,
      backupLocation: await backupLocationFor(current.destinationDirectory),
      ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    };
  }

  async function candidateLocation(destinationDirectory: string): Promise<ManagedBackupLocation> {
    try {
      const candidate = localAbsolute(destinationDirectory, "Backup folder");
      // A file, a missing path or a failed stat is not a comparable folder.
      if (!(await stat(candidate)).isDirectory()) return "unknown";
      return await backupLocationFor(candidate);
    } catch {
      return "unknown";
    }
  }

  function settingOf(record: EnrollmentRecord | undefined): AutomaticBackupSetting {
    return {
      supported: true,
      enabled: record?.autoBackup === true,
      ...(record ? {} : { reason: "No backup folder is enrolled." }),
    };
  }

  async function autoBackupStatus(): Promise<AutomaticBackupSetting> {
    let selectionPath: string;
    try {
      const descriptor = await readDescriptor();
      selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
    } catch (error) {
      // A deleted or unplugged folder must not hide the saved choice.
      if (!knownSelectionPath) return { supported: false, enabled: false, reason: plainFolderError(error) };
      selectionPath = knownSelectionPath;
    }
    try {
      return settingOf(await readRecord(recordPathFor(selectionPath), selectionPath));
    } catch (error) {
      return { supported: true, enabled: false, reason: plainFolderError(error) };
    }
  }

  return {
    status,
    backupLocation: candidateLocation,
    autoBackupStatus,
    async setAutoBackup(enabled) {
      return exclusive(async () => {
        let descriptor: Omit<ManagedBackupContext, "quarantineRoot"> | undefined;
        try {
          descriptor = await readDescriptor();
        } catch (error) {
          // A missing folder blocks turning the choice on, but must never trap
          // the user in "on" when they want to turn it off.
          if (!enabled && knownSelectionPath) {
            const record = await readRecord(recordPathFor(knownSelectionPath), knownSelectionPath);
            if (!record || record.autoBackup !== true) return settingOf(record);
            const next = { ...record, autoBackup: false };
            await writeRecord(recordPathFor(knownSelectionPath), next);
            return settingOf(next);
          }
          throw new Error(`The backup folder is unavailable; automatic backup was not changed. ${plainFolderError(error)}`);
        }
        const selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
        const record = await readRecord(recordPathFor(selectionPath), selectionPath);
        if (!record) throw new Error("Enroll a backup folder before turning on automatic backups.");
        if (enabled && !samePath(record.destinationDirectory, descriptor.destinationDirectory))
          throw new Error(replacementInUse(record.destinationDirectory));
        if ((record.autoBackup === true) === enabled) return settingOf(record);
        const next = { ...record, autoBackup: enabled };
        await writeRecord(recordPathFor(selectionPath), next);
        return settingOf(next);
      });
    },
    async enroll() {
      return exclusive(async () => {
        const descriptor = await readDescriptor();
        const destination = localAbsolute(descriptor.destinationDirectory, "Backup destination");
        const selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
        // An unreadable record cannot name a folder, so enrolling replaces it (as before);
        // backups of any earlier folder are never touched by a later enrollment.
        const existing = await readRecord(recordPathFor(selectionPath), selectionPath).catch(() => undefined);
        const destinationIdentity = await readDestinationIdentity(destination);
        // One folder at a time: a new folder is refused until the managed one is
        // explicitly released. The check happens before any Trash is created.
        if (existing) {
          if (!samePath(existing.destinationDirectory, destination))
            throw new Error(replacementInUse(existing.destinationDirectory));
          if (!existing.destinationIdentity)
            throw new Error(
              `The saved replacement setting predates folder identity checks. Stop managing ${existing.destinationDirectory} first, then enroll it again.`,
            );
          if (!sameDestinationIdentity(existing.destinationIdentity, destinationIdentity))
            throw new Error(replacementInUse(existing.destinationDirectory));
        }
        const quarantineRoot = safeToDeleteDirectory(await resolveQuarantineRoot(destination));
        await ensureQuarantineRoot(quarantineRoot, {
          destination,
          stateDirectory: localAbsolute(descriptor.stateDirectory, "Managed state directory"),
          selectionPath,
        });
        const record: EnrollmentRecord = {
          format: ENROLLMENT_FORMAT,
          version: 1,
          selectionPath,
          destinationDirectory: destination,
          destinationIdentity,
          quarantineRoot,
          enrolledAt: now().toISOString(),
          autoBackup: existing?.autoBackup === true,
        };
        await writeRecord(recordPathFor(selectionPath), record);
        return enrolledStatus(record);
      });
    },
    async unenroll() {
      return exclusive(async () => {
        let selectionPath: string;
        let destination: string | undefined;
        try {
          const descriptor = await readDescriptor();
          selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
          destination = descriptor.destinationDirectory;
        } catch (error) {
          // Release must not depend on the released folder or its pin still being
          // readable. The saved selection path is enough to remove the record.
          if (!knownSelectionPath) throw error;
          selectionPath = knownSelectionPath;
        }
        // Stop replacing only. The state, quarantine and every backup stay in place.
        await removeRecord(recordPathFor(selectionPath));
        return {
          supported: true,
          enrolled: false,
          ...(destination ? { destinationDirectory: destination } : {}),
        };
      });
    },
    async contextFor(destinationDirectory) {
      let descriptor: Omit<ManagedBackupContext, "quarantineRoot">;
      try {
        descriptor = await readDescriptor();
      } catch {
        // An unavailable selection cannot be the enrolled destination; the caller
        // decides what a missing or unreadable folder means.
        return undefined;
      }
      const selectionPath = localAbsolute(descriptor.selection.path, "Selection file");
      const requested = localAbsolute(destinationDirectory, "Backup destination");
      const record = await readRecord(recordPathFor(selectionPath), selectionPath);
      if (!record) return undefined;
      if (
        !samePath(record.destinationDirectory, requested) ||
        !samePath(record.destinationDirectory, descriptor.destinationDirectory)
      )
        return undefined;
      if (!record.destinationIdentity)
        throw new Error(
          `The saved replacement setting predates folder identity checks; stop managing ${record.destinationDirectory} and enroll it again.`,
        );
      if (!sameDestinationIdentity(record.destinationIdentity, await readDestinationIdentity(descriptor.destinationDirectory)))
        throw new Error(replacementInUse(record.destinationDirectory));
      const quarantineRoot = safeToDeleteDirectory(
        await resolveQuarantineRoot(descriptor.destinationDirectory),
      );
      if (!matchesQuarantineRoot(record.quarantineRoot, quarantineRoot))
        throw new Error("The backup folder's Trash location changed; enroll the folder again.");
      return { ...structuredClone(descriptor), quarantineRoot };
    },
  };
}

interface QuarantineLayout {
  destination: string;
  stateDirectory: string;
  selectionPath: string;
}

async function ensureQuarantineRoot(quarantineRoot: string, layout: QuarantineLayout): Promise<void> {
  const root = localAbsolute(quarantineRoot, "Trash folder");
  if (dirname(root) === root || dirname(dirname(root)) === dirname(root))
    throw new Error("The Trash folder cannot be a filesystem root");
  // root is the SAFE TO DELETE child; its parent is the owned Trash root. Both
  // are created on demand, and overlap checks use the owned root as before.
  const parent = dirname(root);
  for (const [label, path] of [
    ["backup folder", layout.destination],
    ["managed state", layout.stateDirectory],
    ["selection file", layout.selectionPath],
  ] as const)
    if (contains(parent, path) || contains(path, parent))
      throw new Error(`The Trash folder overlaps the ${label}.`);
  if (!samePath(volumeRoot(parent), volumeRoot(layout.destination)))
    throw new Error("The Trash folder must share the backup folder's local drive.");

  // Managed backups compare path-based volume roots, so the Desktop above the
  // Trash root must itself be real; a junction there could hide another drive.
  const grandparent = dirname(parent);
  const grandparentInfo = await lstat(grandparent, { bigint: true });
  if (!grandparentInfo.isDirectory() || grandparentInfo.isSymbolicLink())
    throw new Error("The Trash folder's grandparent is not a plain local directory.");
  if (!samePath(await realpath(grandparent), grandparent))
    throw new Error("The Trash folder's parent traverses a link.");

  let parentInfo;
  try {
    parentInfo = await lstat(parent, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await mkdir(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    parentInfo = await lstat(parent, { bigint: true });
  }
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink())
    throw new Error("The Trash folder is not a plain local directory.");
  if (!samePath(await realpath(parent), parent)) throw new Error("The Trash folder traverses a link.");

  let info;
  try {
    info = await lstat(root, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Creation happens only here, on an explicit enrollment.
    try {
      await mkdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    info = await lstat(root, { bigint: true });
  }
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("The SAFE TO DELETE folder is not a plain local directory.");
  if (!samePath(await realpath(root), root)) throw new Error("The SAFE TO DELETE folder traverses a link.");
}

/**
 * Resolve the conventional Trash location for a backup destination: the
 * Desktop Trash when both are on the same volume, otherwise a Trash folder at
 * that destination volume's root. This is a path decision only; nothing is
 * created or read here.
 */
export async function resolveManagedQuarantineRoot(
  destinationDirectory: string,
  options: { resolveDesktopTrashRoot?: () => string | Promise<string> } = {},
): Promise<string> {
  const destination = localAbsolute(destinationDirectory, "Backup destination");
  const desktopTrash = localAbsolute(
    await (options.resolveDesktopTrashRoot ?? readDefaultQuarantineRoot)(),
    "Desktop Trash",
  );
  if (basename(desktopTrash) !== TRASH_DIRECTORY_NAME)
    throw new Error(`The Desktop Trash must be named "${TRASH_DIRECTORY_NAME}".`);
  if (samePath(volumeRoot(desktopTrash), volumeRoot(destination))) return desktopTrash;
  return join(volumeRoot(destination), TRASH_DIRECTORY_NAME);
}

/** Resolve the conventional Windows Desktop Trash path without creating or reading it. */
export async function readDefaultQuarantineRoot(): Promise<string> {
  const desktop = (await readWindowsDesktop()).trim();
  if (!desktop || desktop.includes("\0") || !isAbsolute(desktop))
    throw new Error("Cannot resolve a plain local Windows Desktop");

  const absolute = resolve(desktop);
  if (!/^[A-Za-z]:[\\/]/u.test(absolute) || /^[\\/]{2}/u.test(absolute))
    throw new Error("Cannot resolve a plain local Windows Desktop");

  const info = await lstat(absolute);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Cannot resolve a plain local Windows Desktop");

  // realpath equality rejects links anywhere along the Desktop path. The Trash
  // child itself is deliberately left unopened and may be absent.
  const real = await realpath(absolute);
  if (real.toLowerCase() !== absolute.toLowerCase())
    throw new Error("Cannot resolve a plain local Windows Desktop");

  return join(absolute, TRASH_DIRECTORY_NAME);
}

function capabilityError(cause: unknown): Error {
  return new Error(
    "Managed backup storage observation is unavailable: the trusted quarantine root could not be resolved",
    { cause },
  );
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Managed storage observation was aborted");
  error.name = "AbortError";
  return error;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);
}

function safeToDeleteDirectory(trashRoot: string): string {
  const root = localAbsolute(trashRoot, "Trash folder");
  return basename(root) === SAFE_TO_DELETE_DIRECTORY_NAME ? root : join(root, SAFE_TO_DELETE_DIRECTORY_NAME);
}

// Records written before D105 stored the Trash root; accepting exactly its
// current resolved value keeps them working without trusting the stored path.
function matchesQuarantineRoot(stored: string, current: string): boolean {
  return samePath(stored, current) || samePath(stored, dirname(current));
}

// Status is read-only: a legacy record keeps its old path on disk, so report the
// child the next move actually uses without rewriting the record.
function displayQuarantineRoot(record: EnrollmentRecord): string {
  return basename(record.quarantineRoot) === SAFE_TO_DELETE_DIRECTORY_NAME
    ? record.quarantineRoot
    : safeToDeleteDirectory(record.quarantineRoot);
}

function contains(parent: string, child: string): boolean {
  const offset = relative(resolve(parent), resolve(child));
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function localAbsolute(path: string, label: string): string {
  if (!path || path.includes("\0") || !isAbsolute(path))
    throw new Error(`${label} must be an absolute local path.`);
  const absolute = resolve(path);
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/u.test(absolute) || /^[\\/]{2}/u.test(absolute))
      throw new Error(`${label} must be a local drive path.`);
    for (const part of absolute.slice(3).split(/[\\/]/u).filter(Boolean))
      if (part.includes(":") || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))
        throw new Error(`${label} contains an unsafe path segment.`);
  }
  return absolute;
}

function volumeRoot(path: string): string {
  const absolute = localAbsolute(path, "Path");
  if (process.platform === "win32") {
    const root = parse(absolute).root;
    if (!/^[A-Za-z]:[\\/]$/u.test(root)) throw new Error("A local drive path is required.");
    return root;
  }
  const root = parse(absolute).root;
  if (!root) throw new Error("A local volume path is required.");
  return root;
}

function readWindowsDesktop(): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      "powershell.exe",
      [...DESKTOP_ARGUMENTS],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: DESKTOP_TIMEOUT_MS,
        maxBuffer: DESKTOP_OUTPUT_LIMIT,
      },
      (error, stdout) => {
        if (error) {
          fail(new Error("Cannot resolve the Windows Desktop"));
          return;
        }
        done(stdout);
      },
    );
  });
}
