import { closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import type { CatalogFileGuard } from "./catalog-file-guard.js";

function changed(): Error {
  return new Error("Guarded catalog identity changed");
}

/**
 * POSIX has no mandatory sharing exclusion, so the guard holds the opened inode and
 * re-checks that the path still names exactly that unlinked regular file.
 */
export function openPosixGuard(path: string): CatalogFileGuard {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let open = true;
  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n) throw new Error("Guarded catalog must be a regular, unlinked file");
    const parents: { path: string; dev: bigint; ino: bigint }[] = [];
    let parent = dirname(path);
    for (let level = 0; level < 2; level++) {
      const info = lstatSync(parent, { bigint: true });
      parents.push({ path: parent, dev: info.dev, ino: info.ino });
      const up = dirname(parent);
      if (up === parent) break;
      parent = up;
    }
    return {
      identity: `${held.dev}:${held.ino}`,
      assertHeld() {
        if (!open) throw new Error("Catalog guard has been released");
        let current: BigIntStats;
        try {
          current = lstatSync(path, { bigint: true });
        } catch {
          throw changed();
        }
        if (
          !current.isFile() ||
          current.dev !== held.dev ||
          current.ino !== held.ino ||
          current.size !== held.size ||
          current.mtimeNs !== held.mtimeNs ||
          current.nlink !== held.nlink
        )
          throw changed();
        let handle: BigIntStats;
        try {
          handle = fstatSync(fd, { bigint: true });
        } catch {
          throw changed();
        }
        if (handle.size !== held.size || handle.mtimeNs !== held.mtimeNs || handle.nlink !== held.nlink)
          throw changed();
        for (const recorded of parents) {
          let info: BigIntStats;
          try {
            info = lstatSync(recorded.path, { bigint: true });
          } catch {
            throw changed();
          }
          if (!info.isDirectory() || info.dev !== recorded.dev || info.ino !== recorded.ino) throw changed();
        }
      },
      close() {
        if (open) closeSync(fd);
        open = false;
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
