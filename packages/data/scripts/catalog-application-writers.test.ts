import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { prepareCollectionUserWrite, prepareDeckUserWrite, getActiveDeck, getCollectionReviewPage, type CatalogReadLease, type CatalogRegistryRows } from "@mtg-tool/data";
import { sha256File } from "../src/backup.js";
import { configureCollectionReaderFixture, configureDeckReaderFixture, createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { createSyntheticCatalogWriteStore } from "./catalog-application-writers.js";
import { commitSyntheticUserWrite, prepareSyntheticUserWrite, readSyntheticActivationState, validateSyntheticActivationSet } from "./catalog-activation-coordinator.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";
import { createSyntheticCoordinatedBackup, loadRestoredSyntheticActivationStore, restoreSyntheticCoordinatedBundle } from "./catalog-coordinated-backup.js";
import { splitBundleCatalogPath } from "./catalog-migration-split-bundle.js";
import { prepareDeckDeleteUserWrite, prepareDeckPresentationUserWrite, prepareManualHoldingUserWrite, prepareCollectionUndoUserWrite, prepareRulesProfileUserWrite, getActiveCommanderRulesProfile } from "@mtg-tool/data";
import { CatalogFixtureTasks } from "./catalog-fixture-tasks.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
let leases: CatalogReadLease[] = [];
let recoveryTasks: CatalogFixtureTasks;
const empty = (): CatalogRegistryRows => ({oracles:[],printings:[],finishes:[],images:[]});
const printing = "20000000-0000-4000-8000-000000000080";
const oracle = "10000000-0000-4000-8000-000000000080";
const name = "New Reference Dawn // New Reference Dusk";
const deckId = "60000000-0000-4000-8000-000000000001";
const csv="quantity,name,scryfall_id,finish\n3,"+name+","+printing+",nonfoil\n";
function state(fixtureInput = fixture) {
  const fixture = fixtureInput;
  return {reference:readReferenceToken(fixture.db),activation:readSyntheticActivationState(fixture.db),
    rows:["catalog_oracle_identities","catalog_printing_identities","catalog_finish_identities","catalog_image_identities","inventory_lots",
      "collection_snapshots","collection_snapshot_lots","collection_source_heads","import_batches","import_rows","decks","deck_versions","deck_entries","deck_presentations","deck_heads","catalog_sources","commander_rules_profiles","commander_rules_profile_heads","catalog_dependency_sets","catalog_activation_jobs"]
      .map(table=>fixture.db.prepare("SELECT * FROM "+table).all())};
}
async function lease() {const value=await createSyntheticCatalogReadStore(fixture.handle).acquire();leases.push(value);return value;}
function expected() {return {reference:readReferenceToken(fixture.db),activation:readSyntheticActivationState(fixture.db)};}
async function candidate() {
  return fixture.candidate("new-reference",records=>{
    const added=structuredClone(records.find(record=>record.id==="20000000-0000-4000-8000-000000000002")!);
    added.id=printing;added.oracle_id=oracle;added.name=name;added.collector_number="080";delete added.printed_name;delete added.all_parts;
    const faces=added.card_faces as Record<string,unknown>[];
    faces[0]!.name="New Reference Dawn";faces[1]!.name="New Reference Dusk";
    for(const face of faces) face.image_uris={small:"https://cards.scryfall.io/small/new-reference.jpg",normal:"https://cards.scryfall.io/normal/new-reference.jpg"};
    return [...records,added];
  });
}
beforeEach(async()=>{
  leases = [];
  recoveryTasks = new CatalogFixtureTasks();
  root=await mkdtemp(join(tmpdir(),"mtg-data-writes-test-"));
  fixture=await createApplicationReaderFixture(join(root,"case"),false,connection=>{configureCollectionReaderFixture(connection);configureDeckReaderFixture(connection);});
});
afterEach(async()=>{
  // Vitest timeouts do not stop asynchronous backup/restore work. Refuse
  // deletion until the tracked operation finishes and its continuation stops.
  await recoveryTasks.stopAndDrain();
  for(const value of leases.splice(0)) value.release();
  if(fixture?.db.open) fixture.db.close();
  const child=relative(resolve(tmpdir()),resolve(root));
  assert(!child.startsWith(".."+sep)&&!child.includes(sep)&&child.startsWith("mtg-data-writes-test-"));
  await rm(root,{recursive:true,force:true});
}, 35000);

it("publishes new exact identities, finishes, artwork mappings and history atomically and retains them after activation",async()=>{
  const first=await candidate(); await fixture.activate(first);
  const hashes=[await sha256File(first.path),await sha256File(join(fixture.origin,splitBundleCatalogPath))];
  const old=await lease();const writer=createSyntheticCatalogWriteStore(fixture.handle);
  const report=await writer.apply(old,prepareCollectionUserWrite(old.connection,csv,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"reader-collection"}));
  expect(report.state).toBe("applied");
  // A held reader retains its prior WAL snapshot while new readers see the committed import.
  expect(getCollectionReviewPage(old.connection,"primary-collection").activeSnapshotId).toBe("reader-collection");
  const next=await lease();
  expect(getCollectionReviewPage(next.connection,"primary-collection").activeSnapshotId).toBe(report.snapshotId);
  expect(fixture.db.prepare("SELECT * FROM catalog_printing_identities WHERE printing_id=?").get(printing)).toMatchObject({oracle_id:oracle,oracle_id_state:"known"});
  expect(fixture.db.prepare("SELECT * FROM catalog_finish_identities WHERE printing_id=?").all(printing)).toEqual([{printing_id:printing,finish:"nonfoil"}]);
  const previous=getActiveDeck(next.connection,deckId as never)!;
  const document={...previous,version:{...previous.version,versionId:"70000000-0000-4000-8000-000000000080" as never,previousVersionId:previous.version.versionId,revision:2,
    entries:[{...previous.version.entries[0]!,name,identity:{state:"known" as const,oracleId:oracle as never},printing:{state:"printing" as const,printingId:printing as never,finish:{state:"exact" as const,value:"nonfoil" as const}}}]}};
  await writer.apply(next,prepareDeckUserWrite(next.connection,document,previous.version.versionId));
  // Append clears artwork if it no longer occurs; the subsequent new deck chooses an exact new face.
  const artLease=await lease();
  const newDocument={...document,deckId:"60000000-0000-4000-8000-000000000080" as never,version:{...document.version,versionId:"70000000-0000-4000-8000-000000000081" as never,revision:1,previousVersionId:null}};
  await writer.apply(artLease,prepareDeckUserWrite(artLease.connection,newDocument));
  const set=await validateSyntheticActivationSet(fixture.db,readSyntheticActivationState(fixture.db).activeSetId!);
  expect(set.dependencies.mappings).toContainEqual(expect.objectContaining({family:"image",key:[printing,0],generationId:"new-reference",reason:"original-art"}));
  const later=await fixture.candidate("later-reference",records=>records.filter(record=>record.id!==printing));
  await fixture.activate(later,[first]);
  const final=await lease();
  expect(getActiveDeck(final.connection,newDocument.deckId)?.version).toEqual(newDocument.version);
  const selected=await validateSyntheticActivationSet(fixture.db,final.dependencySetId);
  expect(selected.dependencies.mappings).toContainEqual(expect.objectContaining({family:"image",key:[printing,0],generationId:"new-reference"}));
  expect([await sha256File(first.path),await sha256File(join(fixture.origin,splitBundleCatalogPath))]).toEqual(hashes);
  expect(fixture.db.pragma("foreign_key_check")).toEqual([]);
});

