// Slice 5C: destination-only synthetic epoch store. No production migration or catalog activation.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFile, mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { assertDatabaseIntegrity, sha256File } from "../src/backup.js";
import { userTables } from "./catalog-migration-audit.js";
import { splitBundleManifestName, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";

export const epochStoreFormat = "mtg-tool-synthetic-reference-epochs-v1";
export const referenceWriterTables = [...userTables, "catalog_sources", "catalog_oracle_identities",
  "catalog_printing_identities", "catalog_finish_identities", "catalog_image_identities"] as const;
export const maximumReferenceEpoch = 9223372036854775807n;
export type WriterGate = "healthy" | "pending-smoke" | "blocked";
export interface SyntheticEpochStore { kind: typeof epochStoreFormat; path: string; storeId: string }
export interface ReferenceToken { storeId: string; referenceEpoch: string; gateRevision: string; gateState: WriterGate }
const controlAuthorization = new WeakMap<Database.Database, { allowed: boolean }>();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const canonicalSql = (value: string) => value.trim().replace(/;\s*$/u, "").replace(/\s+/gu, " ");
interface Trigger { name: string; sql: string }
export interface EpochSchemaExtension {
  tables: readonly string[];
  triggers: readonly Trigger[];
  validate(database: Database.Database): void;
}

function epochTriggers(): Trigger[] {
  const triggers: Trigger[] = [];
  for (const table of referenceWriterTables) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const prefix = `epoch_v1_${table}_${operation.toLowerCase()}`;
      triggers.push({ name: `${prefix}_gate`, sql: `CREATE TRIGGER "${prefix}_gate" BEFORE ${operation} ON "${table}" BEGIN
        SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control) != 1
          THEN RAISE(ABORT,'Missing reference control') END;
        SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys) != 1
          OR (SELECT recursive_triggers FROM pragma_recursive_triggers) != 1
          THEN RAISE(ABORT,'Required writer pragmas disabled') END;
        SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1) != 'healthy'
          THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
        SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1) >= ${maximumReferenceEpoch}
          THEN RAISE(ABORT,'Reference epoch exhausted') END;
      END` });
      triggers.push({ name: `${prefix}_advance`, sql: `CREATE TRIGGER "${prefix}_advance" AFTER ${operation} ON "${table}" BEGIN
        UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
      END` });
    }
  }
  for (const table of ["catalog_epoch_metadata", "experimental_conversion_metadata"]) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const name = `epoch_v1_${table}_${operation.toLowerCase()}_immutable`;
      triggers.push({ name, sql: `CREATE TRIGGER "${name}" BEFORE ${operation} ON "${table}" BEGIN
        SELECT RAISE(ABORT,'Epoch-store metadata is immutable'); END` });
    }
  }
  for (const operation of ["UPDATE", "DELETE"]) {
    const name = `epoch_v1_catalog_sources_${operation.toLowerCase()}_immutable`;
    triggers.push({ name, sql: `CREATE TRIGGER "${name}" BEFORE ${operation} ON catalog_sources BEGIN
      SELECT RAISE(ABORT,'Catalog source provenance is immutable'); END` });
  }
  triggers.push({ name: "epoch_v1_control_update", sql: `CREATE TRIGGER epoch_v1_control_update
    BEFORE UPDATE ON catalog_reference_control BEGIN
      SELECT CASE
        WHEN NEW.id=OLD.id AND NEW.store_id=OLD.store_id AND OLD.gate_state='healthy'
          AND OLD.reference_epoch < ${maximumReferenceEpoch} AND NEW.reference_epoch=OLD.reference_epoch+1
          AND NEW.gate_state=OLD.gate_state AND NEW.gate_revision=OLD.gate_revision THEN 0
        WHEN epoch_gate_authorized()=1 AND NEW.id=OLD.id AND NEW.store_id=OLD.store_id
          AND NEW.reference_epoch=OLD.reference_epoch AND OLD.gate_revision < ${maximumReferenceEpoch}
          AND NEW.gate_revision=OLD.gate_revision+1 THEN 0
        ELSE RAISE(ABORT,'Invalid reference-control mutation') END;
    END` });
  for (const operation of ["INSERT", "DELETE"]) {
    const name = `epoch_v1_control_${operation.toLowerCase()}`;
    triggers.push({ name, sql: `CREATE TRIGGER "${name}" BEFORE ${operation} ON catalog_reference_control BEGIN
      SELECT RAISE(ABORT,'Reference control cannot be replaced'); END` });
  }
  return triggers;
}

