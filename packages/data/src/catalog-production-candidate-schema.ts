import assert from "node:assert/strict";
import { assertDatabaseIntegrity } from "./backup.js";
import { assertCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { DEFAULT_MIGRATIONS_FOLDER, migrateSchema15Fixture } from "./migrations.js";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { catalogSchemaSha256 } from "./catalog-reference-control.js";
import { catalogSequencesSha256, catalogTableDigest, legacyCatalogTables } from "./catalog-legacy-component.js";

export const productionCandidateFormat = "mtg-tool-catalog-candidate-v1";
export const productionCandidateNormalization = "scryfall-catalog-v1";
/** Version 1 is the frozen schema-15 shape served by existing catalogs; 2 adds flavor names, 3 printing kinds (additive). */
export type ProductionCandidateSchemaVersion = 1 | 2 | 3;
export const productionCandidateSchemaVersion: ProductionCandidateSchemaVersion = 3;
const versionSql = (version: ProductionCandidateSchemaVersion) => `CREATE TABLE catalog_candidate_schema (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=${version}),
  normalization_version TEXT NOT NULL CHECK(normalization_version='scryfall-catalog-v1')
)`;
export const productionCandidateJournalSql = `CREATE TABLE catalog_candidate_build_journal (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), fingerprint TEXT NOT NULL,
  source_json TEXT NOT NULL, records INTEGER NOT NULL CHECK(records>=0),
  phase TEXT NOT NULL CHECK(phase IN ('reading','validated'))
)`;
interface Definition {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}
/** Migration 0024 only adds the seven printing-kind columns, plus an app_metadata update for combined stores. */
export function printingKindMigration(): readonly string[] {
  const step = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER })[24]!;
  assert(step.sql.join("").includes("ADD `set_type`"), "Printing kind migration moved");
  return step.sql;
}
const definitions = new Map<ProductionCandidateSchemaVersion, readonly Definition[]>();

