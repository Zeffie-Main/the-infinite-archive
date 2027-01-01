// Experimental, destination-only converter for newly generated synthetic schema-15 fixtures.
// This is not a production migration, application opener, or live-profile command.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { importBatchHashIndexStatements } from "../src/import-batch-index.js";
import { auditSchema15, catalogTables, userTables } from "./catalog-migration-audit.js";

export const splitConversionFormat = "mtg-tool-synthetic-split-v1";
export const splitConversionManifestName = "conversion-manifest.json";
export const splitCatalogFileName = "legacy-catalog.sqlite";
export const splitUserFileName = "user.sqlite";

export interface SyntheticSchema15Fixture {
  readonly path: string;
  readonly kind: "newly-generated-synthetic-schema-15-fixture";
}

export interface SplitConversionTestHooks {
  afterCatalogCopy?: (catalog: Database.Database) => void;
  beforeReconciliation?: (stores: { catalog: Database.Database; user: Database.Database }) => void;
}

interface SchemaObject {
  type: "index" | "table" | "trigger";
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface TableDigest {
  table: string;
  rows: number;
  rowsSha256: string;
}

export interface SplitConversionManifest {
  format: typeof splitConversionFormat;
  source: { schemaVersion: 15; sha256: string; originalFileName: string };
  catalog: { file: typeof splitCatalogFileName; sha256: string; componentKind: "legacy-baseline" };
  user: { file: typeof splitUserFileName; sha256: string };
  reconciliation: {
    catalogTables: TableDigest[];
    userTables: TableDigest[];
    sourceRows: TableDigest;
    immutableTriggerCount: 6;
  };
  testedScope: "synthetic-only-destination-conversion";
}

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;

function schemaObjects(source: Database.Database): SchemaObject[] {
  return source.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name`).all() as SchemaObject[];
}

function tableDigest(database: Database.Database, table: string): TableDigest {
  const rows = database.prepare(`SELECT * FROM ${quote(table)}`).all();
  const rowHashes = rows.map(row => hash(JSON.stringify(row))).sort();
  return { table, rows: rows.length, rowsSha256: hash(JSON.stringify(rowHashes)) };
}

function tableColumns(database: Database.Database, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string }[])
    .map(column => column.name);
}

function copyRows(source: Database.Database, target: Database.Database, table: string): void {
  const columns = tableColumns(source, table);
  assert(columns.length > 0, `Missing columns for ${table}`);
  const names = columns.map(quote).join(",");
  const insert = target.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${columns.map(() => "?").join(",")})`);
  const rows = source.prepare(`SELECT ${names} FROM ${quote(table)}`).all() as Record<string, unknown>[];
  const write = target.transaction(() => {
    for (const row of rows) insert.run(...columns.map(column => row[column]));
  });
  write();
}

function copySequence(source: Database.Database, target: Database.Database, table: string): void {
  const sourceSequence = source.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table) as { seq: number } | undefined;
  if (!sourceSequence) return;
  const targetSequence = target.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table) as { seq: number } | undefined;
  if (targetSequence) target.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(sourceSequence.seq, table);
  else target.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)").run(table, sourceSequence.seq);
}

function createClonedTables(
  target: Database.Database,
  objects: SchemaObject[],
  tables: readonly string[],
  transform: (sql: string) => string = sql => sql,
): void {
  for (const table of tables) {
    const object = objects.find(candidate => candidate.type === "table" && candidate.name === table);
    assert(object?.sql, `Missing table definition for ${table}`);
    target.exec(transform(object.sql));
  }
  for (const object of objects) {
    if (object.type === "index" && object.sql && tables.includes(object.tbl_name)) target.exec(object.sql);
  }
}

function createClonedTriggers(target: Database.Database, objects: SchemaObject[], tables: readonly string[]): void {
  for (const object of objects) {
    if (object.type === "trigger" && object.sql && tables.includes(object.tbl_name)) target.exec(object.sql);
  }
}

