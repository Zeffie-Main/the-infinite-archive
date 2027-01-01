import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";
import type Database from "better-sqlite3";
import { assertDatabaseIntegrity } from "./backup.js";

export const productionStoreFormat = "mtg-tool-catalog-store-v1";
export const catalogUserTables = [
  "import_batches",
  "import_rows",
  "inventory_lots",
  "collection_sources",
  "collection_snapshots",
  "collection_source_heads",
  "collection_snapshot_lots",
  "decks",
  "deck_versions",
  "deck_heads",
  "deck_entries",
  "deck_presentations",
  "commander_rules_profiles",
  "commander_rules_profile_heads",
] as const;
export const catalogRegistryTables = [
  "catalog_sources",
  "catalog_oracle_identities",
  "catalog_printing_identities",
  "catalog_finish_identities",
  "catalog_image_identities",
] as const;
export const convertedUserMetadataTables = [
  "conversion_metadata",
  "conversion_copy_progress",
  "conversion_schema",
] as const;
export const maximumCatalogCounter = 9223372036854775807n;
export type CatalogWriterGate = "healthy" | "pending-smoke" | "blocked";
export interface CatalogReferenceToken {
  storeId: string;
  referenceEpoch: string;
  gateRevision: string;
  gateState: CatalogWriterGate;
}
export interface CatalogReferenceControlIdentity {
  format: typeof productionStoreFormat;
  storeId: string;
  originUserSha256: string;
  schemaSha256: string;
}
/** The owning control format supplies exact extra DDL; stored metadata cannot extend it. */
export interface CatalogControlExtension {
  readonly tables: readonly string[];
  install(db: Database.Database): void;
  validate(db: Database.Database): void;
}
const permissions = new WeakMap<Database.Database, { allowed: boolean }>();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const counters = ["reference_epoch", "gate_revision"] as const;

