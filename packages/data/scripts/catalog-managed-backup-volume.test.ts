import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ManagedBackupVolumeStat, managedBackupVolumeLocation } from "./catalog-managed-backup-volume.js";

const store = "/fixtures/store";
const backup = "/fixtures/backups";

function statOf(devices: Record<string, bigint>): ManagedBackupVolumeStat {
  return async (path) => {
    const dev = devices[path];
    if (dev === undefined) throw Object.assign(new Error("Missing fixture path"), { code: "ENOENT" });
    return { dev };
  };
}

describe("managed backup volume location", () => {
  it("reports one drive as same-volume and separate devices as different-volume", async () => {
    await expect(managedBackupVolumeLocation(store, backup, statOf({ [store]: 7n, [backup]: 7n }))).resolves.toBe(
      "same-volume",
    );
    await expect(managedBackupVolumeLocation(store, backup, statOf({ [store]: 7n, [backup]: 9n }))).resolves.toBe(
      "different-volume",
    );
  });

  it("reports a missing, zero or failed stat as unknown, never as a safe copy", async () => {
    await expect(managedBackupVolumeLocation(store, backup, statOf({ [store]: 7n }))).resolves.toBe("unknown");
    await expect(managedBackupVolumeLocation(store, backup, statOf({ [store]: 0n, [backup]: 0n }))).resolves.toBe(
      "unknown",
    );
    await expect(
      managedBackupVolumeLocation(store, backup, async () => {
        throw new Error("stat failed");
      }),
    ).resolves.toBe("unknown");
  });
});

describe("managed backup volume location with the real reader", () => {
  // Protects #116: the production reader (realpath + lstat) calls two real folders on one drive same-volume, follows a link to its target, and reports a missing folder as unknown.
  it("reads real folders, follows a link and treats a missing folder as unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-volume-"));
    try {
      const a = join(root, "a");
      const b = join(root, "b");
      await mkdir(a);
      await mkdir(b);
      await expect(managedBackupVolumeLocation(a, b)).resolves.toBe("same-volume");
      await expect(managedBackupVolumeLocation(a, join(root, "missing"))).resolves.toBe("unknown");
      const link = join(root, "link");
      await symlink(b, link, "junction");
      await expect(managedBackupVolumeLocation(a, link)).resolves.toBe("same-volume");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
