// Developer artifacts only. Quarantine is an atomic same-volume move, never deletion.
import { spawnSync } from "node:child_process";
import { normalizeLifecycle, retentionDecision, hasRetirement } from "./artifact-disposition.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, readdir, lstat, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareArtifactDeletionAccess } from "./artifact-delete-access.mjs";
import { auditLocal } from "./local-audit.mjs";
import {
  assertTrashPathLength,
  ensureSafeToDeleteDirectory,
  isLinked,
  safeToDeleteDirectory,
} from "./safe-to-delete.mjs";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const format = "archive-developer-artifacts-v1";
const stateDir = (root) => join(root, ".local", "artifacts");
const sha = (text) => createHash("sha256").update(text).digest("hex");
const equal = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
export const contains = (parent, child) => {
  const offset = relative(resolve(parent), resolve(child));
  return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
};
const overlaps = (a, b) => contains(a, b) || contains(b, a);
const exists = async (path) => {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
};
async function noLinks(path) {
  let current = resolve(path);
  for (;;) {
    try {
      if (await isLinked(current)) throw new Error(`Linked path refused: ${current}`);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
async function json(path) {
  await noLinks(path);
  return JSON.parse(await readFile(path, "utf8"));
}
async function atomicJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  await rename(temp, path);
}
async function locked(root, fn) {
  root = await realpath(root);
  await noLinks(root);
  const directory = stateDir(root);
  await noLinks(directory);
  await mkdir(directory, { recursive: true });
  const lock = join(directory, "operation.sqlite");
  await noLinks(lock);
  const database = new DatabaseSync(lock);
  try {
    // A synchronous SQLite busy handler would stall this process's event loop,
    // including a same-process lock holder that is waiting for filesystem I/O.
    // Retry only BUSY/LOCKED asynchronously with bounded backoff so the holder
    // can finish. The deadline covers a 120s native access-preparation child.
    const waitMs = 135_000;
    const deadline = Date.now() + waitMs;
    let delay = 25;
    database.exec("PRAGMA busy_timeout=0");
    for (;;) {
      try {
        database.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE;");
        break;
      } catch (error) {
        const primary = typeof error?.errcode === "number" ? error.errcode & 0xff : null;
        if (error?.code !== "ERR_SQLITE_ERROR" || (primary !== 5 && primary !== 6)) throw error;
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw new Error(`Timed out after ${waitMs}ms waiting for the artifact operation lock`, { cause: error });
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
        delay = Math.min(250, Math.ceil(delay * 1.5));
      }
    }
    const path = join(directory, "index.json");
    const index = (await exists(path)) ? await json(path) : { format, root, gates: {}, entries: [] };
    if (index.format !== format || !equal(index.root, root) || !Array.isArray(index.entries))
      throw new Error("Invalid artifact index");
    return await fn(index, () => atomicJson(path, index), root);
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
}
// Off Windows there is no Desktop to resolve. CI and cloud sessions name the folder that will hold
// "Project Trash" with ARCHIVE_ARTIFACT_DESKTOP; it is ignored on Windows, where the real Desktop wins.
function desktopDirectory() {
  if (process.platform !== "win32") {
    const override = process.env.ARCHIVE_ARTIFACT_DESKTOP;
    if (!override || !isAbsolute(override))
      throw new Error(
        "Initialize an explicit desktop directory on this platform (set ARCHIVE_ARTIFACT_DESKTOP to an absolute path)",
      );
    mkdirSync(override, { recursive: true });
    return override;
  }
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('Desktop')"],
    { encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  if (result.status !== 0 || !result.stdout.trim()) throw new Error("Cannot resolve the Windows Desktop");
  return result.stdout.trim();
}
export async function initializeArtifacts(root = projectRoot, desktop) {
  return locked(root, async (index, save, canonicalRoot) => {
    const configPath = join(stateDir(canonicalRoot), "config.json");
    if (await exists(configPath)) {
      const config = await json(configPath);
      if (config.format !== format || !equal(config.root, canonicalRoot))
        throw new Error("Invalid artifact configuration");
      if (desktop && !equal(config.trash, join(desktop, "Project Trash")))
        throw new Error("Desktop is already configured");
      await validateTrash(canonicalRoot, config.trash);
      return config;
    }
    const parent = await realpath(desktop || desktopDirectory());
    await noLinks(parent);
    const trash = join(parent, "Project Trash");
    await validateTrash(canonicalRoot, trash, { create: true });
    const config = { format, root: canonicalRoot, trash };
    await atomicJson(configPath, config);
    await save();
    return config;
  });
}
// D101: the Desktop Trash belongs to the user, who may empty or delete it at any
// moment. Ownership lives in .local/artifacts/config.json, outside the folder, so
// this inspects only the folder itself (never its contents, no marker or readme)
// and creates it only when setup or a move needs it. A nonempty folder is fine.
// The SAFE TO DELETE child is created separately at move time (safe-to-delete.mjs).
async function validateTrash(root, trash, { create = false } = {}) {
  if (overlaps(root, trash)) throw new Error("Desktop trash must be outside the repository");
  let info = await lstat(trash).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) {
    // A linked ancestor is allowed (D105), but it must not redirect the Trash inside the repository.
    let parent;
    try {
      parent = await realpath(dirname(trash));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // Status tolerates the lazily created Trash; a move needs a clear refusal.
      if (!create) return;
      throw new Error(`Cannot create the Desktop Trash because its parent is missing: ${dirname(trash)}`);
    }
    if (overlaps(root, join(parent, basename(trash)))) throw new Error("Desktop trash must be outside the repository");
    if (!create) return;
    await mkdir(trash).catch((error) => {
      if (error.code === "ENOENT")
        throw new Error(`Cannot create the Desktop Trash because its parent is missing: ${dirname(trash)}`);
      throw error;
    });
    info = await lstat(trash);
  }
  if (overlaps(root, await realpath(trash))) throw new Error("Desktop trash must be outside the repository");
  if (await isLinked(trash)) throw new Error(`Linked path refused: ${trash}`);
  if (!info.isDirectory()) throw new Error(`Configured Desktop Trash is not a directory: ${trash}`);
}
async function configFor(root) {
  const config = await json(join(stateDir(root), "config.json"));
  if (config.format !== format || !equal(config.root, root))
    throw new Error("Initialize the artifact desktop folder first");
  await validateTrash(root, config.trash);
  return config;
}
function allowed(root, path, kind) {
  if (!isAbsolute(path) || equal(path, root) || contains(path, root) || equal(path, parse(path).root))
    throw new Error("Unsafe artifact root");
  if (contains(root, path)) {
    const part = relative(root, path).split(sep).join("/");
    if (
      !/^\.local\/(?:tooling\/\d{4}-\d{2}-\d{2}T[^/]+|managed-artifacts\/[^/]+|named-collection-api\/[^/]+|p1-12-acceptance-[^/]+)$/.test(
        part,
      )
    )
      throw new Error("Only owned developer output locations can be registered");
  } else if (
    !["runtime-bundle", "runtime-proof", "shell-proof"].includes(kind) ||
    !equal(dirname(path), dirname(root)) ||
    !basename(path).startsWith("archive-")
  )
    throw new Error("External artifacts must be archive-* direct siblings of this repository");
}
async function selection(root) {
  const file = join(root, ".local", "application-selection.json");
  if (!(await exists(file))) return { stamp: "absent", paths: [] };
  await noLinks(file);
  const body = await readFile(file, "utf8"),
    value = JSON.parse(body),
    configuration = [body],
    paths = [file];
  function visit(item) {
    if (typeof item === "string" && isAbsolute(item)) paths.push(item);
    else if (Array.isArray(item)) item.forEach(visit);
    else if (item && typeof item === "object") Object.values(item).forEach(visit);
  }
  visit(value);
  // Resolve aliases in selected inputs and their small pinned configuration
  // documents; a junction must not hide a live dependency from containment.
  for (const input of [value.checkpoint, value.refreshConfiguration, value.rulesConfiguration]) {
    if (input?.path && (await exists(input.path))) {
      const info = await lstat(input.path);
      if (info.isFile() && info.size <= 2 * 1024 * 1024) {
        const content = await readFile(input.path, "utf8");
        configuration.push(input.path, content);
        visit(JSON.parse(content));
      }
    }
  }
  for (const p of [...paths]) {
    let ancestor = p;
    const suffix = [];
    for (;;) {
      try {
        paths.push(join(await realpath(ancestor), ...suffix));
        break;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        suffix.unshift(basename(ancestor));
        ancestor = parent;
      }
    }
  }
  // A selected checkpoint protects its whole store, not just the JSON file.
  if (value.checkpoint?.path) paths.push(dirname(resolve(value.checkpoint.path)));
  if (value.checkpoint?.path && (await exists(value.checkpoint.path)))
    paths.push(dirname(await realpath(value.checkpoint.path)));
  return { stamp: sha(JSON.stringify(configuration)), paths };
}
async function tree(path) {
  await noLinks(path);
  const rootStat = await lstat(path);
  if (!rootStat.isDirectory()) throw new Error("Artifact root must be a directory");
  const rows = [];
  let bytes = 0;
  const pending = [path];
  while (pending.length) {
    const current = pending.pop(),
      info = await lstat(current);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink > 1))
      throw new Error("Linked or special artifact member refused");
    const name = relative(path, current).split(sep).join("/");
    let digest = "";
    if (info.isFile()) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(current)) hash.update(chunk);
      digest = hash.digest("hex");
      const after = await lstat(current);
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ino !== info.ino)
        throw new Error("Artifact changed while sealing");
    }
    rows.push([name, info.isDirectory() ? "d" : "f", info.dev, info.ino, info.isFile() ? info.size : 0, digest]);
    if (rows.length > 100000) throw new Error("Artifact inventory exceeds the bounded member limit");
    if (info.isDirectory()) for (const item of await readdir(current)) pending.push(join(current, item));
    else bytes += info.size;
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  const longestMember = rows.reduce((longest, row) => (row[0].length > longest.length ? row[0] : longest), "");
  return {
    seal: sha(JSON.stringify(rows)),
    bytes,
    members: rows.length,
    device: rootStat.dev,
    inode: rootStat.ino,
    longestMember,
  };
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}
// Known producers declare why output exists before they allocate it. Unknown kinds
// must supply a policy rather than silently acquire a permanent history allowance.
function producerLifecycle(kind, group) {
  const rules = {
    verification: [16 * 1024 ** 2, "rolling-results", "Bounded recent verification diagnostics"],
    "runtime-bundle": [1024 ** 3, "explicit-release", "Runtime candidate for its current proof consumers"],
    "runtime-input": [256 * 1024 ** 2, "explicit-release", "Authored input for current proof consumers"],
    "runtime-proof": [256 * 1024 ** 2, "producer-closed", "Disposable runtime rehearsal"],
    "shell-proof": [256 * 1024 ** 2, "producer-closed", "Disposable shell rehearsal"],
    "foundation-restore": [17 * 1024 ** 3, "producer-closed", "Disposable independent acceptance restore"],
  };
  const rule = rules[kind];
  if (!rule) throw new Error("Unknown producer requires explicit lifecycle metadata");
  return {
    ownerTicket: process.env.ARCHIVE_TICKET_ID || `workflow:${kind}`,
    producer: group,
    purpose: rule[2],
    byteBudget: rule[0],
    releaseWhen: rule[1],
  };
}
/** @param {{ root?: string, path: string, kind: string, group: string, gates?: string[], dependencies?: string[], adoptEmpty?: boolean, reserveOnly?: boolean, lifecycle?: any }} options */
export async function beginArtifact({
  root = projectRoot,
  path,
  kind,
  group,
  gates = [],
  dependencies = [],
  adoptEmpty = false,
  reserveOnly = false,
  lifecycle = producerLifecycle(kind, group),
}) {
  // Reject an occupied producer target before waiting for an unrelated inventory.
  // Repeat under the lock because another producer can race this preflight.
  path = resolve(path);
  await noLinks(path);
  if (reserveOnly && (await exists(path))) throw new Error("EEXIST: producer output must be absent");
  return locked(root, async (index, save, canonicalRoot) => {
    path = resolve(path);
    await noLinks(path);
    if (reserveOnly && (await exists(path))) throw new Error("EEXIST: producer output must be absent");
    allowed(canonicalRoot, path, kind);
    lifecycle = normalizeLifecycle(lifecycle);
    if (!group || !kind || gates.some((g) => !/^[a-z0-9-]+$/.test(g)))
      throw new Error("Artifact kind, group and valid gate names required");
    if ((await selection(canonicalRoot)).paths.some((p) => overlaps(p, path)))
      throw new Error("Artifact overlaps selected application inputs");
    if (index.entries.some((e) => !["quarantined", "absent"].includes(e.state) && overlaps(e.path, path)))
      throw new Error("Artifact root overlaps a registered output");
    if (reserveOnly) {
      /* Producer still performs its own exclusive creation. */
    } else if (adoptEmpty) {
      if ((await readdir(path)).length) throw new Error("Only a fresh empty producer root may be adopted");
    } else {
      await noLinks(dirname(path));
      await mkdir(dirname(path), { recursive: true });
      await mkdir(path);
    }
    const stat = reserveOnly ? null : await lstat(path);
    const entry = {
      id: randomUUID(),
      path,
      kind,
      group,
      lifecycle,
      gates,
      dependencies: dependencies.map((p) => resolve(p)),
      state: "running",
      pid: process.pid,
      createdAt: new Date().toISOString(),
      identity: stat ? [stat.dev, stat.ino] : null,
      pins: [],
    };
    index.entries.push(entry);
    await save();
    return entry;
  });
}
export async function finishArtifact(root, id, status = "passed", { beforeRetirement } = {}) {
  if (!["passed", "failed", "cancelled"].includes(status))
    throw new Error("Expected passed, failed or cancelled terminal status");
  return locked(root, async (index, save, canonicalRoot) => {
    const e = index.entries.find((e) => e.id === id);
    if (!e || e.state !== "running") throw new Error("Artifact is not running");
    if (!(await exists(e.path))) {
      e.state = "absent";
      e.status = status;
      e.pid = null;
      await save();
      return e;
    }
    const measured = await tree(e.path);
    if (e.identity && (measured.device !== e.identity[0] || measured.inode !== e.identity[1]))
      throw new Error("Artifact root identity changed");
    delete measured.longestMember;
    Object.assign(e, measured, { state: "complete", status, finishedAt: new Date().toISOString(), pid: null });
    // One reading is enough here: the sweep reads the running commands again before it moves anything.
    const commands = activeCommands();
    e.disposition = artifactDecision(e, index, await selection(canonicalRoot), commands);
    if (e.disposition.decision === "ready-for-deletion") {
      // Prepare before publishing eligibility, under the same OS mutex. Another
      // maintainer must never move a just-closed output before its ACL checks.
      await beforeRetirement?.(structuredClone(e));
      // Every producer uses this boundary, including callers without a browser
      // hook. A failed preparation leaves the persisted entry running.
      e.retirementPreparation = await prepareArtifactDeletionAccess(e.path);
      if ((await tree(e.path)).seal !== e.seal) throw new Error("Artifact changed during retirement preparation");
      e.disposition = artifactDecision(e, index, await selection(canonicalRoot), commands);
    }
    await save();
    return e;
  });
}
// Explicit one-time enrollment of reviewed, recognizable legacy developer output.
// Automatic maintenance never discovers or adopts arbitrary directories.
export async function enrollReviewedArtifact({
  root = projectRoot,
  path,
  kind,
  group,
  dependencies = [],
  reason,
  pins = [],
  lifecycle = producerLifecycle(kind, group),
}) {
  if (!reason?.trim()) throw new Error("An explicit legacy review reason is required");
  return locked(root, async (index, save, canonicalRoot) => {
    path = resolve(path);
    allowed(canonicalRoot, path, kind);
    await noLinks(path);
    const prior = index.entries.find((e) => !["quarantined", "absent"].includes(e.state) && equal(e.path, path));
    if (prior) return prior;
    lifecycle = normalizeLifecycle(lifecycle);
    if ((await selection(canonicalRoot)).paths.some((p) => overlaps(path, p)))
      throw new Error("Legacy output overlaps current selection");
    if (index.entries.some((e) => !["quarantined", "absent"].includes(e.state) && overlaps(e.path, path)))
      throw new Error("Legacy output overlaps a registered artifact");
    const markers =
      kind === "verification"
        ? [["summary.json", null]]
        : kind === "runtime-input"
          ? [["artifact-producer.json", "archive-authored-runtime-fixture-v1"]]
          : [
              ["runtime-proof.json", "archive-runtime-proof-v1"],
              ["progress.json", "archive-runtime-rehearsal-v1"],
              ["job-spec.json", "archive-owned-job-spec-v1"],
              ["shell-status.json", "archive-electron-shell-proof-v1"],
              ["shell-status.json", "archive-electron-shell-proof-v2"],
            ];
    let proof;
    for (const [file, expected] of markers) {
      if (!(await exists(join(path, file)))) continue;
      const value = await json(join(path, file));
      if (
        expected
          ? value.format === expected
          : Number.isInteger(value.exitCode) &&
            Array.isArray(value.results) &&
            value.results.every((r) => Number.isInteger(r.exitCode))
      ) {
        proof = value;
        break;
      }
    }
    if (!proof) throw new Error("No recognized producer evidence; retain legacy directory for review");
    if (kind === "verification" && (await readdir(path)).some((n) => !/^(?:summary\.json|[a-z0-9-]+\.log)$/.test(n)))
      throw new Error("Unrecognized verification-run members");
    const measured = await tree(path),
      info = await lstat(path);
    delete measured.longestMember;
    const status =
      proof.exitCode === 0 ||
      proof.status === "pass" ||
      proof.status === "passed" ||
      proof.format === "archive-runtime-proof-v1" ||
      proof.format === "archive-authored-runtime-fixture-v1"
        ? "passed"
        : "failed";
    const entry = {
      id: randomUUID(),
      path,
      kind,
      group,
      dependencies: dependencies.map((p) => resolve(p)),
      gates: [],
      lifecycle,
      pins,
      state: "complete",
      status,
      createdAt: info.birthtime.toISOString(),
      finishedAt: info.mtime.toISOString(),
      pid: null,
      reviewReason: reason,
      ...measured,
    };
    index.entries.push(entry);
    await save();
    return entry;
  });
}
export async function setArtifactGate(root, gate, accepted, note) {
  if (!/^[a-z0-9-]+$/.test(gate) || !note?.trim())
    throw new Error("A gate and explicit user-results note are required");
  return locked(root, async (index, save) => {
    index.gates[gate] = { accepted, note, at: new Date().toISOString() };
    await save();
  });
}
export async function setArtifactPin(root, id, reason, hold = true) {
  if (!reason?.trim()) throw new Error("A pin reason is required");
  return locked(root, async (index, save) => {
    const e = index.entries.find((e) => e.id === id);
    if (!e) throw new Error("Unknown artifact");
    e.pins = hold ? [...new Set([...e.pins, reason])] : e.pins.filter((p) => p !== reason);
    await save();
  });
}
function ownReasonFor(e, index, protectedPaths, activeCommands) {
  if (e.state !== "complete")
    return e.state === "running" && !alive(e.pid) ? "interrupted producer; inspect and finalize explicitly" : e.state;
  if (!hasRetirement(e) && e.pins.length) return `pinned: ${e.pins.join(", ")}`;
  const gate = e.gates.find((g) => !index.gates[g]?.accepted);
  if (gate && !hasRetirement(e)) return `awaiting ${gate}`;
  if (protectedPaths.some((p) => overlaps(p, e.path))) return "selected application dependency";
  if (
    activeCommands.some((line) =>
      line.replaceAll("/", "\\").toLowerCase().includes(e.path.replaceAll("/", "\\").toLowerCase()),
    )
  )
    return "active process uses artifact";
  // Keep a small rolling log history. Full payloads need an actual pin or
  // consumer after acceptance, rather than retaining extra multi-GiB copies.
  if (e.lifecycle?.releaseWhen === "rolling-results" && !hasRetirement(e)) {
    const peers = index.entries
      .filter((p) => p.kind === e.kind && p.state === "complete" && p.group === e.group && p.status === e.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    if (peers.slice(0, e.status === "passed" ? 2 : 1).some((p) => p.id === e.id)) return "retained recent result";
  }
  const policy = retentionDecision(e);
  return policy.decision === "ready-for-deletion" ? null : policy.reason;
}
// Trace only genuinely retained roots. Disposable outputs do not keep each
// other alive merely because they form a historical dependency chain or cycle.
function reasonFor(e, index, protectedPaths, commands) {
  const own = ownReasonFor(e, index, protectedPaths, commands);
  if (own) return own;
  const retained = index.entries.filter(
    (other) =>
      other.id !== e.id &&
      !["quarantined", "absent"].includes(other.state) &&
      ownReasonFor(other, index, protectedPaths, commands),
  );
  const seen = new Set();
  const pending = [...retained];
  while (pending.length) {
    const consumer = pending.pop();
    if (seen.has(consumer.id)) continue;
    seen.add(consumer.id);
    for (const path of consumer.dependencies) {
      if (overlaps(e.path, path)) return "referenced by another retained artifact";
      for (const dependency of index.entries) {
        if (!["quarantined", "absent"].includes(dependency.state) && overlaps(dependency.path, path))
          pending.push(dependency);
      }
    }
  }
  return null;
}
function artifactDecision(e, index, selected, commands) {
  const policy = retentionDecision(e),
    reason = reasonFor(e, index, selected.paths, commands);
  return {
    ...policy,
    decision: reason ? (policy.decision === "hold" ? "hold" : "keep") : "ready-for-deletion",
    reason: reason || policy.reason,
    currentPath: e.custody?.path || (e.state === "quarantined" ? e.destination : e.path),
    bytes: e.bytes || 0,
    selectionStamp: selected.stamp,
    evaluatedAt: new Date().toISOString(),
  };
}
export async function retireArtifact(root, id, reason, lifecycle) {
  return (await retireArtifacts(root, [id], reason, lifecycle))[0];
}
export async function retireArtifacts(root, ids, reason, lifecycle) {
  if (!reason?.trim()) throw new Error("A concrete current-need retirement reason is required");
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length)
    throw new Error("A nonempty unique artifact id list is required");
  // This changes metadata only. Keep the slow process inventory outside the
  // mutex; guarded quarantine always refreshes consumers before its actual move.
  const commands = activeCommands();
  return locked(root, async (index, save, canonicalRoot) => {
    const entries = ids.map((id) => index.entries.find((item) => item.id === id));
    if (entries.some((e) => !e || e.state !== "complete"))
      throw new Error("Only closed owned artifacts can be retired");
    const policies = entries.map((e) =>
      normalizeLifecycle(lifecycle || e.lifecycle || producerLifecycle(e.kind, e.group)),
    );
    const retirement = { reason: reason.trim(), at: new Date().toISOString() };
    entries.forEach((e, i) => {
      e.lifecycle = policies[i];
      e.retirement = { ...retirement };
    });
    const selected = await selection(canonicalRoot);
    for (const e of entries) e.disposition = artifactDecision(e, index, selected, commands);
    await save();
    return entries.map((e) => e.disposition);
  });
}
// Reconcile an already moved, explicitly reviewed artifact without adopting an
// arbitrary Trash directory. Original producer identity AND seal must still match.
export async function recordArtifactCustody(root, id, path, reason) {
  if (!reason?.trim()) throw new Error("An explicit obsolete-output reason is required");
  return locked(root, async (index, save, canonicalRoot) => {
    const config = await configFor(canonicalRoot),
      e = index.entries.find((item) => item.id === id);
    if (!e || e.state !== "complete" || (await exists(e.path)))
      throw new Error("Original artifact must be closed and absent");
    path = resolve(path);
    if (equal(path, config.trash) || !contains(config.trash, path) || basename(path) !== basename(e.path))
      throw new Error("Custody must name the exact artifact inside owned Desktop Trash");
    await noLinks(path);
    const selected = await selection(canonicalRoot),
      commands = activeCommands();
    if (selected.paths.some((p) => overlaps(p, path) || overlaps(p, e.path)))
      throw new Error("Selected application dependency");
    if (
      commands.some(
        (line) => line.toLowerCase().includes(path.toLowerCase()) || line.toLowerCase().includes(e.path.toLowerCase()),
      )
    )
      throw new Error("Active process uses artifact");
    const lifecycle = normalizeLifecycle(e.lifecycle || producerLifecycle(e.kind, e.group));
    const retirement = { reason: reason.trim(), at: new Date().toISOString() };
    const proposed = { ...e, lifecycle, retirement };
    const proposedIndex = { ...index, entries: index.entries.map((item) => (item.id === e.id ? proposed : item)) };
    const required = reasonFor(proposed, proposedIndex, selected.paths, commands);
    if (required) throw new Error(`Moved artifact is still required: ${required}`);
    const measured = await tree(path);
    if (measured.device !== e.device || measured.inode !== e.inode || measured.seal !== e.seal)
      throw new Error("Custody identity or producer contents changed");
    // Explicit custody enrollment is still an unfinished retirement, not a
    // later consumer of an already SAFE payload.
    const preparation = await prepareArtifactDeletionAccess(path);
    if ((await tree(path)).seal !== e.seal || (await selection(canonicalRoot)).stamp !== selected.stamp)
      throw new Error("Custody changed during retirement preparation");
    e.lifecycle = lifecycle;
    e.retirement = retirement;
    e.custody = { path, original: e.path, recordedAt: new Date().toISOString() };
    e.retirementPreparation = preparation;
    e.state = "quarantined";
    e.disposition = {
      decision: "ready-for-deletion",
      reasonCode: "reviewed-custody",
      reason: reason.trim(),
      currentPath: path,
      bytes: measured.bytes,
      evaluatedAt: new Date().toISOString(),
      selectionStamp: selected.stamp,
    };
    await save();
    return e.disposition;
  });
}
function activeCommands() {
  if (process.platform !== "win32") return [];
  // A closed producer's controller is still returning from this call. Its
  // own argv must not retain the just-finished output; running registry entries
  // and declared consumer dependencies still protect work in this process.
  // UTF-8, because the console code page turns a curly quote into a plain one and breaks the JSON.
  const ps = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(Get-CimInstance Win32_Process -Filter "(Name = 'node.exe' OR Name = 'electron.exe') AND ProcessId <> ${process.pid}" | Select-Object -ExpandProperty CommandLine) | ConvertTo-Json -Compress`;
  // An inherited PowerShell 7 PSModulePath stops Windows PowerShell loading its own modules
  // (same fix as artifact-delete-access.mjs); without it the consumer check would fail closed for everyone.
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    env: environment,
  });
  if (r.status !== 0) throw new Error("Cannot verify active artifact consumers");
  // Another process's command line can carry raw control characters, which JSON.parse rejects (#1016).
  // eslint-disable-next-line no-control-regex
  const values = JSON.parse((r.stdout || "[]").replace(/[\u0000-\u001f]/g, " "));
  return (Array.isArray(values) ? values : [values]).filter((x) => typeof x === "string");
}
class RecoveryProblem extends Error {
  constructor(code, message, sourcePresent, destinationPresent) {
    super(message);
    this.code = code;
    this.sourcePresent = sourcePresent;
    this.destinationPresent = destinationPresent;
  }
}
async function recover(index, save, root, trash) {
  // Configuration is global: a foreign/absent Trash root never becomes per-entry state.
  await validateTrash(root, trash);
  const failures = [];
  for (const e of index.entries.filter((e) => e.state === "moving" || e.state === "restoring")) {
    allowed(root, e.path, e.kind);
    if (
      !e.batch ||
      (!equal(dirname(e.batch), trash) && !equal(dirname(e.batch), safeToDeleteDirectory(trash))) ||
      !knownDestination(root, e.path, e.id, e.destination, e.batch)
    )
      throw new Error("Invalid artifact journal batch or destination");
    await noLinks(e.batch);
    await noLinks(e.destination);
    if (!contains(trash, e.destination)) throw new Error("Journal target outside owned trash");
    try {
      const source = await exists(e.path);
      let target = await exists(e.destination);
      if (source && target)
        throw new RecoveryProblem(
          "both-locations-present",
          `Ambiguous interrupted artifact move ${e.id}; both source and destination exist`,
          true,
          true,
        );
      if (!source && !target)
        throw new RecoveryProblem(
          "both-locations-absent",
          `Interrupted artifact move ${e.id}; neither source nor expected destination exists`,
          false,
          false,
        );
      let measured;
      try {
        measured = await tree(source ? e.path : e.destination);
      } catch (error) {
        throw new RecoveryProblem(
          "inventory-unsafe",
          `Interrupted artifact inventory is unsafe: ${error.message}`,
          source,
          target,
        );
      }
      if (measured.seal !== e.seal)
        throw new RecoveryProblem("seal-changed", "Interrupted artifact inventory changed", source, target);
      if (target && (await selection(root)).paths.some((path) => overlaps(e.path, path))) {
        // The process may have stopped between rename and its post-move check.
        // Restore a newly selected output instead of finalizing its quarantine.
        await noLinks(e.path);
        await rename(e.destination, e.path);
        target = false;
      }
      if (target) {
        const fresh = await selection(root);
        const proposed = { ...e, state: "complete" };
        const proposedIndex = { ...index, entries: index.entries.map((item) => (item.id === e.id ? proposed : item)) };
        const held = reasonFor(proposed, proposedIndex, fresh.paths, activeCommands());
        if (held) throw new RecoveryProblem("retirement-held", held, source, target);
        try {
          e.retirementPreparation = await prepareArtifactDeletionAccess(e.destination);
          if ((await tree(e.destination)).seal !== e.seal || (await selection(root)).stamp !== fresh.stamp)
            throw new Error("Interrupted retirement changed during deletion preparation");
        } catch (error) {
          throw new RecoveryProblem("retirement-access", error.message, source, target);
        }
      }
      e.state = target ? "quarantined" : "complete";
      if (!target) e.pins = [...new Set([...e.pins, "restored"])];
      delete e.recovery;
      const manifestPath = join(e.batch, "manifest.json");
      if (await exists(manifestPath)) {
        const manifest = await json(manifestPath);
        if (manifest.format !== format || !equal(manifest.root, root))
          throw new Error("Invalid interrupted batch manifest");
        const receipt = manifest.entries.find((item) => item.id === e.id);
        if (receipt) receipt.state = target ? "quarantined" : "restored";
        await atomicJson(manifestPath, manifest);
      }
      await save();
    } catch (error) {
      if (!(error instanceof RecoveryProblem)) throw error;
      const selected = await selection(root);
      const at = new Date().toISOString();
      const reason = `${error.message}. Preserve this entry and its real dependencies; inspect the original path and expected destination before any explicit reconciliation.`;
      // The unfinished state remains retained, so dependency closure keeps
      // protecting every real input from unrelated sweeps and restoration.
      e.recovery = {
        status: "needs-review",
        code: error.code,
        reason: error.message,
        at,
        sourcePresent: error.sourcePresent,
        destinationPresent: error.destinationPresent,
        batch: e.batch,
        destination: e.destination,
      };
      e.disposition = {
        decision: "hold",
        reasonCode: "recovery-required",
        reason,
        currentPath: error.sourcePresent ? e.path : error.destinationPresent ? e.destination : null,
        bytes: error.sourcePresent || error.destinationPresent ? e.bytes : 0,
        selectionStamp: selected.stamp,
        evaluatedAt: at,
      };
      await save();
      failures.push({ id: e.id, path: e.path, action: "blocked", reason });
    }
  }
  return failures;
}
function legacyDestination(root, path, id, batch) {
  const offset = contains(root, path) ? join("project", relative(root, path)) : join("external", id, basename(path));
  return join(batch, offset);
}
// Only the id: the manifest holds the original path, and long names push members past the Trash limit.
function expectedDestination(id, batch) {
  return join(batch, id.slice(0, 8));
}
function knownDestination(root, path, id, destination, batch) {
  return (
    equal(destination, expectedDestination(id, batch)) || equal(destination, legacyDestination(root, path, id, batch))
  );
}
// A missing payload is not a successful recovery. Only an explicit, checked
// acknowledgement can end an unfinished journal and release its dependencies.
export async function acknowledgeAbsentArtifact(root, id, note) {
  if (!note?.trim()) throw new Error("An explicit absence acknowledgement note is required");
  return locked(root, async (index, save, canonicalRoot) => {
    const config = await configFor(canonicalRoot),
      e = index.entries.find((item) => item.id === id);
    if (!e || !["moving", "restoring"].includes(e.state)) throw new Error("Expected an unfinished artifact journal");
    allowed(canonicalRoot, e.path, e.kind);
    if (
      !e.batch ||
      (!equal(dirname(e.batch), config.trash) && !equal(dirname(e.batch), safeToDeleteDirectory(config.trash))) ||
      !knownDestination(canonicalRoot, e.path, e.id, e.destination, e.batch)
    )
      throw new Error("Invalid artifact journal batch or destination");
    await noLinks(e.path);
    await noLinks(e.batch);
    await noLinks(e.destination);
    const at = new Date().toISOString();
    const proposed = {
      ...e,
      state: "complete",
      status: "passed",
      pid: null,
      retirement: { reason: note.trim(), at },
      lifecycle: normalizeLifecycle(e.lifecycle || producerLifecycle(e.kind, e.group)),
    };
    delete proposed.recovery;
    const proposedIndex = { ...index, entries: index.entries.map((item) => (item.id === id ? proposed : item)) };
    async function assertAbsentAndUnneeded() {
      const selected = await selection(canonicalRoot),
        commands = activeCommands();
      if (selected.paths.some((p) => overlaps(p, e.path) || overlaps(p, e.destination)))
        throw new Error("Selected application dependency cannot be acknowledged absent");
      if (
        commands.some((line) =>
          line.replaceAll("/", "\\").toLowerCase().includes(e.destination.replaceAll("/", "\\").toLowerCase()),
        )
      )
        throw new Error("Active process uses artifact destination");
      const required = reasonFor(proposed, proposedIndex, selected.paths, commands);
      if (required) throw new Error(`Absent artifact is still required: ${required}`);
      if ((await exists(e.path)) || (await exists(e.destination)))
        throw new Error("Both journal locations must be absent");
    }
    await assertAbsentAndUnneeded();
    const manifestPath = join(e.batch, "manifest.json");
    let manifest, receipt;
    if (await exists(manifestPath)) {
      manifest = await json(manifestPath);
      if (manifest.format !== format || !equal(manifest.root, canonicalRoot) || !Array.isArray(manifest.entries))
        throw new Error("Invalid interrupted batch manifest");
      receipt = manifest.entries.find((item) => item.id === id);
      if (
        receipt &&
        (!equal(receipt.original, e.path) || !equal(receipt.destination, e.destination) || receipt.seal !== e.seal)
      )
        throw new Error("Interrupted receipt ownership mismatch");
    }
    await noLinks(e.path);
    await noLinks(e.batch);
    await noLinks(e.destination);
    await assertAbsentAndUnneeded();
    const reconciliation = {
      note: note.trim(),
      at,
      previousState: e.state,
      original: e.path,
      destination: e.destination,
    };
    if (receipt) {
      receipt.state = "absent-acknowledged";
      receipt.reconciliation = reconciliation;
      delete receipt.decision;
      await atomicJson(manifestPath, manifest);
    }
    e.state = "absent";
    e.pid = null;
    e.reconciliation = reconciliation;
    delete e.recovery;
    e.disposition = {
      decision: "absent",
      reasonCode: "acknowledged-absence",
      reason: note.trim(),
      currentPath: null,
      bytes: 0,
      evaluatedAt: at,
    };
    await save();
    return e.disposition;
  });
}
export async function sweepArtifacts(root = projectRoot, { dryRun = false, commands, beforeMove, afterMove } = {}) {
  return locked(root, async (index, save, canonicalRoot) => {
    const config = await configFor(canonicalRoot),
      paths = await selection(canonicalRoot);
    const recovered = dryRun ? [] : await recover(index, save, canonicalRoot, config.trash);
    const consumers = commands || activeCommands();
    const results = [...recovered];
    let batch, manifest;
    const entries = [...index.entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const e of entries) {
      if (e.state === "quarantined" || e.state === "absent") continue;
      if (e.recovery?.status === "needs-review") {
        if (!recovered.some((item) => item.id === e.id))
          results.push({ id: e.id, path: e.path, action: "blocked", reason: e.recovery.reason });
        continue;
      }
      // A stale snapshot may conservatively hold an output. Only candidates
      // need fresh dependency reads, avoiding repeated private-config reads for
      // hundreds of already gated historical entries.
      const disposition = artifactDecision(e, index, paths, consumers);
      if (!dryRun) e.disposition = disposition;
      const reason = reasonFor(e, index, paths.paths, consumers);
      if (reason) {
        results.push({ id: e.id, path: e.path, action: "hold", reason, ...disposition });
        continue;
      }
      try {
        const current = await selection(canonicalRoot);
        const changedReason = reasonFor(e, index, current.paths, consumers);
        if (changedReason) {
          results.push({ id: e.id, path: e.path, action: "hold", reason: changedReason });
          continue;
        }
        allowed(canonicalRoot, e.path, e.kind);
        await noLinks(e.path);
        const sealed = await tree(e.path);
        if (sealed.seal !== e.seal) throw new Error("Artifact changed since producer closure");
        if (dryRun) {
          results.push({ id: e.id, path: e.path, action: "would-move", bytes: e.bytes });
          continue;
        }
        const candidateBatch =
          batch ??
          join(
            resolve(safeToDeleteDirectory(config.trash)),
            new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID().slice(0, 8),
          );
        const destination = expectedDestination(e.id, candidateBatch);
        // Refuse before preparing ACLs or journaling so the source stays untouched.
        assertTrashPathLength(destination, sealed.longestMember, `Artifact ${e.id}`);
        // Eligibility can change after closure (pins, dependencies or legacy
        // enrollment), so prove access again at the common move boundary.
        e.retirementPreparation = await prepareArtifactDeletionAccess(e.path);
        if ((await tree(e.path)).seal !== e.seal) throw new Error("Artifact changed during retirement preparation");
        if (!batch) {
          await validateTrash(canonicalRoot, config.trash, { create: true });
          await ensureSafeToDeleteDirectory(config.trash);
          batch = candidateBatch;
          await mkdir(batch);
          manifest = { format, root: canonicalRoot, createdAt: new Date().toISOString(), entries: [] };
        }
        await noLinks(destination);
        await mkdir(dirname(destination), { recursive: true });
        if (await exists(destination)) throw new Error("Quarantine destination already exists");
        if ((await lstat(dirname(destination))).dev !== (await lstat(e.path)).dev)
          throw new Error("Cross-volume quarantine refused; no copy or deletion performed");
        await beforeMove?.(e);
        const lastSelection = await selection(canonicalRoot);
        const liveConsumers = commands === undefined ? activeCommands() : consumers;
        if (lastSelection.stamp !== current.stamp || reasonFor(e, index, lastSelection.paths, liveConsumers))
          throw new Error("Artifact dependencies changed before move");
        // The last read of the payload: nothing in Trash is read or hashed after the move.
        if ((await tree(e.path)).seal !== e.seal) throw new Error("Artifact changed before move");
        // The user may have cleared the batch while the payload was being sealed.
        await mkdir(dirname(destination), { recursive: true });
        e.state = "moving";
        e.destination = destination;
        e.batch = batch;
        await save();
        const receipt = {
          id: e.id,
          original: e.path,
          destination,
          seal: e.seal,
          bytes: e.bytes,
          members: e.members,
          state: "moving",
        };
        manifest.entries.push(receipt);
        await atomicJson(join(batch, "manifest.json"), manifest);
        await rename(e.path, destination);
        await afterMove?.(e);
        if ((await selection(canonicalRoot)).stamp !== current.stamp) {
          if (await exists(e.path))
            throw new Error("Selection changed and original path is occupied; preserve journal for recovery");
          await rename(destination, e.path);
          e.state = "complete";
          e.pins = [...new Set([...e.pins, "restored"])];
          receipt.state = "restored";
          await atomicJson(join(batch, "manifest.json"), manifest).catch(() => {});
          await save();
          throw new Error("Selection changed; artifact restored to original path");
        }
        e.state = "quarantined";
        e.disposition = { ...disposition, currentPath: destination };
        await save();
        receipt.decision = "SAFE TO DELETE";
        receipt.reason = disposition.reason;
        receipt.state = "quarantined";
        // The index above is the record; the batch manifest is a courtesy copy for the
        // user, so failing to update it (cleared folder, antivirus lock) never matters.
        await atomicJson(join(batch, "manifest.json"), manifest).catch(() => {});
        results.push({ id: e.id, path: e.path, action: "moved", destination, bytes: e.bytes });
      } catch (error) {
        if (!dryRun) e.disposition = { ...disposition, decision: "hold", reason: error.message };
        results.push({ id: e.id, path: e.path, action: "blocked", reason: error.message });
      }
    }
    // IA-154: unregistered .local entries are audited here so every maintenance caller enforces it.
    results.push(
      ...(await auditLocal({
        root: canonicalRoot,
        trash: config.trash,
        dryRun,
        selected: paths.paths,
        registered: index.entries
          .filter((e) => !["quarantined", "absent"].includes(e.state))
          .flatMap((e) => [e.path, ...(e.dependencies || [])]),
        consumers,
      })),
    );
    if (!dryRun) await save();
    return { format, dryRun, trash: config.trash, batch, results, selectionAtStart: paths.stamp };
  });
}
export async function restoreBatch(root, batch) {
  return locked(root, async (index, save, canonicalRoot) => {
    const config = await configFor(canonicalRoot);
    batch = resolve(batch);
    if (equal(batch, config.trash) || !contains(config.trash, batch))
      throw new Error("Batch must be inside owned desktop trash");
    await noLinks(batch);
    await recover(index, save, canonicalRoot, config.trash);
    const manifest = await json(join(batch, "manifest.json")).catch((error) => {
      if (error.code === "ENOENT")
        throw new Error(`Batch is no longer in the Desktop Trash (cleared or deleted): ${batch}`);
      throw error;
    });
    if (manifest.format !== format || !equal(manifest.root, canonicalRoot))
      throw new Error("Invalid restoration manifest");
    const blocked = [],
      absent = [],
      restored = [];
    for (const item of manifest.entries) {
      const e = index.entries.find((e) => e.id === item.id);
      if (!e) throw new Error("Unknown restoration entry");
      if (e.state === "complete" && e.pins.includes("restored")) continue;
      allowed(canonicalRoot, e.path, e.kind);
      if (!equal(e.batch, batch) || !knownDestination(canonicalRoot, e.path, e.id, e.destination, batch))
        throw new Error("Invalid restoration destination");
      if (!equal(e.path, item.original) || !equal(e.destination, item.destination))
        throw new Error("Restoration ownership mismatch");
      if (e.recovery?.status === "needs-review") {
        blocked.push({ id: e.id, reason: e.recovery.reason });
        continue;
      }
      if (e.state === "absent" && e.reconciliation && item.state === "absent-acknowledged") {
        absent.push(e.id);
        continue;
      }
      if (
        e.state !== "quarantined" ||
        !equal(e.path, item.original) ||
        !equal(e.destination, item.destination) ||
        !contains(batch, e.destination)
      )
        throw new Error("Restoration ownership mismatch");
      await noLinks(e.path);
      await noLinks(e.destination);
      if (await exists(e.path)) throw new Error("Original path exists; restoration never overwrites files");
      if ((await tree(e.destination)).seal !== e.seal) throw new Error("Quarantined artifact changed");
      if ((await selection(canonicalRoot)).paths.some((p) => overlaps(e.path, p)))
        throw new Error("Restoration overlaps selected inputs");
      await mkdir(dirname(e.path), { recursive: true });
      e.state = "restoring";
      await save();
      await rename(e.destination, e.path);
      e.state = "complete";
      e.pins = [...new Set([...e.pins, "restored"])];
      delete e.retirement;
      delete e.disposition;
      item.state = "restored";
      await atomicJson(join(batch, "manifest.json"), manifest);
      await save();
      restored.push(e.id);
    }
    return { restored: !blocked.length && !absent.length, batch, restoredIds: restored, blocked, absent };
  });
}
export async function artifactStatus(root = projectRoot) {
  return locked(root, async (index, _save, canonicalRoot) => {
    const configPath = join(stateDir(canonicalRoot), "config.json");
    if (await exists(configPath)) {
      const config = await json(configPath);
      if (config.format !== format || !equal(config.root, canonicalRoot))
        throw new Error("Invalid artifact configuration");
      await validateTrash(canonicalRoot, config.trash);
    }
    return { format, gates: index.gates, entries: index.entries };
  });
}
export async function maintainArtifacts(root = projectRoot, print = console.log) {
  try {
    await initializeArtifacts(root);
    const result = await sweepArtifacts(root);
    const moved = result.results.filter((r) => r.action === "moved"),
      blocked = result.results.filter((r) => r.action === "blocked");
    print(
      `Artifacts: ${moved.length} moved to desktop review; ${blocked.length} blocked; ${result.results.filter((r) => r.action === "hold").length} retained.`,
    );
    for (const item of blocked) print(`Artifact retained: ${item.path}: ${item.reason}`);
    for (const item of result.results.filter((r) => r.action === "warn"))
      print(`Unmanaged .local: ${item.path}: ${item.reason}`);
    for (const item of moved) print(`SAFE TO DELETE: ${item.destination} (${item.bytes} bytes)`);
    for (const entry of (await artifactStatus(root)).entries) {
      // Quarantined payloads are already SAFE; repeating their old overrun is noise.
      if (entry.disposition?.budgetExceeded && entry.state !== "quarantined")
        print(
          `Artifact budget exceeded: ${entry.path}: ${entry.bytes}/${entry.lifecycle.byteBudget} bytes; owner ${entry.lifecycle.ownerTicket}`,
        );
    }
    return result;
  } catch (error) {
    print(`Artifact maintenance incomplete: ${error.message}`);
    return { error: error.message };
  }
}
async function main(args) {
  const command = args.shift(),
    options = {};
  while (args.length) {
    const flag = args.shift();
    if (!flag.startsWith("--") || Object.hasOwn(options, flag)) throw new Error("Invalid artifact options");
    const value = args.shift();
    if (!value || value.startsWith("--")) throw new Error(`Missing value: ${flag}`);
    options[flag] = value;
  }
  // recover-empty-trash is an alias of init so older notes still work; nothing needs recovering.
  if (command === "init" || command === "recover-empty-trash")
    console.log(JSON.stringify(await initializeArtifacts(projectRoot), null, 2));
  else if (command === "status") console.log(JSON.stringify(await artifactStatus(), null, 2));
  else if (command === "preview" || command === "sweep") {
    const result = await sweepArtifacts(projectRoot, { dryRun: command === "preview" });
    console.log(JSON.stringify(result, null, 2));
    if (result.results.some((item) => item.action === "blocked")) process.exitCode = 1;
  } else if (command === "maintain") {
    const result = await maintainArtifacts();
    if (result.error || result.results.some((item) => item.action === "blocked")) process.exitCode = 1;
  } else if (command === "accept" || command === "reopen") {
    await setArtifactGate(projectRoot, options["--gate"], command === "accept", options["--note"]);
    console.log("Acceptance gate recorded from the supplied results note.");
    if (command === "accept") {
      const result = await maintainArtifacts();
      if (result.error || result.results.some((item) => item.action === "blocked")) process.exitCode = 1;
    }
  } else if (command === "hold" || command === "release") {
    await setArtifactPin(projectRoot, options["--id"], options["--reason"], command === "hold");
  } else if (command === "begin") {
    const entry = await beginArtifact({
      path: options["--path"],
      kind: options["--kind"],
      group: options["--producer"],
      reserveOnly: true,
      lifecycle: {
        ownerTicket: options["--ticket"],
        producer: options["--producer"],
        purpose: options["--purpose"],
        byteBudget: Number(options["--budget-bytes"]),
        releaseWhen: options["--release-when"],
      },
    });
    console.log(JSON.stringify(entry, null, 2));
  } else if (command === "finish") {
    console.log(JSON.stringify(await finishArtifact(projectRoot, options["--id"], options["--status"]), null, 2));
    const result = await maintainArtifacts();
    if (result.error || result.results.some((item) => item.action === "blocked")) process.exitCode = 1;
  } else if (command === "retire") {
    console.log(JSON.stringify(await retireArtifact(projectRoot, options["--id"], options["--reason"]), null, 2));
    const result = await maintainArtifacts();
    if (result.error || result.results.some((item) => item.action === "blocked")) process.exitCode = 1;
  } else if (command === "reconcile-absent") {
    console.log(
      JSON.stringify(await acknowledgeAbsentArtifact(projectRoot, options["--id"], options["--note"]), null, 2),
    );
  } else if (command === "custody") {
    console.log(
      JSON.stringify(
        await recordArtifactCustody(projectRoot, options["--id"], options["--path"], options["--reason"]),
        null,
        2,
      ),
    );
  } else if (command === "restore") {
    const result = await restoreBatch(projectRoot, options["--batch"]);
    console.log(JSON.stringify(result, null, 2));
    if (!result.restored) process.exitCode = 1;
  } else
    throw new Error(
      "Artifacts: init | recover-empty-trash | status | preview | sweep | begin --path <owned root> --kind <kind> --ticket <ticket> --producer <producer> --purpose <need> --budget-bytes <bytes> --release-when <rule> | finish --id <id> --status <passed|failed|cancelled> | retire --id <id> --reason <ended need> | reconcile-absent --id <id> --note <checked absence> | custody --id <id> --path <Desktop path> --reason <ended need> | accept/reopen --gate <name> --note <user results> | hold/release --id <id> --reason <reason> | restore --batch <path>",
    );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
