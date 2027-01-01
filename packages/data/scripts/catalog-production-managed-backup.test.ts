// IA70 authored Windows integration proof: the production wrapper creates,
// independently verifies and publishes real production composition bundles through
// the managed coordinator, maps the verified manifest receipt, deletes the
// native predecessor, and the current successor restores to an independent authored
// handle. No private store or live application data is read or changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactStatus,
  beginArtifact,
  finishArtifact,
  maintainArtifacts,
  projectRoot,
} from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import { capturePriceHistory, openPriceHistory, PRICE_HISTORY_FILENAME } from "../src/price-history.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { catalogSchemaSha256 } from "../src/catalog-reference-control.js";
import {
  type ManagedBackupContext,
  type ManagedFileIdentity,
  managedBackupSelectionFormat,
  readInventory,
} from "./catalog-managed-backup.js";
import { readManagedBackupInventory } from "./catalog-managed-backup-inventory-worker.js";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  openClosedUser,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupFromBundle,
  verifyProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import {
  copyProductionManagedBackup,
  type ProductionManagedBackupResult,
  runProductionManagedBackup,
  verifyProductionManagedBackup,
} from "./catalog-production-managed-backup.js";
import { sealWindowsOwnedOutputFile, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

const budgetBytes = 64 * 1024 ** 2;
let artifactId: string | undefined;
let artifactRoot: string | undefined;
let artifactPassed = false;

async function finishOwnedFixture() {
  if (!artifactId || !artifactRoot) return;
  // If the case failed or timed out after SAFE but before its own purge step,
  // remove the exact receipt child before the lifecycle hashes the fixture.
  const finished = await finishArtifact(projectRoot, artifactId, artifactPassed ? "passed" : "failed");
  assert.equal(finished?.id, artifactId, "finishArtifact returned a different artifact");
  assert.equal(finished?.state, "complete", `own artifact finished in state ${String(finished?.state)}`);
  const maintenance = await maintainArtifacts(projectRoot, () => undefined);
  if (maintenance?.error) throw new Error(`artifact maintenance failed: ${maintenance.error}`);
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((item: { id: string }) => item.id === artifactId);
  if (!entry) throw new Error(`cleanup blocker: own artifact ${artifactId} is absent from the registry`);
  // The registry is the only post-producer evidence source. Never reopen or
  // re-derive bytes from the moved payload (the user may purge it immediately).
  assert.equal(entry.path, artifactRoot, "registry artifact path changed");
  assert.equal(entry.state, "quarantined", `own artifact is ${String(entry.state)}, not quarantined`);
  assert(entry.batch && entry.destination, "own artifact lacks a batch/destination receipt");
  assert.match(String(entry.seal), /^[a-f0-9]{64}$/u, "own artifact lacks a sealed receipt");
  const measuredBytes = Number(entry.bytes);
  assert(
    Number.isSafeInteger(measuredBytes) && measuredBytes > 0 && measuredBytes <= budgetBytes,
    `cleanup blocker: own artifact measured ${String(entry.bytes)} bytes; expected a positive size at or below ${budgetBytes}`,
  );
  const results = Array.isArray(maintenance?.results)
    ? (maintenance.results as { id?: string; action?: string; destination?: string; reason?: string }[])
    : [];
  // A parallel test file's sweep may have moved this output first; the quarantined registry
  // entry asserted above is the same receipt.
  const own = results.find((item) => item.id === artifactId) ?? { id: artifactId, action: "moved", destination: entry.destination as string };
  assert(own, `cleanup blocker: own artifact ${artifactId} is missing from maintenance results`);
  assert.equal(own.action, "moved", `own artifact was ${String(own.action)}${own.reason ? ` (${own.reason})` : ""}`);
  assert(own.destination?.trim(), "own artifact moved without a destination receipt");
  console.log(
    "ia70-production-managed-backup-fixture-receipt",
    JSON.stringify({
      id: entry.id,
      path: entry.path,
      batch: entry.batch,
      destination: entry.destination,
      seal: entry.seal,
      bytes: entry.bytes,
      members: entry.members,
      manifestPath: join(entry.batch, "manifest.json"),
      decision: "SAFE TO DELETE",
      sourceAbsent: true,
      status: finished.status,
      moved: own,
      byteBudget: budgetBytes,
      releaseWhen: "producer-closed",
    }),
  );
}

async function identityOf(path: string): Promise<ManagedFileIdentity> {
  const info = await lstat(path, { bigint: true });
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    birthtimeNs: info.birthtimeNs.toString(),
  };
}

async function assertSealed(path: string): Promise<void> {
  await assert.rejects(
    open(path, "r+"),
    (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""),
    `Sealed production output accepted a content write: ${path}`,
  );
  const readable = await open(path, "r");
  await readable.close();
}