/** Exact tables, indexes and triggers; no self-reported schema hash grants authority. */
export function catalogSchemaSha256(db: Database.Database): string {
  return hash(
    db
      .prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name`)
      .all(),
  );
}

function names(db: Database.Database) {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {
      name: string;
    }[]
  )
    .map((row) => row.name)
    .sort();
}
const userTables = [...catalogUserTables, ...catalogRegistryTables, ...convertedUserMetadataTables];

export function hasCommanderProfileActivationStorage(db: Database.Database): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='commander_profile_activations'").get() !==
    undefined
  );
}

/** Coordinator evidence has no catalog dependencies and does not advance the reference epoch. */
export function installCommanderProfileActivationStorage(db: Database.Database): void {
  db.exec(`CREATE TABLE commander_profile_activations (
    attempt_id TEXT PRIMARY KEY NOT NULL,
    intent_json TEXT NOT NULL,
    committed_date TEXT,
    receipt TEXT,
    CONSTRAINT commander_profile_activations_receipt_check CHECK(receipt IS NULL OR
      (receipt = 'not-applied' AND committed_date IS NULL) OR
      (receipt IN ('applied', 'already-applied') AND committed_date IS NOT NULL))
  );
  CREATE UNIQUE INDEX commander_profile_activations_pending_idx
    ON commander_profile_activations ((1)) WHERE receipt IS NULL;`);
}
/** The rule every format column has now: a slug of 1 to 100 lowercase letters, digits and hyphens. */
const formatCheck = (table: string) =>
  `CONSTRAINT "${table}_format_check" CHECK(length("${table}"."format") between 1 and 100 and "${table}"."format" not glob '*[^a-z0-9-]*')`;
/** Every format check deck_versions has ever been created with, newest first. */
const historicalDeckFormatChecks = [
  "IN ('commander-paper-multiplayer','no-format')",
  "in ('commander-paper-multiplayer', 'no-format')",
  "= 'commander-paper-multiplayer'",
].map((rule) => `CONSTRAINT "deck_versions_format_check" CHECK("deck_versions"."format" ${rule})`);
const deckVersionsSql = (db: Database.Database) =>
  String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='deck_versions'").pluck().get());

/** True once a deck version can be saved in any format. */
export function hasOpenDeckFormats(db: Database.Database): boolean {
  return deckVersionsSql(db).includes(formatCheck("deck_versions"));
}

export function hasNoFormatDeckCheck(db: Database.Database): boolean {
  return deckVersionsSql(db).includes("'no-format'") || hasOpenDeckFormats(db);
}

/**
 * Rebuilds only deck_versions so a selected store can accept versions of any format.
 * Caller must disable foreign-key enforcement first: the RESTRICT children prevent
 * a parent drop otherwise. The caller checks integrity before committing.
 */
export function enableCurrentDeckFormat(db: Database.Database): void {
  const objects = db
    .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name")
    .all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const table = objects.find((object) => object.type === "table" && object.name === "deck_versions");
  assert(table, "Missing deck_versions table");
  if (hasOpenDeckFormats(db)) return;
  const historical = historicalDeckFormatChecks.find((check) => table.sql.includes(check));
  assert(historical, "Unsupported deck-version format constraint");
  const widened = table.sql.replace(historical, formatCheck("deck_versions"));
  const dependents = objects.filter((object) => object.type !== "table" && object.tbl_name === "deck_versions");
  const indexing = dependents.filter((object) => object.type === "index");
  const dependentTriggers = dependents.filter((object) => object.type === "trigger");
  const referencingTriggers = objects.filter(
    (object) =>
      object.type === "trigger" && object.tbl_name !== "deck_versions" && object.sql.includes("deck_versions"),
  );
  db.exec("CREATE TEMP TABLE compat_deck_versions AS SELECT rowid AS compat_rowid,* FROM deck_versions");
  for (const trigger of referencingTriggers) db.exec(`DROP TRIGGER ${quote(trigger.name)}`);
  db.exec("DROP TABLE deck_versions");
  db.exec(widened);
  // The self-referential (deck_id,id) FK needs its unique parent key before the copy.
  for (const object of indexing) db.exec(object.sql);
  const columns = (db.prepare("PRAGMA table_info(deck_versions)").all() as { name: string }[]).map((row) =>
    quote(row.name),
  );
  db.exec(
    `INSERT INTO deck_versions (rowid,${columns.join(",")}) SELECT compat_rowid,${columns.join(",")} FROM compat_deck_versions ORDER BY compat_rowid`,
  );
  for (const object of dependentTriggers) db.exec(object.sql);
  for (const trigger of referencingTriggers) db.exec(trigger.sql);
  db.exec("DROP TABLE compat_deck_versions");
}

const profileFormatTables = ["commander_rules_profiles", "commander_rules_profile_heads"];
/** Every format check a store has ever been created with, newest first. */
const historicalProfileFormatChecks = [
  "IN ('commander','commander-paper-multiplayer')",
  "= 'commander-paper-multiplayer'",
  "= 'commander'",
].map((rule) => (table: string) => `CONSTRAINT "${table}_format_check" CHECK("${table}"."format" ${rule})`);

/** True once both profile tables accept a profile of any format, not only Commander. */
export function hasRulesProfileFormats(db: Database.Database): boolean {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck();
  return profileFormatTables.every((table) => String(definition.get(table)).includes(formatCheck(table)));
}

/** Rebuilds the two profile tables so they accept every format; keeps each historical pin, rowid, index and trigger. */
export function enableRulesProfileFormats(db: Database.Database): void {
  if (hasRulesProfileFormats(db)) return;
  const tables = profileFormatTables;
  const objects = db
    .prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name")
    .all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const definitions = tables.map((table) => {
    const sql = objects.find((object) => object.type === "table" && object.name === table)?.sql;
    assert(sql, "Missing Commander profile table");
    const historical = historicalProfileFormatChecks.find((check) => sql.includes(check(table)));
    assert(historical, "Unsupported Commander profile format constraint");
    return { table, sql, historical };
  });
  assert.equal(definitions[0]!.historical, definitions[1]!.historical, "Mixed Commander profile format constraints");
  for (const { table } of definitions) {
    db.exec(`CREATE TEMP TABLE ${quote(`compat_${table}`)} AS SELECT rowid AS compat_rowid,* FROM ${quote(table)}`);
  }
  db.exec("DROP TABLE commander_rules_profile_heads; DROP TABLE commander_rules_profiles");
  for (const { table, sql, historical } of definitions) {
    db.exec(sql.replace(historical(table), formatCheck(table)));
    const columns = (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[]).map((row) =>
      quote(row.name),
    );
    db.exec(
      `INSERT INTO ${quote(table)} (rowid,${columns.join(",")}) SELECT compat_rowid,${columns.join(",")} FROM ${quote(`compat_${table}`)} ORDER BY compat_rowid`,
    );
    db.exec(`DROP TABLE ${quote(`compat_${table}`)}`);
  }
  for (const object of objects.filter((object) => tables.includes(object.tbl_name) && object.type !== "table"))
    db.exec(object.sql);
  assertDatabaseIntegrity(db);
}

export function readCatalogReferenceToken(db: Database.Database): CatalogReferenceToken {
  const rows = db.prepare("SELECT * FROM catalog_reference_control WHERE id=1").safeIntegers().all() as {
    store_id: string;
    reference_epoch: bigint;
    gate_revision: bigint;
    gate_state: CatalogWriterGate;
  }[];
  assert.equal(rows.length, 1, "Missing catalog reference control");
  const row = rows[0]!;
  for (const key of counters)
    assert(
      typeof row[key] === "bigint" && row[key] >= 0n && row[key] <= maximumCatalogCounter,
      "Invalid catalog reference counter",
    );
  assert(["healthy", "pending-smoke", "blocked"].includes(row.gate_state), "Invalid catalog writer gate");
  assert(row.store_id, "Missing catalog store identity");
  return {
    storeId: row.store_id,
    referenceEpoch: String(row.reference_epoch),
    gateRevision: String(row.gate_revision),
    gateState: row.gate_state,
  };
}

/** Only a fully reconciled, newly copied conversion user file may be initialized. */
export function installCatalogReferenceControl(
  db: Database.Database,
  input: {
    storeId: string;
    originUserSha256: string;
    originSchemaSha256: string;
    initialGate?: "blocked";
  },
  extension?: CatalogControlExtension,
): CatalogReferenceControlIdentity {
  assert(!db.inTransaction && !db.readonly, "Catalog control initialization requires an owned writable copy");
  assert(input.storeId && /^[a-f0-9]{64}$/u.test(input.originUserSha256), "Invalid catalog origin identity");
  assert.equal(catalogSchemaSha256(db), input.originSchemaSha256, "Copied conversion schema changed");
  assert.deepEqual(names(db), [...userTables].sort(), "Unsupported production conversion user tables");
  assertDatabaseIntegrity(db);
  db.pragma("foreign_keys=ON");
  db.pragma("recursive_triggers=ON");
  db.pragma("synchronous=FULL");
  const install = db.transaction(() => {
    enableRulesProfileFormats(db);
    enableCurrentDeckFormat(db);
    installCommanderProfileActivationStorage(db);
    db.exec(`CREATE TABLE catalog_store_metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
      CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY CHECK(id=1),store_id TEXT NOT NULL,
        reference_epoch INTEGER NOT NULL CHECK(typeof(reference_epoch)='integer' AND reference_epoch>=0),
        gate_revision INTEGER NOT NULL CHECK(typeof(gate_revision)='integer' AND gate_revision>=0),
        gate_state TEXT NOT NULL CHECK(gate_state IN ('healthy','pending-smoke','blocked')))`);
    const insert = db.prepare("INSERT INTO catalog_store_metadata VALUES (?,?)");
    for (const [key, value] of Object.entries({
      format: productionStoreFormat,
      store_id: input.storeId,
      origin_user_sha256: input.originUserSha256,
      user_schema_version: "1",
    }))
      insert.run(key, value);
    assert(input.initialGate === undefined || input.initialGate === "blocked", "Unsupported initial catalog gate");
    db.prepare("INSERT INTO catalog_reference_control VALUES(1,?,0,0,?)").run(
      input.storeId,
      input.initialGate ?? "healthy",
    );
    for (const table of [...catalogUserTables, ...catalogRegistryTables]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const prefix = `production_reference_v1_${table}_${operation.toLowerCase()}`;
        db.exec(`CREATE TRIGGER ${quote(prefix + "_gate")} BEFORE ${operation} ON ${quote(table)} BEGIN
          SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
          SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
            THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
          SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
            THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
          SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
            THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
        END;
        CREATE TRIGGER ${quote(prefix + "_advance")} AFTER ${operation} ON ${quote(table)} BEGIN
          UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
        END`);
      }
    }
    for (const table of [...convertedUserMetadataTables, "catalog_store_metadata"]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"])
        db.exec(`
        CREATE TRIGGER ${quote(`production_reference_v1_${table}_${operation.toLowerCase()}_immutable`)}
          BEFORE ${operation} ON ${quote(table)} BEGIN SELECT RAISE(ABORT,'Catalog store metadata is immutable'); END`);
    }
    for (const operation of ["UPDATE", "DELETE"])
      db.exec(`
      CREATE TRIGGER ${quote(`production_reference_v1_sources_${operation.toLowerCase()}_immutable`)}
        BEFORE ${operation} ON catalog_sources BEGIN SELECT RAISE(ABORT,'Catalog source provenance is immutable'); END`);
    db.exec(`CREATE TRIGGER production_reference_v1_control_update BEFORE UPDATE ON catalog_reference_control BEGIN
      SELECT CASE
        WHEN NEW.id=OLD.id AND NEW.store_id=OLD.store_id AND OLD.gate_state='healthy'
          AND OLD.reference_epoch<${maximumCatalogCounter} AND NEW.reference_epoch=OLD.reference_epoch+1
          AND NEW.gate_state=OLD.gate_state AND NEW.gate_revision=OLD.gate_revision THEN 0
        WHEN catalog_gate_authorized()=1 AND NEW.id=OLD.id AND NEW.store_id=OLD.store_id
          AND NEW.reference_epoch=OLD.reference_epoch AND OLD.gate_revision<${maximumCatalogCounter}
          AND NEW.gate_revision=OLD.gate_revision+1 THEN 0
        ELSE RAISE(ABORT,'Invalid catalog reference-control mutation') END;
      END`);
    for (const operation of ["INSERT", "DELETE"])
      db.exec(`
      CREATE TRIGGER ${quote(`production_reference_v1_control_${operation.toLowerCase()}`)}
        BEFORE ${operation} ON catalog_reference_control BEGIN SELECT RAISE(ABORT,'Catalog reference control cannot be replaced'); END`);
    extension?.install(db);
    // Enforcement is off for this transaction, so check everything it wrote before commit.
    assertDatabaseIntegrity(db);
  });
  // RESTRICT children prevent rebuilding deck_versions with FK enforcement on.
  db.pragma("foreign_keys=OFF");
  try {
    install.immediate();
  } finally {
    db.pragma("foreign_keys=ON");
  }
  const identity: CatalogReferenceControlIdentity = {
    format: productionStoreFormat,
    storeId: input.storeId,
    originUserSha256: input.originUserSha256,
    schemaSha256: catalogSchemaSha256(db),
  };
  validateCatalogReferenceControl(db, identity, extension);
  return identity;
}

interface CatalogStartupValidationFile {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  /** Committed WAL frames, whose size and mtime are part of the store identity. */
  wal?: { size: string; mtimeNs: string };
}
export interface CatalogStartupValidationProof {
  userPath: string;
  identity: CatalogReferenceControlIdentity;
  token: CatalogReferenceToken;
  file: CatalogStartupValidationFile;
}
/** In-process, single-start admission proof; never persisted or reused by a later start. */
export interface CatalogStartupValidation {
  readonly userPath: string;
}
// Membership is the issuance record: a caller-built object is never a session.
const startupValidations = new WeakMap<CatalogStartupValidation, CatalogStartupValidationProof | undefined>();
export function createCatalogStartupValidation(userPath: string): CatalogStartupValidation {
  const startup: CatalogStartupValidation = Object.freeze({ userPath: resolve(userPath) });
  startupValidations.set(startup, undefined);
  return startup;
}
function startupFileIdentity(path: string): CatalogStartupValidationFile {
  const info = statSync(path, { bigint: true });
  assert(info.isFile(), "Startup user store must be a file");
  const identity: CatalogStartupValidationFile = {
    dev: String(info.dev),
    ino: String(info.ino),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
  };
  try {
    const wal = statSync(`${path}-wal`, { bigint: true });
    // SQLite creates an empty -wal for ordinary reads; it holds no committed
    // frames, so only a non-empty sidecar changes the store identity.
    if (wal.size > 0n) identity.wal = { size: String(wal.size), mtimeNs: String(wal.mtimeNs) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return identity;
}
function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function freezeStartupProof(proof: CatalogStartupValidationProof): CatalogStartupValidationProof {
  const file = { ...proof.file };
  if (file.wal) file.wal = Object.freeze({ ...file.wal });
  return Object.freeze({
    userPath: proof.userPath,
    identity: Object.freeze({ ...proof.identity }),
    token: Object.freeze({ ...proof.token }),
    file: Object.freeze(file),
  });
}
function startupProofMatches(
  startup: CatalogStartupValidation,
  db: Database.Database,
  identity: CatalogReferenceControlIdentity,
  token: CatalogReferenceToken,
): boolean {
  const proof = startupValidations.get(startup);
  return (
    !!proof &&
    samePath(proof.userPath, startup.userPath) &&
    samePath(resolve(db.name), startup.userPath) &&
    isDeepStrictEqual(proof.identity, identity) &&
    isDeepStrictEqual(proof.token, token) &&
    isDeepStrictEqual(proof.file, startupFileIdentity(startup.userPath))
  );
}
/** A consumed session never vouches for a later maintenance or recovery run. */
export function consumeCatalogStartupValidation(startup: CatalogStartupValidation): void {
  startupValidations.delete(startup);
}
/** Only a live module-issued session may cross into the maintenance worker. */
export function catalogStartupValidationProofForWorker(
  startup: CatalogStartupValidation | undefined,
): CatalogStartupValidationProof | undefined {
  return startup ? startupValidations.get(startup) : undefined;
}
/** Worker-side adoption of a proof its spawning owner vouched for; never callable in the main thread. */
export function adoptCatalogStartupValidationProof(
  proof: CatalogStartupValidationProof | undefined,
): CatalogStartupValidation | undefined {
  assert(!isMainThread, "Catalog startup proof must come from the spawning maintenance owner");
  if (!proof) return undefined;
  const startup = createCatalogStartupValidation(proof.userPath);
  startupValidations.set(startup, freezeStartupProof(proof));
  return startup;
}

/** Startup validation. Request snapshots use the already validated store's token. */
export function validateCatalogReferenceControl(
  db: Database.Database,
  identity: CatalogReferenceControlIdentity,
  extension?: CatalogControlExtension,
  startup?: CatalogStartupValidation,
): void {
  assert.equal(identity.format, productionStoreFormat, "Unsupported catalog production store format");
  assert.deepEqual(
    names(db),
    [
      ...userTables,
      "catalog_store_metadata",
      "catalog_reference_control",
      ...(extension?.tables ?? []),
      ...(hasCommanderProfileActivationStorage(db) ? ["commander_profile_activations"] : []),
    ].sort(),
    "Unclassified catalog user table",
  );
  assert.equal(catalogSchemaSha256(db), identity.schemaSha256, "Production catalog user schema changed");
  const metadata = Object.fromEntries(
    (db.prepare("SELECT key,value FROM catalog_store_metadata").all() as { key: string; value: string }[]).map(
      (row) => [row.key, row.value],
    ),
  );
  assert.deepEqual(
    metadata,
    {
      format: productionStoreFormat,
      store_id: identity.storeId,
      origin_user_sha256: identity.originUserSha256,
      user_schema_version: "1",
    },
    "Production catalog metadata changed",
  );
  db.pragma("foreign_keys=ON");
  db.pragma("recursive_triggers=ON");
  db.pragma("synchronous=FULL");
  const permission = { allowed: false };
  permissions.set(db, permission);
  db.function("catalog_gate_authorized", () => (permission.allowed ? 1 : 0));
  const token = readCatalogReferenceToken(db);
  assert.equal(token.storeId, identity.storeId);
  const session = startup && startupValidations.has(startup) ? startup : undefined;
  // A session may only scan the store it was created for; never mint for another path.
  if (session) assert(samePath(resolve(db.name), session.userPath), "Startup validation store path changed");
  // Stat before the scan: a scan or proof covers only the bytes it started on.
  const fileBefore = session ? startupFileIdentity(session.userPath) : undefined;
  // Only the admission scan issues a proof; an owner that had to rescan never
  // replaces it, so a changed store cannot re-establish authority mid-start.
  const issued = session !== undefined && startupValidations.get(session) === undefined;
  const sharedIntegrity = !!session && startupProofMatches(session, db, identity, token);
  if (!sharedIntegrity) assertDatabaseIntegrity(db);
  // Extension validation also installs per-connection write authority, so it
  // stays on every connection; it measures 3-6 ms, while the shared scan is seconds.
  extension?.validate(db);
  if (session) {
    const fileAfter = startupFileIdentity(session.userPath);
    assert(isDeepStrictEqual(fileBefore, fileAfter), "Startup user store changed during validation");
    if (issued)
      startupValidations.set(
        session,
        freezeStartupProof({ userPath: session.userPath, identity: { ...identity }, token, file: fileBefore! }),
      );
  }
}

function synchronous<T>(result: T): T {
  assert(
    !(result !== null && (typeof result === "object" || typeof result === "function") && "then" in result),
    "Catalog transaction work must be synchronous",
  );
  return result;
}
export function withCatalogReferenceToken<T>(db: Database.Database, expected: CatalogReferenceToken, work: () => T): T {
  assert(permissions.has(db) && !db.inTransaction, "Expected validated top-level catalog writer connection");
  return db
    .transaction(() => {
      assert.deepEqual(readCatalogReferenceToken(db), expected, "Stale catalog reference or gate token");
      assert.equal(expected.gateState, "healthy", "Catalog-dependent writers are gated");
      return synchronous(work());
    })
    .immediate();
}

/** The activation owner must pair this with head/job mutation in the same transaction. */
export function changeCatalogWriterGate(
  db: Database.Database,
  expected: CatalogReferenceToken,
  gate: CatalogWriterGate,
): CatalogReferenceToken {
  assert(db.inTransaction, "Catalog writer gate requires its owner's existing transaction");
  assert(["healthy", "pending-smoke", "blocked"].includes(gate), "Invalid catalog writer gate");
  const permission = permissions.get(db);
  assert(permission, "Expected validated catalog writer connection");
  assert.deepEqual(readCatalogReferenceToken(db), expected, "Stale catalog reference or gate token");
  if (gate === expected.gateState) return expected;
  permission.allowed = true;
  try {
    db.prepare("UPDATE catalog_reference_control SET gate_state=?,gate_revision=gate_revision+1 WHERE id=1").run(gate);
  } finally {
    permission.allowed = false;
  }
  return readCatalogReferenceToken(db);
}
