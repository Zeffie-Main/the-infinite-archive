import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { activateSyntheticCatalog, createSyntheticActivationStore, openSyntheticActivationStore,
  prepareSyntheticActivation, readSyntheticActivationState, resolveSyntheticActivationSmoke,type SyntheticActivationStore,
  startSyntheticActivationJob } from "./catalog-activation-coordinator.js";
import { buildSyntheticCandidate } from "./catalog-candidate-builder.js";
import { acquireSyntheticCatalogLease, type BackupStage, type CoordinatedManifest, coordinatedManifestName, createSyntheticCoordinatedBackup,
  loadRestoredSyntheticActivationStore, openRestoredSyntheticActivationStore, probeSyntheticRetirement,restoredStoreMarkerName,
  restoreSyntheticCoordinatedBundle, validateSyntheticCoordinatedBundle,
  withSyntheticRetirementGuard } from "./catalog-coordinated-backup.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import type { SyntheticGeneration } from "./catalog-dependency-mapping.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle, restoreSyntheticSplitBundle, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";

let root: string;
let origin: string;
let template: SyntheticGeneration;
let sequence = 0;
const connections: Database.Database[] = [];
const runFile = promisify(execFile);
const worker = new URL("./catalog-coordinated-backup-worker.ts", import.meta.url);
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-slice5-backup-test-"));
  const source = await createMigrationFixture(root);
  await convertSyntheticSchema15Fixture({ path: source, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  origin = join(root, "origin");
  await createSyntheticSplitBundle(join(root, "split"), origin);
  template = await createDependencyGenerationFixture(root, "template");
});
afterEach(() => { for (const db of connections.splice(0)) if (db.open) db.close(); });
afterAll(async () => {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-backup-test-"));
  await rm(root, { recursive: true, force: true });
});
function connect(handle: SyntheticActivationStore) {
  const db = openSyntheticActivationStore(handle);
  connections.push(db);
  return db;
}
async function setup() {
  const directory = join(root, `case-${sequence++}`);
  await mkdir(directory);
  const handle = await createSyntheticActivationStore(origin, join(directory, "store"));
  return { directory, handle, db: connect(handle), bundle: join(directory, "backup") };
}
async function generation(directory: string, id: string) {
  const candidate = { ...template, generationId: id, path: join(directory, `${id}.sqlite`) };
  await copyFile(template.path, candidate.path, constants.COPYFILE_EXCL);
  return candidate;
}
async function activate(fixture: Awaited<ReturnType<typeof setup>>, candidate: SyntheticGeneration,
  retained: SyntheticGeneration[] = [], pendingOnly = false) {
  const prepared = await prepareSyntheticActivation(fixture.db, startSyntheticActivationJob(fixture.db),
    { bundleDirectory: origin, candidate, retained, historicalFallbackOrder: [...retained.map(item => item.generationId), "legacy-baseline"] },
    join(fixture.directory, `prepared-${candidate.generationId}`));
  const pending = await activateSyntheticCatalog(fixture.db, prepared.ready);
  if (!pendingOnly) expect((await resolveSyntheticActivationSmoke(fixture.db, pending.expected)).outcome).toBe("healthy");
  return pending;
}
async function mutateManifest(directory: string, mutation: (manifest: CoordinatedManifest) => void, preserveIdentity = false) {
  const path = join(directory, coordinatedManifestName);
  const manifest = JSON.parse(await readFile(path, "utf8")) as CoordinatedManifest;
  mutation(manifest);
  if (!preserveIdentity) {
    const { bundleId: _bundleId, ...identity } = manifest;
    manifest.bundleId = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }
  await writeFile(path, JSON.stringify(manifest));
}

