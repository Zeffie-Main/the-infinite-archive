import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { catalogSchemaSha256 } from "../src/catalog-reference-control.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm, rename, copyFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { commanderFactsStatus, readIndependentCommanderFacts } from "../src/commander-facts-store.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { readProductionApplicationHandle, activateInitialProductionComposition, openProductionApplicationStores, readProductionRulesDataConfiguration } from "./catalog-production-application.js";
import { createProductionCompositionBackup, restoreProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

if (process.argv[2] === "--exit-upgrade") {
  const [checkpoint, pin, backup, backupPin, destination] = process.argv.slice(3);
  assert(checkpoint && pin && backup && backupPin && destination && process.argv.length === 8);
  const fixtureParent = fileURLToPath(new URL("../../../.local/commander-facts-upgrade/", import.meta.url));
  assert(/^fixture-[^\\/]+[\\/]process-exit$/u.test(relative(fixtureParent, destination)), "Child exit restricted to authored fixture destination");
  const handle = await readProductionApplicationHandle(checkpoint, pin, { requireUserFile: false });
  await restoreProductionCompositionBackup({ ...handle, backupDirectory: backup, destinationDirectory: destination, commanderFactsUpgrade: { backupManifestSha256: backupPin }, fault(point) { if (point === "after-facts-ddl") process.exit(91); } });
  throw new Error("Expected authored child exit");
}
assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(new URL("../../../.local/commander-facts-upgrade/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  const original = openDatabase(await createMigrationFixture(root, true));
  const backup = join(root, "original.sqlite");
  try { await createVerifiedBackup(original, backup); } finally { original.close(); }
  const converted = join(root, "converted"), destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: destination, composition: true, evidenceLayout: "legacy" });
  assert.equal(initial.controlFormat, "composition-v1");
  const checkpoint = join(destination, "initialization.json");
  const oldHandle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
  const checkpointPin = await sha256File(checkpoint);
  const unselectedBackup = join(root, "unselected-backup");
  await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: unselectedBackup });
  await assert.rejects(restoreProductionCompositionBackup({ ...oldHandle, backupDirectory: unselectedBackup, destinationDirectory: join(root, "refused-unselected"), commanderFactsUpgrade: { backupManifestSha256: await sha256File(join(unselectedBackup, "backup.json")) } }), /healthy/u);
  await activateInitialProductionComposition(oldHandle);
  const oldBackup = join(root, "old-backup");
  const oldManifest = await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: oldBackup });
  const backupPin = await sha256File(join(oldBackup, "backup.json"));
  const sourceHash = await sha256File(oldHandle.userPath);
  const legacyHash = await sha256File(oldHandle.legacy.identity.path);
  const backupUserHash = await sha256File(join(oldBackup, "user.sqlite"));
  const upgradeOptions = { ...oldHandle, backupDirectory: oldBackup, commanderFactsUpgrade: { backupManifestSha256: backupPin } };
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: join(root, "wrong-pin"), commanderFactsUpgrade: { backupManifestSha256: "0".repeat(64) } }), /hash changed/u);
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: join(root, "invalid-pin"), commanderFactsUpgrade: { backupManifestSha256: "bad" } }), /hash required/u);
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: oldBackup }), /separate|overlap/u);
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: destination }), /overwrite refused/u);
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: join(root, "wrong-authority"), controls: { ...oldHandle.controls, storeId: "70000000-0000-4000-8000-000000000002" } }));
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: join(root, "cancel-before-copy"), signal: cancelled.signal }), /abort/u);
  for (const point of ["after-user-copy", "after-component-copy", "after-facts-ddl", "before-publication"] as const) {
    const failed = join(root, point);
    await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: failed, fault(actual) { if (actual === point) throw new Error("authored interruption"); } }), /authored interruption/u);
    await assert.rejects(readFile(join(failed, "restoration.json")), /ENOENT/u);
    if (point === "after-facts-ddl") {
      const db = new Database(join(failed, "user.sqlite"));
      try {
        assert.equal(catalogSchemaSha256(db), oldHandle.controls.schemaSha256);
        for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(db, row.table), row);
      } finally { db.close(); }
    }
    await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: failed }), /overwrite refused/u);
  }
  const abortDDL = new AbortController(), abortDestination = join(root, "cancel-ddl");
  await assert.rejects(restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: abortDestination, signal: abortDDL.signal, fault(point) { if (point === "after-facts-ddl") abortDDL.abort(); } }), /abort/u);
  const rollback = new Database(join(abortDestination, "user.sqlite"));
  try { assert.equal(catalogSchemaSha256(rollback), oldHandle.controls.schemaSha256); } finally { rollback.close(); }
  const exitDestination = join(root, "process-exit");
  const exited = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--exit-upgrade", checkpoint, checkpointPin, oldBackup, backupPin, exitDestination], { env: { ...process.env, SQLITE_USE_URI: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(exited.status, 91, exited.stderr || exited.stdout);
  await assert.rejects(readFile(join(exitDestination, "restoration.json")), /ENOENT/u);
  const exitRecovered = new Database(join(exitDestination, "user.sqlite"));
  try {
    assert.equal(catalogSchemaSha256(exitRecovered), oldHandle.controls.schemaSha256);
    for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(exitRecovered, row.table), row);
    assert.equal(exitRecovered.pragma("integrity_check", { simple: true }), "ok");
  } finally { exitRecovered.close(); }
  const badCheckpointCli = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)), "upgrade-facts", checkpoint, "0".repeat(64), oldBackup, backupPin, join(root, "bad-checkpoint")], { env: { ...process.env, SQLITE_USE_URI: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.notEqual(badCheckpointCli.status, 0);
  assert.match(badCheckpointCli.stderr, /checkpoint hash changed/u);
  const upgraded = join(root, "upgraded");
  const cli = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)), "upgrade-facts", checkpoint, checkpointPin, oldBackup, backupPin, upgraded], { env: { ...process.env, SQLITE_USE_URI: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const publication = JSON.parse(cli.stdout.trim());
  assert.equal(publication.applicationSelectionChanged, false);
  const upgradedCheckpoint = join(upgraded, "restoration.json");
  const published = JSON.parse(await readFile(upgradedCheckpoint, "utf8"));
  assert.equal(published.controlFormat, "composition-facts-v1");
  assert.equal(published.selectable, false);
  assert.equal(published.upgrade.backupManifestSha256, backupPin);
  assert.deepEqual(published.upgrade.previousControls, oldHandle.controls);
  assert.deepEqual(published.snapshot, oldManifest.user.snapshot);
  const handle = await readProductionApplicationHandle(upgradedCheckpoint, publication.result.checkpointSha256);
  const inspect = new Database(handle.userPath);
  try {
    assert.notEqual(handle.controls.schemaSha256, oldHandle.controls.schemaSha256);
    for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(inspect, row.table), row);
    assert.equal(inspect.prepare("SELECT count(*) FROM commander_fact_snapshots").pluck().get(), 0);
    assert.equal(inspect.prepare("SELECT count(*) FROM commander_facts").pluck().get(), 0);
  } finally { inspect.close(); }
  assert.equal(await sha256File(oldHandle.userPath), sourceHash);
  assert.equal(await sha256File(oldHandle.legacy.identity.path), legacyHash);
  assert.equal(await sha256File(join(oldBackup, "user.sqlite")), backupUserHash);
  assert.equal(await sha256File(join(oldBackup, "backup.json")), backupPin);
  const upgradedBackup = join(root, "upgraded-backup");
  await createProductionCompositionBackup({ ...handle, destinationDirectory: upgradedBackup });
  await assert.rejects(restoreProductionCompositionBackup({ ...handle, backupDirectory: upgradedBackup, destinationDirectory: join(root, "repeat-upgrade"), commanderFactsUpgrade: { backupManifestSha256: await sha256File(join(upgradedBackup, "backup.json")) } }), /already installed/u);
  // Independent rollback works with the original application path unavailable.
  const records = join(root, "recovery-records");
  await mkdir(records);
  const archivedCheckpoint = join(records, "initialization.json");
  await copyFile(checkpoint, archivedCheckpoint);
  const recoveryAuthority = await readProductionApplicationHandle(archivedCheckpoint, checkpointPin, { requireUserFile: false });
  assert(!relative(root, destination).startsWith(".."));
  await rename(destination, join(root, "unavailable-original-store"));
  const oldRecovery = join(root, "old-recovery");
  await restoreProductionCompositionBackup({ ...recoveryAuthority, backupDirectory: oldBackup, destinationDirectory: oldRecovery });
  const independentUpgrade = join(root, "independent-upgrade");
  await restoreProductionCompositionBackup({ ...recoveryAuthority, backupDirectory: oldBackup, destinationDirectory: independentUpgrade, commanderFactsUpgrade: { backupManifestSha256: backupPin } });
  assert.equal(JSON.parse(await readFile(join(independentUpgrade, "restoration.json"), "utf8")).controlFormat, "composition-facts-v1");
  const recoveredOld = await readProductionApplicationHandle(join(oldRecovery, "restoration.json"), await sha256File(join(oldRecovery, "restoration.json")));
  assert.deepEqual(recoveredOld.controls, oldHandle.controls);
  const oldStores = await openProductionApplicationStores(recoveredOld);
  try { assert.equal((await oldStores.maintenance.rulesStatus!()).supported, false); } finally { oldStores.close(); }

  const rows = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const facts = [...new Map(rows.filter(row => row.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(row.layout)).map(row => [row.oracle_id, row])).values()];
  const archivePath = join(root, "oracle.gz"), bytes = gzipSync(facts.map(row => JSON.stringify(row)).join("\n") + "\n");
  await writeFile(archivePath, bytes);
  const configurationPath = join(root, "rules.json");
  await writeFile(configurationPath, JSON.stringify({ format: "mtg-tool-rules-data-configuration-v1", minimumRecords: 1, archive: { path: archivePath, sha256: await sha256File(archivePath), bulkItem: { id: "40000000-0000-4000-8000-000000000002", type: "oracle_cards", name: "Offline Oracle facts", updated_at: "2026-10-03T00:00:00Z", jsonl_download_uri: "https://data.scryfall.io/never-requested-oracle.gz", compressed_size: bytes.length } } }));
  await assert.rejects(readProductionRulesDataConfiguration(configurationPath, "0".repeat(64), handle), /hash changed/u);
  const configuration = await readProductionRulesDataConfiguration(configurationPath, await sha256File(configurationPath), handle);
  const stores = await openProductionApplicationStores(handle, undefined, configuration);
  let sourceSnapshotId: string, factSnapshotId: string;
  try {
    const before = await stores.maintenance.status();
    sourceSnapshotId = before.active!.snapshotId;
    assert.equal((await stores.maintenance.rulesStatus!()).supported, true);
    const result = await stores.maintenance.refreshRulesData!({});
    factSnapshotId = result.snapshotId;
    assert.equal(result.reusedActiveSnapshot, false);
    assert.equal((await stores.maintenance.refreshRulesData!({})).reusedActiveSnapshot, true);
    assert.equal((await stores.maintenance.status()).active!.snapshotId, sourceSnapshotId);
    const lease = await stores.reader.acquire();
    try {
      assert.equal(commanderFactsStatus(lease.connection).active!.snapshotId, factSnapshotId);
      assert.equal(readIndependentCommanderFacts(lease.connection, [facts[0].oracle_id]).state, "available");
    } finally { lease.release(); }
  } finally { stores.close(); }
  const bundle = join(root, "bundle"), restored = join(root, "restored");
  await createProductionCompositionBackup({ ...handle, destinationDirectory: bundle });
  await restoreProductionCompositionBackup({ ...handle, backupDirectory: bundle, destinationDirectory: restored });
  const restoreCheckpoint = join(restored, "restoration.json");
  assert.equal(JSON.parse(await readFile(restoreCheckpoint, "utf8")).controlFormat, "composition-facts-v1");
  const recovered = await openProductionApplicationStores(await readProductionApplicationHandle(restoreCheckpoint, await sha256File(restoreCheckpoint)));
  try {
    assert.equal((await recovered.maintenance.status()).active!.snapshotId, sourceSnapshotId!);
    assert.equal((await recovered.maintenance.rulesStatus!()).active!.snapshotId, factSnapshotId!);
    // A recovered store remains readable without silently configuring provider writes.
    assert.equal((await recovered.maintenance.rulesStatus!()).supported, false);
  } finally { recovered.close(); }
  console.log(JSON.stringify({ privateInputUsed: false, selectable: false, workerRefresh: true, immutableCatalogPreserved: true, independentBackupRestore: true, destinationOnlyUpgrade: true, rollbackAndRefusals: true, originalFilesUnchanged: true, processExitRollback: true }));
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  async function unseal(path: string) {
    unsealOwnedWindowsDirectory(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await unseal(child); else unsealOwnedWindowsFile(child);
    }
  }
  await unseal(root);
  await rm(root, { recursive: true, force: true });
}
