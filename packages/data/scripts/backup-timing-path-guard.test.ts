import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertAuthoredStoreRoot, assertTimingCopyUnderLocal } from "./backup-timing-path-guard.js";

describe("timing copy path guard", () => {
  // Protects #104: the timing script can only run on a copy inside .local, from any cwd, even through a link.
  it("accepts a copy under .local and refuses outside paths and links that leave it", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-guard-"));
    try {
      await mkdir(join(root, ".local", "copy"), { recursive: true });
      await mkdir(join(root, "live"));
      expect(() => assertTimingCopyUnderLocal(join(root, ".local", "copy"), root)).not.toThrow();
      expect(() => assertTimingCopyUnderLocal(join(root, "live"), root)).toThrow(/outside \.local/u);
      expect(() => assertTimingCopyUnderLocal(join(root, ".local"), root)).toThrow(/outside \.local/u);
      await symlink(join(root, "live"), join(root, ".local", "link"), "junction");
      expect(() => assertTimingCopyUnderLocal(join(root, ".local", "link"), root)).toThrow(/outside \.local/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Protects #248: the authored-store builder deletes its root, so no path or junction may lead it to a live store.
  it("accepts only a non-live child of managed-artifacts, resolved through links", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-store-guard-"));
    try {
      await mkdir(join(root, ".local", "managed-artifacts"), { recursive: true });
      await mkdir(join(root, ".local", "live-2026"));
      const managed = join(root, ".local", "managed-artifacts");
      expect(() => assertAuthoredStoreRoot(join(managed, "ia248", "store"), root)).not.toThrow();
      for (const bad of [managed, join(managed, "live-x"), join(managed, "a", "live"), join(root, ".local", "live-2026"), join(managed, "..", "x")])
        expect(() => assertAuthoredStoreRoot(bad, root)).toThrow(/not named live/u);
      await symlink(join(root, ".local", "live-2026"), join(managed, "j"), "junction");
      expect(() => assertAuthoredStoreRoot(join(managed, "j", "store-5"), root)).toThrow(/not named live/u);
      await rm(managed, { recursive: true });
      await symlink(join(root, ".local", "live-2026"), managed, "junction");
      expect(() => assertAuthoredStoreRoot(join(managed, "store"), root)).toThrow(/is a link/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
