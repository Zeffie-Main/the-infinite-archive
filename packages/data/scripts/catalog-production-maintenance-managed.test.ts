// IA70 package A authored Windows proof: the production maintenance store runs
// an enrolled backup through its owned worker, publishes a verified successor,
// deletes the predecessor in place, leaves foreign files untouched, and
// preserves the current recovery when cancellation arrives.
// No private store or normal application data is read or changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import {
  type ManagedBackupContext,
  managedBackupSelectionFormat,
  readInventory,
  runManagedBackup,
} from "./catalog-managed-backup.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";
import { copyProductionManagedBackup } from "./catalog-production-managed-backup.js";
import { createProductionCatalogMaintenanceStore } from "./catalog-production-maintenance.js";

const budgetBytes = 64 * 1024 ** 2;
let artifactId: string | undefined;
let artifactRoot: string | undefined;
let artifactPassed = false;

async function finishOwnedFixture(): Promise<void> {
  if (!artifactId || !artifactRoot) return;
  const finished = await finishArtifact(projectRoot, artifactId, artifactPassed ? "passed" : "failed");
  assert.equal(finished?.id, artifactId, "finishArtifact returned a different artifact");
  const maintenance = await maintainArtifacts(projectRoot, () => undefined);
  if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  assert(entry, "Own artifact is absent from the registry");
  assert.equal(entry.state, "quarantined", "Own artifact was not quarantined");
  assert.equal(entry.path, artifactRoot);
  assert(entry.batch && entry.destination);
  assert.match(String(entry.seal), /^[a-f0-9]{64}$/u);
  assert(Number(entry.bytes) > 0 && Number(entry.bytes) <= budgetBytes);
  console.log(
    "ia70-maintenance-managed-fixture-receipt",
    JSON.stringify({
      id: entry.id,
      path: entry.path,
      batch: entry.batch,
      destination: entry.destination,
      seal: entry.seal,
      bytes: entry.bytes,
      members: entry.members,
      status: finished.status,
      decision: "SAFE TO DELETE",
      releaseWhen: "producer-closed",
    }),
  );
}

async function createManagedCase(
  root: string,
  fixture: Awaited<ReturnType<typeof createCommanderProfileSetupFixture>>,
): Promise<{ context: ManagedBackupContext; destination: string; quarantineRoot: string; foreign: string }> {
  const selectionPath = join(root, "selection.json");
  const stateDirectory = join(root, "state");
  const destination = join(root, "destination");
  const quarantineRoot = join(root, "quarantine");
  const initializationPath = join(dirname(fixture.handle.userPath), "initialization.json");
  await mkdir(destination);
  await mkdir(quarantineRoot);
  await writeFile(
    selectionPath,
    `${JSON.stringify({ format: managedBackupSelectionFormat, revision: 1 })}\n`,
    { flag: "wx" },
  );
  const context: ManagedBackupContext = {
    enrollment: "managed-selection",
    selection: {
      format: managedBackupSelectionFormat,
      path: selectionPath,
      sha256: await sha256File(selectionPath),
    },
    stateDirectory,
    destinationDirectory: destination,
    quarantineRoot,
    protectedFiles: [
      { path: initializationPath, sha256: await sha256File(initializationPath), role: "config" },
    ],
  };
  assert.equal(dirname(stateDirectory), dirname(selectionPath), "Managed state must be adjacent to the selection");
  assert.notEqual(resolve(destination), resolve(quarantineRoot), "Destination and quarantine must be separate");
  const foreign = join(destination, "user-notes.txt");
  await writeFile(foreign, "a file this app did not create\n", { flag: "wx" });
  return { context, destination, quarantineRoot, foreign };
}

