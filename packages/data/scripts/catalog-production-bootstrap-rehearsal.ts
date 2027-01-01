// Authored offline fixtures only. URI mode is set by the parent before this process starts.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { createCatalogDependencyResolver } from "../src/catalog-dependency-resolver.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import { openProductionLegacyReadStore } from "../src/catalog-production-read-store.js";
import { validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { blockProductionActivation, cancelProductionActivation, completeProductionLegacySmoke,
  prepareProductionLegacyActivation, prepareProductionLegacyFallback, productionActivationExtension, readProductionActivationSnapshot,
  switchProductionActivation } from "../src/catalog-production-activation.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { createProductionLegacyBackup, restoreProductionLegacyBackup, verifyProductionLegacyBackup } from "./catalog-production-backup.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

const parent = fileURLToPath(new URL("../../../.local/production-bootstrap-tests/", import.meta.url));
await mkdir(parent, {recursive: true}); const root = await mkdtemp(join(parent, "fixture-"));
const destinations: string[] = [], cases: string[] = [];
let converted: string | undefined;
try {
  const fixture = await createMigrationFixture(root), original = openDatabase(fixture), backup = join(root, "verified.sqlite");
  try { await createVerifiedBackup(original, backup); } finally { original.close(); }
  converted = join(root, "converted");
  const conversion = await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
  const originManifest = await readFile(join(converted, "conversion.json"), "utf8");
  const destination = join(root, "clean"); destinations.push(destination);
  const initial = await initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: destination});
  assert.equal(initial.selectable, false); assert.equal(initial.initialReferenceToken.gateState, "blocked");
  assert(initial.requirements > 0); cases.push("destination-only-preserved-blocked-initialization");
  const user = new Database(join(destination, "user.sqlite"));
  try {
    assert.equal(user.prepare("SELECT count(*) FROM inventory_lots").pluck().get(), 2);
    assert.throws(() => user.exec("INSERT INTO catalog_oracle_identities VALUES('not-authorized')"), /catalog_gate_authorized/u);
    validateCatalogReferenceControl(user, initial.controls, productionActivationExtension);
    assert.throws(() => user.exec("INSERT INTO catalog_oracle_identities VALUES('not-authorized')"), /gated/u);
  } finally { user.close(); }
  cases.push("ordinary-writers-remain-blocked");
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: destination}), /overwrite/u);
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: join(converted, "nested")}), /overlap/u);
  cases.push("overwrite-and-overlap-refused");
  for (const point of ["after-copy-pending", "after-copy", "after-controls", "after-closure", "before-publication", "after-manifest-flush"] as const) {
    const interrupted = join(root, point); destinations.push(interrupted);
    await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: interrupted,
      fault: at => { if (at === point) throw new Error("authored interruption"); }}), /interruption/u);
    await assert.rejects(readFile(join(interrupted, "initialization.json")), {code: "ENOENT"});
    if (point === "after-copy-pending") await writeFile(join(interrupted, "components/legacy-catalog.sqlite.copy-pending"), "authored torn copy");
    const resumed = await initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: interrupted, resume: true});
    assert.equal(resumed.inventorySha256, initial.inventorySha256); assert.equal(resumed.mappingsSha256, initial.mappingsSha256);
    cases.push(`${point}-resume-preserves-closure`);
  }
  for (const point of ["after-copy-pending", "after-copy", "after-controls", "after-closure", "before-publication", "after-manifest-flush"] as const) {
    const interrupted = join(root, `exit-${point}`); destinations.push(interrupted);
    const exited: SpawnSyncReturns<string> = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./catalog-production-bootstrap-exit-harness.ts", import.meta.url)), converted, interrupted, point],
      {env: {...process.env, SQLITE_USE_URI: "1"}, windowsHide: true, encoding: "utf8", timeout: 30_000});
    assert.equal(exited.status, 73, exited.stderr || exited.stdout);
    await assert.rejects(readFile(join(interrupted, "initialization.json")), {code: "ENOENT"});
    const resumed = await initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: interrupted, resume: true});
    assert.equal(resumed.inventorySha256, initial.inventorySha256); assert.equal(resumed.mappingsSha256, initial.mappingsSha256);
    cases.push(`process-exit-${point}-fresh-resume-preserves-closure`);
  }
  const rejected = join(root, "rejected-resume"); destinations.push(rejected);
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: rejected,
    fault: point => { if (point === "after-copy") throw new Error("authored pinned interruption"); }}), /interruption/u);
  const markerPath = join(rejected, "initialization-input.json"), originalMarker = await readFile(markerPath, "utf8");
  const marker = JSON.parse(originalMarker) as Record<string, string>;
  for (const field of ["conversionManifestSha256", "implementationSha256", "nodeVersion", "sqliteVersion"]) {
    await writeFile(markerPath, JSON.stringify({...marker, [field]: field.endsWith("Sha256") ? "0".repeat(64) : "unsupported"}));
    await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: rejected, resume: true}), /changed/u);
  }
  await writeFile(markerPath, JSON.stringify({...marker, format: "mtg-tool-synthetic-split-v1"}));
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: rejected, resume: true}));
  await writeFile(markerPath, originalMarker); cases.push("resume-rejects-source-implementation-runtime-and-format-drift");
  await writeFile(join(rejected, "unknown.json"), "{}");
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: rejected, resume: true}), /Unknown bootstrap/u);
  await unlink(join(rejected, "unknown.json")); cases.push("resume-rejects-unclassified-owned-destination-content");
  const blocker = new Database(join(rejected, "initialization-owner.sqlite")); blocker.exec("BEGIN IMMEDIATE");
  try { await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: rejected, resume: true}), /locked/u); }
  finally { blocker.exec("ROLLBACK"); blocker.close(); }
  cases.push("resume-refuses-real-concurrent-sqlite-owner-lock");
  const aborted = join(root, "cancelled"); destinations.push(aborted);
  const cancellation = new AbortController(); cancellation.abort(new Error("authored cancellation"));
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: aborted, signal: cancellation.signal}), /cancellation/u);
  await assert.rejects(readFile(join(aborted, "initialization-input.json")), {code: "ENOENT"});
  const during = new AbortController();
  await assert.rejects(initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: aborted, signal: during.signal,
    fault: point => { if (point === "after-controls") during.abort(new Error("authored cancellation after control commit")); }}), /cancellation/u);
  await assert.rejects(readFile(join(aborted, "initialization.json")), {code: "ENOENT"});
  assert.equal((await initializeProductionCatalogStore({conversionDirectory: converted, destinationDirectory: aborted, resume: true})).inventorySha256, initial.inventorySha256);
  cases.push("cancellation-before-create-and-after-control-commit-remains-resumable");
  const receipt = {...initial.legacy, identity: {...initial.legacy.identity, path: join(destination, "components/legacy-catalog.sqlite")}};
  assert.throws(() => createLegacyCatalogCache({...receipt, identity: {...receipt.identity, normalizationVersion: "unknown"}}), /normalization/u);
  const incompatible = createLegacyCatalogCache({...receipt, identity: {...receipt.identity, runtimeVersion: "unknown"}});
  try { await assert.rejects(incompatible.acquire({...receipt.identity, runtimeVersion: "unknown"}), /compatibility/u); }
  finally { incompatible.close(); }
  cases.push("legacy-normalization-and-runtime-compatibility-fail-closed");
  const cache = createLegacyCatalogCache(receipt);
  try {
    const first = await cache.acquire(receipt.identity), second = await cache.acquire(receipt.identity);
    assert.equal(first.evidence, second.evidence, "Warm acquisition must reuse the same guarded proof");
    const connection = openImmutableCatalog(first);
    try {
      const resolver = createCatalogDependencyResolver(connection.sqlite, "legacy-baseline");
      const known = connection.sqlite.prepare("SELECT printing_id,oracle_id FROM printings WHERE oracle_id IS NOT NULL LIMIT 1").get() as {printing_id: string; oracle_id: string};
      assert.equal(resolver([{family: "printing-oracle", key: [known.printing_id, known.oracle_id]}]).length, 1);
      assert.throws(() => resolver([{family: "printing", key: ["authored-missing"]}]), /Missing catalog dependency/u);
      assert.throws(() => resolver([{family: "image", key: [known.printing_id, null as unknown as number]}]), /Invalid catalog dependency/u);
    } finally { connection.close(); first.release(); second.release(); }
  } finally { cache.close(); }
  cases.push("warm-guarded-proof-and-indexed-new-key-validation");
  const activationCache = createLegacyCatalogCache(receipt), activationLease = await activationCache.acquire(receipt.identity);
  let controlled = new Database(join(destination, "user.sqlite"));
  try {
    validateCatalogReferenceControl(controlled, initial.controls, productionActivationExtension);
    const sourceId = activationLease.evidence.heads[0]!.source_snapshot_id;
    assert.throws(() => prepareProductionLegacyActivation(controlled, receipt,
      {...activationLease}, sourceId), /not issued/u);
    assert.throws(() => prepareProductionLegacyActivation(controlled, receipt,
      activationLease, "authored-missing-source"), /original active/u);
    const cancelled = prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId);
    cancelProductionActivation(controlled, cancelled);
    assert.throws(() => switchProductionActivation(controlled, cancelled), /Cancelled/u);
    cases.push("activation-refuses-forged-proof-unknown-source-and-cancelled-job");
    const prepared = prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId);
    const stale = prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId);
    const pending = switchProductionActivation(controlled, prepared);
    assert.equal(pending.head.state, "pending-smoke"); assert.equal(pending.reference.gateState, "pending-smoke");
    assert.equal(pending.head.sequence, "1");
    assert.throws(() => switchProductionActivation(controlled, stale), /Stale/u);
    assert.throws(() => controlled.exec("INSERT INTO catalog_oracle_identities VALUES('blocked-during-smoke')"), /gated/u);
    assert.throws(() => controlled.exec("UPDATE catalog_activation_control SET state='healthy'"), /owner required/u);
    assert.throws(() => completeProductionLegacySmoke(controlled, {...pending, head: {...pending.head, sequence: "2"}}, receipt, activationLease), /Stale/u);
    cases.push("head-job-gate-switch-atomic-and-stale-tokens-refused");
    const blocked = blockProductionActivation(controlled, pending, "authored smoke failure");
    assert.equal(blocked.reference.gateState, "blocked");
    controlled.close(); controlled = new Database(join(destination, "user.sqlite"));
    validateCatalogReferenceControl(controlled, initial.controls, productionActivationExtension);
    assert.deepEqual(readProductionActivationSnapshot(controlled), blocked);
    const recovered = completeProductionLegacySmoke(controlled, blocked, receipt, activationLease);
    assert.equal(recovered.head.state, "healthy"); assert.equal(recovered.reference.gateState, "healthy");
    assert.equal(recovered.reference.referenceEpoch, "0"); assert.equal(recovered.reference.gateRevision, "3");
    cases.push("blocked-startup-recovery-revalidates-current-closure");
    const repeated = prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId);
    const secondPending = switchProductionActivation(controlled, repeated);
    assert.equal(secondPending.head.previousSetId, recovered.head.activeSetId); assert.equal(secondPending.head.sequence, "2");
    controlled.close(); controlled = new Database(join(destination, "user.sqlite"));
    validateCatalogReferenceControl(controlled, initial.controls, productionActivationExtension);
    const secondHealthy = completeProductionLegacySmoke(controlled, secondPending, receipt, activationLease);
    assert.equal(secondHealthy.head.state, "healthy");
    let inventories = 0;
    const reader = await openProductionLegacyReadStore({userPath: join(destination, "user.sqlite"), controls: initial.controls,
      legacy: receipt, onInventoryValidation: () => inventories++});
    const held = await reader.acquire();
    try {
      const warm = await reader.acquire();
      try {
        assert.equal(warm.dependencySetId, held.dependencySetId);
        assert.equal(warm.connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get(), 2);
        assert(warm.connection.sqlite.prepare("SELECT count(*) FROM printings").pluck().get());
        assert.throws(() => warm.connection.sqlite.exec("DELETE FROM inventory_lots"), /readonly/u);
      } finally { warm.release(); }
      assert.equal(inventories, 1); cases.push("warm-production-request-reuses-proof-and-user-inventory");
      const nextSwitch = switchProductionActivation(controlled, prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId));
      await assert.rejects(reader.acquire(), /smoke\/recovery/u);
      assert.equal(held.activationSequence, secondHealthy.head.sequence);
      assert.equal(held.connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get(), 2);
      completeProductionLegacySmoke(controlled, nextSwitch, receipt, activationLease);
      const refreshed = await reader.acquire();
      assert.equal(refreshed.activationSequence, "3"); refreshed.release();
      assert.equal(inventories, 2); cases.push("existing-request-keeps-snapshot-new-request-obeys-pending-head");
      controlled.exec("UPDATE decks SET id=id");
      const changed = await reader.acquire(); changed.release();
      assert.equal(inventories, 3);
      controlled.exec("INSERT INTO catalog_oracle_identities VALUES('authored-unresolved-new-reference')");
      await assert.rejects(reader.acquire(), /Missing catalog dependency/u);
      await assert.rejects(reader.acquire(), /Missing catalog dependency/u);
      assert.equal(inventories, 3); cases.push("changed-reference-validates-once-unknown-new-key-never-cached");
      controlled.exec("DELETE FROM catalog_oracle_identities WHERE oracle_id='authored-unresolved-new-reference'");
      controlled.exec("CREATE TABLE authored_unclassified(value TEXT)");
      await assert.rejects(reader.acquire(), /schema changed/u);
      controlled.exec("DROP TABLE authored_unclassified");
      cases.push("request-refuses-user-schema-change-after-startup");
      reader.close();
      assert.equal(held.connection.sqlite.prepare("SELECT count(*) FROM printings").pluck().get(), held.connection.sqlite.prepare("SELECT count(*) FROM retained_printings").pluck().get());
      await assert.rejects(reader.acquire(), /closed/u);
      cases.push("owner-close-retains-existing-request-native-lease");
    } finally { held.release(); reader.close(); }
    const authority = {controls: initial.controls, legacy: receipt};
    const coherentBackup = join(root, "coherent-backup"); destinations.push(coherentBackup);
    const beforeCopy = readProductionActivationSnapshot(controlled);
    const backedUp = await createProductionLegacyBackup({...authority, userPath: join(destination, "user.sqlite"), destinationDirectory: coherentBackup,
      fault: point => { if (point === "after-user-copy") controlled.exec("UPDATE decks SET id=id"); }});
    assert.deepEqual(backedUp.user.snapshot, beforeCopy);
    assert.notEqual(readProductionActivationSnapshot(controlled).reference.referenceEpoch, beforeCopy.reference.referenceEpoch);
    assert.deepEqual(await verifyProductionLegacyBackup(coherentBackup, authority), backedUp);
    cases.push("online-backup-copied-snapshot-authoritative-during-later-writer");
    const restoredDirectory = join(root, "independent-restored"); destinations.push(restoredDirectory);
    const restored = await restoreProductionLegacyBackup({...authority, backupDirectory: coherentBackup, destinationDirectory: restoredDirectory});
    const restoredReader = await openProductionLegacyReadStore({userPath: restored.userPath, controls: initial.controls, legacy: restored.receipt});
    const restoredRead = await restoredReader.acquire();
    assert.equal(restoredRead.referenceEpoch, beforeCopy.reference.referenceEpoch);
    assert.equal(restoredRead.connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get(), 2);
    restoredRead.release(); restoredReader.close();
    const independent = new Database(restored.userPath);
    try {
      validateCatalogReferenceControl(independent, initial.controls, productionActivationExtension);
      independent.exec("UPDATE decks SET id=id");
      assert.notEqual(readProductionActivationSnapshot(independent).reference.referenceEpoch, beforeCopy.reference.referenceEpoch);
    } finally { independent.close(); }
    assert.deepEqual(await verifyProductionLegacyBackup(coherentBackup, authority), backedUp);
    cases.push("restore-remaps-paths-preserves-controls-and-independent-mutable-history");
    await assert.rejects(restoreProductionLegacyBackup({...authority, backupDirectory: coherentBackup, destinationDirectory: restoredDirectory}), /overwrite/u);
    await assert.rejects(restoreProductionLegacyBackup({...authority, backupDirectory: coherentBackup, destinationDirectory: join(coherentBackup, "nested")}), /overlap/u);
    const savedManifest = await readFile(join(coherentBackup, "backup.json"), "utf8");
    await writeFile(join(coherentBackup, "backup.json"), JSON.stringify({...backedUp, format: "mtg-tool-synthetic-backup-v1"}));
    await assert.rejects(verifyProductionLegacyBackup(coherentBackup, authority), /Unsupported/u);
    await writeFile(join(coherentBackup, "backup.json"), JSON.stringify({...backedUp, userFile: "../user.sqlite"}));
    await assert.rejects(verifyProductionLegacyBackup(coherentBackup, authority), /Unsafe/u);
    await writeFile(join(coherentBackup, "backup.json"), JSON.stringify({...backedUp, user: {...backedUp.user, requirements: backedUp.user.requirements+1}}));
    await assert.rejects(verifyProductionLegacyBackup(coherentBackup, authority), /reconciliation/u);
    await writeFile(join(coherentBackup, "backup.json"), savedManifest);
    cases.push("backup-refuses-format-path-history-tampering-and-restore-overwrite");
    for (const point of ["after-user-copy", "after-component-copy", "before-publication", "after-manifest-flush"] as const) {
      const interrupted = join(root, `backup-${point}`); destinations.push(interrupted);
      await assert.rejects(createProductionLegacyBackup({...authority, userPath: join(destination, "user.sqlite"), destinationDirectory: interrupted,
        fault: at => { if (at === point) throw new Error("authored backup interruption"); }}), /interruption/u);
      await assert.rejects(readFile(join(interrupted, "backup.json")), {code: "ENOENT"});
      await assert.rejects(verifyProductionLegacyBackup(interrupted, authority));
      cases.push(`backup-${point}-remains-unpublished`);
    }
    const backupPending = switchProductionActivation(controlled, prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId));
    const pendingDirectory = join(root, "pending-backup"), pendingRestoreDirectory = join(root, "pending-restored");
    destinations.push(pendingDirectory, pendingRestoreDirectory);
    const pendingBackup = await createProductionLegacyBackup({...authority, userPath: join(destination, "user.sqlite"), destinationDirectory: pendingDirectory});
    assert.deepEqual(pendingBackup.user.snapshot, backupPending);
    const pendingRestore = await restoreProductionLegacyBackup({...authority, backupDirectory: pendingDirectory, destinationDirectory: pendingRestoreDirectory});
    const recoveryCache = createLegacyCatalogCache(pendingRestore.receipt), recoveryProof = await recoveryCache.acquire(pendingRestore.receipt.identity);
    const recoveryUser = new Database(pendingRestore.userPath);
    try {
      validateCatalogReferenceControl(recoveryUser, initial.controls, productionActivationExtension);
      assert.throws(() => recoveryUser.exec("UPDATE decks SET id=id"), /gated/u);
      completeProductionLegacySmoke(recoveryUser, pendingRestore.snapshot, pendingRestore.receipt, recoveryProof);
      recoveryUser.exec("UPDATE decks SET id=id");
    } finally { recoveryUser.close(); recoveryProof.release(); recoveryCache.close(); }
    assert.deepEqual(readProductionActivationSnapshot(controlled), backupPending);
    const failedPending = blockProductionActivation(controlled, backupPending, "authored recovery uses previous verified head");
    const beforeFallbackInventory = controlled.prepare("SELECT count(*) FROM inventory_lots").pluck().get();
    assert.throws(() => prepareProductionLegacyFallback(controlled, backupPending, receipt, activationLease), /Stale/u);
    const fallback = prepareProductionLegacyFallback(controlled, failedPending, receipt, activationLease);
    const fallbackPending = switchProductionActivation(controlled, fallback);
    const fallbackHealthy = completeProductionLegacySmoke(controlled, fallbackPending, receipt, activationLease);
    assert.equal(fallbackHealthy.reference.referenceEpoch, failedPending.reference.referenceEpoch);
    assert.equal(controlled.prepare("SELECT count(*) FROM inventory_lots").pluck().get(), beforeFallbackInventory);
    assert.equal(fallbackHealthy.head.sequence, String(BigInt(failedPending.head.sequence)+1n));
    cases.push("blocked-fallback-prepares-current-closure-without-user-history-rewind");
    cases.push("pending-backup-restore-preserves-gate-and-recovers-without-source-rewind");
    const released = await activationCache.acquire(receipt.identity); released.release();
    assert.throws(() => prepareProductionLegacyActivation(controlled, receipt, released, sourceId), /released/u);
    const review = prepareProductionLegacyActivation(controlled, receipt, activationLease, sourceId);
    controlled.exec("UPDATE decks SET id=id");
    assert.throws(() => switchProductionActivation(controlled, review), /Stale/u);
    cases.push("pending-restart-previous-set-retention-and-reference-change-staleness");
  } finally { controlled.close(); activationLease.release(); activationCache.close(); }
  assert.equal(await sha256File(join(converted, "user.sqlite")), conversion.user.sha256);
  assert.equal(await sha256File(join(converted, "legacy-catalog.sqlite")), conversion.catalog.sha256);
  assert.equal(await readFile(join(converted, "conversion.json"), "utf8"), originManifest);
  cases.push("closed-conversion-unchanged");
  console.log(JSON.stringify({cases, format: initial.format, selectable: initial.selectable, requirements: initial.requirements}));
} finally {
  for (const destination of destinations) {
    const directory = join(destination, "components");
    try { unsealOwnedWindowsDirectory(directory); unsealOwnedWindowsFile(join(directory, "legacy-catalog.sqlite")); } catch { /* May precede copying. */ }
    try { unsealOwnedWindowsFile(join(destination, "user.sqlite")); } catch { /* May precede copying. */ }
  }
  if (converted) { unsealOwnedWindowsDirectory(converted); for (const file of ["user.sqlite", "legacy-catalog.sqlite"]) unsealOwnedWindowsFile(join(converted, file)); }
  const child = relative(resolve(parent), resolve(root)); assert(child.startsWith("fixture-") && !child.includes(sep));
  await rm(root, {recursive: true, force: true});
}