it("rolls back registry, user rows, epochs and mapping controls when work fails or adds an unprepared reference",async()=>{
  const first=await candidate();await fixture.activate(first);
  const current=await lease();const plan=prepareCollectionUserWrite(current.connection,csv,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"reader-collection"});
  const before=state();
  await expect(createSyntheticCatalogWriteStore(fixture.handle).apply(current,{...plan,apply(user){
    expect(user.sqlite.inTransaction).toBe(true);
    expect((user.sqlite.pragma("database_list") as {name:string}[]).filter(row=>row.name!=="temp").map(row=>row.name)).toEqual(["main"]);
    plan.apply(user);throw new Error("Injected user write failure");
  }})).rejects.toThrow("Injected user write failure");
  expect(state()).toEqual(before);
  const pending=await prepareSyntheticUserWrite(fixture.db,expected(),empty(),join(fixture.directory,"unprepared"));
  await expect(commitSyntheticUserWrite(fixture.db,pending,()=>fixture.db.prepare("INSERT INTO catalog_oracle_identities VALUES (?)").run(oracle))).rejects.toThrow("unprepared reference");
  expect(state()).toEqual(before);
  await expect(commitSyntheticUserWrite(fixture.db,pending,()=>{fixture.db.exec("UPDATE inventory_lots SET quantity=quantity+1");return Promise.resolve(1);})).rejects.toThrow("synchronous");
  expect(state()).toEqual(before);
});