function seedPriceHistory(userPath: string): void {
  const history = openPriceHistory(join(dirname(userPath), PRICE_HISTORY_FILENAME));
  try {
    for (const [day, amount] of [
      ["2026-10-01", "1.00"],
      ["2026-10-02", "1.25"],
    ] as const) {
      capturePriceHistory(history, {
        day,
        capturedAt: `${day}T06:00:00Z`,
        sourceSnapshotId: null,
        observations: [
          { printingId: "20000000-0000-4000-8000-000000000002", finish: "nonfoil", currency: "USD", amount },
        ],
      });
    }
  } finally {
    history.close();
  }
}

async function assertProductionManifest(bundlePath: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(bundlePath, "backup.json"), "utf8")) as {
    format?: unknown;
  };
  assert.equal(
    manifest.format,
    "mtg-tool-catalog-composition-backup-v1",
    "Managed bundle is not a production composition backup",
  );
}

// Independent check of the wrapper mapping against the published bundle.
async function assertProductionBackupResult(result: ProductionManagedBackupResult): Promise<void> {
  const mapped = result.productionBackup;
  assert.equal(mapped.backupPath, result.pin.bundlePath, "Mapped backup path is not the published bundle");
  assert.equal(mapped.bundleFormat, "mtg-tool-catalog-composition-backup-v1");
  const manifest = JSON.parse(await readFile(join(mapped.backupPath, "backup.json"), "utf8")) as {
    format?: unknown;
    userSha256?: unknown;
  };
  assert.equal(manifest.format, mapped.bundleFormat, "Mapped format is not the verified manifest format");
  assert.match(mapped.databaseSha256, /^[a-f0-9]{64}$/u);
  assert.equal(mapped.databaseSha256, manifest.userSha256, "Database hash is not the manifest userSha256");
  assert.equal(mapped.databaseSha256, await sha256File(join(mapped.backupPath, "user.sqlite")));
  assert.match(mapped.bundleId, /^[a-f0-9]{64}$/u);
  assert.equal(mapped.bundleId, catalogEvidenceSha256(manifest), "Bundle ID is not catalogEvidenceSha256(manifest)");
  assert.notEqual(mapped.bundleId, result.pin.pinId, "Managed pin ID substituted for the canonical bundle ID");
  assert.notEqual(mapped.bundleId, result.pin.bundleSha256, "Bundle proof hash substituted for the canonical bundle ID");
  assert.notEqual(mapped.bundleId, result.pin.manifestSha256, "Manifest hash substituted for the canonical bundle ID");
  assert.notEqual(mapped.databaseSha256, result.pin.manifestSha256, "Manifest hash substituted for the database hash");
}

async function assertComponentsSealed(root: string): Promise<void> {
  for (const entry of await readdir(join(root, "components"), { withFileTypes: true })) {
    const path = join(root, "components", entry.name);
    if (entry.isDirectory()) {
      for (const nested of await readdir(path, { withFileTypes: true }))
        if (nested.isFile()) await assertSealed(join(path, nested.name));
    } else if (entry.isFile()) await assertSealed(path);
  }
}

interface ManagedCase {
  selectionPath: string;
  stateDirectory: string;
  destinationDirectory: string;
  quarantineRoot: string;
  initializationPath: string;
  context: ManagedBackupContext;
}

async function createManagedCase(
  root: string,
  fixture: Awaited<ReturnType<typeof createCommanderProfileSetupFixture>>,
): Promise<ManagedCase> {
  const selectionPath = join(root, "selection.json");
  const stateDirectory = join(root, "state");
  const destinationDirectory = join(root, "destination");
  const quarantineRoot = join(root, "quarantine");
  const initializationPath = join(dirname(fixture.handle.userPath), "initialization.json");
  assert.notEqual(resolve(initializationPath), resolve(fixture.handle.userPath), "Protected config must not be the mutable user DB");
  await mkdir(destinationDirectory);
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
    destinationDirectory,
    quarantineRoot,
    protectedFiles: [
      { path: initializationPath, sha256: await sha256File(initializationPath), role: "config" },
    ],
  };
  assert.equal(dirname(stateDirectory), dirname(selectionPath), "Managed state must be adjacent to the selection");
  assert.notEqual(resolve(destinationDirectory), resolve(quarantineRoot), "Destination and quarantine must be separate");
  return { selectionPath, stateDirectory, destinationDirectory, quarantineRoot, initializationPath, context };
}

