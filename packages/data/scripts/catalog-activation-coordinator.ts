// Slice 5D: isolated synthetic coordination. No production opener, generation builder or cutover.
import assert from "node:assert/strict";
import type { CatalogRegistryRows } from "../src/catalog-user-writes.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import { readSyntheticReferences } from "./catalog-dependency-inventory.js";
import { resolveSyntheticSnapshotDependencies, type SnapshotPreparationInputs,
  type SyntheticSnapshotInventory } from "./catalog-dependency-mapping.js";
import { type SyntheticSplitBundleManifest, splitBundleManifestName, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { changeSyntheticWriterGateInTransaction, createSyntheticEpochStore, type EpochSchemaExtension, maximumReferenceEpoch,
  openSyntheticEpochStore, type ReferenceToken,readReferenceToken,
  type SyntheticEpochStore, type WriterGate } from "./catalog-reference-epochs.js";

export const activationStoreFormat = "mtg-tool-synthetic-activation-v1";
export const activationPreparationFormat = "mtg-tool-synthetic-activation-preparation-v1";
export const activationPreparationFile = "activation-preparation.json";
export interface SyntheticActivationLocations {
  bundleDirectory: string;
  generations: Record<string, string>;
  artifacts: Record<string, string>;
}
export interface SyntheticActivationStore { kind: typeof activationStoreFormat; epochStore: SyntheticEpochStore;
  locations?: SyntheticActivationLocations }
export interface JobTicket { jobId: string; jobToken: string; revision: string }
export interface ActivationState {
  activeGenerationId: string | null; activeSetId: string | null; activeJobId: string | null;
  previousGenerationId: string | null; previousSetId: string | null; previousJobId: string | null;
  activationSequence: string; switchedEpoch: string; state: WriterGate;
}
export interface ExpectedActivation { reference: ReferenceToken; activation: ActivationState }
type Resolved = Awaited<ReturnType<typeof resolveSyntheticSnapshotDependencies>>;
interface Snapshot { reference: ReferenceToken; inventory: SyntheticSnapshotInventory }
export interface ActivationPreparation {
  format: typeof activationPreparationFormat; setId: string; jobId: string | null; jobToken: string | null;
  expected: ExpectedActivation; snapshot: Snapshot; inputs: SnapshotPreparationInputs; dependencies: Resolved;
}
type HookStage = "after-snapshot" | "after-validation" | "before-switch-commit" | "after-switch-commit" | "before-smoke-commit" | "after-smoke-commit";
export type CoordinatorHook = (stage: HookStage) => void;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const canonical = (sql: string) => sql.trim().replace(/;\s*$/u, "").replace(/\s+/gu, " ");
const authorization = new WeakMap<Database.Database, { allowed: boolean }>();
const locations = new WeakMap<Database.Database, SyntheticActivationLocations>();
const tables = [
  { name: "catalog_dependency_sets", sql: `CREATE TABLE catalog_dependency_sets(
    set_id TEXT PRIMARY KEY NOT NULL, generation_id TEXT NOT NULL, body_json TEXT NOT NULL, artifact_path TEXT)` },
  { name: "catalog_activation_jobs", sql: `CREATE TABLE catalog_activation_jobs(
    job_id TEXT PRIMARY KEY NOT NULL, job_token TEXT UNIQUE NOT NULL,
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0),
    status TEXT NOT NULL CHECK(status IN ('preparing','ready','cancelled','pending-smoke','healthy','rolled-back','blocked')),
    expected_json TEXT NOT NULL, set_id TEXT REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
    diagnostic TEXT)` },
  { name: "catalog_activation_control", sql: `CREATE TABLE catalog_activation_control(
    id INTEGER PRIMARY KEY CHECK(id=1),
    active_generation TEXT, active_set TEXT REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
    active_job TEXT REFERENCES catalog_activation_jobs(job_id) ON DELETE RESTRICT,
    previous_generation TEXT, previous_set TEXT REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
    previous_job TEXT REFERENCES catalog_activation_jobs(job_id) ON DELETE RESTRICT,
    activation_sequence INTEGER NOT NULL CHECK(typeof(activation_sequence)='integer' AND activation_sequence>=0),
    switched_epoch INTEGER NOT NULL CHECK(typeof(switched_epoch)='integer' AND switched_epoch>=0),
    state TEXT NOT NULL CHECK(state IN ('healthy','pending-smoke','blocked')),
    CHECK((active_generation IS NULL)=(active_set IS NULL)),
    CHECK((previous_generation IS NULL)=(previous_set IS NULL)),
    CHECK(state!='pending-smoke' OR (active_job IS NOT NULL AND active_set IS NOT NULL)))` },
];
const extensionTables = tables.map(table => table.name);
const snapshotControlTables = ["catalog_epoch_metadata", "catalog_reference_control", ...extensionTables];
const extensionTriggers: EpochSchemaExtension["triggers"] = [
  ...tables.flatMap(table => ["INSERT", "UPDATE", "DELETE"].map(operation => {
    const name = `activation_v1_${table.name}_${operation.toLowerCase()}`;
    const allowed = table.name === "catalog_dependency_sets" ? operation === "INSERT"
      : table.name === "catalog_activation_control" ? operation === "UPDATE" : operation !== "DELETE";
    return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table.name} BEGIN
      SELECT CASE WHEN ${allowed ? "activation_authorized()!=1" : "1"}
        THEN RAISE(ABORT,'Protected activation record') END; END` };
  })),
  { name: "activation_v1_job_revision", sql: `CREATE TRIGGER activation_v1_job_revision BEFORE UPDATE ON catalog_activation_jobs BEGIN
    SELECT CASE WHEN NEW.job_id!=OLD.job_id OR NEW.job_token!=OLD.job_token OR NEW.expected_json!=OLD.expected_json
      OR OLD.revision>=${maximumReferenceEpoch} OR NEW.revision!=OLD.revision+1
      THEN RAISE(ABORT,'Invalid job revision') END; END` },
  { name: "activation_v1_sequence", sql: `CREATE TRIGGER activation_v1_sequence BEFORE UPDATE ON catalog_activation_control BEGIN
    SELECT CASE WHEN NEW.id!=OLD.id OR NEW.activation_sequence!=OLD.activation_sequence+1
      OR OLD.activation_sequence>=${maximumReferenceEpoch}
      THEN RAISE(ABORT,'Invalid activation sequence') END; END` },
  { name: "activation_v1_writer_gate", sql: `CREATE TRIGGER activation_v1_writer_gate BEFORE UPDATE ON catalog_reference_control
    WHEN NEW.gate_state!=OLD.gate_state OR NEW.gate_revision!=OLD.gate_revision BEGIN
      SELECT CASE WHEN activation_authorized()!=1 OR NEW.gate_state!=(SELECT state FROM catalog_activation_control WHERE id=1)
        THEN RAISE(ABORT,'Activation coordinator owns writer gate') END; END` },
];
const extension: EpochSchemaExtension = {
  tables: extensionTables, triggers: extensionTriggers,
  validate(db) {
    const permit = { allowed: false };
    authorization.set(db, permit);
    db.function("activation_authorized", () => permit.allowed ? 1 : 0);
    for (const table of tables) {
      const actual = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table.name) as { sql: string };
      assert.equal(canonical(actual.sql), canonical(table.sql), "Activation schema changed");
    }
    const indices = db.prepare("SELECT name,tbl_name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all() as
      { name: string; tbl_name: string }[];
    assert(!indices.some(row => extensionTables.includes(row.tbl_name)), "Unclassified activation index");
    assertCoherent(db);
  },
};

export function readSyntheticActivationState(db: Database.Database): ActivationState {
  const rows = db.prepare("SELECT * FROM catalog_activation_control WHERE id=1").safeIntegers().all() as
    { active_generation: string | null; active_set: string | null; active_job: string | null;
      previous_generation: string | null; previous_set: string | null; previous_job: string | null;
      activation_sequence: bigint; switched_epoch: bigint; state: WriterGate }[];
  assert.equal(rows.length, 1, "Missing activation control");
  const row = rows[0]!;
  for (const counter of [row.activation_sequence, row.switched_epoch])
    assert(typeof counter === "bigint" && counter >= 0n && counter <= maximumReferenceEpoch, "Invalid activation counter");
  return { activeGenerationId: row.active_generation, activeSetId: row.active_set, activeJobId: row.active_job,
    previousGenerationId: row.previous_generation, previousSetId: row.previous_set, previousJobId: row.previous_job,
    activationSequence: row.activation_sequence.toString(), switchedEpoch: row.switched_epoch.toString(), state: row.state };
}
function current(db: Database.Database): ExpectedActivation {
  return { reference: readReferenceToken(db), activation: readSyntheticActivationState(db) };
}
function assertCoherent(db: Database.Database) {
  const state = current(db);
  assert.equal(state.activation.state, state.reference.gateState, "Activation/writer gate mismatch");
  for (const [generation, setId] of [[state.activation.activeGenerationId, state.activation.activeSetId],
    [state.activation.previousGenerationId, state.activation.previousSetId]]) {
    if (setId === null) { assert.equal(generation, null); continue; }
    const row = db.prepare("SELECT generation_id FROM catalog_dependency_sets WHERE set_id=?").get(setId) as { generation_id: string };
    assert.equal(row.generation_id, generation, "Head/dependency set mismatch");
  }
  if (state.activation.activeJobId) {
    const job = db.prepare("SELECT status,set_id FROM catalog_activation_jobs WHERE job_id=?").get(state.activation.activeJobId) as
      { status: string; set_id: string };
    assert.equal(job.status, state.activation.state, "Active activation job mismatch");
    assert.equal(job.set_id, state.activation.activeSetId);
    if (state.activation.state === "pending-smoke")
      assert.equal(state.reference.referenceEpoch, state.activation.switchedEpoch, "Pending activation epoch changed");
  }
}
function mutate<T>(db: Database.Database, work: () => T): T {
  assert(!db.inTransaction, "Expected top-level activation IMMEDIATE transaction");
  const permit = authorization.get(db);
  assert(permit, "Expected controlled activation connection");
  return db.transaction(() => {
    permit.allowed = true;
    try { const result = work(); assertCoherent(db); return result; }
    finally { permit.allowed = false; }
  }).immediate();
}
function callHook(hook: CoordinatorHook | undefined, stage: HookStage) {
  const result: unknown = hook?.(stage);
  assert(!(result !== null && typeof result === "object" && "then" in result), "Coordinator hooks must be synchronous");
}
export function openSyntheticActivationStore(handle: SyntheticActivationStore, readonly = false) {
  assert.equal(handle.kind, activationStoreFormat, "Expected synthetic activation-store handle");
  const db = openSyntheticEpochStore(handle.epochStore, extension, readonly);
  if (handle.locations) locations.set(db, structuredClone(handle.locations));
  db.pragma("synchronous=FULL");
  return db;
}
function heads(db: Database.Database): SyntheticSplitBundleManifest["user"]["copiedHeads"] {
  return {
    collectionSources: db.prepare("SELECT source_namespace AS sourceNamespace,active_snapshot_id AS snapshotId FROM collection_source_heads ORDER BY source_namespace").all() as { sourceNamespace: string; snapshotId: string }[],
    decks: db.prepare("SELECT deck_id AS deckId,active_version_id AS versionId FROM deck_heads ORDER BY deck_id").all() as { deckId: string; versionId: string }[],
    commanderRulesProfiles: db.prepare("SELECT format,profile_id AS profileId FROM commander_rules_profile_heads ORDER BY format").all() as { format: string; profileId: string }[],
  };
}
function capture(db: Database.Database, bundle: SyntheticSplitBundleManifest, manifestHash: string, controls = snapshotControlTables): Snapshot {
  assert(db.inTransaction, "Snapshot requires one read transaction");
  const reference = readReferenceToken(db);
  const references = readSyntheticReferences(db, controls);
  const copiedUserHeads = heads(db);
  const body: Omit<SyntheticSnapshotInventory, "inventorySha256"> = {
    format: "mtg-tool-synthetic-reference-snapshot-v1", scope: "consistent-synthetic-read-transaction", activationEligible: false,
    input: { manifestSha256: manifestHash, userSha256: hash({ reference, references, copiedUserHeads }), catalogComponents: bundle.catalogComponents },
    controlState: bundle.controlState, copiedUserHeads, retainedClosure: bundle.dependencyClosure, ...references,
  };
  // Logical row/reference digest, never a physical user-file hash or a closed 5A bundle.
  return { reference, inventory: { ...body, inventorySha256: hash(body) } };
}
async function origin(db: Database.Database, bundleDirectory: string) {
  bundleDirectory = locations.get(db)?.bundleDirectory ?? bundleDirectory;
  const bundle = await validateSyntheticSplitBundle(bundleDirectory);
  const manifestHash = await sha256File(join(bundleDirectory, splitBundleManifestName));
  const recorded = db.prepare("SELECT value FROM catalog_epoch_metadata WHERE key='origin_bundle_sha256'").get() as { value: string };
  assert.equal(recorded.value, manifestHash, "Activation origin bundle changed");
  return { bundle, manifestHash };
}
function preparation(body: Omit<ActivationPreparation, "setId">): ActivationPreparation { return { ...body, setId: hash(body) }; }
function storeSet(db: Database.Database, prepared: ActivationPreparation, artifactPath: string | null) {
  db.prepare("INSERT INTO catalog_dependency_sets VALUES (?,?,?,?)")
    .run(prepared.setId, prepared.dependencies.candidateGenerationId, JSON.stringify(prepared), artifactPath);
}

export async function createSyntheticActivationStore(bundleDirectory: string, destination: string): Promise<SyntheticActivationStore> {
  const epochStore = await createSyntheticEpochStore(bundleDirectory, destination);
  const db = openSyntheticEpochStore(epochStore);
  let initial: ActivationPreparation;
  let initialHead: string | null;
  try {
    const { bundle, manifestHash } = await origin(db, bundleDirectory);
    const snapshot = db.transaction(() => capture(db, bundle, manifestHash, ["catalog_epoch_metadata", "catalog_reference_control"]))();
    const inputs: SnapshotPreparationInputs = { bundleDirectory, candidate: null, retained: [], historicalFallbackOrder: ["legacy-baseline"] };
    const dependencies = await resolveSyntheticSnapshotDependencies(inputs, snapshot.inventory);
    const activation: ActivationState = { activeGenerationId: null, activeSetId: null, activeJobId: null,
      previousGenerationId: null, previousSetId: null, previousJobId: null, activationSequence: "0", switchedEpoch: "0", state: "healthy" };
    initial = preparation({ format: activationPreparationFormat, jobId: null, jobToken: null,
      expected: { reference: snapshot.reference, activation }, snapshot, inputs, dependencies });
    initialHead = bundle.controlState.copiedCatalogHeads.length > 0 ? "legacy-baseline" : null;
    // Unpublished destination installation only. Original 5C schema/metadata/guards remain exact.
    db.transaction(() => {
      for (const table of tables) db.exec(table.sql);
      storeSet(db, initial, null);
      const bootstrapJob = initialHead ? randomUUID() : null;
      if (bootstrapJob) db.prepare("INSERT INTO catalog_activation_jobs VALUES (?,?,0,'healthy',?,?,'verified legacy baseline')")
        .run(bootstrapJob, randomUUID(), JSON.stringify(initial.expected), initial.setId);
      db.prepare("INSERT INTO catalog_activation_control VALUES (1,?,?,?,NULL,NULL,NULL,0,0,'healthy')")
        .run(initialHead, initialHead ? initial.setId : null, bootstrapJob);
      for (const trigger of extensionTriggers) db.exec(trigger.sql);
    })();
  } finally { db.close(); }
  const handle: SyntheticActivationStore = { kind: activationStoreFormat, epochStore };
  const checked = openSyntheticActivationStore(handle);
  checked.close();
  const marker = await open(join(destination, "activation-store.json"), "wx");
  try { await marker.writeFile(`${JSON.stringify(handle, null, 2)}\n`); await marker.sync(); } finally { await marker.close(); }
  return handle;
}
interface JobRow { job_id: string; job_token: string; revision: bigint; status: string; expected_json: string; set_id: string | null }
function job(db: Database.Database, ticket: JobTicket, status?: string): JobRow {
  const row = db.prepare("SELECT * FROM catalog_activation_jobs WHERE job_id=?").safeIntegers().get(ticket.jobId) as JobRow | undefined;
  assert(row && row.job_token === ticket.jobToken && row.revision.toString() === ticket.revision, "Stale activation job token");
  if (status) assert.equal(row.status, status, "Activation job is not ready for this operation");
  return row;
}
function ticket(row: JobRow): JobTicket { return { jobId: row.job_id, jobToken: row.job_token, revision: row.revision.toString() }; }
function updateJob(db: Database.Database, row: JobRow, status: string, setId = row.set_id, diagnostic: string | null = null) {
  db.prepare("UPDATE catalog_activation_jobs SET status=?,set_id=?,diagnostic=?,revision=revision+1 WHERE job_id=?")
    .run(status, setId, diagnostic, row.job_id);
  return ticket(db.prepare("SELECT * FROM catalog_activation_jobs WHERE job_id=?").safeIntegers().get(row.job_id) as JobRow);
}
export function startSyntheticActivationJob(db: Database.Database): JobTicket {
  return mutate(db, () => {
    const expected = current(db);
    assert.equal(expected.activation.state, "healthy", "Activation writers are gated");
    const jobId = randomUUID();
    const jobToken = randomUUID();
    db.prepare("INSERT INTO catalog_activation_jobs VALUES (?,?,0,'preparing',?,NULL,NULL)")
      .run(jobId, jobToken, JSON.stringify(expected));
    return { jobId, jobToken, revision: "0" };
  });
}
async function publish(prepared: ActivationPreparation, directory: string) {
  await mkdir(directory);
  const path = join(directory, activationPreparationFile);
  const file = await open(path, "wx");
  try { await file.writeFile(`${JSON.stringify(prepared, null, 2)}\n`); await file.sync(); } finally { await file.close(); }
  return path;
}
export async function prepareSyntheticActivation(db: Database.Database, preparing: JobTicket,
  inputs: SnapshotPreparationInputs, directory: string, hook?: CoordinatorHook) {
  inputs = structuredClone(inputs);
  assert(inputs.candidate, "Activation requires a synthetic candidate");
  assert(!db.inTransaction, "Preparation must start outside a transaction");
  const { bundle, manifestHash } = await origin(db, inputs.bundleDirectory);
  const { expected, snapshot } = db.transaction(() => {
    const row = job(db, preparing, "preparing");
    const expected = JSON.parse(row.expected_json) as ExpectedActivation;
    assert.deepEqual(current(db), expected, "Stale activation preparation");
    return { expected, snapshot: capture(db, bundle, manifestHash) };
  })();
  callHook(hook, "after-snapshot");
  inputs.referencePins = await currentReferencePins(db, expected.activation.activeSetId);
  const dependencies = await resolveSyntheticSnapshotDependencies(inputs, snapshot.inventory);
  // A new preparation may not drop or relabel any currently retained generation/price component.
  for (const setId of [expected.activation.activeSetId, expected.activation.previousSetId]) {
    if (setId === null) continue;
    const old = JSON.parse((db.prepare("SELECT body_json FROM catalog_dependency_sets WHERE set_id=?").get(setId) as { body_json: string }).body_json) as
      ActivationPreparation;
    for (const component of old.dependencies.components) {
      const retained = dependencies.components.find(candidate => candidate.generationId === component.generationId);
      assert(retained && retained.sha256 === component.sha256, "Preparation drops or relabels retained generation");
    }
  }
  const prepared = preparation({ format: activationPreparationFormat, jobId: preparing.jobId, jobToken: preparing.jobToken,
    expected, snapshot, inputs, dependencies });
  const artifactPath = await publish(prepared, directory);
  const ready = mutate(db, () => {
    const row = job(db, preparing, "preparing");
    assert.deepEqual(current(db), expected, "Stale activation preparation");
    storeSet(db, prepared, artifactPath);
    return updateJob(db, row, "ready", prepared.setId);
  });
  return { ready, prepared };
}
export function locateSyntheticActivationInputs(db: Database.Database, inputs: SnapshotPreparationInputs): SnapshotPreparationInputs {
  const relocated = locations.get(db);
  if (!relocated) return structuredClone(inputs);
  const move = (generation: NonNullable<SnapshotPreparationInputs["candidate"]>) => ({ ...generation,
    path: Object.hasOwn(relocated.generations, generation.generationId) ? relocated.generations[generation.generationId]! : generation.path });
  return { ...structuredClone(inputs), bundleDirectory: relocated.bundleDirectory,
    candidate: inputs.candidate ? move(inputs.candidate) : null, retained: inputs.retained.map(move) };
}
export async function captureSyntheticActivationSnapshot(db: Database.Database, bundleDirectory: string) {
  const { bundle, manifestHash } = await origin(db, bundleDirectory);
  return db.transaction(() => capture(db, bundle, manifestHash))();
}
export async function validateSyntheticActivationSet(db: Database.Database, setId: string): Promise<ActivationPreparation> {
  const row = db.prepare("SELECT * FROM catalog_dependency_sets WHERE set_id=?").get(setId) as
    { generation_id: string; body_json: string; artifact_path: string | null } | undefined;
  assert(row, "Missing registered dependency set");
  const stored = JSON.parse(row.body_json) as ActivationPreparation;
  const { setId: id, ...body } = stored;
  assert.equal(stored.format, activationPreparationFormat);
  assert.equal(id, setId);
  assert.equal(hash(body), id, "Registered preparation altered");
  assert.equal(row.generation_id, stored.dependencies.candidateGenerationId);
  await origin(db, stored.inputs.bundleDirectory);
  if (row.artifact_path) {
    const artifactPath = locations.get(db)?.artifacts[setId] ?? row.artifact_path;
    const info = await lstat(artifactPath);
    assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Preparation must be a regular unlinked file");
    const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
    assert.equal(normalize(await realpath(artifactPath)), normalize(resolve(artifactPath)), "Preparation path traverses a link");
    assert.deepEqual(JSON.parse(await readFile(artifactPath, "utf8")), stored, "Published preparation altered");
  }
  assert.deepEqual(await resolveSyntheticSnapshotDependencies(locateSyntheticActivationInputs(db, stored.inputs), stored.snapshot.inventory), stored.dependencies,
    "Registered dependencies are stale");
  return stored;
}
const validateSet = validateSyntheticActivationSet;
export async function activateSyntheticCatalog(db: Database.Database, ready: JobTicket, hook?: CoordinatorHook) {
  const row = job(db, ready, "ready");
  const prepared = await validateSet(db, row.set_id!);
  callHook(hook, "after-validation");
  const committed = mutate(db, () => {
    const row = job(db, ready, "ready");
    assert.equal(row.set_id, prepared.setId);
    assert.equal(prepared.jobId, ready.jobId);
    assert.equal(prepared.jobToken, ready.jobToken);
    assert.deepEqual(current(db), prepared.expected, "Stale activation switch");
    // Reserve switch, smoke resolution, one safe fallback and a final fail-closed transition.
    assert(BigInt(prepared.expected.activation.activationSequence) <= maximumReferenceEpoch - 4n, "Activation sequence capacity exhausted");
    assert(BigInt(prepared.expected.reference.gateRevision) <= maximumReferenceEpoch - 3n, "Writer gate capacity exhausted");
    assert(row.revision <= maximumReferenceEpoch - 3n, "Activation job capacity exhausted");
    db.prepare(`UPDATE catalog_activation_control SET previous_generation=active_generation,previous_set=active_set,previous_job=active_job,
      active_generation=?,active_set=?,active_job=?,activation_sequence=activation_sequence+1,switched_epoch=?,state='pending-smoke' WHERE id=1`)
      .run(prepared.dependencies.candidateGenerationId, prepared.setId, ready.jobId, BigInt(prepared.expected.reference.referenceEpoch));
    const pending = updateJob(db, row, "pending-smoke");
    changeSyntheticWriterGateInTransaction(db, prepared.expected.reference, "pending-smoke");
    callHook(hook, "before-switch-commit");
    return { ticket: pending, expected: current(db) };
  });
  callHook(hook, "after-switch-commit");
  return committed;
}
export function cancelSyntheticActivationJob(db: Database.Database, expected: JobTicket) {
  return mutate(db, () => {
    const row = db.prepare("SELECT * FROM catalog_activation_jobs WHERE job_id=?").safeIntegers().get(expected.jobId) as JobRow | undefined;
    assert(row && row.job_token === expected.jobToken && /^(0|[1-9]\d*)$/u.test(expected.revision)
      && BigInt(expected.revision) <= row.revision, "Stale activation job token");
    if (row.status === "preparing" || row.status === "ready") {
      job(db, expected);
      return { outcome: "cancelled", ticket: updateJob(db, row, "cancelled") };
    }
    // A late cancel normally carries the worker's pre-commit revision. Authenticate the job
    // identity, then report its durable outcome without pretending that commit was cancelled.
    return { outcome: row.status === "cancelled" ? "cancelled" : `committed-${row.status}`, ticket: ticket(row) };
  });
}
export function readHealthySyntheticSelection(db: Database.Database, allowEmpty = false) {
  return db.transaction(() => {
    assertCoherent(db);
    const state = current(db);
    assert.equal(state.activation.state, "healthy", "Synthetic catalog temporarily unavailable");
    assert(allowEmpty || (state.activation.activeGenerationId && state.activation.activeSetId), "No synthetic catalog active");
    return state;
  })();
}

export interface SmokeResult { outcome: "healthy" | "rolled-back" | "blocked"; expected: ExpectedActivation; ticket: JobTicket }
// Smoke is deterministic file/schema/dependency verification. Optional hooks inject tests; they
// never stand in for validation. Recovery re-reads all state after async work and CASes under IMMEDIATE.
export async function resolveSyntheticActivationSmoke(db: Database.Database, expected: ExpectedActivation,
  hook?: CoordinatorHook): Promise<SmokeResult> {
  assert(!db.inTransaction, "Smoke must run outside a transaction");
  assert.deepEqual(current(db), expected, "Stale smoke token");
  const state = expected.activation;
  assert(state.activeJobId && state.activeSetId && (state.state === "pending-smoke" || state.state === "healthy"), "No resolvable activation smoke");
  const row = db.prepare("SELECT * FROM catalog_activation_jobs WHERE job_id=?").safeIntegers().get(state.activeJobId) as JobRow;
  const smokeTicket = ticket(row);
  let failure: string | null = null;
  let fallbackValid = false;
  try { await validateSet(db, state.activeSetId); }
  catch (error) { failure = error instanceof Error ? error.message : "Synthetic catalog smoke failed"; }
  if (failure && state.previousSetId && expected.reference.referenceEpoch === state.switchedEpoch) {
    try {
      if (state.previousJobId) {
        const previous = db.prepare("SELECT status FROM catalog_activation_jobs WHERE job_id=?").get(state.previousJobId) as { status: string };
        assert.equal(previous.status, "healthy", "Previous generation was not healthy");
      }
      const fallback = await validateSet(db, state.previousSetId);
      // Old mappings must cover the complete current reference closure, including registry keys.
      const { bundle, manifestHash } = await origin(db, fallback.inputs.bundleDirectory);
      const snapshot = db.transaction(() => capture(db, bundle, manifestHash))();
      const keys = new Set(fallback.dependencies.mappings.map(mapping => JSON.stringify([mapping.family, mapping.key])));
      assert(snapshot.inventory.requirements.every(requirement => keys.has(JSON.stringify([requirement.family, requirement.key]))),
        "Previous dependency set does not cover current references");
      fallbackValid = true;
    } catch { fallbackValid = false; }
  }
  const result = mutate(db, () => {
    assert.deepEqual(current(db), expected, "Stale smoke token");
    const row = job(db, smokeTicket, state.state);
    const outcome = failure === null ? "healthy" : fallbackValid ? "rolled-back" : "blocked";
    if (outcome === "healthy" && state.state === "healthy")
      return { outcome: "healthy" as const, expected: current(db), ticket: smokeTicket };
    if (outcome === "rolled-back") {
      db.prepare(`UPDATE catalog_activation_control SET active_generation=previous_generation,active_set=previous_set,active_job=previous_job,
        previous_generation=active_generation,previous_set=active_set,previous_job=active_job,
        activation_sequence=activation_sequence+1,state='healthy' WHERE id=1`).run();
    } else {
      db.prepare("UPDATE catalog_activation_control SET state=?,activation_sequence=activation_sequence+1 WHERE id=1")
        .run(outcome === "healthy" ? "healthy" : "blocked");
    }
    const updated = updateJob(db, row, outcome, row.set_id, failure);
    changeSyntheticWriterGateInTransaction(db, expected.reference, outcome === "blocked" ? "blocked" : "healthy");
    callHook(hook, "before-smoke-commit");
    return { outcome: outcome as SmokeResult["outcome"], expected: current(db), ticket: updated };
  });
  callHook(hook, "after-smoke-commit");
  return result;
}

// 5H.2: prepare evidence outside the user write lock, then atomically publish
// registry rows, user history/head and the new immutable dependency selection.
async function currentReferencePins(db: Database.Database, setId: string | null): Promise<NonNullable<SnapshotPreparationInputs["referencePins"]>> {
  if (!setId) return [];
  const old = await validateSet(db, setId);
  return old.dependencies.mappings.flatMap(mapping => mapping.family === "image" || mapping.family === "source"
    ? [{ family: mapping.family, key: mapping.key, generationId: mapping.generationId }] : []);
}
export async function prepareSyntheticUserWrite(db: Database.Database, expected: ExpectedActivation, registry: CatalogRegistryRows, directory: string) {
  assert(!db.inTransaction, "Preparation must start outside a transaction");
  assert.deepEqual(current(db), expected, "Stale catalog user-write review");
  assert.equal(expected.activation.state, "healthy", "Catalog-dependent writers are gated");
  assert(expected.activation.activeSetId, "No active dependency set");
  const active = await validateSet(db, expected.activation.activeSetId);
  const inputs = locateSyntheticActivationInputs(db, active.inputs);
  inputs.referencePins = await currentReferencePins(db, expected.activation.activeSetId);
  const { bundle, manifestHash } = await origin(db, inputs.bundleDirectory);
  const snapshot = db.transaction(() => {
    assert.deepEqual(current(db), expected, "Stale catalog user-write review");
    return capture(db, bundle, manifestHash);
  })();
  const requirements = snapshot.inventory.requirements;
  function add(family: typeof requirements[number]["family"], key: (string | number)[]) {
    if (!requirements.some(item => item.family === family && JSON.stringify(item.key) === JSON.stringify(key))) {
      requirements.push({ family, key, references: [] });
      return true;
    }
    return false;
  }
  for (const id of registry.oracles) add("oracle", [id]);
  for (const row of registry.printings) { add("printing", [row.printing_id]); if (row.oracle_id) add("printing-oracle", [row.printing_id, row.oracle_id]); }
  for (const row of registry.finishes) add("finish", [row.printing_id, row.finish]);
  for (const row of registry.sources ?? []) {
    const key = [row.source_snapshot_id];
    if (add("source", key)) inputs.referencePins!.push({ family: "source", key, generationId: expected.activation.activeGenerationId! });
  }
  // This records the pre-write snapshot plus anticipated registry requirements,
  // not a claim that future rows or UUIDs have already been written.
  snapshot.inventory.scope = "planned-synthetic-user-write-v1";
  const { inventorySha256: _oldHash, ...inventoryBody } = snapshot.inventory;
  snapshot.inventory.inventorySha256 = hash(inventoryBody);
  let dependencies = await resolveSyntheticSnapshotDependencies(inputs, snapshot.inventory);
  let addedImage = false;
  for (const row of registry.images) {
    const key = [row.printing_id, row.face_index];
    if (!add("image", key)) continue;
    // Printing children come from the same selected component as their parent,
    // including printings supplied by retained display fallback.
    const parent = dependencies.mappings.find(mapping => mapping.family === "printing" && mapping.key[0] === row.printing_id);
    assert(parent, "Artwork requires a prepared printing reference");
    inputs.referencePins!.push({ family: "image", key, generationId: parent.generationId });
    addedImage = true;
  }
  if (addedImage) {
    const { inventorySha256: _beforeImages, ...withImages } = snapshot.inventory;
    snapshot.inventory.inventorySha256 = hash(withImages);
    dependencies = await resolveSyntheticSnapshotDependencies(inputs, snapshot.inventory);
  }
  const prepared = preparation({ format: activationPreparationFormat, jobId: null, jobToken: null, expected, snapshot, inputs, dependencies });
  const artifactPath = await publish(prepared, directory);
  return { prepared, artifactPath };
}
export async function commitSyntheticUserWrite<T>(db: Database.Database, pending: Awaited<ReturnType<typeof prepareSyntheticUserWrite>>, work: () => T): Promise<T> {
  assert(!db.inTransaction, "Commit verification must start outside a transaction");
  const { prepared, artifactPath } = pending;
  const { setId, ...body } = prepared;
  assert.equal(prepared.format, activationPreparationFormat);
  assert.equal(hash(body), setId, "User-write preparation altered");
  const info = await lstat(artifactPath);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Preparation must be a regular unlinked file");
  const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  assert.equal(normalize(await realpath(artifactPath)), normalize(resolve(artifactPath)), "Preparation path traverses a link");
  await origin(db, prepared.inputs.bundleDirectory);
  assert.deepEqual(JSON.parse(await readFile(artifactPath, "utf8")), prepared, "Published user-write preparation altered");
  assert.deepEqual(await resolveSyntheticSnapshotDependencies(prepared.inputs, prepared.snapshot.inventory), prepared.dependencies, "User-write dependencies changed");
  return mutate(db, () => {
    assert.deepEqual(current(db), prepared.expected, "Stale catalog user-write review");
    assert.equal(prepared.expected.reference.gateState, "healthy", "Catalog-dependent writers are gated");
    const result = work();
    assert(!(result !== null && (typeof result === "object" || typeof result === "function") && "then" in result), "User writes must be synchronous");
    const references = readSyntheticReferences(db, snapshotControlTables);
    const keys = new Set(prepared.dependencies.mappings.map(mapping => JSON.stringify([mapping.family, mapping.key])));
    assert(references.requirements.every(item => keys.has(JSON.stringify([item.family, item.key]))), "User write introduced an unprepared reference");
    assert.deepEqual(db.pragma("foreign_key_check"), [], "User write violated foreign keys");
    if (readReferenceToken(db).referenceEpoch === prepared.expected.reference.referenceEpoch) return result;
    storeSet(db, prepared, artifactPath);
    const jobId = randomUUID();
    db.prepare("INSERT INTO catalog_activation_jobs VALUES (?,?,0,'healthy',?,?,'guarded user write')")
      .run(jobId, randomUUID(), JSON.stringify(prepared.expected), prepared.setId);
    db.prepare("UPDATE catalog_activation_control SET active_set=?,active_job=?,activation_sequence=activation_sequence+1 WHERE id=1")
      .run(prepared.setId, jobId);
    return result;
  });
}
