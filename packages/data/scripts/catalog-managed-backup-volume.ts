import { lstat, realpath } from "node:fs/promises";
import type { ManagedBackupLocation } from "@mtg-tool/shared";

/** Injectable `dev` reader so the decision can be proved without real drives. */
export type ManagedBackupVolumeStat = (path: string) => Promise<{ readonly dev: bigint | number | string }>;

// realpath first so a junction or symlinked folder is judged by where it really lives.
const readVolumeStat: ManagedBackupVolumeStat = async (path) => lstat(await realpath(path), { bigint: true });

/**
 * Compare the live store and backup folders by filesystem device id. On Windows
 * `dev` is the volume serial, so one drive failure loses both copies when they
 * match. A missing, zero or failed stat is `unknown`, never a safe second copy.
 */
export async function managedBackupVolumeLocation(
  storeDirectory: string,
  backupDirectory: string,
  stat: ManagedBackupVolumeStat = readVolumeStat,
): Promise<ManagedBackupLocation> {
  try {
    const [store, backup] = await Promise.all([stat(storeDirectory), stat(backupDirectory)]);
    const storeDevice = BigInt(store.dev);
    const backupDevice = BigInt(backup.dev);
    if (storeDevice === 0n || backupDevice === 0n) return "unknown";
    return storeDevice === backupDevice ? "same-volume" : "different-volume";
  } catch {
    return "unknown";
  }
}