it("pins newly selected artwork to a retained printing component",async()=>{
  const first=await candidate();await fixture.activate(first);
  const current=await lease();const writer=createSyntheticCatalogWriteStore(fixture.handle);
  await writer.apply(current,prepareCollectionUserWrite(current.connection,csv,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"reader-collection"}));
  // Collection import retains the exact printing without registering its art.
  const later=await fixture.candidate("without-new-printing",records=>records.filter(record=>record.id!==printing));
  await fixture.activate(later,[first]);
  const retained=await lease();const previous=getActiveDeck(retained.connection,deckId as never)!;
  const document={...previous,deckId:"60000000-0000-4000-8000-000000000082" as never,version:{...previous.version,
    versionId:"70000000-0000-4000-8000-000000000082" as never,revision:1,previousVersionId:null,
    entries:[{...previous.version.entries[0]!,name,identity:{state:"known" as const,oracleId:oracle as never},
      printing:{state:"printing" as const,printingId:printing as never,finish:{state:"exact" as const,value:"nonfoil" as const}}}]}};
  await writer.apply(retained,prepareDeckUserWrite(retained.connection,document));
  const fresh=await lease();const selected=await validateSyntheticActivationSet(fixture.db,fresh.dependencySetId);
  expect(selected.dependencies.mappings).toContainEqual(expect.objectContaining({family:"image",key:[printing,0],generationId:"new-reference"}));
  expect(getActiveDeck(fresh.connection,document.deckId)?.version).toEqual(document.version);
  expect(fresh.connection.sqlite.prepare("SELECT printing_id,face_index FROM original_art_images WHERE printing_id=?").all(printing))
    .toEqual([{printing_id:printing,face_index:0}]);
});

it("compares state again after preparation and rejects concurrent user and activation changes",async()=>{
  const userPending=await prepareSyntheticUserWrite(fixture.db,expected(),empty(),join(fixture.directory,"user-race"));
  fixture.db.exec("UPDATE inventory_lots SET quantity=quantity+1");const before=state();
  await expect(commitSyntheticUserWrite(fixture.db,userPending,()=>{throw new Error("must not run");})).rejects.toThrow("Stale");expect(state()).toEqual(before);
  const activationPending=await prepareSyntheticUserWrite(fixture.db,expected(),empty(),join(fixture.directory,"activation-race"));
  await fixture.activate(await fixture.candidate("race-next"));const activated=state();
  await expect(commitSyntheticUserWrite(fixture.db,activationPending,()=>{throw new Error("must not run");})).rejects.toThrow("Stale");expect(state()).toEqual(activated);
});

it("rejects altered preparation evidence before entering the transaction",async()=>{
  const pending=await prepareSyntheticUserWrite(fixture.db,expected(),empty(),join(fixture.directory,"altered"));const before=state();
  const original=await readFile(pending.artifactPath,"utf8");await writeFile(pending.artifactPath,original.replace("planned-synthetic-user-write-v1","altered"));
  await expect(commitSyntheticUserWrite(fixture.db,pending,()=>{throw new Error("must not run");})).rejects.toThrow("altered");expect(state()).toEqual(before);
});

