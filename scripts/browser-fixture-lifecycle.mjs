// IA96 Phase 1 browser-proof fixture lifecycle.
//
// Browser acceptance fixtures are disposable producer output: begin an owned
// registry entry before the first fixture byte, close all native/cache handles
// in the producer, then finish and let the managed artifact sweep quarantine
// the exact root on the same volume. This module never deletes an authored
// root, never adopts an old/unknown directory, and never follows links.

import { lstat, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  initializeArtifacts,
  maintainArtifacts,
  projectRoot,
  sweepArtifacts,
} from "./artifacts.mjs";

export const BROWSER_FIXTURE_OWNER = "IA96";
export const BROWSER_FIXTURE_PURPOSE = "IA96 support Phase1 browser proof";
export const BROWSER_FIXTURE_RELEASE = "producer-closed";
export const BROWSER_FIXTURE_KIND = "verification";
export const BROWSER_FIXTURE_GROUP = "IA96-browser-proof";
export const BROWSER_FIXTURE_FORMAT = "archive-browser-fixture-lifecycle-v1";
export const BROWSER_FIXTURE_BUDGET_BYTES = {
  legacy: 32 * 1024 ** 2,
  named: 32 * 1024 ** 2,
};

export const BROWSER_FIXTURE_PRODUCERS = Object.freeze({
  legacyHarness: "scripts/test-e2e.ps1",
  legacyServer: "apps/api/scripts/acceptance-server.ts",
  namedServer: "apps/api/scripts/named-collection-acceptance-server.ts",
  registeredDeckServer: "apps/api/scripts/registered-deck-e2e-server.ts",
  lifecycleTest: "scripts/browser-fixture-lifecycle.test.mjs",
});

const knownProducers = new Set(Object.values(BROWSER_FIXTURE_PRODUCERS));
const managedParent = (root) => join(root, ".local", "managed-artifacts");
const namedParent = (root) => join(root, ".local", "named-collection-api");

const samePath = (a, b) =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

const contains = (parent, child) => {
  const offset = relative(resolve(parent), resolve(child));
  return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
};

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function lifecycleFor(producer, budgetBytes) {
  if (!knownProducers.has(producer)) throw new Error(`Unknown browser fixture producer: ${producer}`);
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0)
    throw new Error("Browser fixture byte budget must be a positive safe integer");
  return {
    ownerTicket: BROWSER_FIXTURE_OWNER,
    producer,
    purpose: BROWSER_FIXTURE_PURPOSE,
    byteBudget: budgetBytes,
    releaseWhen: BROWSER_FIXTURE_RELEASE,
  };
}

function assertAllowedFreshPath(root, path) {
  const absolute = resolve(path);
  const parent = [managedParent(root), namedParent(root)].find(
    (candidate) => contains(candidate, absolute) && !samePath(candidate, absolute),
  );
  if (!parent) throw new Error(`Browser fixture root is outside an owned parent: ${absolute}`);
  const name = basename(absolute);
  const pattern = samePath(parent, managedParent(root)) ? /^browser-[A-Za-z0-9-]+$/ : /^fixture-[A-Za-z0-9-]+$/;
  if (!pattern.test(name)) throw new Error(`Browser fixture root has an unowned name: ${absolute}`);
  return absolute;
}

