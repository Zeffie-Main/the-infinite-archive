// Authored destination migration + independent portable recovery; no normal profile.
import assert from "node:assert/strict";
import { access, copyFile, lstat, mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { beginArtifact, finishArtifact, maintainArtifacts, projectRoot } from "../../../scripts/artifacts.mjs";
import { sha256File } from "../src/backup.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import { productionCompositionExtensionFor, readProductionActivationSnapshot, prepareProductionCompositionActivation,
  switchProductionActivation, completeProductionCompositionSmoke, cancelProductionActivation, productionEvidenceRetired,
  readProductionDependencyEvidence, upgradeProductionEvidenceStorage } from "../src/catalog-production-activation.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { openProductionApplicationStores, readProductionApplicationHandle } from "./catalog-production-application.js";
import { createProductionCompositionBackup, restoreProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";

let artifactId: string | undefined;
let fixture: Awaited<ReturnType<typeof createNamedCollectionFixture>> | undefined;
let passed = false;
type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
async function treeBytes(root: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    bytes += entry.isDirectory() ? await treeBytes(path) : (await lstat(path)).size;
  }
  return bytes;
}
async function advance(handle: Handle, count: number) {
  const db = new Database(handle.userPath,{fileMustExist:true});
  const cache = createLegacyCatalogCache(handle.legacy);
  try {
    validateCatalogReferenceControl(db,handle.controls,productionCompositionExtensionFor(db));
    const lease = await cache.acquire(handle.legacy.identity);
    try {
      const catalog = openImmutableCatalog(lease);
      let source: unknown;
      try {source=catalog.sqlite.prepare("SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'").pluck().get();}
      finally {catalog.close();}
      assert(typeof source === "string");
      const input={components:[{kind:"legacy" as const,generationId:"legacy-baseline" as const,receipt:handle.legacy,lease}],
        currentGenerationId:"legacy-baseline",historicalFallbackOrder:[],legacySourceSnapshotId:source};
      cancelProductionActivation(db,prepareProductionCompositionActivation(db,input));
      for(let i=0;i<count;i++) completeProductionCompositionSmoke(db,switchProductionActivation(db,prepareProductionCompositionActivation(db,input)),input);
    } finally {lease.release();}
  } finally {db.close();await cache.close();}
}
try {
  let sourceUserBytes = 0, vacuumedSourceUserBytes = 0, compactedUserBytes = 0, retainedSets = 0, retiredSets = 0;
  let retainedMappings = 0, retiredMappings = 0, migrationMs = 0, verificationMs = 0;
  let preUpgradeBackupBytes = 0, postUpgradeBackupBytes = 0;
  fixture = await createNamedCollectionFixture({ onCreated: async (path) => {
    const entry = await beginArtifact({root:projectRoot,path,kind:"runtime-proof",group:"IA89-native-migration",adoptEmpty:true,gates:[],
      lifecycle:{ownerTicket:"IA-89",producer:"authored-compact-evidence-rehearsal",purpose:"Verify versioned destination-only compaction and portable native recovery",byteBudget:128*1024**2,releaseWhen:"producer-closed"}});
    artifactId = entry.id;
  } });
  const handle = await readProductionApplicationHandle(fixture.paths.namedCheckpoint,fixture.pins.namedCheckpoint);
  await advance(handle,3);
  const original = await fixture.takeSnapshot(), components = await fixture.componentHashes();
  const backup = join(fixture.root,"compact-input-backup");
  const input = await createProductionCompositionBackup({...handle,destinationDirectory:backup});
  const backupPin = await sha256File(join(backup,"backup.json"));
  const wrong = join(fixture.root,"compact-wrong-pin");
  await assert.rejects(restoreProductionCompositionBackup({...handle,backupDirectory:backup,destinationDirectory:wrong,
    compactEvidenceUpgrade:{backupManifestSha256:"0".repeat(64)}}),/backup hash changed/);
  await assert.rejects(access(wrong));
  const interrupted = join(fixture.root,"compact-interrupted");
  await assert.rejects(restoreProductionCompositionBackup({...handle,backupDirectory:backup,destinationDirectory:interrupted,
    compactEvidenceUpgrade:{backupManifestSha256:backupPin},fault(point){if(point==="after-compact-evidence")throw new Error("Authored compact interruption");}}),/Authored compact interruption/);
  await assert.rejects(access(join(interrupted,"restoration.json")));
  const failed = new Database(join(interrupted,"user.sqlite"),{readonly:true,fileMustExist:true});
  try {
    assert.equal(catalogSchemaSha256(failed),handle.controls.schemaSha256);
    assert(failed.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get());
    assert.equal(failed.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_storage'").get(),undefined);
  } finally {failed.close();}
  const vacuumInterrupted = join(fixture.root,"compact-after-vacuum-interrupted");
  await assert.rejects(restoreProductionCompositionBackup({...handle,backupDirectory:backup,destinationDirectory:vacuumInterrupted,
    compactEvidenceUpgrade:{backupManifestSha256:backupPin},fault(point){if(point==="after-compact-evidence-vacuum")throw new Error("Authored post-vacuum interruption");}}),/post-vacuum interruption/);
  await assert.rejects(access(join(vacuumInterrupted,"restoration.json")));
  const target = join(fixture.root,"compact-current");
  const upgraded = await restoreProductionCompositionBackup({...handle,backupDirectory:backup,destinationDirectory:target,
    compactEvidenceUpgrade:{backupManifestSha256:backupPin}});
  assert.equal(upgraded.controlFormat,"composition-compact-evidence-v3");
  assert.deepEqual(upgraded.snapshot,input.user.snapshot);
  sourceUserBytes = (await lstat(join(backup,"user.sqlite"))).size;
  compactedUserBytes = (await lstat(join(target,"user.sqlite"))).size;
  preUpgradeBackupBytes = await treeBytes(backup);
  // Separate compaction from plain VACUUM: vacuum a COPY of the source (the source itself is never opened).
  const vacuumProbeDirectory = join(fixture.root,"vacuum-probe");
  await mkdir(vacuumProbeDirectory);
  await copyFile(join(backup,"user.sqlite"),join(vacuumProbeDirectory,"source-copy.sqlite"));
  const probe = new Database(join(vacuumProbeDirectory,"source-copy.sqlite"),{fileMustExist:true});
  try {probe.exec(`VACUUM INTO '${join(vacuumProbeDirectory,"vacuumed.sqlite").replaceAll("'","''")}'`);} finally {probe.close();}
  vacuumedSourceUserBytes = (await lstat(join(vacuumProbeDirectory,"vacuumed.sqlite"))).size;
  assert(vacuumedSourceUserBytes > 0,"Vacuumed source copy must be nonempty");
  assert(sourceUserBytes > 0 && compactedUserBytes > 0,"Measured user files must be nonempty");
  assert(compactedUserBytes < sourceUserBytes,"Authored fixture compaction must not grow the user store");
  assert(preUpgradeBackupBytes >= sourceUserBytes,"Backup bundle must contain its user file");
  const checkpoint = join(target,"restoration.json");
  const compactHandle = await readProductionApplicationHandle(checkpoint,await sha256File(checkpoint));
  const stores = await openProductionApplicationStores(compactHandle);
  try {
    const lease = await stores.reader.acquire();
    try {
      const db = lease.connection.sqlite;
      assert.deepEqual(readProductionActivationSnapshot(db),input.user.snapshot);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_dependency_mappings'").get(),undefined);
      assert.equal((db.prepare("SELECT count(*) n FROM catalog_dependency_retirements").get() as {n:number}).n,3);
      const retained = new Set([input.user.snapshot.head.activeSetId,input.user.snapshot.head.previousSetId]);
      const sets = db.prepare("SELECT set_id,mappings_count FROM catalog_dependency_sets").all() as {set_id:string;mappings_count:number}[];
      assert.equal(sets.length,5);
      const retainedRows = sets.filter(row=>retained.has(row.set_id)), retiredRows = sets.filter(row=>!retained.has(row.set_id));
      retainedSets = retainedRows.length;
      retiredSets = retiredRows.length;
      retainedMappings = retainedRows.reduce((total,row)=>total+row.mappings_count,0);
      retiredMappings = retiredRows.reduce((total,row)=>total+row.mappings_count,0);
      assert.equal(retainedSets,2,"Authored fixture retains exactly the active and previous sets");
      assert.equal(retiredSets,3,"Authored fixture retires the three older sets");
      assert.equal(retiredSets,(db.prepare("SELECT count(*) n FROM catalog_dependency_retirements").get() as {n:number}).n);
      assert(retainedMappings > 0 && retiredMappings > 0,"Authored fixture must exercise both retained and retired tuples");
      for(const row of sets) assert.equal(productionEvidenceRetired(db,row.set_id),!retained.has(row.set_id));
      for(const row of input.user.rows.filter(row=>row.table!=="catalog_dependency_mappings"))
        assert.deepEqual(catalogTableDigest(db,row.table),row,`Compaction changed ${row.table}`);
      assert.throws(()=>validateCatalogReferenceControl(db,handle.controls,productionCompositionExtensionFor(db)),/schema changed/);
    } finally {lease.release();}
  } finally {await stores.close();}
  const upgradeReport = upgraded.upgrade as {sets:number;mappings:number;retainedSetIds:string[];retiredSets:number;retiredMappings:number};
  assert.equal(upgradeReport.sets,retainedSets+retiredSets,"Measured set count disagrees with the restore receipt");
  assert.equal(upgradeReport.mappings,retainedMappings,"Measured retained tuple count disagrees with the restore receipt");
  assert.equal(upgradeReport.retiredSets,retiredSets,"Measured retirement count disagrees with the restore receipt");
  assert.equal(upgradeReport.retiredMappings,retiredMappings,"Measured retired tuple count disagrees with the restore receipt");
  assert.deepEqual([...upgradeReport.retainedSetIds].sort(),[input.user.snapshot.head.activeSetId,input.user.snapshot.head.previousSetId].filter((id):id is string=>id!==null).sort());
  // Isolated measurement of the production migration: a fresh writable copy of the
  // same authored pre-upgrade user snapshot, with the published backup as the
  // distinct read-only source. This does not alter the rehearsal destinations.
  const measurementPath = join(fixture.root,"compact-measure-user.sqlite");
  {
    const copySource = new Database(join(backup,"user.sqlite"),{readonly:true,fileMustExist:true});
    try {await copySource.backup(measurementPath);} finally {copySource.close();}
  }
  const measureSource = new Database(join(backup,"user.sqlite"),{readonly:true,fileMustExist:true});
  const measureTarget = new Database(measurementPath,{fileMustExist:true});
  let measured: ReturnType<typeof upgradeProductionEvidenceStorage>;
  try {
    const started = performance.now();
    measured = upgradeProductionEvidenceStorage(measureTarget,handle.controls,measureSource);
    migrationMs = performance.now()-started;
  } finally {measureTarget.close();measureSource.close();}
  assert.equal(measured.sets,retainedSets+retiredSets,"Measured migration set count disagrees with the restore");
  assert.equal(measured.mappings,retainedMappings,"Measured migration retained rows disagree with the restore");
  assert.equal(measured.retiredSets,retiredSets,"Measured migration retirement count disagrees with the restore");
  assert.equal(measured.retiredMappings,retiredMappings,"Measured migration retired rows disagree with the restore");
  const verifySource = new Database(join(backup,"user.sqlite"),{readonly:true,fileMustExist:true});
  const verifyTarget = new Database(measurementPath,{readonly:true,fileMustExist:true});
  try {
    const started = performance.now();
    for(const setId of measured.retainedSetIds) {
      const originalEvidence = readProductionDependencyEvidence(verifySource,setId)[Symbol.iterator]();
      try {
        for(const compactEvidence of readProductionDependencyEvidence(verifyTarget,setId)) {
          const originalRow = originalEvidence.next();
          assert(!originalRow.done,"Measured compact evidence has extra tuples");
          assert.deepEqual(compactEvidence,originalRow.value,"Measured compact evidence changed literal tuple bytes/order");
        }
        assert.equal(originalEvidence.next().done,true,"Measured compact evidence lost tuples");
      } finally {originalEvidence.return?.();}
    }
    for(const setId of verifyTarget.prepare("SELECT set_id FROM catalog_dependency_sets ORDER BY set_id").pluck().all() as string[])
      if(!measured.retainedSetIds.includes(setId)) assert(productionEvidenceRetired(verifyTarget,setId),"Measured retirement receipt is not admissible");
    verificationMs = performance.now()-started;
  } finally {verifyTarget.close();verifySource.close();}
  assert(Number.isFinite(migrationMs) && migrationMs >= 0 && Number.isFinite(verificationMs) && verificationMs >= 0,"Measured timings must be finite and nonnegative");
  // Post-upgrade bundle of the same logical content, for bundle-size comparison.
  const postUpgradeBackup = join(fixture.root,"compact-post-upgrade-backup");
  await createProductionCompositionBackup({...compactHandle,destinationDirectory:postUpgradeBackup});
  postUpgradeBackupBytes = await treeBytes(postUpgradeBackup);
  assert(postUpgradeBackupBytes >= compactedUserBytes,"Post-upgrade bundle must contain its user file");
  await advance(compactHandle,1);
  const compactBeforeRepack = join(fixture.root,"compact-before-repack-backup");
  await createProductionCompositionBackup({...compactHandle,destinationDirectory:compactBeforeRepack});
  const repackedPath = join(fixture.root,"compact-repacked");
  const repacked = await restoreProductionCompositionBackup({...compactHandle,backupDirectory:compactBeforeRepack,destinationDirectory:repackedPath,
    compactEvidenceUpgrade:{backupManifestSha256:await sha256File(join(compactBeforeRepack,"backup.json")),repack:true}});
  const repackDb = new Database(join(repackedPath,"user.sqlite"),{readonly:true,fileMustExist:true});
  try {
    assert.equal((repackDb.prepare("SELECT count(*) n FROM catalog_dependency_retirements").get() as {n:number}).n,5);
    assert.equal((repackDb.prepare("SELECT count(DISTINCT set_id) n FROM catalog_dependency_set_chunks").get() as {n:number}).n,2);
    assert.deepEqual(readProductionActivationSnapshot(repackDb),repacked.snapshot);
  } finally {repackDb.close();}
  const repackedCheckpoint = join(repackedPath,"restoration.json");
  const repackedHandle = await readProductionApplicationHandle(repackedCheckpoint,await sha256File(repackedCheckpoint));
  const compactBackup = join(fixture.root,"compact-portable-backup");
  const saved = await createProductionCompositionBackup({...repackedHandle,destinationDirectory:compactBackup});
  const pin = await sha256File(join(compactBackup,"backup.json"));
  await assert.rejects(restoreProductionCompositionBackup({...repackedHandle,backupDirectory:compactBackup,destinationDirectory:join(fixture.root,"compact-repeat"),
    compactEvidenceUpgrade:{backupManifestSha256:pin}}),/already installed/);
  await rename(target,join(fixture.root,"compact-original-absent"));
  await rename(repackedPath,join(fixture.root,"compact-repacked-original-absent"));
  const recovery = join(fixture.root,"compact-independent-recovery");
  const restored = await restoreProductionCompositionBackup({...repackedHandle,backupDirectory:compactBackup,destinationDirectory:recovery});
  assert.equal(restored.controlFormat,"composition-compact-evidence-v3");
  assert.deepEqual(restored.snapshot,saved.user.snapshot);
  assert.deepEqual(restored.controls,repackedHandle.controls);
  const restoredHandle = await readProductionApplicationHandle(join(recovery,"restoration.json"),await sha256File(join(recovery,"restoration.json")));
  const recoveredStores = await openProductionApplicationStores(restoredHandle);
  try { const lease = await recoveredStores.reader.acquire(); try {
    for(const row of saved.user.rows) assert.deepEqual(catalogTableDigest(lease.connection.sqlite,row.table),row);
  } finally {lease.release();} } finally {await recoveredStores.close();}
  assert.deepEqual(await fixture.takeSnapshot(),original);
  assert.deepEqual(await fixture.componentHashes(),components);
  assert.equal(await sha256File(join(backup,"backup.json")),backupPin);
  const publication = JSON.parse(await readFile(join(recovery,"restoration.json"),"utf8"));
  assert.equal(publication.selectable,false);
  passed=true;
  console.log(JSON.stringify({passed:true,privateInputUsed:false,normalSelectionChanged:false,destinationOnlyUpgrade:true,
    originalRowsAndControlPreserved:true,literalEvidenceVerified:true,wrongPinAndRepeatRefused:true,injectedRollback:true,
    independentProductionRecovery:true,originalUpgradedPathAbsent:true,sourceFixtureUnchanged:true,
    coldProofRetirement:true,postVacuumFailureUnpublished:true,destinationRepack:true,compactActivationSmoke:true,
    sourceUserBytes,vacuumedSourceUserBytes,compactedUserBytes,retainedSets,retiredSets,retainedMappings,retiredMappings,
    migrationMs:Math.round(migrationMs*1000)/1000,verificationMs:Math.round(verificationMs*1000)/1000,
    preUpgradeBackupBytes,postUpgradeBackupBytes}));
} finally {
  try {await fixture?.stores.close();}
  finally {if(artifactId) {await finishArtifact(projectRoot,artifactId,passed?"passed":"failed");await maintainArtifacts(projectRoot,()=>{});}}
}