function triggers(database: Database.Database): Trigger[] {
  return database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Trigger[];
}

function schemaHash(database: Database.Database, excluded: readonly string[] = []): string {
  const objects = database.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
    WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name`).all() as
    { type: string; name: string; tbl_name: string; sql: string }[];
  return hash(objects.filter(row => !excluded.includes(row.tbl_name)).map(({ type, name, sql }) => ({ type, name, sql })));
}

function assertEpochSchema(database: Database.Database, handle: SyntheticEpochStore, extension?: EpochSchemaExtension) {
  assert.equal(handle.kind, epochStoreFormat, "Expected synthetic epoch-store handle");
  const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]).map(row => row.name).sort();
  assert.deepEqual(tables, [...referenceWriterTables, "experimental_conversion_metadata", "catalog_epoch_metadata",
    "catalog_reference_control", ...(extension?.tables ?? [])].sort(), "Unclassified epoch-store table");
  const metadata = Object.fromEntries((database.prepare("SELECT key,value FROM catalog_epoch_metadata").all() as
    { key: string; value: string }[]).map(row => [row.key, row.value]));
  assert.equal(metadata.format, epochStoreFormat, "Unsupported epoch-store format");
  assert.equal(metadata.store_id, handle.storeId, "Epoch-store identity mismatch");
  assert.equal(metadata.schema_sha256, schemaHash(database, extension?.tables), "Epoch-store schema changed");
  const actual = triggers(database);
  const expected = [...epochTriggers(), ...(extension?.triggers ?? [])];
  for (const trigger of expected) {
    assert.equal(canonicalSql(actual.find(row => row.name === trigger.name)?.sql ?? ""), canonicalSql(trigger.sql),
      `Missing or changed epoch trigger: ${trigger.name}`);
  }
  const original = actual.filter(row => !expected.some(trigger => trigger.name === row.name));
  assert.equal(original.length, 6, "Immutable-history trigger coverage changed");
  assert.equal(hash(original.map(row => ({ name: row.name, sql: canonicalSql(row.sql) }))), metadata.original_triggers_sha256,
    "Immutable-history trigger definitions changed");
  assert.equal(actual.length, expected.length + original.length, "Unclassified epoch trigger");
  assertDatabaseIntegrity(database);
  const state = readReferenceToken(database);
  assert.equal(state.storeId, handle.storeId);
  extension?.validate(database);
}

export function openSyntheticEpochStore(handle: SyntheticEpochStore, extension?: EpochSchemaExtension, readonly = false): Database.Database {
  const database = new Database(handle.path, { fileMustExist: true, readonly });
  try {
    database.pragma("foreign_keys=ON");
    database.pragma("recursive_triggers=ON");
    const authorization = { allowed: false };
    controlAuthorization.set(database, authorization);
    database.function("epoch_gate_authorized", () => authorization.allowed ? 1 : 0);
    assertEpochSchema(database, handle, extension);
    return database;
  } catch (error) { database.close(); throw error; }
}

export function readReferenceToken(database: Database.Database): ReferenceToken {
  const rows = database.prepare("SELECT store_id,reference_epoch,gate_revision,gate_state FROM catalog_reference_control WHERE id=1")
    .safeIntegers().all() as { store_id: string; reference_epoch: bigint; gate_revision: bigint; gate_state: WriterGate }[];
  assert.equal(rows.length, 1, "Missing reference control");
  const row = rows[0]!;
  for (const value of [row.reference_epoch, row.gate_revision]) {
    assert(typeof value === "bigint" && value >= 0n && value <= maximumReferenceEpoch, "Invalid reference control counter");
  }
  assert(["healthy", "pending-smoke", "blocked"].includes(row.gate_state), "Invalid writer gate state");
  return { storeId: row.store_id, referenceEpoch: row.reference_epoch.toString(), gateRevision: row.gate_revision.toString(), gateState: row.gate_state };
}

function assertToken(database: Database.Database, expected: ReferenceToken) {
  assert.deepEqual(readReferenceToken(database), expected, "Stale reference or gate token");
}

export function withExpectedReferenceToken<T>(database: Database.Database, expected: ReferenceToken, work: () => T): T {
  assert(!database.inTransaction, "Expected a top-level IMMEDIATE transaction");
  return database.transaction(() => {
    assertToken(database, expected);
    assert.equal(expected.gateState, "healthy", "Catalog-dependent writers are gated");
    const result = work();
    assert(!(result !== null && (typeof result === "object" || typeof result === "function")
      && "then" in result), "Reference-token work must be synchronous");
    return result;
  }).immediate();
}

export function transitionSyntheticWriterGate(database: Database.Database, expected: ReferenceToken, state: WriterGate): ReferenceToken {
  assert(!database.inTransaction, "Expected a top-level IMMEDIATE transaction");
  return database.transaction(() => changeSyntheticWriterGateInTransaction(database, expected, state)).immediate();
}

// 5D couples the gate change to head/job/sequence writes in one existing IMMEDIATE transaction.
export function changeSyntheticWriterGateInTransaction(database: Database.Database, expected: ReferenceToken, state: WriterGate): ReferenceToken {
  assert(["healthy", "pending-smoke", "blocked"].includes(state), "Unsupported writer gate state");
  assert(database.inTransaction, "Expected an existing gate transaction");
  const authorization = controlAuthorization.get(database);
  assert(authorization, "Expected controlled synthetic epoch connection");
  assertToken(database, expected);
  if (expected.gateState === state) return readReferenceToken(database);
  authorization.allowed = true;
  try {
    database.prepare("UPDATE catalog_reference_control SET gate_state=?,gate_revision=gate_revision+1 WHERE id=1").run(state);
  } finally { authorization.allowed = false; }
  return readReferenceToken(database);
}

export async function createSyntheticEpochStore(bundleDirectory: string, destination: string): Promise<SyntheticEpochStore> {
  const bundle = await validateSyntheticSplitBundle(bundleDirectory);
  const manifestSha256 = await sha256File(join(bundleDirectory, splitBundleManifestName));
  await mkdir(destination);
  const path = join(destination, "user.sqlite");
  const handle: SyntheticEpochStore = { kind: epochStoreFormat, path, storeId: randomUUID() };
  await copyFile(join(bundleDirectory, ...bundle.user.path.split("/")), path, constants.COPYFILE_EXCL);
  assert.equal(await sha256File(path), bundle.user.sha256, "Copied user store changed");
  const database = new Database(path);
  try {
    const original = triggers(database);
    assert.equal(original.length, 6, "Expected original immutable-history guards");
    database.pragma("foreign_keys=ON");
    database.pragma("recursive_triggers=ON");
    database.transaction(() => {
      database.exec(`CREATE TABLE catalog_epoch_metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY CHECK(id=1), store_id TEXT NOT NULL,
          reference_epoch INTEGER NOT NULL CHECK(typeof(reference_epoch)='integer' AND reference_epoch>=0),
          gate_revision INTEGER NOT NULL CHECK(typeof(gate_revision)='integer' AND gate_revision>=0),
          gate_state TEXT NOT NULL CHECK(gate_state IN ('healthy','pending-smoke','blocked')));
      `);
      database.prepare("INSERT INTO catalog_reference_control VALUES (1,?,0,0,'healthy')").run(handle.storeId);
      const insert = database.prepare("INSERT INTO catalog_epoch_metadata VALUES (?,?)");
      for (const [key, value] of Object.entries({ format: epochStoreFormat, store_id: handle.storeId,
        origin_user_sha256: bundle.user.sha256, origin_bundle_sha256: manifestSha256,
        schema_sha256: schemaHash(database),
        original_triggers_sha256: hash(original.map(row => ({ name: row.name, sql: canonicalSql(row.sql) }))),
      })) insert.run(key, value);
      for (const trigger of epochTriggers()) database.exec(trigger.sql);
    })();
    database.pragma("journal_mode=WAL");
  } finally { database.close(); }
  const checked = openSyntheticEpochStore(handle);
  checked.close();
  assert.deepEqual(await validateSyntheticSplitBundle(bundleDirectory), bundle, "Source bundle changed during creation");
  assert.equal(await sha256File(join(bundleDirectory, splitBundleManifestName)), manifestSha256);
  const file = await open(path, process.platform === "win32" ? "r+" : "r");
  try { await file.sync(); } finally { await file.close(); }
  await writeFile(join(destination, "epoch-store.json"), `${JSON.stringify({ format: epochStoreFormat, storeId: handle.storeId,
    originBundleSha256: manifestSha256, originUserSha256: bundle.user.sha256, activationSequence: { state: "unavailable" },
  }, null, 2)}\n`, { flag: "wx" });
  return handle;
}