function transformUserReferences(sql: string): string {
  const replacements: [RegExp, string][] = [
    [/REFERENCES\s+[`"]source_snapshots[`"]\s*\(\s*[`"]id[`"]\s*\)/giu, 'REFERENCES "catalog_sources"("source_snapshot_id")'],
    [/REFERENCES\s+[`"]oracle_cards[`"]/giu, 'REFERENCES "catalog_oracle_identities"'],
    [/REFERENCES\s+[`"]printings[`"]/giu, 'REFERENCES "catalog_printing_identities"'],
    [/REFERENCES\s+[`"]printing_finishes[`"]/giu, 'REFERENCES "catalog_finish_identities"'],
    [/REFERENCES\s+[`"]printing_images[`"]/giu, 'REFERENCES "catalog_image_identities"'],
  ];
  return replacements.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), sql);
}

function configureDestination(database: Database.Database): void {
  database.pragma("foreign_keys=ON");
  database.pragma("journal_mode=DELETE");
  database.pragma("synchronous=FULL");
}

function createCatalogMetadata(database: Database.Database, sourceSha256: string): void {
  database.exec(`
    CREATE TABLE catalog_components (
      component_id TEXT PRIMARY KEY NOT NULL,
      component_kind TEXT NOT NULL CHECK(component_kind = 'legacy-baseline'),
      origin_schema_version INTEGER NOT NULL CHECK(origin_schema_version = 15),
      origin_database_sha256 TEXT NOT NULL CHECK(length(origin_database_sha256) = 64)
    );
    CREATE TABLE catalog_component_sources (
      component_id TEXT NOT NULL,
      source_snapshot_id TEXT NOT NULL,
      original_status TEXT NOT NULL,
      PRIMARY KEY(component_id, source_snapshot_id),
      FOREIGN KEY(component_id) REFERENCES catalog_components(component_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      FOREIGN KEY(source_snapshot_id) REFERENCES source_snapshots(id) ON UPDATE CASCADE ON DELETE RESTRICT
    );
    CREATE TABLE legacy_catalog_heads (
      provider TEXT NOT NULL,
      feed TEXT NOT NULL,
      source_snapshot_id TEXT NOT NULL,
      PRIMARY KEY(provider, feed),
      FOREIGN KEY(source_snapshot_id) REFERENCES source_snapshots(id) ON UPDATE CASCADE ON DELETE RESTRICT
    );
  `);
  database.prepare(`INSERT INTO catalog_components
    (component_id,component_kind,origin_schema_version,origin_database_sha256)
    VALUES ('legacy-baseline','legacy-baseline',15,?)`).run(sourceSha256);
  database.exec(`INSERT INTO catalog_component_sources(component_id,source_snapshot_id,original_status)
    SELECT 'legacy-baseline',id,status FROM source_snapshots;
    INSERT INTO legacy_catalog_heads(provider,feed,source_snapshot_id)
    SELECT provider,feed,id FROM source_snapshots WHERE status='active';`);
}

function createUserRegistries(database: Database.Database, metadataTable = "experimental_conversion_metadata"): void {
  database.exec(`
    CREATE TABLE catalog_sources (
      source_snapshot_id TEXT PRIMARY KEY NOT NULL,
      provider TEXT NOT NULL,
      feed TEXT NOT NULL,
      provider_updated_at TEXT,
      provider_updated_state TEXT NOT NULL,
      provider_updated_reason TEXT,
      retrieved_at TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      source_schema TEXT NOT NULL,
      CHECK((provider_updated_state='known' AND provider_updated_at IS NOT NULL AND provider_updated_reason IS NULL)
        OR (provider_updated_state='unknown' AND provider_updated_at IS NULL AND provider_updated_reason IS NOT NULL)),
      CHECK(length(content_sha256)=64 AND content_sha256=lower(content_sha256))
    );
    CREATE TABLE catalog_oracle_identities (
      oracle_id TEXT PRIMARY KEY NOT NULL
    );
    CREATE TABLE catalog_printing_identities (
      printing_id TEXT PRIMARY KEY NOT NULL,
      oracle_id TEXT,
      oracle_id_state TEXT NOT NULL,
      oracle_id_reason TEXT,
      FOREIGN KEY(oracle_id) REFERENCES catalog_oracle_identities(oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      UNIQUE(printing_id,oracle_id),
      CHECK((oracle_id_state='known' AND oracle_id IS NOT NULL AND oracle_id_reason IS NULL)
        OR (oracle_id_state='unknown' AND oracle_id IS NULL AND oracle_id_reason IS NOT NULL))
    );
    CREATE TABLE catalog_finish_identities (
      printing_id TEXT NOT NULL,
      finish TEXT NOT NULL,
      PRIMARY KEY(printing_id,finish),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      CHECK(finish IN ('nonfoil','foil','etched'))
    );
    CREATE TABLE catalog_image_identities (
      printing_id TEXT NOT NULL,
      face_index INTEGER NOT NULL,
      PRIMARY KEY(printing_id,face_index),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      CHECK(face_index >= -1 AND face_index <= 20)
    );
    CREATE TABLE ${quote(metadataTable)} (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
  `);
}

// Reviewed DDL only. Production copy/reconciliation must use its own bounded implementation.
export const splitSchemaPrimitives = {
  schemaObjects, tableColumns, createClonedTables, createClonedTriggers,
  transformUserReferences, configureDestination, createUserRegistries, createCatalogMetadata,
};

function seedUserRegistries(source: Database.Database, user: Database.Database, sourceSha256: string): void {
  const copy = user.transaction(() => {
    const sourceInsert = user.prepare(`INSERT INTO catalog_sources
      (source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,provider_updated_reason,
       retrieved_at,content_sha256,source_schema) VALUES (?,?,?,?,?,?,?,?,?)`);
    for (const row of source.prepare(`SELECT id,provider,feed,provider_updated_at,provider_updated_state,
      provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots`).all() as Record<string, unknown>[]) {
      sourceInsert.run(row.id, row.provider, row.feed, row.provider_updated_at, row.provider_updated_state,
        row.provider_updated_reason, row.retrieved_at, row.content_sha256, row.source_schema);
    }
    const oracleInsert = user.prepare("INSERT INTO catalog_oracle_identities(oracle_id) VALUES (?)");
    for (const row of source.prepare("SELECT oracle_id FROM oracle_cards").all() as { oracle_id: string }[]) oracleInsert.run(row.oracle_id);
    const printingInsert = user.prepare(`INSERT INTO catalog_printing_identities
      (printing_id,oracle_id,oracle_id_state,oracle_id_reason) VALUES (?,?,?,?)`);
    for (const row of source.prepare("SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings").all() as Record<string, unknown>[]) {
      printingInsert.run(row.printing_id, row.oracle_id, row.oracle_id_state, row.oracle_id_reason);
    }
    const finishInsert = user.prepare("INSERT INTO catalog_finish_identities(printing_id,finish) VALUES (?,?)");
    for (const row of source.prepare("SELECT printing_id,finish FROM printing_finishes").all() as Record<string, unknown>[]) {
      finishInsert.run(row.printing_id, row.finish);
    }
    const imageInsert = user.prepare("INSERT INTO catalog_image_identities(printing_id,face_index) VALUES (?,?)");
    for (const row of source.prepare("SELECT printing_id,face_index FROM printing_images").all() as Record<string, unknown>[]) {
      imageInsert.run(row.printing_id, row.face_index);
    }
    user.prepare("INSERT INTO experimental_conversion_metadata(key,value) VALUES ('format',?)").run(splitConversionFormat);
    user.prepare("INSERT INTO experimental_conversion_metadata(key,value) VALUES ('origin_schema_version','15')").run();
    user.prepare("INSERT INTO experimental_conversion_metadata(key,value) VALUES ('origin_database_sha256',?)").run(sourceSha256);
    user.prepare("INSERT INTO experimental_conversion_metadata(key,value) VALUES ('state','building')").run();
  });
  copy();
}

function assertIntegrity(database: Database.Database, label: string): void {
  const integrity = database.pragma("integrity_check") as { integrity_check: string }[];
  assert.deepEqual(integrity, [{ integrity_check: "ok" }], `${label} integrity check failed`);
  const foreignKeys = database.pragma("foreign_key_check") as unknown[];
  assert.equal(foreignKeys.length, 0, `${label} foreign-key reconciliation failed`);
}

function assertMatchingTables(source: Database.Database, target: Database.Database, tables: readonly string[]): TableDigest[] {
  return tables.map(table => {
    const before = tableDigest(source, table);
    assert.deepEqual(tableDigest(target, table), before, `Reconciliation failed for ${table}`);
    return before;
  });
}

function assertRegistryCoverage(source: Database.Database, user: Database.Database): void {
  const pairs: [string, string][] = [
    ["SELECT oracle_id FROM oracle_cards", "SELECT oracle_id FROM catalog_oracle_identities"],
    ["SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings", "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM catalog_printing_identities"],
    ["SELECT printing_id,finish FROM printing_finishes", "SELECT printing_id,finish FROM catalog_finish_identities"],
    ["SELECT printing_id,face_index FROM printing_images", "SELECT printing_id,face_index FROM catalog_image_identities"],
  ];
  for (const [sourceSql, userSql] of pairs) {
    const before = (source.prepare(sourceSql).all() as Record<string, unknown>[]).map(row => hash(JSON.stringify(row))).sort();
    const after = (user.prepare(userSql).all() as Record<string, unknown>[]).map(row => hash(JSON.stringify(row))).sort();
    assert.deepEqual(after, before, "Identity registry reconciliation failed");
  }
  const sourceRows = source.prepare(`SELECT id AS source_snapshot_id,provider,feed,provider_updated_at,
    provider_updated_state,provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots`).all();
  const registryRows = user.prepare("SELECT * FROM catalog_sources").all();
  const canonical = (rows: unknown[]) => rows.map(row => hash(JSON.stringify(row))).sort();
  assert.deepEqual(canonical(registryRows), canonical(sourceRows), "Source registry reconciliation failed");
}

function countImmutableTriggers(database: Database.Database): number {
  const row = database.prepare(`SELECT count(*) AS count FROM sqlite_master
    WHERE type='trigger' AND name IN (
      'commander_rules_profiles_immutable_update','commander_rules_profiles_immutable_delete',
      'deck_entries_immutable_update','deck_entries_immutable_delete',
      'deck_versions_immutable_update','deck_versions_immutable_delete')`).get() as { count: number };
  return row.count;
}

async function assertMissingDestination(destinationDirectory: string): Promise<void> {
  try {
    await stat(destinationDirectory);
    assert.fail("Destination overwrite refused: directory already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function convertSyntheticSchema15Fixture(
  fixture: SyntheticSchema15Fixture,
  destinationDirectory: string,
  hooks: SplitConversionTestHooks = {},
): Promise<SplitConversionManifest> {
  assert.equal(fixture.kind, "newly-generated-synthetic-schema-15-fixture", "Unsupported input: synthetic fixture handle required");
  await assertMissingDestination(destinationDirectory);
  await mkdir(destinationDirectory, { recursive: false });
  const sourceSha256 = await sha256File(fixture.path);
  const sourceConnection = openDatabase(fixture.path, { readonly: true, fileMustExist: true });
  let catalog: Database.Database | undefined;
  let user: Database.Database | undefined;
  try {
    auditSchema15(sourceConnection);
    assert.equal(
      (sourceConnection.sqlite.prepare("SELECT count(*) AS count FROM import_batches WHERE source_namespace='fixture'").get() as { count: number }).count,
      1,
      "Unsupported input: expected newly generated authored synthetic fixture",
    );
    const objects = schemaObjects(sourceConnection.sqlite);
    const catalogPath = join(destinationDirectory, splitCatalogFileName);
    const userPath = join(destinationDirectory, splitUserFileName);

    catalog = new Database(catalogPath);
    configureDestination(catalog);
    createClonedTables(catalog, objects, ["source_snapshots", ...catalogTables]);
    copyRows(sourceConnection.sqlite, catalog, "source_snapshots");
    for (const table of catalogTables) copyRows(sourceConnection.sqlite, catalog, table);
    for (const table of catalogTables) copySequence(sourceConnection.sqlite, catalog, table);
    createCatalogMetadata(catalog, sourceSha256);
    assertIntegrity(catalog, "catalog destination");
    hooks.afterCatalogCopy?.(catalog);

    user = new Database(userPath);
    configureDestination(user);
    createUserRegistries(user);
    createClonedTables(user, objects, userTables, transformUserReferences);
    seedUserRegistries(sourceConnection.sqlite, user, sourceSha256);
    for (const table of userTables) copyRows(sourceConnection.sqlite, user, table);
    for (const table of userTables) copySequence(sourceConnection.sqlite, user, table);
    createClonedTriggers(user, objects, userTables);
    // The production composition is current, not a byte-for-byte schema-15 clone:
    // repeated imports need the non-unique import-batch hash lookup index.
    user.exec(importBatchHashIndexStatements);
    assertIntegrity(user, "user destination");
    hooks.beforeReconciliation?.({ catalog, user });

    const catalogDigests = assertMatchingTables(sourceConnection.sqlite, catalog, catalogTables);
    const sourceRows = tableDigest(sourceConnection.sqlite, "source_snapshots");
    assert.deepEqual(tableDigest(catalog, "source_snapshots"), sourceRows, "Source provenance reconciliation failed");
    const userDigests = assertMatchingTables(sourceConnection.sqlite, user, userTables);
    assertRegistryCoverage(sourceConnection.sqlite, user);
    assert.equal(countImmutableTriggers(user), 6, "Immutable-history trigger reconciliation failed");
    assertIntegrity(catalog, "catalog destination");
    assertIntegrity(user, "user destination");
    user.prepare("UPDATE experimental_conversion_metadata SET value='reconciled' WHERE key='state'").run();

    catalog.close();
    catalog = undefined;
    user.close();
    user = undefined;
    const manifest: SplitConversionManifest = {
      format: splitConversionFormat,
      source: { schemaVersion: 15, sha256: sourceSha256, originalFileName: basename(fixture.path) },
      catalog: { file: splitCatalogFileName, sha256: await sha256File(catalogPath), componentKind: "legacy-baseline" },
      user: { file: splitUserFileName, sha256: await sha256File(userPath) },
      reconciliation: { catalogTables: catalogDigests, userTables: userDigests, sourceRows, immutableTriggerCount: 6 },
      testedScope: "synthetic-only-destination-conversion",
    };
    assert.equal(await sha256File(fixture.path), sourceSha256, "Synthetic source bytes changed during conversion");
    await writeFile(join(destinationDirectory, splitConversionManifestName), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    return manifest;
  } finally {
    catalog?.close();
    user?.close();
    sourceConnection.close();
  }
}

export async function readSplitConversionManifest(destinationDirectory: string): Promise<SplitConversionManifest> {
  const manifest = JSON.parse(await readFile(join(destinationDirectory, splitConversionManifestName), "utf8")) as SplitConversionManifest;
  assert.equal(manifest.format, splitConversionFormat, "Unsupported split-conversion manifest");
  assert.equal(await sha256File(join(destinationDirectory, manifest.catalog.file)), manifest.catalog.sha256, "Catalog manifest hash mismatch");
  assert.equal(await sha256File(join(destinationDirectory, manifest.user.file)), manifest.user.sha256, "User manifest hash mismatch");
  return manifest;
}
