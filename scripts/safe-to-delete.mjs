// D105: every helper that moves something into the Desktop Trash uses this one
// subfolder, created on demand and reusable after the user deletes it.
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const SAFE_TO_DELETE = "SAFE TO DELETE";
export const safeToDeleteDirectory = (trash) => join(trash, SAFE_TO_DELETE);
export const TRASH_PATH_LIMIT = 260;

// Explorer cannot delete Windows paths of 260 characters or more.
export function assertTrashPathLength(destination, longestMember, label) {
  if (process.platform !== "win32") return;
  const length = destination.length + (longestMember ? longestMember.length + 1 : 0);
  if (length >= TRASH_PATH_LIMIT)
    throw new Error(
      `${label} would move to a ${length}-character path; Windows Explorer cannot delete paths of ${TRASH_PATH_LIMIT} characters or more`,
    );
}

// lstat calls a Windows junction a directory, so resolve this entry against its
// parent: a redirected folder differs, while a linked ancestor does not (D105).
export async function isLinked(path) {
  const own = resolve(path);
  if ((await lstat(own)).isSymbolicLink()) return true;
  const actual = await realpath(own);
  const expected = join(await realpath(dirname(own)), basename(own));
  return process.platform === "win32" ? actual.toLowerCase() !== expected.toLowerCase() : actual !== expected;
}

export async function ensureSafeToDeleteDirectory(trash) {
  const safe = resolve(safeToDeleteDirectory(trash));
  // D105 checks the two owned folders, not every ancestor: a redirected profile
  // or Desktop above the Trash must not refuse a valid move.
  for (const [path, label] of [
    [resolve(trash), "Trash root"],
    [safe, SAFE_TO_DELETE],
  ]) {
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!info) {
      try {
        await mkdir(path);
      } catch (error) {
        if (error.code === "ENOENT")
          throw new Error(`${label} cannot be created because its parent is missing: ${dirname(path)}`);
        if (error.code !== "EEXIST") throw error;
      }
      info = await lstat(path);
    }
    if (!info.isDirectory() || (await isLinked(path))) throw new Error(`${label} is not a plain directory: ${path}`);
  }
  return safe;
}
