// IA-154: audit of the direct children of .local that the artifact registry does not manage.
// A stale, user-owned entry moves to the Desktop Trash for review (same-volume rename, never
// deletion). The batch itself goes inside that Trash's SAFE TO DELETE folder. Foreign-owned,
// unreadable, linked or undeletable entries are reported blocked.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { prepareArtifactDeletionAccess } from "./artifact-delete-access.mjs";
import { assertTrashPathLength, ensureSafeToDeleteDirectory } from "./safe-to-delete.mjs";

// shortcut: static list of tool-owned roots, upgrade when each tool registers its own root.
const INFRASTRUCTURE = new Set([
  "artifacts",
  "config-backups",
  "keep.txt",
  "logs",
  "managed-artifacts",
  "storage-audit",
  "tooling",
  "workers",
]);
const LARGE_YOUNG_BYTES = 1024 ** 3;
const MEMBER_LIMIT = 200_000;
const GiB = 1024 ** 3;

const overlaps = (a, b) => {
  const inside = (parent, child) => {
    const offset = relative(resolve(parent), resolve(child));
    return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
  };
  return inside(a, b) || inside(b, a);
};

// Entries from today or yesterday (local time) are young; the cutoff is yesterday's midnight.
const staleBefore = (now) => {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - 1);
  return day.getTime();
};

export async function measureTree(path) {
  const found = { bytes: 0, files: 0, newest: 0, unreadable: 0, linked: 0, truncated: false, longest: "" };
  const pending = [path];
  let members = 0;
  while (pending.length) {
    const current = pending.pop();
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code !== "ENOENT") found.unreadable += 1;
      continue;
    }
    if (++members > MEMBER_LIMIT) {
      found.truncated = true;
      break;
    }
    const name = relative(path, current);
    if (name.length > found.longest.length) found.longest = name;
    // Content age only: moving a child out of a directory also bumps the directory's own mtime.
    if (!info.isDirectory()) found.newest = Math.max(found.newest, info.mtimeMs);
    if (info.isSymbolicLink()) found.linked += 1;
    else if (info.isDirectory()) {
      try {
        for (const item of await readdir(current)) pending.push(join(current, item));
      } catch {
        found.unreadable += 1;
      }
    } else {
      found.files += 1;
      found.bytes += info.size;
    }
  }
  return found;
}

// One PowerShell call reports each path as "mine", "foreign" or "unreadable"; null means unchecked.
function windowsOwners(paths) {
  const unchecked = new Map(paths.map((path) => [path, null]));
  if (process.platform !== "win32" || !paths.length) return unchecked;
  const script =
    "$id=[Security.Principal.WindowsIdentity]::GetCurrent();$me=$id.Name;" +
    // An elevated user creates files owned by the Administrators group (the GitHub runner does), not by the account.
    "$adm=([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);" +
    "$rows=foreach($p in ($env:AUDIT_PATHS|ConvertFrom-Json)){try{$o=(Get-Acl -LiteralPath $p).Owner}catch{$o=$null};" +
    "[pscustomobject]@{path=$p;owner=$o;me=$me;adm=$adm}};ConvertTo-Json -InputObject @($rows) -Compress";
  // A PowerShell 7 PSModulePath inherited here makes Windows PowerShell fail to load its own
  // Security module, so the owner read silently became "unreadable" (same fix as artifact-delete-access.mjs).
  const environment = { ...process.env, AUDIT_PATHS: JSON.stringify(paths) };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 ** 2,
    env: environment,
  });
  if (result.status !== 0) return unchecked;
  try {
    return new Map(
      JSON.parse(result.stdout).map((row) => [
        row.path,
        !row.owner
          ? "unreadable"
          : row.owner.toLowerCase() === row.me.toLowerCase() ||
              (row.adm && row.owner.toLowerCase() === "builtin\\administrators")
            ? "mine"
            : "foreign",
      ]),
    );
  } catch {
    return unchecked;
  }
}

