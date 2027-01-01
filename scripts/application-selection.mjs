import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
function keys(value, required, optional = []) {
  assert(value && typeof value === "object" && !Array.isArray(value), "Expected a selection object");
  assert(
    required.every((key) => Object.hasOwn(value, key)),
    "Incomplete application selection",
  );
  assert(
    Object.keys(value).every((key) => [...required, ...optional].includes(key)),
    "Unknown application selection field",
  );
}
async function pinnedFile(value) {
  keys(value, ["path", "sha256"]);
  assert(typeof value.path === "string" && isAbsolute(value.path), "Selection paths must be absolute");
  assert(typeof value.sha256 === "string" && /^[a-f0-9]{64}$/u.test(value.sha256), "Invalid selection SHA-256");
  assert.equal(sha256(await readFile(value.path)), value.sha256, "Application selection input hash changed");
}
const currentControlFormats = new Set([
  "composition-compact-evidence-v3",
  "composition-compact-evidence-v2",
  "composition-v1",
  "composition-facts-v1",
  "composition-named-collections-v1",
  "composition-facts-named-collections-v1",
  "composition-named-collections-registered-decks-v1",
  "composition-facts-named-collections-registered-decks-v1",
]);
/** A checkpoint names the store contract; a retired format may only be restored as an existing fallback. */
async function isUnsupportedStoreCheckpoint(value) {
  let checkpoint;
  try {
    checkpoint = JSON.parse(await readFile(value.path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  return Boolean(
    checkpoint &&
      typeof checkpoint === "object" &&
      typeof checkpoint.controlFormat === "string" &&
      !currentControlFormats.has(checkpoint.controlFormat),
  );
}
async function validateSelection(selection) {
  keys(
    selection,
    ["format", "checkpoint", "backupDirectory", "mediaDirectory"],
    ["refreshConfiguration", "rulesConfiguration"],
  );
  assert.equal(selection.format, "mtg-tool-application-selection-v1", "Unsupported application selection");
  for (const key of ["backupDirectory", "mediaDirectory"])
    assert(typeof selection[key] === "string" && isAbsolute(selection[key]), "Selection directories must be absolute");
  await pinnedFile(selection.checkpoint);
  for (const key of ["refreshConfiguration", "rulesConfiguration"])
    if (selection[key] !== undefined) await pinnedFile(selection[key]);
  return selection;
}
/**
 * The one folder for generated application data: the checkout's `.local` by
 * default, or the configured absolute root an installed app supplies.
 */
export function dataDirectory(repoRoot, environment = process.env) {
  const configured = environment.MTG_TOOL_DATA_ROOT;
  if (!configured) return join(resolve(repoRoot), ".local");
  assert(isAbsolute(configured), `MTG_TOOL_DATA_ROOT must be an absolute path, got "${configured}"`);
  const root = resolve(configured);
  assert(existsSync(dirname(root)), `MTG_TOOL_DATA_ROOT parent directory does not exist: ${dirname(root)}`);
  return root;
}
export function selectionPath(repoRoot, environment) {
  const explicit = environment.MTG_TOOL_APPLICATION_SELECTION;
  const root = environment.MTG_TOOL_DATA_ROOT
    ? dataDirectory(repoRoot, environment)
    : join(resolve(repoRoot), ".local");
  return explicit ? resolve(explicit) : join(root, "application-selection.json");
}
async function selectionFileExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function identity(info) {
  return { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
}
function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}
async function plainSelectionFile(path) {
  const info = await lstat(path, { bigint: true });
  assert(info.isFile() && !info.isSymbolicLink(), "Application selection must be a plain file");
  assert.equal(
    (await realpath(path)).toLowerCase(),
    resolve(path).toLowerCase(),
    "Application selection path traverses a link",
  );
  return identity(info);
}
function localBackupDirectory(path) {
  assert(typeof path === "string" && path.length > 0 && !path.includes("\0"), "Backup directory must be a local path");
  const absolute = resolve(path);
  assert(isAbsolute(path), "Backup directory must be absolute");
  if (process.platform === "win32") {
    assert(/^[A-Za-z]:[\\/]/u.test(absolute), "Backup directory must be a local drive path");
    assert(!/^[\\/]{2}/u.test(absolute), "Backup directory must not be a UNC path");
  }
  for (const part of absolute
    .slice(process.platform === "win32" ? 3 : 0)
    .split(/[\\/]/u)
    .filter(Boolean))
    assert(
      !part.includes(":") && !/[. ]$/u.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      "Unsafe backup directory",
    );
  return absolute;
}
async function plainLocalDirectory(path) {
  const absolute = localBackupDirectory(path);
  const info = await lstat(absolute);
  assert(info.isDirectory() && !info.isSymbolicLink(), "Backup directory must be a plain local directory");
  assert.equal((await realpath(absolute)).toLowerCase(), absolute.toLowerCase(), "Backup directory traverses a link");
  return absolute;
}
function managedStateDirectory(selectionFile) {
  return localBackupDirectory(join(dirname(selectionFile), `.${basename(selectionFile)}.managed-backups`));
}
function managedProtectedFiles(selection) {
  return [
    { path: selection.checkpoint.path, sha256: selection.checkpoint.sha256, role: "source" },
    ...["refreshConfiguration", "rulesConfiguration"].flatMap((key) =>
      selection[key] ? [{ path: selection[key].path, sha256: selection[key].sha256, role: "config" }] : [],
    ),
  ];
}
/** Optional inputs are part of the running selection; a switch must not silently drop them. */
export function carriedSelectionInputs(selection) {
  if (!selection) return {};
  return Object.fromEntries(
    ["refreshConfiguration", "rulesConfiguration"].flatMap((key) =>
      selection[key] === undefined ? [] : [[key, structuredClone(selection[key])]],
    ),
  );
}

/** Missing default configuration preserves fresh-install behavior; invalid selection never falls back. */
export async function readApplicationSelection(repoRoot, environment = process.env) {
  // An explicitly supplied combined database is retained for isolated fixtures and recovery.
  if (environment.MTG_TOOL_DATABASE_PATH) return undefined;
  const path = selectionPath(repoRoot, environment);
  const explicit = environment.MTG_TOOL_APPLICATION_SELECTION;
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (!explicit && error.code === "ENOENT") return undefined;
    throw error;
  }
  return validateSelection(JSON.parse(bytes.toString("utf8")));
}

/** Distinguishes a truly absent selection file from an invalid/unreadable existing one. */
export async function readPreviousApplicationSelection(repoRoot, environment = process.env) {
  const path = selectionPath(repoRoot, environment);
  if (!(await selectionFileExists(path))) return undefined;
  return readApplicationSelection(repoRoot, environment);
}

function withinDirectory(parent, child) {
  const normalize = (path) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  const parentPath = normalize(parent),
    childPath = normalize(child);
  return (
    childPath === parentPath || childPath.startsWith(parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`)
  );
}
function overlapping(left, right) {
  return withinDirectory(left, right) || withinDirectory(right, left);
}

/**
 * Publishes one complete pending file at `path` without replacing an existing
 * selection. A hard link is the atomic default; filesystems without hard links
 * fall back to an exclusive create of the same complete bytes.
 */
export async function publishApplicationSelection(path, bytes, linkFile = link) {
  const pending = join(dirname(path), `.${basename(path)}.${randomUUID()}.pending`);
  try {
    const handle = await open(pending, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await linkFile(pending, path);
    } catch (error) {
      if (error.code === "EEXIST")
        throw new Error("An application selection already exists; refusing to replace it", { cause: error });
      if (!["EPERM", "ENOTSUP", "EXDEV", "EMLINK", "ENOSYS", "EACCES"].includes(error.code)) throw error;
      // No hard-link support: the exclusive create still never overwrites.
      try {
        await writeFile(path, bytes, { flag: "wx" });
      } catch (writeError) {
        if (writeError.code === "EEXIST")
          throw new Error("An application selection already exists; refusing to replace it", { cause: writeError });
        throw writeError;
      }
    }
  } finally {
    await rm(pending, { force: true });
  }
}

/**
 * First publication only: creates the selection if it is absent. Unlike a
 * switch, a selection that appears between the caller's check and this write is
 * never replaced; the exclusive publish decides the winner.
 */
export async function createApplicationSelection(repoRoot, next, environment = process.env) {
  if (environment.MTG_TOOL_DATABASE_PATH)
    throw new Error("Cannot write application selection while an explicit database path is configured");
  const selection = await validateSelection(structuredClone(next));
  const path = selectionPath(repoRoot, environment);
  if (await selectionFileExists(path))
    throw new Error("An application selection already exists; refusing to replace it");
  const backupDirectory = await plainLocalDirectory(selection.backupDirectory);
  const mediaDirectory = await plainLocalDirectory(selection.mediaDirectory);
  assert(!overlapping(backupDirectory, mediaDirectory), "New backup and media directories must not overlap");
  await mkdir(dirname(path), { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(selection, null, 2)}\n`, "utf8");
  await publishApplicationSelection(path, bytes);
  return selection;
}

/**
 * A switch must not leave a carried configuration under the folder it replaces:
 * copy it beside the new checkpoint, pin the verified copy, and refuse on any
 * mismatch before the selection is written.
 */
async function carryConfigurationsBesideCheckpoint(selection, previous) {
  if (!previous) return selection;
  const previousDirectory = dirname(previous.checkpoint.path);
  const checkpointDirectory = dirname(selection.checkpoint.path);
  const copies = new Map();
  for (const key of ["refreshConfiguration", "rulesConfiguration"]) {
    const input = selection[key];
    if (input === undefined || !withinDirectory(previousDirectory, input.path)) continue;
    const target = join(checkpointDirectory, basename(input.path));
    if (target.toLowerCase() === input.path.toLowerCase()) continue;
    const carried = copies.get(target.toLowerCase());
    if (carried !== undefined && carried !== input.sha256)
      throw new Error(`Cannot carry ${key} beside the new store: its filename collides with another selected input`);
    copies.set(target.toLowerCase(), input.sha256);
    let bytes;
    try {
      bytes = await readFile(input.path);
    } catch (error) {
      throw new Error(`Cannot carry ${key} beside the new store: the source configuration is missing or unreadable`, {
        cause: error,
      });
    }
    try {
      await writeFile(target, bytes, { flag: "wx" });
    } catch (error) {
      // Never overwrite a different file the new store already holds under that name.
      if (error.code !== "EEXIST" || sha256(await readFile(target)) !== input.sha256)
        throw new Error(`Cannot carry ${key} beside the new store: a different ${basename(target)} is already there`, {
          cause: error,
        });
    }
    assert.equal(sha256(await readFile(target)), input.sha256, `Carried ${key} copy does not match its source hash`);
    selection[key] = { ...input, path: target };
  }
  return selection;
}

/**
 * Atomically switch the persisted selection. The current selection is read and
 * validated first; the new store must use backup/media directories outside it.
 */
export async function writeApplicationSelection(repoRoot, next, environment = process.env) {
  if (environment.MTG_TOOL_DATABASE_PATH)
    throw new Error("Cannot write application selection while an explicit database path is configured");
  const selection = await validateSelection(structuredClone(next));
  const unsupportedStore = await isUnsupportedStoreCheckpoint(selection.checkpoint);
  const path = selectionPath(repoRoot, environment);
  let previous;
  try {
    previous = await readPreviousApplicationSelection(repoRoot, environment);
  } catch (error) {
    throw new Error("Current application selection is invalid or unreadable; refusing to switch", {
      cause: error,
    });
  }
  if (unsupportedStore && !previous)
    throw new Error("This store uses an older format. Create a new empty store and select that instead.");
  const nextDirectories = {
    backupDirectory: await plainLocalDirectory(selection.backupDirectory),
    mediaDirectory: await plainLocalDirectory(selection.mediaDirectory),
  };
  assert(
    !overlapping(nextDirectories.backupDirectory, nextDirectories.mediaDirectory),
    "New backup and media directories must not overlap",
  );
  if (previous) {
    const previousDirectories = {
      backupDirectory: localBackupDirectory(previous.backupDirectory),
      mediaDirectory: localBackupDirectory(previous.mediaDirectory),
      checkpointDirectory: dirname(previous.checkpoint.path),
    };
    for (const [nextKey, nextPath] of Object.entries(nextDirectories))
      for (const [previousKey, previousPath] of Object.entries(previousDirectories))
        assert(!overlapping(nextPath, previousPath), `New ${nextKey} must be outside the current ${previousKey}`);
  }
  await carryConfigurationsBesideCheckpoint(selection, previous);
  await mkdir(dirname(path), { recursive: true });
  const pending = join(dirname(path), `.${basename(path)}.${randomUUID()}.pending`);
  const bytes = Buffer.from(`${JSON.stringify(selection, null, 2)}\n`, "utf8");
  try {
    const handle = await open(pending, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(pending, path);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
  return selection;
}

/**
 * Bind an optional backup-directory setter to the exact selection that launched
 * this server. Unsupported/missing/foreign configuration returns undefined and
 * never mutates anything. Successful updates atomically replace only
 * backupDirectory after validating the plain local directory and the original
 * selection bytes/identity. The returned setter also exposes a trusted getter
 * for the current managed-backup descriptor; the getter only reads and never
 * enrolls, creates state, or accepts a caller-supplied descriptor.
 */
export async function createApplicationSelectionBackupDirectorySetter({
  repoRoot,
  environment = process.env,
  checkpoint,
  checkpointSha256,
  initialBackupDirectory,
}) {
  if (environment.MTG_TOOL_DATABASE_PATH) return undefined;
  const path = selectionPath(repoRoot, environment);
  let selection, bytes, beforeIdentity;
  try {
    selection = await readApplicationSelection(repoRoot, environment);
    if (!selection) return undefined;
    assert.equal(
      resolve(selection.checkpoint.path).toLowerCase(),
      resolve(checkpoint).toLowerCase(),
      "Selection checkpoint does not match the launched checkpoint",
    );
    assert.equal(
      selection.checkpoint.sha256,
      checkpointSha256,
      "Selection checkpoint hash does not match the launched checkpoint",
    );
    assert.equal(
      resolve(selection.backupDirectory).toLowerCase(),
      resolve(initialBackupDirectory).toLowerCase(),
      "Selection backup directory does not match the launched directory",
    );
    beforeIdentity = await plainSelectionFile(path);
    bytes = await readFile(path);
    const afterIdentity = await plainSelectionFile(path);
    assert(sameIdentity(beforeIdentity, afterIdentity), "Application selection changed during startup");
    assert.deepEqual(JSON.parse(bytes.toString("utf8")), selection, "Application selection changed during startup");
  } catch {
    return undefined;
  }
  let expectedHash = sha256(bytes);
  let expectedIdentity = beforeIdentity;
  let expectedSelection = selection;
  // Reads and writes run one at a time in call order. An operation must not call
  // getManagedBackupContext or the setter itself: it would wait for its own end.
  let last = Promise.resolve();
  function guarded(operation) {
    const result = last.then(operation);
    last = result.catch(() => undefined);
    return result;
  }
  async function getManagedBackupContext() {
    return guarded(async () => {
      const currentIdentity = await plainSelectionFile(path);
      assert(sameIdentity(currentIdentity, expectedIdentity), "Application selection file changed externally");
      const before = await readFile(path);
      const afterIdentity = await plainSelectionFile(path);
      assert(sameIdentity(afterIdentity, expectedIdentity), "Application selection file changed externally");
      assert.equal(sha256(before), expectedHash, "Application selection config changed externally");
      const current = await validateSelection(JSON.parse(before.toString("utf8")));
      assert.deepEqual(current, expectedSelection, "Application selection config changed externally");
      const destinationDirectory = await plainLocalDirectory(current.backupDirectory);
      return {
        enrollment: "managed-selection",
        selection: { format: current.format, path, sha256: expectedHash },
        stateDirectory: managedStateDirectory(path),
        destinationDirectory,
        protectedFiles: managedProtectedFiles(current),
      };
    });
  }
  const setBackupDirectory = async function setBackupDirectory(directory) {
    return guarded(async () => {
      const next = await plainLocalDirectory(directory);
      const currentIdentity = await plainSelectionFile(path);
      assert(sameIdentity(currentIdentity, expectedIdentity), "Application selection file changed externally");
      const before = await readFile(path);
      assert.equal(sha256(before), expectedHash, "Application selection config changed externally");
      const current = JSON.parse(before.toString("utf8"));
      keys(
        current,
        ["format", "checkpoint", "backupDirectory", "mediaDirectory"],
        ["refreshConfiguration", "rulesConfiguration"],
      );
      assert.equal(current.format, "mtg-tool-application-selection-v1", "Unsupported application selection");
      assert.equal(resolve(current.checkpoint.path).toLowerCase(), resolve(selection.checkpoint.path).toLowerCase());
      assert.equal(current.checkpoint.sha256, selection.checkpoint.sha256);
      assert(typeof current.backupDirectory === "string" && isAbsolute(current.backupDirectory));
      if (resolve(current.backupDirectory).toLowerCase() === next.toLowerCase()) return;

      const updated = { ...current, backupDirectory: next };
      const pending = join(dirname(path), `.${basename(path)}.${randomUUID()}.pending`);
      const nextBytes = Buffer.from(`${JSON.stringify(updated, null, 2)}\n`, "utf8");
      try {
        const handle = await open(pending, "wx");
        try {
          await handle.writeFile(nextBytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        const checkIdentity = await plainSelectionFile(path);
        assert(sameIdentity(checkIdentity, expectedIdentity), "Application selection file changed externally");
        assert.equal(sha256(await readFile(path)), expectedHash, "Application selection config changed externally");
        await rename(pending, path);
      } catch (error) {
        await rm(pending, { force: true });
        throw error;
      }
      expectedIdentity = await plainSelectionFile(path);
      const written = await readFile(path);
      assert.equal(sha256(written), sha256(nextBytes), "Application selection changed while updating");
      assert(
        sameIdentity(await plainSelectionFile(path), expectedIdentity),
        "Application selection file changed externally",
      );
      expectedHash = sha256(written);
      expectedSelection = JSON.parse(written.toString("utf8"));
    });
  };
  Object.defineProperty(setBackupDirectory, "getManagedBackupContext", {
    value: getManagedBackupContext,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  // The selection file path is fixed at creation, so releasing a managed folder
  // needs neither the (possibly missing) backup folder nor a prior status read.
  Object.defineProperty(setBackupDirectory, "selectionPath", {
    value: path,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return setBackupDirectory;
}

export function selectedServerArguments(repoRoot, selection, port) {
  assert(Number.isSafeInteger(port) && port > 0 && port <= 65535, "Invalid API port");
  const args = [
    join(repoRoot, "apps", "api", "scripts", "catalog-production-server.ts"),
    selection.checkpoint.path,
    selection.checkpoint.sha256,
    selection.backupDirectory,
    selection.mediaDirectory,
    String(port),
  ];
  if (selection.refreshConfiguration)
    args.push(selection.refreshConfiguration.path, selection.refreshConfiguration.sha256);
  else if (selection.rulesConfiguration) args.push("-", "-");
  if (selection.rulesConfiguration) args.push(selection.rulesConfiguration.path, selection.rulesConfiguration.sha256);
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "switch") {
    if (process.argv.length !== 8)
      throw new Error(
        "Usage: application-selection.mjs switch <repo-root> <checkpoint.json> <reviewed-sha256> <backup-directory> <media-directory>",
      );
    const repoRoot = resolve(process.argv[3] ?? ".");
    let previous;
    try {
      previous = await readPreviousApplicationSelection(repoRoot);
    } catch (error) {
      throw new Error("Current application selection is invalid or unreadable; refusing to switch", {
        cause: error,
      });
    }
    const selection = await writeApplicationSelection(repoRoot, {
      format: "mtg-tool-application-selection-v1",
      checkpoint: { path: resolve(process.argv[4] ?? ""), sha256: process.argv[5] },
      backupDirectory: resolve(process.argv[6] ?? ""),
      mediaDirectory: resolve(process.argv[7] ?? ""),
      ...carriedSelectionInputs(previous),
    });
    console.log(JSON.stringify({ selection, path: selectionPath(repoRoot, process.env) }));
  } else {
    const repoRoot = resolve(process.argv[2]);
    const selection = await readApplicationSelection(repoRoot);
    console.log(
      JSON.stringify({
        selection: selection ?? null,
        arguments: selection ? selectedServerArguments(repoRoot, selection, Number(process.argv[3] ?? 4310)) : [],
      }),
    );
  }
}
