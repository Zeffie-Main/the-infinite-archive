// Offline recovery: turns one backup into a new folder. It never touches an existing store or the app's selection.
import type { AssertionError } from "node:assert";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { backupManifestPath, restoreVerifiedBackup, sha256File } from "../src/backup.js";
import { InsufficientConversionCapacityError } from "../src/conversion-capacity.js";
import { plainPath } from "./catalog-conversion-safety.js";
import { restoreProductionCompositionBackupFromBundle } from "./catalog-production-composition-backup.js";

// Bundles are verified through read-only file URIs; SQLite reads this switch at its first open, which comes later.
process.env.SQLITE_USE_URI = "1";

class Refused extends Error {}

const kindOf = async (path: string) => {
  try {
    return (await lstat(path)).isDirectory() ? "folder" : "file";
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
};

/** Accepts a bundle, the managed folder around one, or a backup folder that holds exactly one of either. */
async function findBundle(folder: string): Promise<string> {
  const bundleAt = async (path: string) => {
    for (const candidate of [path, join(path, "bundle")])
      if ((await kindOf(join(candidate, "backup.json"))) === "file") return candidate;
    return undefined;
  };
  const direct = await bundleAt(folder);
  if (direct) return direct;
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const bundle = entry.isDirectory() ? await bundleAt(join(folder, entry.name)) : undefined;
    if (bundle) found.push(bundle);
  }
  if (found.length > 1)
    throw new Refused(`${folder} holds ${found.length} backups; name one of them: ${found.sort().join(", ")}`);
  if (!found[0]) throw new Refused(`${folder} is not a backup: it has no backup.json.`);
  return found[0];
}

async function requirePlainFolder(path: string) {
  await plainPath(path, "directory").catch(() => {
    throw new Refused(`${path} must be a normal folder on a local drive, not a link or a network folder.`);
  });
}

async function restoreBundle(source: string, target: string): Promise<string> {
  const bundle = await findBundle(source);
  await requirePlainFolder(bundle);
  await requirePlainFolder(target);
  const store = join(target, "store");
  await restoreProductionCompositionBackupFromBundle({
    backupDirectory: bundle,
    // The bundle vouches for itself: this finds damage, not a forged backup.
    backupManifestSha256: await sha256File(join(bundle, "backup.json")),
    destinationDirectory: store,
  });
  const [backups, media, checkpoint] = [join(target, "backups"), join(target, "media"), join(store, "restoration.json")];
  await mkdir(backups);
  await mkdir(media);
  return [
    `Restored and verified: ${store}`,
    "To open it in the app, close the app and run this from the project folder:",
    `node scripts/application-selection.mjs switch . "${checkpoint}" ${await sha256File(checkpoint)} "${backups}" "${media}"`,
  ].join("\n");
}

async function restoreFile(source: string, destination: string): Promise<string> {
  if (!(await kindOf(backupManifestPath(source))))
    throw new Refused(`${source} is not a backup: ${basename(backupManifestPath(source))} is missing beside it.`);
  await restoreVerifiedBackup(source, destination);
  return [
    `Restored and verified: ${destination}`,
    "To open it, run this from the project folder:",
    // Not `pnpm start`: there an existing selection wins over this path and the current store would open instead.
    `$env:MTG_TOOL_DATABASE_PATH="${destination}"; node apps/api/dist/index.js`,
  ].join("\n");
}

function explain(error: unknown, source: string): string {
  if (error instanceof Refused) return error.message;
  if (error instanceof InsufficientConversionCapacityError) {
    const gb = (bytes: string) => (Number(bytes) / 1024 ** 3).toFixed(1);
    const { requiredAdditionalBytes, availableBytes } = error.capacity;
    return `Not enough disk space: this restore needs ${gb(requiredAdditionalBytes)} GB free and the drive has ${gb(availableBytes)} GB.`;
  }
  const { code, syscall, message } = error as NodeJS.ErrnoException;
  // A missing file means an incomplete backup; any other system error (full drive, no access) is not the backup's fault.
  if (syscall && code !== "ENOENT") return `The restore stopped: ${message}`;
  const detail = (error as AssertionError).generatedMessage ? "" : ` (${message.split("\n")[0]})`;
  return `The backup ${source} is damaged or incomplete${detail}.`;
}

async function run(backup: string, destination: string): Promise<string> {
  const source = resolve(backup);
  const target = resolve(destination);
  const kind = await kindOf(source);
  if (!kind) throw new Refused(`There is no backup at ${source}.`);
  // The older form names the new database file itself instead of a folder.
  if (kind === "file" && target.toLowerCase().endsWith(".sqlite")) {
    if (await kindOf(target)) throw new Refused(`${target} already exists; choose a new name.`);
    return await restoreFile(source, target);
  }
  if (`${target}${sep}`.toLowerCase().startsWith(`${source}${sep}`.toLowerCase()))
    throw new Refused("The new folder must be outside the backup.");
  const existing = await kindOf(target);
  if (existing === "file" || (existing && (await readdir(target)).length > 0))
    throw new Refused(`${target} is not empty; choose a new or empty folder.`);
  const created = await mkdir(target, { recursive: true });
  try {
    return kind === "folder" ? await restoreBundle(source, target) : await restoreFile(source, join(target, "main.sqlite"));
  } catch (error) {
    // Only this run's own output: the target was empty or absent above.
    const leftovers = created ? [created] : (await readdir(target)).map((name) => join(target, name));
    for (const path of leftovers)
      await rm(path, { recursive: true, force: true }).catch(() =>
        console.error(`An unfinished copy was left at ${path}; delete it.`),
      );
    throw error;
  }
}

const [backup, destination, ...extra] = process.argv.slice(2);
if (!backup || !destination || extra.length > 0) {
  console.error("Usage: backup:restore <backup folder> <new folder>");
  process.exitCode = 1;
} else {
  try {
    console.log(await run(backup, destination));
  } catch (error) {
    console.error(explain(error, resolve(backup)));
    process.exitCode = 1;
  }
}