// Names that tracked or untracked-but-unignored code mentions are code-owned roots (tests and
// tools recreate them). Returns lowercase matches; any git failure protects every name (fail closed).
// shortcut: bare-name match over-protects rather than under-protects, tighten if it hides real clutter.
export function codeReferences(root, names) {
  if (!names.length) return new Set();
  const result = spawnSync(
    "git",
    [
      "-C",
      root,
      "grep",
      "--untracked",
      "-h",
      "-o",
      "-i",
      "-w",
      "-F",
      "-f",
      "-",
      "--",
      "scripts",
      "apps",
      "packages",
      "tests",
      "config",
      "package.json",
      "docs/ACTIVE_STATE.md",
    ],
    { input: names.join("\n"), encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 ** 2 },
  );
  if (result.status === 1) return new Set();
  if (result.status !== 0) return new Set(names.map((name) => name.toLowerCase()));
  return new Set(
    result.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((name) => name.toLowerCase()),
  );
}

// A SQLite sidecar travels with its database, so it is judged by the database's name.
const baseName = (name) => name.replace(/-(wal|shm|journal)$/i, "");

const usedBy = (consumers, path) =>
  consumers.some((line) => line.replaceAll("/", "\\").toLowerCase().includes(path.replaceAll("/", "\\").toLowerCase()));