it("admits one of two concurrent writes from the same reviewed lease",async()=>{
  const current=await lease();const writer=createSyntheticCatalogWriteStore(fixture.handle);
  const input="quantity,name,scryfall_id,finish\n2,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,nonfoil\n";
  const plan=prepareCollectionUserWrite(current.connection,input,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"reader-collection"});
  const results=await Promise.allSettled([writer.apply(current,plan),writer.apply(current,plan)]);
  expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  expect(results.find(result=>result.status==="rejected")).toMatchObject({reason:{status:409}});
  expect(fixture.db.prepare("SELECT COUNT(*) AS count FROM collection_snapshots WHERE source_namespace='primary-collection'").get()).toEqual({count:2});
  const fresh=await lease();expect(getCollectionReviewPage(fresh.connection,"primary-collection").activeSnapshotId).not.toBe("reader-collection");
});

it("rechecks the expected user head under the transaction even when the caller has a current catalog lease",async()=>{
  const current=await lease();const before=state();
  const input="quantity,name,scryfall_id,finish\n2,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,nonfoil\n";
  const writer=createSyntheticCatalogWriteStore(fixture.handle);
  await expect(writer.apply(current,prepareCollectionUserWrite(current.connection,input,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"wrong"}))).rejects.toMatchObject({code:"stale-source-head"});
  expect(state()).toEqual(before);
  const previous=getActiveDeck(current.connection,deckId as never)!;
  const document={...previous,version:{...previous.version,revision:2,previousVersionId:previous.version.versionId,versionId:"70000000-0000-4000-8000-000000000090" as never}};
  await expect(writer.apply(current,prepareDeckUserWrite(current.connection,document,"70000000-0000-4000-8000-000000000099" as never))).rejects.toThrow("changed");
  expect(state()).toEqual(before);
});

it("backs up and restores a post-import dependency selection and writes again through the relocated store",async()=>{
  const first=await candidate();await fixture.activate(first);
  const current=await lease();
  const report=await createSyntheticCatalogWriteStore(fixture.handle).apply(current,prepareCollectionUserWrite(current.connection,csv,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:"reader-collection"}));
  const backup=join(fixture.directory,"backup");const destination=join(fixture.directory,"restored");
  await createSyntheticCoordinatedBackup(fixture.handle,backup);await restoreSyntheticCoordinatedBundle(backup,destination);
  const restored=await loadRestoredSyntheticActivationStore(destination);
  const read=await createSyntheticCatalogReadStore(restored).acquire();leases.push(read);
  expect(getCollectionReviewPage(read.connection,"primary-collection").activeSnapshotId).toBe(report.snapshotId);
  const changed=csv.replace("3,","4,");
  expect(read.connection.sqlite.pragma("main.journal_mode", {simple:true})).toBe("wal");
  const second=await createSyntheticCatalogWriteStore(restored).apply(read,prepareCollectionUserWrite(read.connection,changed,{sourceNamespace:"primary-collection",expectedActiveSnapshotId:report.snapshotId}));
  expect(second.state).toBe("applied");
  const after=await createSyntheticCatalogReadStore(restored).acquire();leases.push(after);
  expect(getCollectionReviewPage(after.connection,"primary-collection").activeSnapshotId).toBe(second.snapshotId);
});