it("backs up live WAL writes and all generations, exact history, original art, profiles and prices; restores after source relocation", async () => {
  const fixture = await setup();
  const candidate = await generation(fixture.directory, "candidate");
  const older = await generation(fixture.directory, "older");
  await activate(fixture, candidate);
  await activate(fixture, older, [candidate]);
  fixture.db.exec("UPDATE inventory_lots SET quantity=9; UPDATE deck_heads SET active_version_id='v1'");
  const copiedReference = readReferenceToken(fixture.db);
  const state = readSyntheticActivationState(fixture.db);
  let leased = false;
  const manifest = await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle, stage => {
    if (stage === "before-publication") leased = probeSyntheticRetirement(fixture.handle) === "leased";
  });
  expect(leased).toBe(true);
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  expect(manifest.copied.reference).toEqual(copiedReference);
  expect(manifest.copied.activation).toEqual(state);
  expect(manifest.closure.retainedGenerationIds).toEqual(["candidate", "legacy-baseline", "older"]);
  expect(manifest.closure.priceRetention.map(item => item.generationId)).toEqual(["candidate", "legacy-baseline", "older"]);
  expect(manifest.closure.profilePins.length).toBeGreaterThan(0);
  expect(manifest.closure.unresolvedReferences.some(row => row.table === "deck_entries" && row.key.includes(null))).toBe(true);
  expect(manifest.closure.mappings.some(item => item.reason === "original-art" && item.generationId === "legacy-baseline")).toBe(true);
  expect(manifest.copied.snapshot.inventory.copiedUserHeads.decks).toEqual([{ deckId: "deck", versionId: "v1" }]);
  const destination = join(fixture.directory, "restored");
  const handle = await restoreSyntheticCoordinatedBundle(fixture.bundle, destination);
  expect(await sha256File(handle.epochStore.path)).toBe(manifest.components.find(item => item.path === "user.sqlite")!.sha256);
  fixture.db.close();
  await rename(join(fixture.directory, "store"), join(fixture.directory, "source-away"));
  await rename(candidate.path, `${candidate.path}.away`);
  await rename(older.path, `${older.path}.away`);
  const db = await openRestoredSyntheticActivationStore(destination);
  connections.push(db);
  expect(readSyntheticActivationState(db)).toEqual(state);
  expect(db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 9 }, { quantity: 9 }]);
  expect(db.prepare("SELECT body_json FROM catalog_dependency_sets ORDER BY set_id").all()).toHaveLength(3);
  db.exec("UPDATE inventory_lots SET quantity=10");
  db.close();
  const reopened = await openRestoredSyntheticActivationStore(destination);
  connections.push(reopened);
  expect(reopened.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 10 }, { quantity: 10 }]);
  const newHandle = await loadRestoredSyntheticActivationStore(destination);
  const next = await createSyntheticCoordinatedBackup(newHandle, join(fixture.directory, "backup-after-restore"));
  expect(BigInt(next.copied.reference.referenceEpoch)).toBeGreaterThan(BigInt(copiedReference.referenceEpoch));
  expect(await validateSyntheticCoordinatedBundle(fixture.bundle)).toEqual(manifest);
}, 15000); // Multiple guarded copies and independent restores also run under full-suite contention.
it("derives closure and counters from the completed online copy while a separate WAL writer commits during backup", async () => {
  const fixture = await setup();
  const writer = connect(fixture.handle);
  let wrote = false;
  const manifest = await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle, stage => {
    if (stage === "during-user-copy" && !wrote) { wrote = true; writer.exec("UPDATE inventory_lots SET quantity=12"); }
    if (stage === "after-user-copy") writer.exec("UPDATE inventory_lots SET quantity=13");
  });
  expect(wrote).toBe(true);
  expect(BigInt(manifest.copied.reference.referenceEpoch)).toBeLessThan(BigInt(readReferenceToken(writer).referenceEpoch));
  expect(manifest.copied.reference.referenceEpoch).toBe("2");
  const destination = join(fixture.directory, "restored");
  await restoreSyntheticCoordinatedBundle(fixture.bundle, destination);
  const db = await openRestoredSyntheticActivationStore(destination);
  connections.push(db);
  expect(db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 12 }, { quantity: 12 }]);
});
it("captures pending activation and reopens with writers gated until destination smoke succeeds", async () => {
  const fixture = await setup();
  const candidate = await generation(fixture.directory, "pending");
  const pending = await activate(fixture, candidate, [], true);
  const manifest = await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  expect(manifest.copied.activation).toEqual(pending.expected.activation);
  const destination = join(fixture.directory, "restored");
  await restoreSyntheticCoordinatedBundle(fixture.bundle, destination);
  const db = await openRestoredSyntheticActivationStore(destination);
  connections.push(db);
  expect(() => db.exec("UPDATE inventory_lots SET quantity=4")).toThrow("gated");
  expect((await resolveSyntheticActivationSmoke(db, pending.expected)).outcome).toBe("healthy");
  db.exec("UPDATE inventory_lots SET quantity=4");
  db.close();
  const reopened = await openRestoredSyntheticActivationStore(destination);
  connections.push(reopened);
  expect(readReferenceToken(reopened).gateState).toBe("healthy");
  expect(readSyntheticActivationState(fixture.db)).toEqual(pending.expected.activation);
});
it("activation after online copy cannot replace the copied heads or its closure", async () => {
  const fixture = await setup();
  const candidate = await generation(fixture.directory, "racing");
  const ready = await prepareSyntheticActivation(fixture.db, startSyntheticActivationJob(fixture.db),
    { bundleDirectory: origin, candidate, retained: [], historicalFallbackOrder: ["legacy-baseline"] }, join(fixture.directory, "ready"));
  const before = readSyntheticActivationState(fixture.db);
  let pending;
  const manifest = await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle, stage => {
    if (stage === "after-user-copy") return activateSyntheticCatalog(fixture.db, ready.ready).then(result => { pending = result; });
  });
  expect(pending).toBeDefined();
  expect(readSyntheticActivationState(fixture.db).state).toBe("pending-smoke");
  expect(manifest.copied.activation).toEqual(before);
  expect(manifest.closure.retainedGenerationIds).toEqual(["legacy-baseline", "racing"]);
});
it.each(["after-user-copy", "after-components", "before-publication"] as BackupStage[])("injected ENOSPC at %s leaves unpublished output and releases the lease", async point => {
  const fixture = await setup();
  await expect(createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle, stage => {
    if (stage === point) throw Object.assign(new Error("injected disk full"), { code: "ENOSPC" });
  })).rejects.toThrow("injected disk full");
  await expect(validateSyntheticCoordinatedBundle(fixture.bundle)).rejects.toThrow();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
  fixture.db.exec("UPDATE inventory_lots SET quantity=6");
  await expect(createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle)).rejects.toThrow();
});
it("real native lease locks reject retirement and concurrent exclusive lock rejects acquisition", async () => {
  const fixture = await setup();
  const first = acquireSyntheticCatalogLease(fixture.handle);
  const second = acquireSyntheticCatalogLease(fixture.handle);
  try { expect(probeSyntheticRetirement(fixture.handle)).toBe("leased"); }
  finally { first.release(); second.release(); }
  const locker = new Database(join(fixture.directory, "store", "catalog-leases.sqlite"));
  try {
    locker.exec("BEGIN EXCLUSIVE");
    expect(() => acquireSyntheticCatalogLease(fixture.handle)).toThrow("locked");
    await expect(createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle)).rejects.toThrow("locked");
  } finally { locker.exec("ROLLBACK"); locker.close(); }
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it("native child termination releases a lease without TTL guessing", async () => {
  const fixture = await setup();
  const child = spawn(process.execPath, ["--import", "tsx", worker.pathname.replace(/^\/(\w:)/u, "$1"), "lease", JSON.stringify(fixture.handle)],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((done, reject) => {
      child.stdout.on("data", bytes => { if (String(bytes).includes("LEASE_READY")) done(); });
      child.on("error", reject);
      child.on("exit", code => reject(new Error(`lease witness exited early ${code}`)));
    });
    expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
  } finally {
    const exited = new Promise<void>(done => child.once("exit", () => done()));
    child.kill();
    await exited;
  }
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it("holds the retirement barrier throughout synchronous work and refuses asynchronous work", async () => {
  const fixture = await setup();
  expect(withSyntheticRetirementGuard(fixture.handle, () => {
    expect(() => acquireSyntheticCatalogLease(fixture.handle)).toThrow("locked");
    return "held";
  })).toBe("held");
  expect(() => withSyntheticRetirementGuard(fixture.handle, () => Promise.resolve())).toThrow("synchronous");
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it("native SQLITE_FULL rolls back the writer and preserves coherent backup state", async () => {
  const fixture = await setup();
  const before = readReferenceToken(fixture.db);
  const pages = fixture.db.pragma("page_count", { simple: true }) as number;
  fixture.db.pragma(`max_page_count=${pages}`);
  try {
    expect(() => fixture.db.transaction(() => fixture.db.prepare("INSERT INTO decks VALUES ('full',?,0)")
      .run("synthetic".repeat(200000)))()).toThrow("full");
    expect(readReferenceToken(fixture.db)).toEqual(before);
    expect(fixture.db.prepare("SELECT * FROM decks WHERE id='full'").get()).toBeUndefined();
  } finally { fixture.db.pragma("max_page_count=1073741823"); }
  expect((await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle)).copied.reference).toEqual(before);
});
it("includes a guarded readonly 5E candidate without touching the sealed source", async () => {
  const fixture = await setup();
  const archive = join(root, "template.gz");
  const bytes = await readFile(archive);
  const built = await buildSyntheticCandidate({ kind: "authored-offline-synthetic-archive", directory: join(fixture.directory, "sealed"),
    generationId: "sealed", compressedFilePath: archive, compressedSha256: await sha256File(archive),
    retrievedAt: "2026-09-30T00:00:00.000Z", batchSize: 2,
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Offline backup fixture",
      updated_at: "2026-09-30T00:00:00.000Z", compressed_size: bytes.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-backup.gz" } });
  try {
    await activate(fixture, built.generation);
    const manifest = await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
    expect(manifest.closure.retainedGenerationIds).toContain("sealed");
    expect(await sha256File(built.generation.path)).toBe(built.generation.sha256);
    const restored = await restoreSyntheticCoordinatedBundle(fixture.bundle, join(fixture.directory, "sealed-restored"));
    const db = connect(restored);
    expect(readSyntheticActivationState(db).activeGenerationId).toBe("sealed");
  } finally { await chmod(built.generation.path, 0o600); }
});
it("preserves absent heads and a blocked first activation without inventing writer readiness", async () => {
  const fixture = await setup();
  const privateSource = join(fixture.directory, "empty-head-source");
  await mkdir(privateSource);
  const path = await createMigrationFixture(privateSource);
  const source = new Database(path);
  try { source.exec("UPDATE source_snapshots SET status='superseded'"); } finally { source.close(); }
  await convertSyntheticSchema15Fixture({ path, kind: "newly-generated-synthetic-schema-15-fixture" }, join(privateSource, "split"));
  const privateOrigin = join(privateSource, "origin");
  await createSyntheticSplitBundle(join(privateSource, "split"), privateOrigin);
  const handle = await createSyntheticActivationStore(privateOrigin, join(privateSource, "store"));
  const db = connect(handle);
  const absent = await createSyntheticCoordinatedBackup(handle, join(privateSource, "absent-backup"));
  expect(absent.copied.activation.activeSetId).toBeNull();
  expect(absent.closure.candidateGenerationId).toBe("legacy-baseline");
  const candidate = await generation(privateSource, "blocked");
  const bytes = await readFile(candidate.path);
  const ready = await prepareSyntheticActivation(db, startSyntheticActivationJob(db),
    { bundleDirectory: privateOrigin, candidate, retained: [], historicalFallbackOrder: ["legacy-baseline"] }, join(privateSource, "prepared"));
  const pending = await activateSyntheticCatalog(db, ready.ready);
  await writeFile(candidate.path, "synthetic interrupted candidate");
  expect((await resolveSyntheticActivationSmoke(db, pending.expected)).outcome).toBe("blocked");
  await writeFile(candidate.path, bytes); // Repair this authored fixture's exact evidence, without changing its control rows.
  const backup = join(privateSource, "blocked-backup");
  const manifest = await createSyntheticCoordinatedBackup(handle, backup);
  expect(manifest.copied.reference.gateState).toBe("blocked");
  const destination = join(privateSource, "blocked-restored");
  await restoreSyntheticCoordinatedBundle(backup, destination);
  const restored = await openRestoredSyntheticActivationStore(destination);
  connections.push(restored);
  expect(() => restored.exec("UPDATE inventory_lots SET quantity=1")).toThrow("gated");
  expect(readSyntheticActivationState(restored)).toEqual(manifest.copied.activation);
// This case converts, backs up and restores a second full split fixture.
}, 30_000);
it.each(["after-components", "before-publication"] as BackupStage[])("injected restore ENOSPC at %s publishes no store marker", async point => {
  const fixture = await setup();
  await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  const destination = join(fixture.directory, "failed-restore");
  await expect(restoreSyntheticCoordinatedBundle(fixture.bundle, destination, stage => {
    if (stage === point) throw Object.assign(new Error("injected restore disk full"), { code: "ENOSPC" });
  })).rejects.toThrow("injected restore disk full");
  await expect(openRestoredSyntheticActivationStore(destination)).rejects.toThrow();
  await expect(restoreSyntheticCoordinatedBundle(fixture.bundle, destination)).rejects.toThrow();
  expect(readReferenceToken(fixture.db).gateState).toBe("healthy");
});
it.each(["after-user-copy", "before-publication", "after-publication"] as BackupStage[])("child process exit at backup %s has a deterministic restart outcome", async stage => {
  const fixture = await setup();
  await expect(runFile(process.execPath, ["--import", "tsx", worker.pathname.replace(/^\/(\w:)/u, "$1"), "backup",
    JSON.stringify(fixture.handle), fixture.bundle, stage], { windowsHide: true })).rejects.toMatchObject({ code: 86 });
  if (stage === "after-publication") expect((await validateSyntheticCoordinatedBundle(fixture.bundle)).copied.reference.storeId).toBe(fixture.handle.epochStore.storeId);
  else await expect(validateSyntheticCoordinatedBundle(fixture.bundle)).rejects.toThrow();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});
it.each(["before-publication", "after-publication"] as BackupStage[])("child process exit at restore %s gates restart on published marker", async stage => {
  const fixture = await setup();
  await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  const destination = join(fixture.directory, "restore-crash");
  await expect(runFile(process.execPath, ["--import", "tsx", worker.pathname.replace(/^\/(\w:)/u, "$1"), "restore",
    fixture.bundle, destination, stage], { windowsHide: true })).rejects.toMatchObject({ code: 86 });
  if (stage === "after-publication") { const db = await openRestoredSyntheticActivationStore(destination); db.close(); }
  else await expect(openRestoredSyntheticActivationStore(destination)).rejects.toThrow();
});
it.each(["missing", "corrupt", "hardlink", "sidecar", "schema", "heads", "closure", "newer", "paths", "duplicate", "identity", "time", "unvalidated", "unpublished"])("refuses %s evidence before restore exposes any destination", async kind => {
  const fixture = await setup();
  await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  const userPath = join(fixture.bundle, "user.sqlite");
  if (kind === "missing") await rename(userPath, `${userPath}.missing`);
  if (kind === "corrupt") await writeFile(userPath, "synthetic corruption");
  if (kind === "hardlink") await link(userPath, `${userPath}.alias`);
  if (kind === "sidecar") await writeFile(`${userPath}-wal`, "synthetic sidecar");
  if (kind === "schema") {
    const db = new Database(userPath); db.exec("DROP TRIGGER activation_v1_sequence"); db.close();
    const digest = await sha256File(userPath);
    await mutateManifest(fixture.bundle, manifest => { manifest.components.find(item => item.path === "user.sqlite")!.sha256 = digest; });
  }
  if (kind === "heads") await mutateManifest(fixture.bundle, manifest => { manifest.copied.activation.activationSequence = "99"; });
  if (kind === "closure") await mutateManifest(fixture.bundle, manifest => { manifest.closure.mappings = []; });
  if (kind === "newer") await mutateManifest(fixture.bundle, manifest => { (manifest as { version: number }).version = 2; });
  if (kind === "paths") await mutateManifest(fixture.bundle, manifest => { manifest.components[0]!.path = "../escape.sqlite"; });
  if (kind === "duplicate") await mutateManifest(fixture.bundle, manifest => { manifest.components.push(manifest.components[0]!); });
  if (kind === "identity") await mutateManifest(fixture.bundle, manifest => { manifest.bundleId = "0".repeat(64); }, true);
  if (kind === "time") await mutateManifest(fixture.bundle, manifest => { manifest.createdAt = "invalid"; });
  if (kind === "unvalidated") await mutateManifest(fixture.bundle, manifest => { (manifest as { validation: string }).validation = "incomplete"; });
  if (kind === "unpublished") await mutateManifest(fixture.bundle, manifest => { (manifest as { publicationState: string }).publicationState = "copying"; });
  const destination = join(fixture.directory, "invalid-restore");
  await expect(restoreSyntheticCoordinatedBundle(fixture.bundle, destination)).rejects.toThrow();
  await expect(readFile(join(destination, restoredStoreMarkerName))).rejects.toThrow();
  expect(readReferenceToken(fixture.db).gateState).toBe("healthy");
});
it.each(["C:/escape.sqlite", "\\\\server\\share\\file.sqlite", "user.sqlite:ads", "generations/con.sqlite", "Generations/candidate.sqlite", "generations/../file.sqlite"])("rejects unsafe path %s before any write", async path => {
  const fixture = await setup();
  await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  await mutateManifest(fixture.bundle, manifest => { manifest.components[0]!.path = path; });
  await expect(restoreSyntheticCoordinatedBundle(fixture.bundle, join(fixture.directory, "unsafe-restore"))).rejects.toThrow();
});
it("keeps closed v1 split bundle compatibility and refuses existing restore destinations", async () => {
  const fixture = await setup();
  const original = await validateSyntheticSplitBundle(origin);
  await restoreSyntheticSplitBundle(origin, join(fixture.directory, "legacy-restored"));
  expect(await validateSyntheticSplitBundle(origin)).toEqual(original);
  await createSyntheticCoordinatedBackup(fixture.handle, fixture.bundle);
  const destination = join(fixture.directory, "existing");
  await mkdir(destination);
  await writeFile(join(destination, "sentinel"), "preserve me");
  await expect(restoreSyntheticCoordinatedBundle(fixture.bundle, destination)).rejects.toThrow();
  expect(await readFile(join(destination, "sentinel"), "utf8")).toBe("preserve me");
});