export async function auditLocal({
  root,
  trash,
  dryRun = false,
  now = Date.now(),
  selected = [],
  registered = [],
  consumers = [],
  owners = windowsOwners,
  references = codeReferences,
  measure = measureTree,
  probe = prepareArtifactDeletionAccess,
  largeYoungBytes = LARGE_YOUNG_BYTES,
}) {
  const local = join(root, ".local");
  let names;
  try {
    names = await readdir(local);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  // keep.txt: one entry name per line, "#" starts a comment; listed entries are never audited.
  const keep = new Set(
    (
      await readFile(join(local, "keep.txt"), "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      })
    )
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*/, "").trim().toLowerCase())
      .filter(Boolean),
  );
  const protectedPaths = [...selected, ...registered];
  const results = [];
  for (const name of names.filter((item) => item.startsWith(".audit-staging-")))
    results.push({
      path: join(local, name),
      action: "blocked",
      reason: "leftover staging from an interrupted audit; move its files back by hand or to the Trash",
    });
  const unmanaged = names
    .filter(
      (name) =>
        !name.startsWith(".") &&
        !INFRASTRUCTURE.has(name) &&
        !keep.has(name.toLowerCase()) &&
        !keep.has(baseName(name).toLowerCase()),
    )
    .map((name) => ({ name, path: join(local, name) }))
    .filter(({ path }) => !protectedPaths.some((other) => overlaps(other, path)));
  const coded = references(root, [...new Set(unmanaged.flatMap(({ name }) => [name, baseName(name)]))]);
  const audited = unmanaged.filter(
    ({ name }) => !coded.has(name.toLowerCase()) && !coded.has(baseName(name).toLowerCase()),
  );
  const ownerOf = owners(audited.map(({ path }) => path));
  const cutoff = staleBefore(now);
  const stale = [];

  for (const entry of audited) {
    const { path } = entry;
    const blocked = (reason) => results.push({ path, action: "blocked", reason });
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      blocked(`cannot inspect: ${error.code ?? error.message}`);
      continue;
    }
    if (info.isSymbolicLink()) {
      blocked("linked entry; inspect and remove the link by hand");
      continue;
    }
    const owner = ownerOf.get(path);
    if (owner === "foreign") {
      blocked(
        "owned by another account (for example a Codex sandbox); take ownership so it can be reviewed and deleted",
      );
      continue;
    }
    if (owner === "unreadable") {
      blocked("ownership unreadable (access denied); take ownership so it can be reviewed and deleted");
      continue;
    }
    const measured = info.isDirectory()
      ? await measure(path)
      : { bytes: info.size, files: 1, newest: info.mtimeMs, unreadable: 0, linked: 0 };
    if (measured.unreadable) {
      blocked(
        `${measured.unreadable} unreadable paths (access denied); take ownership so it can be reviewed and deleted`,
      );
      continue;
    }
    if (measured.linked || measured.truncated) {
      blocked(measured.linked ? "contains links; inspect by hand" : "too many members to audit; inspect by hand");
      continue;
    }
    if (info.isDirectory() && !measured.files) continue;
    if (measured.newest >= cutoff) {
      if (measured.bytes > largeYoungBytes)
        results.push({
          path,
          action: "warn",
          reason: `${(measured.bytes / GiB).toFixed(1)} GiB unmanaged; register it with pnpm artifacts begin, or list its name in .local/keep.txt, or it moves to Trash after two days`,
        });
      continue;
    }
    if (usedBy(consumers, path)) continue;
    stale.push({
      ...entry,
      directory: info.isDirectory(),
      bytes: measured.bytes,
      files: measured.files,
      newest: measured.newest,
      nlink: info.nlink,
      longest: measured.longest || "",
    });
  }
  if (!stale.length) return results;
  if (dryRun) return [...results, ...stale.map(({ path, bytes }) => ({ path, action: "would-move", bytes }))];

  const stamp = new Date(now).toISOString().replaceAll(":", "-");
  let safe;
  try {
    safe = await ensureSafeToDeleteDirectory(trash);
  } catch (error) {
    const reason = String(error?.message ?? error).slice(0, 300);
    return [...results, ...stale.map(({ path }) => ({ path, action: "blocked", reason }))];
  }
  const batch = join(safe, `${stamp}-unmanaged-local-${randomUUID().slice(0, 8)}`);
  await mkdir(batch, { recursive: true });
  const moved = [];
  const fail = (entry, error) =>
    results.push({ path: entry.path, action: "blocked", reason: String(error?.message ?? error).slice(0, 300) });
  const record = (entry, destination) => {
    moved.push({
      name: entry.name,
      original: entry.path,
      current: destination,
      bytes: entry.bytes,
      files: entry.files,
      newest: new Date(entry.newest).toISOString(),
      status: "SAFE TO DELETE",
      checkedAt: new Date().toISOString(),
    });
    results.push({ path: entry.path, action: "moved", destination, bytes: entry.bytes });
  };

  for (const entry of stale.filter(({ directory }) => directory)) {
    const destination = join(batch, entry.name);
    try {
      assertTrashPathLength(destination, entry.longest, `Local entry ${entry.name}`);
      await probe(entry.path);
      await rename(entry.path, destination);
      record(entry, destination);
    } catch (error) {
      fail(entry, error);
    }
  }

  // The delete-access probe works on directories, so loose files are staged together for one probe.
  const files = stale.filter(({ directory, nlink }) => !directory && nlink === 1);
  for (const entry of stale.filter(({ directory, nlink }) => !directory && nlink !== 1))
    fail(entry, "hard-linked file refused");
  if (files.length) {
    const staging = join(local, `.audit-staging-${randomUUID().slice(0, 8)}`);
    const staged = [];
    const settled = new Set();
    try {
      await mkdir(staging);
      for (const entry of files) {
        try {
          const destination = join(batch, "loose-files", entry.name);
          assertTrashPathLength(destination, "", `Local entry ${entry.name}`);
          await rename(entry.path, join(staging, entry.name));
          staged.push(entry);
        } catch (error) {
          fail(entry, error);
          settled.add(entry);
        }
      }
      if (staged.length) {
        await probe(staging);
        const destination = join(batch, "loose-files");
        await rename(staging, destination);
        for (const entry of staged) record(entry, join(destination, entry.name));
      }
    } catch (error) {
      for (const entry of files.filter((item) => !settled.has(item))) {
        const undo = staged.includes(entry)
          ? await rename(join(staging, entry.name), entry.path).then(
              () => null,
              (failure) => failure,
            )
          : null;
        fail(entry, undo ? `${error.message}; could not restore it from ${staging}: ${undo.message}` : error);
      }
    }
    await rmdir(staging).catch(() => {});
  }

  if (moved.length) {
    const reason =
      "Unmanaged .local entry untouched since before yesterday; nothing registered, selected or named in code depends on it.";
    const manifest = {
      format: "mtg-tool-unmanaged-local-v1",
      batch,
      createdAt: new Date(now).toISOString(),
      restore:
        "Move an entry back to its original path and list its name in .local/keep.txt, or the next audit moves it again.",
      entries: moved.map((item) => ({ ...item, reason })),
    };
    try {
      await writeFile(join(batch, "manifest.json"), JSON.stringify(manifest, null, 2));
      await writeFile(
        join(batch, "SAFE-TO-DELETE.txt"),
        `SAFE TO DELETE: every entry in this batch (${moved.length} entries). ${reason}\nmanifest.json lists each original path. Final deletion is your choice.\n`,
      );
    } catch (error) {
      results.push({ path: batch, action: "blocked", reason: `receipt not written: ${error.message}` });
    }
  } else await rmdir(batch).catch(() => {});
  return results;
}