it("preserves manual lot history and metadata across update, remove and undo with mandatory stale-head checks",async()=>{
  const writer=createSyntheticCatalogWriteStore(fixture.handle);
  const holding={printingId:"20000000-0000-4000-8000-000000000002",finish:"nonfoil" as const,quantity:4,language:"ja",condition:"near-mint",purchasePriceAmount:"1.2500",purchasePriceCurrency:"EUR",acquiredAt:"2026-01-02T00:00:00.000Z"};
  const first=await lease();
  expect(()=>prepareManualHoldingUserWrite(first.connection,{sourceNamespace:"manual-test",change:{type:"add",holding}})).toThrow("Expected active");
  for(const invalid of [{...holding,quantity:0},{...holding,printingId:"20000000-0000-4000-8000-000000000099"},{...holding,finish:"etched" as const},{...holding,purchasePriceCurrency:undefined}]) {
    expect(()=>prepareManualHoldingUserWrite(first.connection,{sourceNamespace:"manual-test",expectedActiveSnapshotId:null,change:{type:"add",holding:invalid}})).toThrow();
  }
  const added=await writer.apply(first,prepareManualHoldingUserWrite(first.connection,{sourceNamespace:"manual-test",expectedActiveSnapshotId:null,change:{type:"add",holding}}));
  expect(added.lots.find(lot=>lot.lotId===added.addedLotId)).toMatchObject({quantity:4,purchasePriceAmount:"1.2500",purchasePriceCurrency:"EUR",language:"ja"});
  const next=await lease();const before=state();
  await expect(writer.apply(next,prepareManualHoldingUserWrite(next.connection,{sourceNamespace:"manual-test",expectedActiveSnapshotId:"stale",change:{type:"remove",lotId:added.addedLotId!}}))).rejects.toThrow();expect(state()).toEqual(before);
  const updated=await writer.apply(next,prepareManualHoldingUserWrite(next.connection,{sourceNamespace:"manual-test",expectedActiveSnapshotId:added.snapshotId,change:{type:"update",lotId:added.addedLotId!,holding:{...holding,quantity:7}}}));
  const removal=await lease();
  const removed=await writer.apply(removal,prepareManualHoldingUserWrite(removal.connection,{sourceNamespace:"manual-test",expectedActiveSnapshotId:updated.snapshotId,change:{type:"remove",lotId:updated.addedLotId!}}));
  expect(fixture.db.prepare("SELECT quantity FROM inventory_lots WHERE id=?").get(added.addedLotId!)).toEqual({quantity:4});
  const undo=await lease();
  const restored=await writer.apply(undo,prepareCollectionUndoUserWrite(undo.connection,"manual-test",{expectedActiveSnapshotId:removed.snapshotId}));
  expect(restored.toSnapshotId).toBe(updated.snapshotId);expect(restored.lots.find(lot=>lot.lotId===updated.addedLotId)?.quantity).toBe(7);
  expect(fixture.db.pragma("foreign_key_check")).toEqual([]);
});

it("pins the requested artwork face, clears it without pruning references, and deletes only the reviewed deck",async()=>{
  const writer=createSyntheticCatalogWriteStore(fixture.handle);const current=await lease();const document=getActiveDeck(current.connection,deckId as never)!;
  const input={deckId:document.deckId,expectedActiveVersionId:document.version.versionId,title:"Renamed",artwork:{printingId:"20000000-0000-4000-8000-000000000002" as never,faceIndex:1},versionId:"70000000-0000-4000-8000-000000000091" as never,versionCreatedAt:"2026-10-01T00:00:00.000Z"};
  expect(()=>prepareDeckPresentationUserWrite(current.connection,{...input,artwork:{...input.artwork,faceIndex:99}})).toThrow("Artwork face");
  const saved=await writer.apply(current,prepareDeckPresentationUserWrite(current.connection,input));
  expect(saved.document.version.revision).toBe(2);expect(saved.artwork).toEqual(input.artwork);
  const set=await validateSyntheticActivationSet(fixture.db,readSyntheticActivationState(fixture.db).activeSetId!);
  expect(set.dependencies.mappings).toContainEqual(expect.objectContaining({family:"image",key:[input.artwork.printingId,1],reason:"original-art"}));
  const clear=await lease();const cleared=await writer.apply(clear,prepareDeckPresentationUserWrite(clear.connection,{...input,expectedActiveVersionId:saved.document.version.versionId,title:"Renamed",artwork:null}));
  expect(cleared.artwork).toBeNull();expect(cleared.document.version.versionId).toBe(saved.document.version.versionId);
  expect(fixture.db.prepare("SELECT 1 FROM catalog_image_identities WHERE printing_id=? AND face_index=1").get(input.artwork.printingId)).toBeTruthy();
  const deletion=await lease();const before=state();
  await expect(writer.apply(deletion,prepareDeckDeleteUserWrite(deletion.connection,document.deckId,document.version.versionId))).rejects.toThrow("changed after");expect(state()).toEqual(before);
  expect(await writer.apply(deletion,prepareDeckDeleteUserWrite(deletion.connection,document.deckId,saved.document.version.versionId))).toBe(true);
  expect(fixture.db.prepare("SELECT 1 FROM deck_versions WHERE deck_id=?").get(deckId)).toBeUndefined();
  expect(fixture.db.prepare("SELECT 1 FROM decks WHERE id='deck'").get()).toBeTruthy();expect(fixture.db.pragma("foreign_key_check")).toEqual([]);
});