async function prove(): Promise<void> {
  const root = join(projectRoot, ".local", "managed-artifacts", `ia70-maintenance-managed-${randomUUID()}`);
  const entry = await beginArtifact({
    root: projectRoot,
    path: root,
    kind: "runtime-proof",
    group: "IA70-maintenance-managed",
    gates: [],
    lifecycle: {
      ownerTicket: "IA-70",
      producer: "packages/data/scripts/catalog-production-maintenance-managed.test.ts",
      purpose:
        "Prove the app maintenance store publishes a managed successor, deletes the predecessor in place, preserves foreign files and the current recovery on cancellation",
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    },
  });
  artifactId = entry.id;
  artifactRoot = root;

  const fixture = await createCommanderProfileSetupFixture(root);
  const managed = await createManagedCase(root, fixture);
  const foreignSha256 = await sha256File(managed.foreign);
  const store = createProductionCatalogMaintenanceStore(fixture.handle);
  try {
    // The very first managed run is interrupted after creating its candidate: a journal
    // exists but no state file (nothing was ever published). This is the shape a real
    // interrupted first backup left on the user's machine, and it must be recoverable.
    await assert.rejects(
      runManagedBackup(managed.context, {
        async createBundle({ bundlePath }) {
          await mkdir(bundlePath);
          await writeFile(join(bundlePath, "user.sqlite.pending"), "partial candidate bytes");
          throw new Error("simulated interrupted first managed backup");
        },
        async verifyBundle() {
          throw new Error("unreachable");
        },
      }),
      /simulated interrupted first managed backup/u,
    );
    const stateFile = join(managed.context.stateDirectory, "state.json");
    await assert.rejects(lstat(stateFile), { code: "ENOENT" });
    const abandoned = await readInventory(managed.context);
    assert(abandoned.journal, "The interrupted first run must leave its journal");
    assert.equal(abandoned.current, null);
    assert.equal((await readdir(managed.quarantineRoot)).length, 0);

    const first = await store.backup(join(managed.destination, "unused.bundle"), undefined, {
      managedContext: managed.context,
    });
    assert.equal(
      (await readdir(managed.quarantineRoot)).length,
      1,
      "The abandoned first-run candidate must be retired to the quarantine root",
    );
    assert.equal(await sha256File(managed.foreign), foreignSha256, "Foreign file changed during first-run recovery");
    assert.equal(first.managedReplacement?.status, "none");
    assert.match(first.databaseSha256, /^[a-f0-9]{64}$/u);
    assert.equal(first.bundleFormat, "mtg-tool-catalog-composition-backup-v1");
    assert.match(first.bundleId ?? "", /^[a-f0-9]{64}$/u);
    assert(first.backupPath.startsWith(managed.destination + sep), "First bundle is outside the enrolled folder");
    const firstInventory = await readInventory(managed.context);
    assert(firstInventory.current, "First managed publication did not establish a current pin");
    assert.equal(await sha256File(managed.foreign), foreignSha256, "Foreign file changed on first publication");

    const quarantineBefore = (await readdir(managed.quarantineRoot)).sort();
    const second = await store.backup(join(managed.destination, "unused.bundle"), undefined, {
      managedContext: managed.context,
    });
    const outcome = second.managedReplacement;
    assert.deepEqual(outcome, { status: "deleted" });
    assert.deepEqual((await readdir(managed.quarantineRoot)).sort(), quarantineBefore);
    await assert.rejects(lstat(firstInventory.current.containerPath), { code: "ENOENT" });
    assert((await lstat(second.backupPath)).isDirectory(), "Published successor bundle is missing");
    const secondInventory = await readInventory(managed.context);
    assert(secondInventory.current, "Second managed publication did not establish a current pin");
    assert.notEqual(secondInventory.current.pinId, firstInventory.current.pinId);
    assert.equal(secondInventory.current.bundlePath, second.backupPath);
    assert.equal(await sha256File(managed.foreign), foreignSha256, "Foreign file changed on replacement");

    // Cancellation during the owned worker must not advance the current pin.
    const controller = new AbortController();
    const cancelled = store.backup(join(managed.destination, "unused.bundle"), undefined, {
      managedContext: managed.context,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("cancelled mid-managed-backup")), 20);
    await assert.rejects(cancelled, /cancelled mid-managed-backup|abort/iu);
    const afterCancel = await readInventory(managed.context);
    assert.equal(afterCancel.current?.pinId, secondInventory.current.pinId, "Cancellation changed the current recovery");
    assert.equal(await sha256File(managed.foreign), foreignSha256, "Foreign file changed on cancellation");
    assert.equal(await sha256File(managed.context.selection.path), managed.context.selection.sha256);

    // A failed run that leaves an owned journal must not wedge replacement.
    // Cancellation timing is not deterministic, so leave that state explicitly:
    // the candidate is created and then the run fails.
    await assert.rejects(
      runManagedBackup(managed.context, {
        async createBundle({ bundlePath }) {
          await mkdir(bundlePath);
          throw new Error("simulated interrupted managed backup");
        },
        async verifyBundle() {
          throw new Error("unreachable");
        },
      }),
      /simulated interrupted managed backup/u,
    );
    const stuck = await readInventory(managed.context);
    assert.equal(stuck.current?.pinId, secondInventory.current.pinId, "Failed run changed the current recovery");
    // The next managed backup settles the abandoned candidate first, then publishes
    // and deletes the prior backup.
    const third = await store.backup(join(managed.destination, "unused.bundle"), undefined, {
      managedContext: managed.context,
    });
    assert.equal(third.managedReplacement?.status, "deleted", "Backup after a cancelled run did not replace the predecessor");
    const thirdInventory = await readInventory(managed.context);
    assert(thirdInventory.current, "Backup after cancellation did not establish a current pin");
    assert.notEqual(thirdInventory.current.pinId, secondInventory.current.pinId);
    assert.equal(thirdInventory.current.bundlePath, third.backupPath);
    assert.equal(await sha256File(managed.foreign), foreignSha256, "Foreign file changed after cancelled-run recovery");

    console.log(
      "ia70-maintenance-managed-case-evidence",
      JSON.stringify({
        firstPublication: first.managedReplacement?.status,
        replacement: outcome.status,
        quarantineUnchanged: true,
        predecessorAbsent: true,
        currentPreservedAfterCancel: true,
        nextBackupAfterCancelSucceeds: true,
        foreignFileUnchanged: true,
      }),
    );
    artifactPassed = true;
  } finally {
    store.close();
  }
}

