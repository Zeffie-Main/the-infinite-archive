import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Only a copy under this repository's .local may be timed, never a live bundle. Anchored to this file, not the cwd; realpath so a link under .local cannot reach outside. */
export function assertTimingCopyUnderLocal(directory: string, repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")) {
  const local = realpathSync(join(repositoryRoot, ".local"));
  const relation = relative(local, realpathSync(resolve(directory)));
  if (relation === "" || relation.startsWith("..") || /^[A-Za-z]:/u.test(relation))
    throw new Error("Refusing a bundle outside .local; copy it there first");
}

/** An authored store root (deleted and rebuilt) must resolve, through any link, to a child of .local/managed-artifacts that is not named live*; it may not exist yet. */
export function assertAuthoredStoreRoot(directory: string, repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")) {
  for (const fixed of [join(repositoryRoot, ".local"), join(repositoryRoot, ".local", "managed-artifacts")])
    if (lstatSync(fixed).isSymbolicLink()) throw new Error(`Refusing ${fixed}: it is a link`);
  const managed = realpathSync(join(repositoryRoot, ".local", "managed-artifacts"));
  let existing = resolve(directory);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  const relation = relative(managed, join(realpathSync(existing), ...rest));
  if (relation === "" || relation.startsWith("..") || /^[A-Za-z]:/u.test(relation) || /(^|[\\/])live/iu.test(relation))
    throw new Error(`Store root must be a child of ${managed} and not named live*`);
}