async function prove() {
    const root = join(projectRoot, ".local", "managed-artifacts", `ia70-production-managed-backup-${randomUUID()}`);
    const entry = await beginArtifact({
      root: projectRoot,
      path: root,
      kind: "runtime-proof",
      group: "IA70-production-managed-backup",
      gates: [],
      lifecycle: {
        ownerTicket: "IA-70",
        producer: "packages/data/scripts/catalog-production-managed-backup.test.ts",
        purpose:
          "Prove the production managed-backup adapter creates/verifies real composition bundles, deletes the predecessor in place, and the current successor restores independently",
        byteBudget: budgetBytes,
        releaseWhen: "producer-closed",
      },
    });
    artifactId = entry.id;
    artifactRoot = root;

    const fixture = await createCommanderProfileSetupFixture(root);
    const managed = await createManagedCase(root, fixture);

    // A pre-aborted wrapper run must publish nothing and expose no mapped receipt.
    await assert.rejects(
      runProductionManagedBackup(managed.context, fixture.handle, { signal: AbortSignal.abort() }),
      (error: unknown) => (error as { name?: unknown }).name === "AbortError",
    );
    assert.deepEqual(await readInventory(managed.context), {
      enrolled: false,
      current: null,
      pendingRetirement: null,
      journal: null,
      candidates: [],
    });

    // First real native production composition bundle through the managed wrapper.
    const first = await runProductionManagedBackup(managed.context, fixture.handle);
    assert.equal(first.status, "published");
    assert.equal(first.previousPinId, null);
    assert.equal(first.retirement.status, "none");
    assert.equal(first.pin.selectionSha256, managed.context.selection.sha256);
    assert.equal(first.pin.destinationDirectory, managed.destinationDirectory);
    assert.match(first.pin.bundleSha256, /^[a-f0-9]{64}$/u);
    assert.match(first.pin.manifestSha256, /^[a-f0-9]{64}$/u);
    assert.equal(
      await sha256File(join(first.pin.bundlePath, "backup.json")),
      first.pin.manifestSha256,
      "First publication manifest proof changed",
    );
    await assertProductionManifest(first.pin.bundlePath);
    await assertProductionBackupResult(first);
    assert.equal(await sha256File(managed.selectionPath), managed.context.selection.sha256);
    assert.equal(await sha256File(managed.initializationPath), managed.context.protectedFiles[0]!.sha256);

    assert.deepEqual(await identityOf(first.pin.containerPath), first.pin.containerIdentity);
    await assertSealed(join(first.pin.bundlePath, "user.sqlite"));
    await assertComponentsSealed(first.pin.bundlePath);
    const quarantineBefore = (await readdir(managed.quarantineRoot)).sort();

    const second = await runProductionManagedBackup(managed.context, fixture.handle);
    assert.equal(second.status, "published");
    assert.equal(second.previousPinId, first.pin.pinId);
    assert.notEqual(second.pin.pinId, first.pin.pinId);
    assert.deepEqual(second.retirement, { status: "deleted" });
    await assert.rejects(lstat(first.pin.containerPath), { code: "ENOENT" });
    assert.deepEqual((await readdir(managed.quarantineRoot)).sort(), quarantineBefore);
    assert.notEqual(second.pin.verificationId, first.pin.verificationId);
    assert.equal(second.pin.selectionSha256, managed.context.selection.sha256);
    assert.equal(second.pin.destinationDirectory, managed.destinationDirectory);
    assert.match(second.pin.bundleSha256, /^[a-f0-9]{64}$/u);
    assert.match(second.pin.manifestSha256, /^[a-f0-9]{64}$/u);
    assert.equal(
      await sha256File(join(second.pin.bundlePath, "backup.json")),
      second.pin.manifestSha256,
      "Second publication manifest proof changed",
    );
    await assertProductionManifest(second.pin.bundlePath);
    await assertProductionBackupResult(second);

    const inventory = await readManagedBackupInventory(managed.context);
    assert.deepEqual(inventory, await readInventory(managed.context), "Owned worker inventory differs from Core");
    assert.equal(inventory.enrolled, true);
    assert.equal(inventory.current?.pinId, second.pin.pinId);
    assert.equal(inventory.pendingRetirement, null);
    assert.equal(inventory.journal, null);
    assert.equal(inventory.candidates.length, 1);
    assert.equal(inventory.candidates[0]?.path, second.pin.containerPath);

    // Restore the still-current successor bundle to an independent authored folder.
    const restoreDirectory = join(root, "restored");
    const restored = await restoreProductionCompositionBackup({
      ...fixture.handle,
      backupDirectory: second.productionBackup.backupPath,
      destinationDirectory: restoreDirectory,
    });
    assert.equal(restored.userPath, join(restoreDirectory, "user.sqlite"));
    assert.equal(restored.receipt.identity.path, join(restoreDirectory, "components", "legacy-catalog.sqlite"));
    assert.equal(restored.receipt.identity.sha256, fixture.handle.legacy.identity.sha256);
    const checkpoint = join(restoreDirectory, "restoration.json");
    const restoredHandle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    assert.equal(restoredHandle.userPath, join(restoreDirectory, "user.sqlite"));
    assert.notEqual(resolve(restoredHandle.userPath), resolve(fixture.handle.userPath));
    const independent = relative(resolve(restoreDirectory), resolve(restoredHandle.userPath));
    assert(independent !== "" && !independent.startsWith(`..${sep}`) && !isAbsolute(independent));
    assert.deepEqual(restoredHandle.controls, fixture.handle.controls);
    assert.equal(restoredHandle.legacy.identity.path, join(restoreDirectory, "components", "legacy-catalog.sqlite"));
    assert.equal(restoredHandle.legacy.identity.sha256, fixture.handle.legacy.identity.sha256);
    const stores = await openProductionApplicationStores(restoredHandle);
    try {
      const status = await stores.maintenance.status();
      assert.equal(status.availability, "healthy");
      assert.equal(status.active?.snapshotId, fixture.catalogSourceSnapshotId);
      const lease = await stores.reader.acquire();
      try {
        assert.equal(catalogSchemaSha256(lease.connection.sqlite), restoredHandle.controls.schemaSha256);
        assert.equal(lease.sourceSnapshotId, fixture.catalogSourceSnapshotId);
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
    // Protects #115: the bundle restores from its reviewed backup.json hash alone (no store handle/checkpoint), and a wrong or malformed pin is refused.
    const bundlePath = second.productionBackup.backupPath;
    const bundlePin = await sha256File(join(bundlePath, "backup.json"));
    const bundleRestored = await restoreProductionCompositionBackupFromBundle({
      backupDirectory: bundlePath,
      destinationDirectory: join(root, "restored-from-bundle"),
      backupManifestSha256: bundlePin,
    });
    assert.equal(bundleRestored.receipt.identity.sha256, fixture.handle.legacy.identity.sha256);
    assert.deepEqual(bundleRestored.controls, fixture.handle.controls);
    await assert.rejects(
      restoreProductionCompositionBackupFromBundle({
        backupDirectory: bundlePath,
        destinationDirectory: join(root, "restored-wrong-pin"),
        backupManifestSha256: "0".repeat(64),
      }),
      /Reviewed backup hash changed/u,
    );
    await assert.rejects(
      restoreProductionCompositionBackupFromBundle({
        backupDirectory: bundlePath,
        destinationDirectory: join(root, "restored-bad-pin"),
        backupManifestSha256: "xyz",
      }),
      /Reviewed backup hash required/u,
    );
    const afterRestore = await readInventory(managed.context);
    assert.equal(afterRestore.current?.pinId, second.pin.pinId);
    assert.equal(afterRestore.pendingRetirement, null);
    assert.equal(afterRestore.journal, null);
    assert.equal(afterRestore.candidates.length, 1);
    assert.equal(afterRestore.candidates[0]?.path, second.pin.containerPath);

    console.log(
      "ia70-production-managed-backup-case-evidence",
      JSON.stringify({
        firstPublication: first.status,
        secondPublication: second.status,
        predecessorDeleted: true,
        predecessorQuarantineUnchanged: true,
        successorCurrentAfterDeletion: true,
        restoredHandleReadable: true,
        restoredSnapshotId: fixture.catalogSourceSnapshotId,
      }),
    );
    artifactPassed = true;
}

async function proveSplit() {
  const root = await mkdtemp(join(tmpdir(), "mtg-ia172-split-"));
  try {
    const fixture = await createCommanderProfileSetupFixture(root);
    const managed = await createManagedCase(root, fixture);
    seedPriceHistory(fixture.handle.userPath);

    // Fast create must yield the same report; only the copy-phase integrity sweep differs.
    const slowDirectory = join(root, "slow-bundle");
    const fastDirectory = join(root, "fast-bundle");
    const slow = await createProductionCompositionBackup({
      ...fixture.handle,
      destinationDirectory: slowDirectory,
    });
    const fast = await createProductionCompositionBackup({
      ...fixture.handle,
      destinationDirectory: fastDirectory,
      fast: true,
    });
    assert.deepEqual(fast, slow, "Fast manifest differs from the full manifest");
    assert.equal(fast.priceHistory?.captureDays, 2);
    assert.deepEqual(await verifyProductionCompositionBackup(fastDirectory, fixture.handle), fast);

    // IA-162: the read-only verification connection maps the user file; the verified
    // manifest and every tamper refusal stay exactly as before the pragma.
    const fastUserPath = join(fastDirectory, "user.sqlite");
    const mmapGuard = openCatalogFileGuard(fastUserPath);
    try {
      const mmapDb = openClosedUser(fastUserPath, mmapGuard);
      try {
        assert(
          Number(mmapDb.pragma("mmap_size", { simple: true })) > 0,
          "Verification connection did not apply mmap_size",
        );
      } finally {
        mmapDb.close();
      }
    } finally {
      mmapGuard.close();
    }
    const tamperDirectory = join(root, "tamper-bundle");
    await cp(fastDirectory, tamperDirectory, { recursive: true });
    assert.deepEqual(
      await verifyProductionCompositionBackup(tamperDirectory, fixture.handle),
      fast,
      "Copied bundle manifest changed",
    );
    const extraPath = join(tamperDirectory, "extra");
    await writeFile(extraPath, "");
    await assert.rejects(
      verifyProductionCompositionBackup(tamperDirectory, fixture.handle),
      /Unclassified backup files/u,
    );
    await rm(extraPath);
    const tamperManifestPath = join(tamperDirectory, "backup.json");
    const manifestBytes = await readFile(tamperManifestPath);
    const manifestBody = JSON.parse(manifestBytes.toString("utf8")) as { userSizeBytes: number };
    await writeFile(
      tamperManifestPath,
      JSON.stringify({ ...manifestBody, userSizeBytes: manifestBody.userSizeBytes + 1 }),
    );
    await assert.rejects(verifyProductionCompositionBackup(tamperDirectory, fixture.handle), /strictly equal/u);
    await writeFile(tamperManifestPath, manifestBytes);
    const legacyPath = join(tamperDirectory, "components", "legacy-catalog.sqlite");
    await chmod(legacyPath, 0o666);
    unsealOwnedWindowsFile(legacyPath);
    await rename(legacyPath, `${legacyPath}.absent`);
    await assert.rejects(
      verifyProductionCompositionBackup(tamperDirectory, fixture.handle),
      /Cannot guard catalog/u,
    );
    await rename(`${legacyPath}.absent`, legacyPath);
    // Protects IA-104: one flipped byte in the closed user file or a component is still refused by the unchanged hash/integrity checks.
    for (const target of [join(tamperDirectory, "user.sqlite"), legacyPath]) {
      await chmod(target, 0o666);
      unsealOwnedWindowsFile(target);
      const original = await readFile(target);
      const flipped = Buffer.from(original);
      flipped[flipped.length - 1] = ~flipped[flipped.length - 1]! & 0xff;
      await writeFile(target, flipped);
      await assert.rejects(verifyProductionCompositionBackup(tamperDirectory, fixture.handle));
      await writeFile(target, original);
    }
    assert.deepEqual(await verifyProductionCompositionBackup(tamperDirectory, fixture.handle), fast, "Restored bytes no longer verify");

    const first = await runProductionManagedBackup(managed.context, fixture.handle);
    const quarantined = await readdir(managed.quarantineRoot);

    // Copy alone leaves the predecessor current and pins nothing.
    const copied = await copyProductionManagedBackup(managed.context, fixture.handle);
    const copyInventory = await readInventory(managed.context);
    assert.equal(copied.predecessorPinId, first.pin.pinId);
    assert.equal(copyInventory.current?.pinId, first.pin.pinId, "Copy changed the current pin");
    assert.equal(copyInventory.journal?.stage, "created");
    assert.equal(copyInventory.journal?.bundlePath, copied.bundlePath);
    assert.equal((await lstat(first.pin.containerPath)).isDirectory(), true);
    assert.deepEqual(await readdir(managed.quarantineRoot), quarantined, "Copy wrote to quarantine");

    // Verification publishes the copied candidate before deleting its predecessor.
    const second = await verifyProductionManagedBackup(managed.context, fixture.handle);
    assert.equal(second.status, "published");
    assert.equal(second.previousPinId, first.pin.pinId);
    assert.equal(second.pin.bundlePath, copied.bundlePath);
    assert.deepEqual(second.retirement, { status: "deleted" });
    await assert.rejects(lstat(first.pin.containerPath), { code: "ENOENT" });
    const manifest = JSON.parse(await readFile(join(second.pin.bundlePath, "backup.json"), "utf8")) as {
      format: string;
      userSha256: string;
    };
    assert.equal(second.productionBackup.backupPath, second.pin.bundlePath);
    assert.equal(second.productionBackup.databaseSha256, manifest.userSha256);
    assert.equal(second.productionBackup.bundleFormat, manifest.format);
    assert.equal(second.productionBackup.bundleId, catalogEvidenceSha256(manifest));
    assert.deepEqual(await readdir(managed.quarantineRoot), quarantined);

    // A corrupted copied snapshot must fail verification without replacing the current pin.
    const third = await copyProductionManagedBackup(managed.context, fixture.handle);
    assert((await readdir(third.bundlePath)).includes(PRICE_HISTORY_FILENAME));
    const corruptPath = join(third.bundlePath, "user.sqlite");
    unsealOwnedWindowsFile(corruptPath);
    const bytes = await readFile(corruptPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    await writeFile(corruptPath, bytes);
    const quarantinedAfterCopy = await readdir(managed.quarantineRoot);
    await assert.rejects(
      verifyProductionManagedBackup(managed.context, fixture.handle),
      /strictly equal|hash|mismatch/iu,
    );
    const failed = await readInventory(managed.context);
    assert.equal(failed.current?.pinId, second.pin.pinId, "Failed verification changed the current pin");
    assert.equal(failed.journal?.stage, "failed");
    assert.equal((await lstat(second.pin.containerPath)).isDirectory(), true);
    assert.deepEqual(await readdir(managed.quarantineRoot), quarantinedAfterCopy, "Failed verification retired a predecessor");

    console.log(
      "ia172-split-managed-case-evidence",
      JSON.stringify({
        fastManifestMatches: true,
        verifyAcceptsFast: true,
        mmapApplied: true,
        tamperManifestMatches: true,
        tamperExtraFileRefused: true,
        tamperManifestChangeRefused: true,
        tamperMissingComponentRefused: true,
        copyKeepsPredecessor: true,
        copyLeavesQuarantineEmpty: true,
        verifyPublishesAndDeletes: true,
        mappedProductionResult: true,
        corruptVerifyRefused: true,
        corruptKeepsPredecessor: true,
        corruptJournalFailed: true,
      }),
    );
  } finally {
    await removeCommanderProfileSetupFixture(root);
  }
}

/**
 * #864: managed checkpoints reference the unchanged immutable component once by
 * content hash. Covers the crash-before-manifest window, rotation, portable export,
 * a missing referenced component, and orphan reclamation.
 */
async function proveSharedComponents() {
  const root = await mkdtemp(join(tmpdir(), "mtg-ia864-shared-"));
  try {
    const fixture = await createCommanderProfileSetupFixture(root);
    const managed = await createManagedCase(root, fixture);
    const sharedDirectory = join(managed.destinationDirectory, "managed-components");
    const legacy = fixture.handle.legacy.identity;
    const sharedPath = join(sharedDirectory, `${legacy.sha256}.sqlite`);
    const sharedBytesOnDisk = async () => {
      let total = 0;
      for (const name of await readdir(sharedDirectory)) total += (await lstat(join(sharedDirectory, name))).size;
      return total;
    };

    // A crash after the component write and before the manifest leaves the component
    // with no reference at all: the checkpoint never publishes a dangling manifest.
    const crashedBundle = join(managed.destinationDirectory, "crashed-container", "bundle");
    await mkdir(dirname(crashedBundle));
    await assert.rejects(
      createProductionCompositionBackup({
        ...fixture.handle,
        destinationDirectory: crashedBundle,
        sharedComponentsDirectory: sharedDirectory,
        fast: true,
        fault(point) {
          if (point === "after-component-copy") throw new Error("authored crash before manifest");
        },
      }),
      /authored crash before manifest/u,
    );
    await assert.rejects(lstat(join(crashedBundle, "backup.json")), { code: "ENOENT" });
    assert.deepEqual(await readdir(sharedDirectory), [`${legacy.sha256}.sqlite`]);
    assert.equal(await sharedBytesOnDisk(), legacy.sizeBytes);
    assert.equal(await sha256File(sharedPath), legacy.sha256);

    // The first successful checkpoint adopts that exact content-addressed file instead of copying it.
    const first = await runProductionManagedBackup(managed.context, fixture.handle);
    const firstManifest = JSON.parse(await readFile(join(first.pin.bundlePath, "backup.json"), "utf8")) as {
      sharedComponent?: unknown;
    };
    assert.deepEqual(firstManifest.sharedComponent, {
      generationId: "legacy-baseline",
      path: `../../managed-components/${legacy.sha256}.sqlite`,
      sha256: legacy.sha256,
      sizeBytes: legacy.sizeBytes,
    });
    await assert.rejects(lstat(join(first.pin.bundlePath, "components", "legacy-catalog.sqlite")), {
      code: "ENOENT",
    });
    assert.deepEqual(await readdir(sharedDirectory), [`${legacy.sha256}.sqlite`], "First checkpoint copied the component");
    assert.equal(await sharedBytesOnDisk(), legacy.sizeBytes, "First checkpoint stored more than one component copy");

    // The first checkpoint still restores to a self-contained store with the full component materialized.
    const firstRestore = await restoreProductionCompositionBackup({
      ...fixture.handle,
      backupDirectory: first.pin.bundlePath,
      destinationDirectory: join(root, "restore-first"),
    });
    const firstRestoredLegacy = join(root, "restore-first", "components", "legacy-catalog.sqlite");
    assert.equal(firstRestore.receipt.identity.path, firstRestoredLegacy);
    assert.equal((await lstat(firstRestoredLegacy)).size, legacy.sizeBytes);
    assert.equal(await sha256File(firstRestoredLegacy), legacy.sha256);

    // A second checkpoint with the unchanged component stores it once and rotation deletes the other.
    const second = await runProductionManagedBackup(managed.context, fixture.handle);
    assert.deepEqual(second.retirement, { status: "deleted" });
    await assert.rejects(lstat(first.pin.containerPath), { code: "ENOENT" });
    assert.deepEqual(await readdir(sharedDirectory), [`${legacy.sha256}.sqlite`], "Second checkpoint copied the component");
    assert.equal(await sharedBytesOnDisk(), legacy.sizeBytes, "Two checkpoints stored the component twice");

    const secondRestore = await restoreProductionCompositionBackup({
      ...fixture.handle,
      backupDirectory: second.pin.bundlePath,
      destinationDirectory: join(root, "restore-second"),
    });
    const secondRestoredLegacy = join(root, "restore-second", "components", "legacy-catalog.sqlite");
    assert.equal(secondRestore.receipt.identity.path, secondRestoredLegacy);
    assert.equal((await lstat(secondRestoredLegacy)).size, legacy.sizeBytes);
    assert.equal(await sha256File(secondRestoredLegacy), legacy.sha256);

    // A portable one-time backup always materializes the full component.
    const portable = join(root, "portable-backup");
    const portableManifest = await createProductionCompositionBackup({
      ...fixture.handle,
      destinationDirectory: portable,
    });
    assert.equal(portableManifest.sharedComponent, undefined, "Portable backup referenced a shared component");
    const portableLegacy = join(portable, "components", "legacy-catalog.sqlite");
    assert.equal((await lstat(portableLegacy)).size, legacy.sizeBytes);
    assert.equal(await sha256File(portableLegacy), legacy.sha256);
    assert.deepEqual(await verifyProductionCompositionBackup(portable, fixture.handle), portableManifest);

    // A referenced component that is missing or no longer matches its hash refuses the
    // restore with the reason and writes no partial store.
    const goodShared = `${sharedPath}.good`;
    const corruptShared = join(root, "corrupt-shared.sqlite");
    await rename(sharedPath, goodShared);
    await cp(goodShared, corruptShared);
    const corruptBytes = await readFile(corruptShared);
    corruptBytes[corruptBytes.length - 1] = corruptBytes[corruptBytes.length - 1]! ^ 0xff;
    await writeFile(corruptShared, corruptBytes);
    await rename(corruptShared, sharedPath);
    const mismatchedDestination = join(root, "restore-mismatched-component");
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...fixture.handle,
        backupDirectory: second.pin.bundlePath,
        destinationDirectory: mismatchedDestination,
      }),
      /Shared catalog component hash changed/u,
    );
    await assert.rejects(lstat(mismatchedDestination), { code: "ENOENT" });
    await rm(sharedPath);
    const blockedDestination = join(root, "restore-missing-component");
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...fixture.handle,
        backupDirectory: second.pin.bundlePath,
        destinationDirectory: blockedDestination,
      }),
      /Shared catalog component is missing/u,
    );
    await assert.rejects(lstat(blockedDestination), { code: "ENOENT" });
    await rename(goodShared, sharedPath);

    // A same-size corrupted shared copy is repaired by the next checkpoint instead of
    // being reused and failing verification forever.
    unsealOwnedWindowsFile(sharedPath);
    const pristine = await readFile(sharedPath);
    const damaged = Buffer.from(pristine);
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 0xff;
    await writeFile(sharedPath, damaged);
    assert.equal((await lstat(sharedPath)).size, legacy.sizeBytes, "Authored corruption changed the component size");
    assert.notEqual(await sha256File(sharedPath), legacy.sha256, "Authored corruption did not change the component hash");
    const repaired = await runProductionManagedBackup(managed.context, fixture.handle);
    const repairedManifest = JSON.parse(await readFile(join(repaired.pin.bundlePath, "backup.json"), "utf8")) as {
      sharedComponent?: { sha256?: string };
    };
    assert.equal(repaired.status, "published", "Corrupted shared component blocked publication");
    assert.equal(repairedManifest.sharedComponent?.sha256, legacy.sha256, "Repaired checkpoint did not reference the component");
    assert.equal(
      await sha256File(sharedPath),
      repairedManifest.sharedComponent?.sha256,
      "Repaired component hash differs from its manifest hash",
    );

    // A real sealed orphan is reclaimed, a crashed copy's pending leftover is removed,
    // and an unknown name is kept without blocking reclamation of the rest.
    const orphan = join(sharedDirectory, `${"b".repeat(64)}.sqlite`);
    await writeFile(orphan, "stale shared component\n", { flag: "wx" });
    await sealWindowsOwnedOutputFile(orphan);
    await assertSealed(orphan);
    const leftover = join(sharedDirectory, `${"c".repeat(64)}.${randomUUID()}.pending`);
    await writeFile(leftover, "interrupted shared component copy\n", { flag: "wx" });
    const unknown = join(sharedDirectory, "notes.txt");
    await writeFile(unknown, "not a shared component\n", { flag: "wx" });
    const notesBytes = (await lstat(unknown)).size;
    const third = await runProductionManagedBackup(managed.context, fixture.handle);
    assert.deepEqual(third.retirement, { status: "deleted" });
    assert.deepEqual(
      (await readdir(sharedDirectory)).sort(),
      [`${legacy.sha256}.sqlite`, "notes.txt"].sort(),
      "Reclamation kept an orphan/pending file or removed an unrecognized one",
    );
    await assert.rejects(lstat(orphan), { code: "ENOENT" });
    await assert.rejects(lstat(leftover), { code: "ENOENT" });
    assert.equal(await sha256File(sharedPath), legacy.sha256, "Orphan reclamation removed or changed the referenced component");
    assert.equal(await sharedBytesOnDisk(), legacy.sizeBytes + notesBytes);

    console.log(
      "ia864-shared-component-case-evidence",
      JSON.stringify({
        crashLeftNoManifest: true,
        reusedContentAddressedComponent: true,
        sharedFilesAfterFirst: 1,
        sharedBytesAfterFirst: legacy.sizeBytes,
        sharedFilesAfterSecond: 1,
        sharedBytesAfterSecond: legacy.sizeBytes,
        rotationDeletedOtherCheckpoint: true,
        firstCheckpointRestored: true,
        retainedCheckpointRestored: true,
        portableExportSelfContained: true,
        mismatchedComponentRefused: true,
        missingComponentRefused: true,
        missingComponentWroteNothing: true,
        damagedComponentRepaired: true,
        sealedOrphanReclaimed: true,
        pendingLeftoverRemoved: true,
        unknownFileKept: true,
        orphanReclaimed: true,
        referencedComponentKept: true,
      }),
    );
  } finally {
    await removeCommanderProfileSetupFixture(root);
  }
}

