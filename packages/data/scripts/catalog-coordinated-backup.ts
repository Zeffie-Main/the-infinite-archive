// Slice 5F: synthetic stores only. No production backup routing or retirement policy.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import {
  type ActivationPreparation, activationStoreFormat, captureSyntheticActivationSnapshot, locateSyntheticActivationInputs,
  openSyntheticActivationStore, readSyntheticActivationState, type SyntheticActivationStore, validateSyntheticActivationSet} from "./catalog-activation-coordinator.js";
import { resolveSyntheticSnapshotDependencies, type SnapshotPreparationInputs, type SyntheticGeneration } from "./catalog-dependency-mapping.js";
import { splitBundleManifestName, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { epochStoreFormat, readReferenceToken } from "./catalog-reference-epochs.js";

export const coordinatedBundleFormat = "mtg-tool-synthetic-coordinated-backup-v1";
export const coordinatedManifestName = "coordinated-manifest.json";
export const restoredStoreMarkerName = "restored-store.json";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const generationPath = (id: string) => `generations/${id}.sqlite`;
const artifactPath = (id: string) => `preparations/${id}.json`;
interface Component { path: string; sha256: string; sizeBytes: number }
type Snapshot = Awaited<ReturnType<typeof captureSyntheticActivationSnapshot>>;
type Dependencies = Awaited<ReturnType<typeof resolveSyntheticSnapshotDependencies>>;
interface CopiedState {
  reference: ReturnType<typeof readReferenceToken>;
  activation: ReturnType<typeof readSyntheticActivationState>;
  snapshot: Snapshot;
  logicalSha256: string;
  tables: { name: string; rows: number; sha256: string }[];
}
export interface CoordinatedManifest {
  format: typeof coordinatedBundleFormat;
  version: 1;
  bundleId: string;
  createdAt: string;
  validation: "validated";
  publicationState: "published";
  compatibility: { originBundleVersion: 1; userSchema: "synthetic-activation-v1"; catalogSchema: 15;
    profileSchema: 1; factSchema: 1 };
  engine: { sqliteVersion: string; runtime: string };
  components: Component[];
  copied: CopiedState;
  schemas: { profileVersions: number[]; factVersions: number[] };
  closure: Dependencies;
  registeredSets: string[];
}
export type BackupStage = "after-lease" | "during-user-copy" | "after-user-copy" | "after-components" | "before-publication" | "after-publication";
export type BackupHook = (stage: BackupStage) => void | Promise<void>;

// A store-wide conservative lease covers registrations that race the online copy. Readers
// hold an OS SQLite SHARED lock; a cooperating retirement probe needs EXCLUSIVE. No PID/TTL
// guesses: process exit releases the native lock. This does not constrain hostile file writes.
function leaseDatabase(handle: SyntheticActivationStore) {
  assert.equal(handle.kind, activationStoreFormat);
  assert.equal(normalize(realpathSync(dirname(handle.epochStore.path))), normalize(resolve(dirname(handle.epochStore.path))));
  const path = join(dirname(handle.epochStore.path), "catalog-leases.sqlite");
  if (existsSync(path)) {
    const info = lstatSync(path);
    assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Invalid lease file");
    assert.equal(normalize(realpathSync(path)), normalize(resolve(path)));
  } else {
    const initial = new Database(path, { timeout: 1000 });
    try {
      initial.pragma("journal_mode=DELETE");
      initial.pragma("synchronous=FULL");
      initial.exec("CREATE TABLE IF NOT EXISTS lease_identity(id INTEGER PRIMARY KEY CHECK(id=1),store_id TEXT NOT NULL)");
      initial.prepare("INSERT OR IGNORE INTO lease_identity VALUES (1,?)").run(handle.epochStore.storeId);
    } finally { initial.close(); }
  }
  const db = new Database(path, { fileMustExist: true, timeout: 0 });
  try {
    assert.equal(db.pragma("journal_mode", { simple: true }), "delete", "Lease requires native rollback-journal locking");
    assert.deepEqual(db.prepare("SELECT * FROM lease_identity").all(), [{ id: 1, store_id: handle.epochStore.storeId }]);
    return db;
  } catch (error) { db.close(); throw error; }
}
export function acquireSyntheticCatalogLease(handle: SyntheticActivationStore) {
  const db = leaseDatabase(handle);
  try { db.exec("BEGIN"); db.prepare("SELECT * FROM lease_identity").get(); }
  catch (error) { db.close(); throw error; }
  let released = false;
  return { release() { if (!released) { released = true; db.exec("ROLLBACK"); db.close(); } } };
}
export function probeSyntheticRetirement(handle: SyntheticActivationStore): "leased" | "available" {
  const db = leaseDatabase(handle);
  try {
    db.exec("BEGIN EXCLUSIVE");
    return "available";
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_BUSY") return "leased";
    throw error;
  } finally { if (db.inTransaction) db.exec("ROLLBACK"); db.close(); }
}
export function withSyntheticRetirementGuard<T>(handle: SyntheticActivationStore, work: () => T): T {
  const db = leaseDatabase(handle);
  try {
    db.exec("BEGIN EXCLUSIVE");
    const result = work();
    assert(!(result && typeof result === "object" && "then" in result), "Retirement guard work must be synchronous");
    return result;
  } finally { if (db.inTransaction) db.exec("ROLLBACK"); db.close(); }
}

function allowedPath(path: string) {
  assert(typeof path === "string", "Invalid component path");
  assert(path === "user.sqlite" || path === `origin/${splitBundleManifestName}` || path === "origin/components/user.sqlite"
    || path === "origin/components/legacy-catalog.sqlite" || /^generations\/[a-z][a-z0-9-]{0,63}\.sqlite$/u.test(path)
    || /^preparations\/[0-9a-f]{64}\.json$/u.test(path), "Component path is not allowlisted");
  assert(!/^generations\/(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.sqlite$/iu.test(path), "Unsafe Windows component name");
}
async function closedFile(path: string, sqlite = path.endsWith(".sqlite")) {
  const info = await lstat(path);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Expected regular unlinked component");
  assert.equal(normalize(await realpath(path)), normalize(resolve(path)), "Component traverses a link");
  if (sqlite) for (const suffix of ["-wal", "-shm", "-journal"]) {
    assert(!existsSync(`${path}${suffix}`), "Bundle component must be closed and sidecar-free");
  }
  return { sha256: await sha256File(path), sizeBytes: info.size };
}
async function sync(path: string) {
  // Windows COPYFILE_EXCL preserves 5E's readonly attribute. Temporarily permit fsync
  // on our new destination copy, then restore it; never chmod the sealed source.
  const readonly = ((await lstat(path)).mode & 0o200) === 0;
  if (readonly) await chmod(path, 0o600);
  try {
    const file = await open(path, "r+");
    try { await file.sync(); } finally { await file.close(); }
  } finally { if (readonly) await chmod(path, 0o444); }
}
async function writeManifest(directory: string, manifest: CoordinatedManifest) {
  const file = await open(join(directory, coordinatedManifestName), "wx");
  try { await file.writeFile(`${JSON.stringify(manifest, null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
}
function logicalState(db: Database.Database) {
  // Exact table content, SQLite sequences and schema are included, including unused history
  // and preparations. Canonical multiset rows preserve duplicate counts and bigint values.
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  const tables = names.map(({ name }) => {
    assert(/^[a-z_][a-z0-9_]*$/u.test(name), "Unexpected table name");
    const rows = db.prepare(`SELECT * FROM "${name}"`).safeIntegers().all();
    const canonical = rows.map(row => JSON.stringify(row, (_, value: unknown) =>
      typeof value === "bigint" ? { sqliteInteger: value.toString() } : value)).sort();
    return { name, rows: rows.length, sha256: hash(canonical) };
  });
  return { tables, logicalSha256: hash({ schema, tables }) };
}
async function inspectCopy(handle: SyntheticActivationStore) {
  const db = openSyntheticActivationStore(handle, true);
  try {
    const rows = db.prepare("SELECT set_id,artifact_path FROM catalog_dependency_sets ORDER BY set_id").all() as
      { set_id: string; artifact_path: string | null }[];
    const sets: ActivationPreparation[] = [];
    for (const row of rows) sets.push(await validateSyntheticActivationSet(db, row.set_id));
    assert(sets.length > 0, "Missing baseline preparation");
    const snapshot = await captureSyntheticActivationSnapshot(db, handle.locations?.bundleDirectory ?? sets[0]!.inputs.bundleDirectory);
    const activation = readSyntheticActivationState(db);
    const selected = sets.find(set => set.setId === activation.activeSetId) ?? sets.find(set => set.inputs.candidate === null);
    assert(selected, "Missing selected or baseline dependency set");
    const handles = new Map<string, SyntheticGeneration>();
    for (const set of sets) {
      const inputs = locateSyntheticActivationInputs(db, set.inputs);
      for (const generation of [...(inputs.candidate ? [inputs.candidate] : []), ...inputs.retained]) {
        const old = handles.get(generation.generationId);
        if (old) assert.equal(old.sha256, generation.sha256, "Generation ID relabelled");
        else handles.set(generation.generationId, generation);
      }
    }
    const selection = locateSyntheticActivationInputs(db, selected.inputs);
    const retained = [...handles.values()].filter(item => item.generationId !== selection.candidate?.generationId)
      .sort((a, b) => a.generationId.localeCompare(b.generationId));
    const historicalFallbackOrder = [...selection.historicalFallbackOrder];
    for (const generation of retained) if (!historicalFallbackOrder.includes(generation.generationId))
      historicalFallbackOrder.push(generation.generationId);
    const inputs: SnapshotPreparationInputs = { ...selection, retained, historicalFallbackOrder };
    const closure = await resolveSyntheticSnapshotDependencies(inputs, snapshot.inventory);
    const profileVersions = (db.prepare("SELECT DISTINCT schema_version AS version FROM commander_rules_profiles ORDER BY schema_version")
      .all() as { version: number }[]).map(row => row.version);
    const factVersions = new Set<number>();
    for (const path of [join(inputs.bundleDirectory, "components/legacy-catalog.sqlite"), ...handles.values()].map(item =>
      typeof item === "string" ? item : item.path)) {
      const facts = new Database(path, { readonly: true, fileMustExist: true });
      try {
        for (const row of facts.prepare("SELECT schema_version AS version FROM commander_catalog_fact_snapshots UNION SELECT schema_version AS version FROM commander_catalog_facts")
          .all() as { version: number }[]) factVersions.add(row.version);
      } finally { facts.close(); }
    }
    const schemas = { profileVersions, factVersions: [...factVersions].sort((a, b) => a - b) };
    assert([...profileVersions, ...factVersions].every(version => version === 1), "Unsupported profile or fact schema");
    const copied: CopiedState = { reference: snapshot.reference, activation, snapshot, ...db.transaction(() => logicalState(db))() };
    return { copied, closure, schemas, handles: [...handles.values()], rows, sets,
      bundleDirectory: inputs.bundleDirectory };
  } finally { db.close(); }
}
function bundleHandle(directory: string, manifest: CoordinatedManifest): SyntheticActivationStore {
  const generations: Record<string, string> = {};
  const artifacts: Record<string, string> = {};
  for (const component of manifest.components) {
    if (component.path.startsWith("generations/")) generations[component.path.slice(12, -7)] = join(directory, component.path);
    if (component.path.startsWith("preparations/")) artifacts[component.path.slice(13, -5)] = join(directory, component.path);
  }
  return { kind: activationStoreFormat, epochStore: { kind: epochStoreFormat, storeId: manifest.copied.reference.storeId,
    path: join(directory, "user.sqlite") }, locations: { bundleDirectory: join(directory, "origin"), generations, artifacts } };
}
export async function validateSyntheticCoordinatedBundle(directory: string): Promise<CoordinatedManifest> {
  const manifestPath = join(directory, coordinatedManifestName);
  const manifestEvidence = await closedFile(manifestPath, false);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CoordinatedManifest;
  assert.equal(manifest.format, coordinatedBundleFormat, "Unsupported coordinated bundle format");
  assert.equal(manifest.version, 1, "Unsupported coordinated bundle version");
  assert.equal(manifest.validation, "validated", "Bundle validation is incomplete");
  assert.equal(manifest.publicationState, "published", "Bundle is unpublished");
  assert.equal(new Date(manifest.createdAt).toISOString(), manifest.createdAt, "Invalid bundle creation time");
  const { bundleId, ...identity } = manifest;
  assert.equal(bundleId, hash(identity), "Bundle identity changed");
  assert.deepEqual(manifest.compatibility, { originBundleVersion: 1, userSchema: "synthetic-activation-v1", catalogSchema: 15,
    profileSchema: 1, factSchema: 1 }, "Unsupported bundle schemas");
  assert(Array.isArray(manifest.components) && manifest.components.length >= 4, "Missing component inventory");
  const seen = new Set<string>();
  for (const component of manifest.components) {
    allowedPath(component.path);
    assert(!seen.has(component.path.toLowerCase()), "Duplicate component path");
    seen.add(component.path.toLowerCase());
    assert(/^[0-9a-f]{64}$/u.test(component.sha256) && Number.isSafeInteger(component.sizeBytes) && component.sizeBytes > 0,
      "Invalid component descriptor");
    assert.deepEqual(await closedFile(join(directory, component.path)), { sha256: component.sha256, sizeBytes: component.sizeBytes },
      "Component hash/size mismatch");
  }
  const handle = bundleHandle(directory, manifest);
  const inspected = await inspectCopy(handle);
  const expected = ["user.sqlite", `origin/${splitBundleManifestName}`, "origin/components/user.sqlite", "origin/components/legacy-catalog.sqlite",
    ...inspected.handles.map(item => generationPath(item.generationId)),
    ...inspected.rows.filter(row => row.artifact_path !== null).map(row => artifactPath(row.set_id))].sort();
  assert.deepEqual(manifest.components.map(item => item.path).sort(), expected, "Incomplete or extra dependency closure");
  assert.deepEqual(manifest.copied, inspected.copied, "Copied epochs, heads or user history changed");
  assert.deepEqual(manifest.closure, inspected.closure, "Copied snapshot dependency closure changed");
  assert.deepEqual(manifest.schemas, inspected.schemas, "Profile or fact schema inventory changed");
  assert.deepEqual(manifest.registeredSets, inspected.rows.map(row => row.set_id), "Registered dependency sets changed");
  // Recheck each file after evidence reads; a lease is not filesystem write protection.
  for (const component of manifest.components)
    assert.deepEqual(await closedFile(join(directory, component.path)), { sha256: component.sha256, sizeBytes: component.sizeBytes });
  assert.deepEqual(await closedFile(manifestPath, false), manifestEvidence, "Manifest changed during validation");
  return manifest;
}
export async function createSyntheticCoordinatedBackup(handle: SyntheticActivationStore, destination: string, hook?: BackupHook) {
  const source = openSyntheticActivationStore(handle);
  let lease: ReturnType<typeof acquireSyntheticCatalogLease> | undefined;
  try {
    lease = acquireSyntheticCatalogLease(handle);
    await hook?.("after-lease");
    await mkdir(destination); // Absent destination: never overwrite a prior or partial bundle.
    const userPath = join(destination, "user.sqlite");
    await source.backup(userPath, { progress() {
      const result = hook?.("during-user-copy");
      assert(!(result && typeof result === "object" && "then" in result), "Online backup progress hook must be synchronous");
      return 1; // Bounded synthetic rehearsal; independent writer commits may restart SQLite's copy.
    } }); // SQLite online backup includes WAL writes; source remains writable.
    const copy = new Database(userPath, { fileMustExist: true });
    try { copy.pragma("journal_mode=DELETE"); copy.pragma("synchronous=FULL"); }
    finally { copy.close(); }
    await sync(userPath);
    await hook?.("after-user-copy");
    const inspected = await inspectCopy({ ...handle, epochStore: { ...handle.epochStore, path: userPath } });
    const origin = await validateSyntheticSplitBundle(inspected.bundleDirectory);
    const files = new Map<string, string>([
      [`origin/${splitBundleManifestName}`, join(inspected.bundleDirectory, splitBundleManifestName)],
      [`origin/${origin.user.path}`, join(inspected.bundleDirectory, origin.user.path)],
      ...origin.catalogComponents.map(component => [`origin/${component.path}`, join(inspected.bundleDirectory, component.path)] as [string, string]),
      ...inspected.handles.map(generation => [generationPath(generation.generationId), generation.path] as [string, string]),
      ...inspected.rows.filter(row => row.artifact_path !== null).map(row => [artifactPath(row.set_id),
        handle.locations?.artifacts[row.set_id] ?? row.artifact_path!] as [string, string]),
    ]);
    const components: Component[] = [{ path: "user.sqlite", ...await closedFile(userPath) }];
    for (const [path, from] of files) {
      allowedPath(path);
      const evidence = await closedFile(from);
      const to = join(destination, path);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to, constants.COPYFILE_EXCL);
      await sync(to);
      assert.deepEqual(await closedFile(to), evidence, "Component changed during copy");
      components.push({ path, ...evidence });
    }
    components.sort((a, b) => a.path.localeCompare(b.path));
    await hook?.("after-components");
    const sqliteVersion = source.prepare("SELECT sqlite_version() AS version").get() as { version: string };
    const identity: Omit<CoordinatedManifest, "bundleId"> = { format: coordinatedBundleFormat, version: 1,
      createdAt: new Date().toISOString(), validation: "validated", publicationState: "published",
      compatibility: { originBundleVersion: 1, userSchema: "synthetic-activation-v1", catalogSchema: 15,
        profileSchema: 1, factSchema: 1 }, engine: { sqliteVersion: sqliteVersion.version, runtime: process.version },
      components, copied: inspected.copied, schemas: inspected.schemas, closure: inspected.closure, registeredSets: inspected.rows.map(row => row.set_id) };
    const manifest: CoordinatedManifest = { ...identity, bundleId: hash(identity) };
    // Compare the relocated output to the captured copy before publishing the manifest last.
    const relocated = await inspectCopy(bundleHandle(destination, manifest));
    assert.deepEqual(relocated.copied, manifest.copied);
    assert.deepEqual(relocated.closure, manifest.closure);
    await hook?.("before-publication");
    for (const component of components)
      assert.deepEqual(await closedFile(join(destination, component.path)), { sha256: component.sha256, sizeBytes: component.sizeBytes });
    await writeManifest(destination, manifest);
    await validateSyntheticCoordinatedBundle(destination);
    await hook?.("after-publication");
    return manifest;
  } finally { lease?.release(); source.close(); }
}
export async function restoreSyntheticCoordinatedBundle(bundleDirectory: string, destination: string, hook?: BackupHook) {
  const manifest = await validateSyntheticCoordinatedBundle(bundleDirectory);
  await mkdir(destination);
  for (const component of manifest.components) {
    const to = join(destination, component.path);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(bundleDirectory, component.path), to, constants.COPYFILE_EXCL);
    await sync(to);
  }
  await hook?.("after-components");
  const relocated = await inspectCopy(bundleHandle(destination, manifest));
  assert.deepEqual(relocated.copied, manifest.copied);
  assert.deepEqual(relocated.closure, manifest.closure);
  for (const component of manifest.components)
    assert.deepEqual(await closedFile(join(destination, component.path)), { sha256: component.sha256, sizeBytes: component.sizeBytes });
  await hook?.("before-publication");
  await writeManifest(destination, manifest);
  await validateSyntheticCoordinatedBundle(destination);
  const marker = await open(join(destination, restoredStoreMarkerName), "wx");
  try {
    await marker.writeFile(JSON.stringify({ format: "mtg-tool-synthetic-restored-store-v1",
      manifestSha256: await sha256File(join(destination, coordinatedManifestName)), storeId: manifest.copied.reference.storeId }));
    await marker.sync();
  } finally { await marker.close(); }
  await hook?.("after-publication");
  return bundleHandle(destination, manifest);
}
// The restored user store becomes mutable only after full destination validation and marker
// publication. Reopen verifies immutable files and current dependency evidence, rather than
// incorrectly expecting the live user hash/epoch to remain equal to the original backup.
export async function loadRestoredSyntheticActivationStore(directory: string) {
  const markerPath = join(directory, restoredStoreMarkerName);
  await closedFile(markerPath, false);
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as { format: string; manifestSha256: string; storeId: string };
  assert.equal(marker.format, "mtg-tool-synthetic-restored-store-v1");
  const manifestPath = join(directory, coordinatedManifestName);
  const evidence = await closedFile(manifestPath, false);
  assert.equal(evidence.sha256, marker.manifestSha256, "Restored manifest changed");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CoordinatedManifest;
  assert.equal(manifest.format, coordinatedBundleFormat);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.copied.reference.storeId, marker.storeId);
  for (const component of manifest.components) {
    allowedPath(component.path);
    if (component.path === "user.sqlite") continue;
    assert.deepEqual(await closedFile(join(directory, component.path)), { sha256: component.sha256, sizeBytes: component.sizeBytes });
  }
  await closedFile(join(directory, "user.sqlite"), false); // Live WAL is permitted; links are not.
  const handle = bundleHandle(directory, manifest);
  await inspectCopy(handle);
  // A backup is sealed in DELETE mode. Restore validation must finish before
  // enabling live WAL readers, whose leases may overlap a guarded user write.
  enableRestoredUserWal(handle);
  return handle;
}
function enableRestoredUserWal(handle: SyntheticActivationStore) {
  const user = openSyntheticActivationStore(handle);
  try { assert.equal(user.pragma("journal_mode=WAL", { simple: true }), "wal", "Restored user store requires WAL"); }
  finally { user.close(); }
}
export async function openRestoredSyntheticActivationStore(directory: string) {
  return openSyntheticActivationStore(await loadRestoredSyntheticActivationStore(directory));
}