it("rolls back presentation rename and registry on invalid deck membership or injected failure",async()=>{
  const current=await lease();const document=getActiveDeck(current.connection,deckId as never)!;const writer=createSyntheticCatalogWriteStore(fixture.handle);
  const input={deckId:document.deckId,expectedActiveVersionId:document.version.versionId,title:"Must roll back",artwork:{printingId:"20000000-0000-4000-8000-000000000001" as never,faceIndex:0},versionId:"70000000-0000-4000-8000-000000000091" as never,versionCreatedAt:"2026-10-01T00:00:00.000Z"};
  const before=state();await expect(writer.apply(current,prepareDeckPresentationUserWrite(current.connection,input))).rejects.toThrow("not present");expect(state()).toEqual(before);
  const plan=prepareDeckPresentationUserWrite(current.connection,{...input,artwork:null});
  await expect(writer.apply(current,{...plan,apply(user){plan.apply(user);throw new Error("Injected presentation failure");}})).rejects.toThrow("Injected presentation");expect(state()).toEqual(before);
});

it("installs an explicit profile against a new active source and retains the original pin after activation and restore",()=>{
  const ownedFixture = fixture, ownedLeases = leases;
  return recoveryTasks.run(async () => {
  const fixture = ownedFixture;
  const lease = async () => { const value = await createSyntheticCatalogReadStore(fixture.handle).acquire(); ownedLeases.push(value); return value; };
  const candidate=await fixture.candidate("profile-source");await fixture.activate(candidate);
  const current=await lease();const writer=createSyntheticCatalogWriteStore(fixture.handle);
  const template=JSON.parse(await readFile(new URL("../../../data/rules-profiles/commander-2026-09-25-v1.json",import.meta.url),"utf8"));
  const artifact={...template,profileId:"explicit-profile",bannedEnglishNames:["Fixture Dawn // Fixture Dusk"],conditionalRestrictions:[]};
  const input={artifact,catalogSourceSnapshotId:current.sourceSnapshotId,installedAt:"2026-10-01T00:00:00.000Z"};
  expect(()=>prepareRulesProfileUserWrite(current.connection,{...input,artifact:{...artifact,bannedEnglishNames:["Missing identity"]}})).toThrow("missing");
  const installed=await writer.apply(current,prepareRulesProfileUserWrite(current.connection,input));
  const fresh=await lease();expect(getActiveCommanderRulesProfile(fresh.connection)).toEqual(installed);
  const before=state(fixture);await expect(writer.apply(fresh,prepareRulesProfileUserWrite(fresh.connection,{...input,artifact:{...artifact,sources:artifact.sources.map((source: Record<string,unknown>)=>({...source,contentSha256:"a".repeat(64)}))}}))).rejects.toThrow("immutable");expect(state(fixture)).toEqual(before);
  const selected=await validateSyntheticActivationSet(fixture.db,fresh.dependencySetId);
  expect(selected.dependencies.mappings).toContainEqual(expect.objectContaining({family:"source",key:[current.sourceSnapshotId],generationId:"profile-source",reason:"original-source"}));
  await fixture.activate(await fixture.candidate("later-profile"),[candidate]);
  const later=await lease();expect(getActiveCommanderRulesProfile(later.connection)).toEqual(installed);
  const backup=join(fixture.directory,"profile-backup");const destination=join(fixture.directory,"profile-restored");
  await createSyntheticCoordinatedBackup(fixture.handle,backup);await restoreSyntheticCoordinatedBundle(backup,destination);
  const restored=await loadRestoredSyntheticActivationStore(destination);const read=await createSyntheticCatalogReadStore(restored).acquire();ownedLeases.push(read);
  expect(getActiveCommanderRulesProfile(read.connection)).toEqual(installed);
  const final=await validateSyntheticActivationSet(fixture.db,later.dependencySetId);expect(final.dependencies.profilePins).toContainEqual({profileId:"explicit-profile",sourceSnapshotId:current.sourceSnapshotId,generationId:"profile-source"});
  });
}, 15000);