// A junction or symlink must never hide the real location of an authored root.
async function assertNoLinkedAncestors(path) {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error(`Linked browser fixture path refused: ${current}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function assertPlainRoot(path) {
  await assertNoLinkedAncestors(dirname(path));
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error(`Browser fixture root must be a regular directory: ${path}`);
}

// The retirement preparation may only touch this exact authored tree. Reject
// links, hardlinks and special members before and after the ACL change.
async function assertOwnedPlainMembers(root) {
  const absolute = resolve(root);
  const pending = [absolute];
  while (pending.length) {
    const current = pending.pop();
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`Linked browser fixture member refused: ${current}`);
    if (info.isDirectory()) {
      for (const name of await readdir(current)) pending.push(join(current, name));
      continue;
    }
    if (!info.isFile() || info.nlink > 1) throw new Error(`Special browser fixture member refused: ${current}`);
  }
}

function assertExactEntry(entry, { path, id, producer, budgetBytes }) {
  if (!entry) throw new Error("Browser fixture artifact is not registered");
  if (entry.id !== id) throw new Error("Browser fixture artifact id mismatch");
  if (!samePath(entry.path, path)) throw new Error("Browser fixture artifact path mismatch");
  if (entry.kind !== BROWSER_FIXTURE_KIND) throw new Error("Browser fixture artifact kind mismatch");
  if (entry.group !== BROWSER_FIXTURE_GROUP) throw new Error("Browser fixture artifact group mismatch");
  const lifecycle = entry.lifecycle ?? {};
  if (lifecycle.ownerTicket !== BROWSER_FIXTURE_OWNER) throw new Error("Browser fixture owner mismatch");
  if (lifecycle.producer !== producer) throw new Error("Browser fixture producer mismatch");
  if (lifecycle.purpose !== BROWSER_FIXTURE_PURPOSE) throw new Error("Browser fixture purpose mismatch");
  if (lifecycle.releaseWhen !== BROWSER_FIXTURE_RELEASE) throw new Error("Browser fixture release rule mismatch");
  if (lifecycle.byteBudget !== budgetBytes) throw new Error("Browser fixture byte budget mismatch");
}

async function entryFor(root, id) {
  return await withBusyRetry(async () => (await artifactStatus(root)).entries.find((entry) => entry.id === id));
}

function assertQuarantineCustody(entry, { path, id, producer, budgetBytes }) {
  assertExactEntry(entry, { path, id, producer, budgetBytes });
  if (entry.state !== "quarantined") throw new Error(`Browser fixture state is ${entry.state}, not quarantined`);
  if (!entry.batch || !entry.destination) throw new Error("Quarantined browser fixture has no batch/destination");
  if (typeof entry.disposition?.currentPath !== "string" || !samePath(entry.disposition.currentPath, entry.destination))
    throw new Error("Quarantined browser fixture disposition does not name its exact destination");
  if (entry.disposition?.decision !== "ready-for-deletion")
    throw new Error("Quarantined browser fixture has no recorded safe retirement decision");
}

function registryReceipt(entry, path) {
  return {
    id: entry.id,
    original: path,
    destination: entry.destination,
    seal: entry.seal,
    decision: entry.disposition?.decision === "ready-for-deletion" ? "SAFE TO DELETE" : null,
    state: "quarantined",
    source: "artifact-registry",
  };
}

// D101: once a payload is in Trash nothing reads it, its batch manifest or its
// receipt; the user may already have cleared the folder. The outside-Trash
// registry is the terminal custody record, for the first close and every later one.
async function recordedQuarantineResult(entry, { path, id, producer, budgetBytes, status }) {
  assertQuarantineCustody(entry, { path, id, producer, budgetBytes });
  if (await exists(path)) throw new Error("Quarantined browser fixture source still exists");
  return {
    format: BROWSER_FIXTURE_FORMAT,
    ok: true,
    state: "quarantined",
    artifactId: id,
    producer,
    status,
    sourcePath: path,
    sourceAbsent: true,
    destination: entry.destination,
    batch: entry.batch,
    seal: entry.seal,
    bytes: entry.bytes,
    members: entry.members,
    manifestPath: join(entry.batch, "manifest.json"),
    manifestSha256: null,
    payloadPresent: null,
    payloadStatus: "not-checked",
    receipt: registryReceipt(entry, path),
    notice: `${
      status === "failed"
        ? "Producer closed with a failed status; its disposable fixture is quarantined, not permanently purged."
        : "Fixture quarantined under the managed policy; final purge remains the user's choice."
    } Custody is read from the outside-Trash artifact registry; the Trash payload was not read and may already be cleared.`,
  };
}

function retainedResult(path, id, producer, status, reason, sourcePresent) {
  return {
    format: BROWSER_FIXTURE_FORMAT,
    ok: false,
    retained: true,
    state: "retained",
    artifactId: id,
    producer,
    status,
    sourcePath: resolve(path),
    sourcePresent,
    reason: reason instanceof Error ? reason.message : String(reason),
    notice: `Browser fixture retained for explicit review at ${resolve(path)}. No permanent deletion or fallback cleanup was attempted.`,
  };
}

function busyError(value) {
  return /(?:database is locked|SQLITE_BUSY)/i.test(
    value instanceof Error ? value.message : typeof value === "string" ? value : (value?.error ?? ""),
  );
}

// Another maintenance process can briefly hold the registry mutex. Retry only
// that bounded contention; every other failure remains an explicit retention.
async function withBusyRetry(work, attempts = 4) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts - 1 || !busyError(error)) throw error;
      await delay(250 * 2 ** attempt);
    }
  }
}

async function maintainWithRetry(root) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await maintainArtifacts(root, () => {});
    if (!busyError(result?.error) || attempt >= 3) return result;
    await delay(250 * 2 ** attempt);
  }
}

export async function beginFixture({ root = projectRoot, path, producer, budgetBytes, adoptEmpty = false }) {
  const absolute = assertAllowedFreshPath(root, path);
  const lifecycle = lifecycleFor(producer, budgetBytes);
  await mkdir(dirname(absolute), { recursive: true });
  await assertNoLinkedAncestors(dirname(absolute));
  const entry = await beginArtifact({
    root,
    path: absolute,
    kind: BROWSER_FIXTURE_KIND,
    group: BROWSER_FIXTURE_GROUP,
    reserveOnly: !adoptEmpty,
    adoptEmpty,
    lifecycle,
  });
  return {
    format: BROWSER_FIXTURE_FORMAT,
    id: entry.id,
    path: entry.path,
    producer,
    ownerTicket: BROWSER_FIXTURE_OWNER,
    purpose: BROWSER_FIXTURE_PURPOSE,
    byteBudget: budgetBytes,
    releaseWhen: BROWSER_FIXTURE_RELEASE,
    state: entry.state,
  };
}

export async function verifyFixture({ root = projectRoot, path, id, producer, budgetBytes }) {
  const absolute = assertAllowedFreshPath(root, path);
  if (await exists(absolute)) await assertPlainRoot(absolute);
  else await assertNoLinkedAncestors(dirname(absolute));
  const entry = await entryFor(root, id);
  assertExactEntry(entry, { path: absolute, id, producer, budgetBytes });
  if (entry.state !== "running") throw new Error(`Browser fixture is not running: ${entry.state}`);
  return {
    format: BROWSER_FIXTURE_FORMAT,
    id: entry.id,
    path: entry.path,
    producer,
    budgetBytes,
    state: entry.state,
    pid: entry.pid,
  };
}

export async function closeFixture({ root = projectRoot, path, id, producer, budgetBytes, status }) {
  if (!["passed", "failed", "cancelled"].includes(status))
    throw new Error("Browser fixture close status must be passed, failed or cancelled");
  const absolute = resolve(path);
  let entry;
  let preparation;
  try {
    assertAllowedFreshPath(root, absolute);
    entry = await entryFor(root, id);
    assertExactEntry(entry, { path: absolute, id, producer, budgetBytes });
    if (entry.state === "quarantined")
      return await recordedQuarantineResult(entry, { path: absolute, id, producer, budgetBytes, status });
    if (entry.state === "absent")
      return {
        format: BROWSER_FIXTURE_FORMAT,
        ok: true,
        state: "absent",
        artifactId: id,
        producer,
        status,
        sourcePath: absolute,
        sourceAbsent: true,
        notice: "Browser fixture source was already absent before closure; no quarantine receipt was claimed.",
      };
    if (!["running", "complete"].includes(entry.state))
      return retainedResult(
        absolute,
        id,
        producer,
        status,
        `unexpected registry state ${entry.state}`,
        await exists(absolute),
      );
    if (await exists(absolute)) await assertPlainRoot(absolute);
    if (entry.state === "running") {
      const finished = await withBusyRetry(() =>
        finishArtifact(root, id, status, {
          beforeRetirement: async (closing) => {
            assertExactEntry(closing, { path: absolute, id, producer, budgetBytes });
            await assertPlainRoot(absolute);
            await assertOwnedPlainMembers(absolute);
          },
        }),
      );
      preparation = finished.retirementPreparation;
      if (finished.state === "absent")
        return {
          format: BROWSER_FIXTURE_FORMAT,
          ok: true,
          state: "absent",
          artifactId: id,
          producer,
          status,
          sourcePath: absolute,
          sourceAbsent: true,
          notice: "Browser fixture source was absent at finish; no quarantine receipt was claimed.",
        };
    }
    entry = await entryFor(root, id);
    if (!entry)
      return retainedResult(absolute, id, producer, status, "registry entry disappeared", await exists(absolute));
    assertExactEntry(entry, { path: absolute, id, producer, budgetBytes });
    if (entry.state === "quarantined")
      return await recordedQuarantineResult(entry, { path: absolute, id, producer, budgetBytes, status });
    if (entry.state === "absent")
      return {
        format: BROWSER_FIXTURE_FORMAT,
        ok: true,
        state: "absent",
        artifactId: id,
        producer,
        status,
        sourcePath: absolute,
        sourceAbsent: true,
        notice: "Browser fixture source was absent at finish; no quarantine receipt was claimed.",
      };
    if (entry.state !== "complete")
      return retainedResult(
        absolute,
        id,
        producer,
        status,
        `browser fixture remained ${entry.state} after finish`,
        await exists(absolute),
      );
    if (!preparation && (await exists(absolute))) {
      await assertPlainRoot(absolute);
      await assertOwnedPlainMembers(absolute);
      // Confirm fresh readiness before changing any ACL, so a held or selected
      // output is never prepared for retirement.
      await withBusyRetry(() => initializeArtifacts(root));
      const preview = await withBusyRetry(() => sweepArtifacts(root, { dryRun: true }));
      const ready = preview.results?.find((item) => item.id === id);
      if (ready?.action !== "would-move")
        return retainedResult(
          absolute,
          id,
          producer,
          status,
          ready?.reason ?? `managed maintenance is not ready to move the fixture (${ready?.action ?? "no result"})`,
          true,
        );
      // The shared sweep prepares every eligible producer under its mutex.
      await assertOwnedPlainMembers(absolute);
    }
    const maintenance = await maintainWithRetry(root);
    entry = await entryFor(root, id);
    if (!entry)
      return retainedResult(absolute, id, producer, status, "registry entry disappeared", await exists(absolute));
    assertExactEntry(entry, { path: absolute, id, producer, budgetBytes });
    if (entry.state === "quarantined") {
      preparation = entry.retirementPreparation ?? preparation;
      const recorded = await recordedQuarantineResult(entry, { path: absolute, id, producer, budgetBytes, status });
      return preparation ? { ...recorded, retirementPreparation: preparation } : recorded;
    }
    if (entry.state === "absent")
      return {
        format: BROWSER_FIXTURE_FORMAT,
        ok: true,
        state: "absent",
        artifactId: id,
        producer,
        status,
        sourcePath: absolute,
        sourceAbsent: true,
        notice: "Browser fixture source became absent during closure; no quarantine receipt was claimed.",
      };
    const blocked = maintenance.results?.find((item) => item.id === id);
    return retainedResult(
      absolute,
      id,
      producer,
      status,
      blocked?.reason ?? maintenance.error ?? `managed maintenance left the fixture ${entry.state}`,
      await exists(absolute),
    );
  } catch (error) {
    return retainedResult(absolute, id, producer, status, error, await exists(absolute).catch(() => false));
  }
}

function parseArgs(args, allowed) {
  const values = {};
  while (args.length) {
    const flag = args.shift();
    if (!flag.startsWith("--")) throw new Error(`Unexpected browser fixture lifecycle argument: ${flag}`);
    const key = flag.slice(2);
    if (!allowed.has(key)) throw new Error(`Unknown browser fixture lifecycle option: ${key}`);
    if (Object.hasOwn(values, key)) throw new Error(`Duplicate browser fixture lifecycle option: ${key}`);
    const value = args.shift();
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing browser fixture lifecycle value: ${key}`);
    values[key] = value;
  }
  return values;
}

