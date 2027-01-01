import { lstat } from "node:fs/promises";
import { basename, parse, resolve } from "node:path";
import type { ManagedBackupRunContext } from "@mtg-tool/data";
import type { ManagedBackupEnrollmentStatus } from "@mtg-tool/shared";
import { plainFolderError } from "./backup-folder.js";

const SAFE_TO_DELETE = "SAFE TO DELETE";
const UNREADABLE_FOLDER_REASON =
  "The backup folder could not be checked, so no new backup was made and the old backup was kept.";

/** The trusted selection descriptor, without the Trash path the coordinator also needs. */
export type ManagedBackupDescriptor = Omit<ManagedBackupRunContext, "quarantineRoot">;

export interface ManagedBackupDescriptorSource {
  getManagedBackupContext?(): Promise<ManagedBackupDescriptor>;
}

export interface ManagedBackupStatusSource {
  status(): Promise<ManagedBackupEnrollmentStatus>;
}

export interface ManagedBackupContextSource extends ManagedBackupStatusSource {
  contextFor(destinationDirectory: string): Promise<ManagedBackupRunContext | undefined>;
}

export type ManagedBackupContextResolution =
  | { state: "resolved"; context: ManagedBackupRunContext; automatic: boolean }
  | { state: "refused"; reason: string }
  /** Whether this folder is managed is unknown; a start must stop instead of making an extra copy. */
  | { state: "unreadable"; reason: string }
  | { state: "none" };

export type ManagedBackupContextResolver = (
  destinationDirectory: string,
  status?: ManagedBackupEnrollmentStatus,
) => Promise<ManagedBackupContextResolution>;

/**
 * The one decision shared by status, both backup starts and the production
 * scheduler gate. An explicit enrollment wins; a stale record for another folder
 * falls through to automatic retirement; a record the service refuses (legacy,
 * changed identity or Trash location) is surfaced as a refusal so the UI keeps
 * its release controls and the starts do not silently take another path. A
 * folder that exists but could not be checked is "unreadable", never "none"; a
 * folder that does not exist yet holds no backup, so it keeps the plain copy.
 */
export async function resolveManagedBackupRunContext(
  destinationDirectory: string,
  enrollment: ManagedBackupContextSource,
  descriptorSource?: ManagedBackupDescriptorSource,
  status?: ManagedBackupEnrollmentStatus,
): Promise<ManagedBackupContextResolution> {
  let enrolled: ManagedBackupRunContext | undefined;
  try {
    enrolled = await enrollment.contextFor(destinationDirectory);
  } catch (error) {
    return { state: "refused", reason: plainFolderError(error) };
  }
  if (enrolled) return { state: "resolved", context: enrolled, automatic: false };
  if (!descriptorSource?.getManagedBackupContext) return { state: "none" };
  try {
    const automatic = await resolveAutomaticManagedBackupContext(
      destinationDirectory,
      descriptorSource,
      status ? { status: async () => status } : enrollment,
    );
    return automatic ? { state: "resolved", context: automatic, automatic: true } : { state: "none" };
  } catch {
    return (await isMissing(destinationDirectory))
      ? { state: "none" }
      : { state: "unreadable", reason: UNREADABLE_FOLDER_REASON };
  }
}

export function createManagedBackupContextResolver(
  enrollment: ManagedBackupContextSource,
  descriptorSource?: ManagedBackupDescriptorSource,
): ManagedBackupContextResolver {
  return (destinationDirectory, status) =>
    resolveManagedBackupRunContext(destinationDirectory, enrollment, descriptorSource, status);
}

/**
 * Phase 1 automatic retirement: resolve the coordinator context for the app's
 * configured folder even when the user never enrolled it. The Trash root is the
 * one the enrollment status already resolved for that drive; a different drive
 * is refused (Phase 4 owns cross-drive moves). An explicit enrollment still takes
 * precedence through `contextFor`, and one-time reviewed folders never reach here.
 */
export async function resolveAutomaticManagedBackupContext(
  destinationDirectory: string,
  descriptorSource: ManagedBackupDescriptorSource,
  statusSource: ManagedBackupStatusSource,
): Promise<ManagedBackupRunContext | undefined> {
  if (typeof descriptorSource.getManagedBackupContext !== "function") return undefined;
  const descriptor = await descriptorSource.getManagedBackupContext();
  if (!samePath(descriptor.destinationDirectory, destinationDirectory)) return undefined;

  const status = await statusSource.status();
  if (!status.supported) return undefined;
  const quarantineRoot = status.quarantineRoot;
  if (!quarantineRoot) {
    // The status reports a failed read as a reason instead of throwing.
    if (status.reason) throw new Error(status.reason);
    return undefined;
  }
  if (!samePath(volumeRoot(quarantineRoot), volumeRoot(descriptor.destinationDirectory))) return undefined;
  return {
    ...structuredClone(descriptor),
    quarantineRoot:
      basename(quarantineRoot) === SAFE_TO_DELETE ? quarantineRoot : resolve(quarantineRoot, SAFE_TO_DELETE),
  };
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);
}

function volumeRoot(path: string): string {
  return parse(resolve(path)).root;
}