async function proveResume() {
  const root = await mkdtemp(join(tmpdir(), "mtg-ia172-resume-"));
  const fixture = await createCommanderProfileSetupFixture(root);
  const managed = await createManagedCase(root, fixture);
  const store = createProductionCatalogMaintenanceStore(fixture.handle);
  try {
    // Leave a copied candidate behind exactly as an interrupted split run would.
    const copied = await copyProductionManagedBackup(managed.context, fixture.handle);
    const pending = await readInventory(managed.context);
    assert.equal(pending.enrolled, true);
    assert.equal(pending.current, null);
    assert.equal(pending.journal?.stage, "created");
    const bundles = (await readdir(managed.destination))
      .filter((name) => name.startsWith("managed-backup-"))
      .sort();
    assert.equal(bundles.length, 1);

    let verifying = 0;
    const result = await store.backup(join(managed.destination, "unused.bundle"), undefined, {
      managedContext: managed.context,
      onVerifying: () => {
        verifying += 1;
      },
    });
    assert.equal(verifying, 1, "onVerifying must fire exactly once");
    assert.equal(result.managedReplacement?.status, "none");
    const after = (await readdir(managed.destination))
      .filter((name) => name.startsWith("managed-backup-"))
      .sort();
    assert.deepEqual(after, bundles, "Resume created a second bundle");
    const inventory = await readInventory(managed.context);
    assert.equal(inventory.current?.bundlePath, copied.bundlePath);
    assert.equal(inventory.journal, null);

    console.log(
      "ia172-resume-managed-case-evidence",
      JSON.stringify({
        resumedAtVerify: true,
        verifyingCount: verifying,
        bundleCount: after.length,
        candidatePathKept: true,
      }),
    );
  } finally {
    store.close();
    await removeCommanderProfileSetupFixture(root);
  }
}

const childFlag = "--ia70-maintenance-managed-proof";
const resumeFlag = "--ia-172-resume-managed-proof";
if (process.argv.includes(childFlag)) {
  let failure: unknown;
  try {
    await prove();
  } catch (error) {
    failure = error;
  }
  try {
    await finishOwnedFixture();
  } catch (error) {
    failure = failure ? new AggregateError([failure, error], "Native proof and cleanup failed") : error;
  }
  if (failure) {
    console.error(failure);
    process.exitCode = 1;
  }
} else if (process.argv.includes(resumeFlag)) {
  try {
    await proveResume();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
} else {
  const { expect, it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "publishes, replaces and cancels real production managed backups through the maintenance store",
    () => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const records = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const at = line.indexOf(" {");
          return at < 0 ? null : JSON.parse(line.slice(at + 1));
        })
        .filter(Boolean);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        firstPublication: "none",
        replacement: "deleted",
        quarantineUnchanged: true,
        predecessorAbsent: true,
        currentPreservedAfterCancel: true,
        foreignFileUnchanged: true,
      });
      expect(records[1]).toMatchObject({ decision: "SAFE TO DELETE", status: "passed" });
      expect(records[1].bytes).toBeGreaterThan(0);
      expect(records[1].bytes).toBeLessThanOrEqual(budgetBytes);
    },
    125_000,
  );
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "resumes a copied managed backup at verification and notifies once",
    () => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), resumeFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const report = JSON.parse(result.stdout.slice(result.stdout.indexOf(" {") + 1));
      expect(report).toMatchObject({
        resumedAtVerify: true,
        verifyingCount: 1,
        bundleCount: 1,
        candidatePathKept: true,
      });
    },
    125_000,
  );
}