function required(values, key) {
  if (!values[key]) throw new Error(`Missing browser fixture lifecycle option: ${key}`);
  return values[key];
}

function budget(values) {
  const value = Number(required(values, "budget-bytes"));
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error("Browser fixture byte budget must be a positive safe integer");
  return value;
}

async function main(args) {
  const command = args.shift();
  if (command === "begin" || command === "adopt") {
    const values = parseArgs(args, new Set(["path", "producer", "budget-bytes"]));
    const result = await beginFixture({
      path: required(values, "path"),
      producer: required(values, "producer"),
      budgetBytes: budget(values),
      adoptEmpty: command === "adopt",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "verify") {
    const values = parseArgs(args, new Set(["path", "id", "producer", "budget-bytes"]));
    const result = await verifyFixture({
      path: required(values, "path"),
      id: required(values, "id"),
      producer: required(values, "producer"),
      budgetBytes: budget(values),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "close") {
    const values = parseArgs(args, new Set(["path", "id", "producer", "budget-bytes", "status"]));
    const result = await closeFixture({
      path: required(values, "path"),
      id: required(values, "id"),
      producer: required(values, "producer"),
      budgetBytes: budget(values),
      status: required(values, "status"),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error("Browser fixture lifecycle: begin | adopt | verify | close");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