/** Review source schema 15 once; the new file contains no combined migration history. */
function catalogDefinitions(version: ProductionCandidateSchemaVersion): readonly Definition[] {
  const known = definitions.get(version);
  if (known) return known;
  const origin = openDatabase(":memory:");
  try {
    migrateSchema15Fixture(origin);
    if (version >= 2) {
      // Migration 0021 only adds printings.flavor_name and printing_name_aliases.alias_kind (+ its rebuilt keys).
      const step = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER })[21]!;
      assert(step.sql.join("").includes("ADD `flavor_name`"), "Flavor name migration moved");
      for (const sql of step.sql) origin.sqlite.exec(sql);
    }
    if (version >= 3) {
      // Its app_metadata update stays in this throwaway store.
      for (const sql of printingKindMigration()) origin.sqlite.exec(sql);
    }
    const objects = origin.sqlite
      .prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name`)
      .all() as Definition[];
    const owned = new Set<string>(legacyCatalogTables);
    const result = objects.filter((row) => owned.has(row.tbl_name));
    assert.deepEqual(
      result
        .filter((row) => row.type === "table")
        .map((row) => row.name)
        .sort(),
      [...legacyCatalogTables].sort(),
    );
    assert(
      result.every((row) => ["table", "index", "trigger"].includes(row.type)),
      "Unclassified catalog DDL",
    );
    definitions.set(version, result);
    return result;
  } finally {
    origin.close();
  }
}

export function installProductionCandidateSchema(
  connection: DatabaseConnection,
  journal: boolean,
  version: ProductionCandidateSchemaVersion = productionCandidateSchemaVersion,
): void {
  const db = connection.sqlite;
  assert.equal(
    db.prepare("SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").pluck().get(),
    0,
    "Candidate schema requires an empty owned file",
  );
  db.transaction(() => {
    for (const type of ["table", "index", "trigger"])
      for (const row of catalogDefinitions(version).filter((row) => row.type === type)) db.exec(row.sql);
    db.exec(versionSql(version));
    db.prepare("INSERT INTO catalog_candidate_schema VALUES (1,?,?)").run(version, productionCandidateNormalization);
    if (journal) db.exec(productionCandidateJournalSql);
    db.pragma(`user_version=${version}`);
  }).immediate();
}

/** The version a candidate file declares; anything but a reviewed version is refused. */
export function productionCandidateFileVersion(connection: DatabaseConnection): ProductionCandidateSchemaVersion {
  const version = connection.sqlite.pragma("user_version", { simple: true });
  assert(version === 1 || version === 2 || version === 3, "Unsupported production candidate version");
  return version;
}

// The expected schema is a pure function of (version, journal); rebuilding it per inspection was repeat work.
const expectedSchemaSha256 = new Map<string, string>();
function expectedSchemaHash(version: ProductionCandidateSchemaVersion, journal: boolean): string {
  const key = `${version}:${journal}`;
  const known = expectedSchemaSha256.get(key);
  if (known) return known;
  const expected = openDatabase(":memory:");
  try {
    installProductionCandidateSchema(expected, journal, version);
    const hash = catalogSchemaSha256(expected.sqlite);
    expectedSchemaSha256.set(key, hash);
    return hash;
  } finally {
    expected.close();
  }
}

export function assertProductionCandidateSchema(connection: DatabaseConnection, journal: boolean): string {
  const version = productionCandidateFileVersion(connection);
  assert.deepEqual(
    connection.sqlite.prepare("SELECT * FROM catalog_candidate_schema").all(),
    [{ singleton: 1, version, normalization_version: productionCandidateNormalization }],
    "Candidate compatibility metadata changed",
  );
  const hash = expectedSchemaHash(version, journal);
  assert.equal(
    catalogSchemaSha256(connection.sqlite),
    hash,
    "Production candidate schema contains changed or unclassified objects",
  );
  return hash;
}

/**
 * Everything in the full proof except the row digests: schema, integrity (optional), counts, provenance and the
 * Commander fact snapshot. A scratch file whose bytes are compared by digest elsewhere can skip the integrity pass.
 */
export function checkProductionCandidate(
  connection: DatabaseConnection,
  records: number,
  sourceSnapshotId: string,
  journal: boolean,
  { integrity = true }: { integrity?: boolean } = {},
) {
  assert(Number.isSafeInteger(records) && records > 0, "Invalid production candidate record count");
  const db = connection.sqlite,
    schemaSha256 = assertProductionCandidateSchema(connection, journal);
  if (integrity) assertDatabaseIntegrity(db);
  assert.equal(
    db.prepare("SELECT count(*) FROM printings").pluck().get(),
    records,
    "Candidate printing count differs from its journal",
  );
  const oracleCount = db.prepare("SELECT count(*) FROM oracle_cards").pluck().get() as number;
  assert(oracleCount > 0, "Candidate has no Oracle identities");
  assert.deepEqual(
    db.prepare("SELECT id,status FROM source_snapshots").all(),
    [{ id: sourceSnapshotId, status: "staging" }],
    "Candidate must carry exactly its original staging source",
  );
  for (const table of legacyCatalogTables.filter((name) => name !== "source_snapshots")) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (columns.some((column) => column.name === "source_snapshot_id"))
      assert.equal(
        db
          .prepare(`SELECT count(*) FROM ${table} WHERE source_snapshot_id<>? OR source_snapshot_id IS NULL`)
          .pluck()
          .get(sourceSnapshotId),
        0,
        "Candidate contains mixed or missing source provenance",
      );
  }
  assertCommanderCatalogFactSnapshot(connection, sourceSnapshotId, oracleCount);
  return { schemaSha256, oracleCount };
}

/** Full proof before publication/registration, never a warm request operation. */
export function inspectProductionCandidate(
  connection: DatabaseConnection,
  records: number,
  sourceSnapshotId: string,
  journal: boolean,
  onProgress?: (recordsChecked: number) => void,
) {
  const { schemaSha256, oracleCount } = checkProductionCandidate(connection, records, sourceSnapshotId, journal);
  const db = connection.sqlite;
  let checked = 0;
  const rows = legacyCatalogTables.map((table) => {
    const digest = catalogTableDigest(db, table);
    checked += digest.rows;
    onProgress?.(checked);
    return digest;
  });
  return {
    schemaSha256,
    rows,
    sequencesSha256: catalogSequencesSha256(db),
    records,
    oracleCount,
    sourceSnapshotId,
  };
}