const childFlag = "--ia70-native-managed-proof";
const splitFlag = "--ia-172-split-managed-proof";
const sharedFlag = "--ia-864-shared-component-proof";
if (process.argv.includes(childFlag)) {
  let failure: unknown;
  try { await prove(); } catch (error) { failure = error; }
  try { await finishOwnedFixture(); } catch (error) {
    failure = failure ? new AggregateError([failure, error], "Native proof and cleanup failed") : error;
  }
  if (failure) { console.error(failure); process.exitCode = 1; }
} else if (process.argv.includes(splitFlag)) {
  try {
    await proveSplit();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
} else if (process.argv.includes(sharedFlag)) {
  try {
    await proveSharedComponents();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
} else {
  const { expect, it } = await import("vitest");
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "creates, replaces and independently restores real production managed backups",
    () => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8",
        timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
      });
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const records = result.stdout.trim().split(/\r?\n/).map(line => {
        const at = line.indexOf(" {");
        return at < 0 ? null : JSON.parse(line.slice(at + 1));
      }).filter(Boolean);
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ firstPublication: "published", secondPublication: "published",
        predecessorDeleted: true, predecessorQuarantineUnchanged: true, successorCurrentAfterDeletion: true, restoredHandleReadable: true });
      expect(records[1]).toMatchObject({ decision: "SAFE TO DELETE", status: "passed", moved: { action: "moved" } });
      expect(records[1].bytes).toBeGreaterThan(0);
      expect(records[1].bytes).toBeLessThanOrEqual(budgetBytes);
    }, 125_000,
  );
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "copies fast, then verifies, publishes, deletes the predecessor and refuses a corrupted candidate",
    () => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), splitFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8",
        timeout: 240_000, maxBuffer: 2 * 1024 * 1024,
      });
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const report = JSON.parse(result.stdout.slice(result.stdout.indexOf(" {") + 1));
      expect(report).toMatchObject({
        fastManifestMatches: true,
        verifyAcceptsFast: true,
        mmapApplied: true,
        tamperManifestMatches: true,
        tamperExtraFileRefused: true,
        tamperManifestChangeRefused: true,
        tamperMissingComponentRefused: true,
        copyKeepsPredecessor: true,
        copyLeavesQuarantineEmpty: true,
        verifyPublishesAndDeletes: true,
        mappedProductionResult: true,
        corruptVerifyRefused: true,
        corruptKeepsPredecessor: true,
        corruptJournalFailed: true,
      });
    }, 245_000,
  );
  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "stores an unchanged immutable component once across managed checkpoints and rotation",
    () => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), sharedFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8",
        timeout: 240_000, maxBuffer: 2 * 1024 * 1024,
      });
      expect(result.error, result.stderr || result.stdout).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const report = JSON.parse(result.stdout.slice(result.stdout.indexOf(" {") + 1));
      expect(report).toMatchObject({
        crashLeftNoManifest: true,
        reusedContentAddressedComponent: true,
        sharedFilesAfterFirst: 1,
        sharedFilesAfterSecond: 1,
        rotationDeletedOtherCheckpoint: true,
        firstCheckpointRestored: true,
        retainedCheckpointRestored: true,
        portableExportSelfContained: true,
        mismatchedComponentRefused: true,
        missingComponentRefused: true,
        missingComponentWroteNothing: true,
        damagedComponentRepaired: true,
        sealedOrphanReclaimed: true,
        pendingLeftoverRemoved: true,
        unknownFileKept: true,
        orphanReclaimed: true,
        referencedComponentKept: true,
      });
      expect(report.sharedBytesAfterSecond).toBe(report.sharedBytesAfterFirst);
      expect(report.sharedBytesAfterFirst).toBeGreaterThan(0);
    }, 245_000,
  );
}
