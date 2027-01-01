// Verified-backup -> new destination only. Never opens an app-default/live source.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { constants, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { z } from "zod";
import { assertDatabaseIntegrity, backupManifestPath, sha256File, type VerifiedBackup } from "../src/backup.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { printingKindMigration } from "../src/catalog-production-candidate-schema.js";
import { openDatabase } from "../src/database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, migrateDatabase, migrateSchema15Fixture } from "../src/migrations.js";
import { importBatchHashIndexStatements } from "../src/import-batch-index.js";
import { catalogTables, userTables } from "./catalog-migration-audit.js";
import { splitSchemaPrimitives as ddl } from "./catalog-migration-split-converter.js";
import { absent, capacityForConversion, flush, guardWindowsDirectory, localConversionPath, plainPath, sealWindowsFile, unsealOwnedWindowsFile, windowsAclIdentity } from "./catalog-conversion-safety.js";

export const productionConversionFormat = "mtg-tool-catalog-conversion-v1";
export const productionConversionManifest = "conversion.json";
const files = { catalog: "legacy-catalog.sqlite", user: "user.sqlite" } as const;
const markerFile = "conversion-input.json";
const lockFile = "conversion-owner.sqlite";
const pendingManifest = `${productionConversionManifest}.pending`;
const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
const encode = (v: unknown) => JSON.stringify(v, (_key, value: unknown) => typeof value === "bigint" ? { sqliteInteger: String(value) } : value);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const rowReport = z.strictObject({ table: z.string().min(1), rows: z.number().int().nonnegative().safe(), sha256: sha });
const component = z.strictObject({ file: z.enum([files.catalog, files.user]), sha256: sha,
  sizeBytes: z.number().int().positive().safe(), schemaSha256: sha, schemaVersion: z.literal(1),
  sealing: z.strictObject({ kind: z.enum(["windows-private-readonly-dacl-v1", "posix-private-readonly-mode-v1"]), sddl: z.string().min(1) }) });
export const conversionManifestSchema = z.strictObject({
  format: z.literal(productionConversionFormat), formatVersion: z.literal(1),
  input: z.strictObject({ schemaVersion: z.literal(15), databaseSha256: sha, backupManifestSha256: sha,
    schemaSha256: sha, sourceSnapshotIds: z.array(z.string().min(1)), implementationSha256: sha,
    nodeVersion: z.string().min(1), sqliteVersion: z.string().min(1), platform: z.enum(["win32", "linux"]), architecture: z.string().min(1) }),
  capacity: z.strictObject({ availableBytes: z.string().regex(/^\d+$/u), requiredAdditionalBytes: z.string().regex(/^\d+$/u),
    sourceBytes: z.number().int().positive().safe(), estimate: z.literal("8x-input-plus-256MiB-not-a-reservation") }),
  catalog: component, user: component,
  directoryProtection: z.string().min(1),
  reconciliation: z.array(rowReport), registries: z.array(rowReport),
  sequences: z.strictObject({ catalog: sha, user: sha }),
  closure: z.strictObject({ complete: z.literal(true), componentIds: z.tuple([z.literal("legacy-baseline")]),
    sourceSnapshotIds: z.array(z.string().min(1)), retention: z.literal("all-legacy-catalog-user-history-and-provenance") }),
  validation: z.strictObject({ integrity: z.literal("ok"), foreignKeys: z.literal("ok"),
    fullRowReconciliation: z.literal("ok"), immutableHistoryTriggers: z.literal(6),
    readonlySmoke: z.literal("ok"), sourceUnchanged: z.literal(true), restoredDestination: z.literal("verified") }),
  publication: z.literal("ready-for-operator-review"),
  restoration: z.strictObject({ originManifestSha256: sha, kind: z.literal("destination-only-closed-copy") }).optional(),
  limits: z.tuple([z.literal("no-application-selection-changed"), z.literal("owner-admin-can-override-acls"),
    z.literal("fsync-and-process-crash-evidence-not-physical-power-loss-proof")]),
});
export type ProductionConversionManifest = z.infer<typeof conversionManifestSchema>;
export interface ProductionConversionOptions {
  verifiedBackupPath: string;
  destinationDirectory: string;
  resume?: boolean;
  batchSize?: number;
  signal?: AbortSignal;
  onProgress?: (value: { table: string; rows: number }) => void;
  /** Offline fault/process-exit instrumentation, never production configuration. */
  fault?: (point: "before-batch-commit" | "after-batch-commit" | "after-reconciliation" | "after-seal" | "before-publication" | "after-manifest-flush" | "after-publication", table: string, rows: number) => void;
}

async function publishManifest(directory: string, manifest: ProductionConversionManifest, options?: ProductionConversionOptions) {
  const staged = join(directory, pendingManifest);
  // POSIX guards the directory at 0500, which also blocks the manifest write: reopen it for the write, then restore the guarded mode.
  const guardedMode = process.platform === "win32" ? undefined : lstatSync(directory).mode & 0o777;
  if (guardedMode !== undefined) chmodSync(directory, 0o700);
  try {
    await writeFile(staged, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    await flush(staged);
    options?.fault?.("after-manifest-flush", "", 0);
    options?.signal?.throwIfAborted();
    await absent(join(directory, productionConversionManifest));
    await rename(staged, join(directory, productionConversionManifest));
    options?.fault?.("after-publication", "", 0);
  } finally {
    if (guardedMode !== undefined) chmodSync(directory, guardedMode);
  }
}
type Row = Record<string, string | number | bigint | Buffer | null>;
type CopySpec = { sourceTable: string; targetTable: string; projection?: string; columns?: string[] };
const registrySpecs: CopySpec[] = [
  { sourceTable: "source_snapshots", targetTable: "catalog_sources",
    projection: "id AS source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,provider_updated_reason,retrieved_at,content_sha256,source_schema",
    columns: ["source_snapshot_id", "provider", "feed", "provider_updated_at", "provider_updated_state", "provider_updated_reason", "retrieved_at", "content_sha256", "source_schema"] },
  { sourceTable: "oracle_cards", targetTable: "catalog_oracle_identities", projection: "oracle_id", columns: ["oracle_id"] },
  { sourceTable: "printings", targetTable: "catalog_printing_identities", projection: "printing_id,oracle_id,oracle_id_state,oracle_id_reason",
    columns: ["printing_id", "oracle_id", "oracle_id_state", "oracle_id_reason"] },
  { sourceTable: "printing_finishes", targetTable: "catalog_finish_identities", projection: "printing_id,finish", columns: ["printing_id", "finish"] },
  { sourceTable: "printing_images", targetTable: "catalog_image_identities", projection: "printing_id,face_index", columns: ["printing_id", "face_index"] },
];

function schemaHash(db: Database.Database) { return hash(encode(ddl.schemaObjects(db))); }
function knownInputSchemas(expected: Database.Database) {
  const canonical = ddl.schemaObjects(expected);
  // Historical schema-15 installations used this exact paired constraint.
  // Compare complete schemas; never normalize the input DDL or stored profiles.
  const historical = canonical.map(object => {
    if (object.type !== "table" || !["commander_rules_profiles", "commander_rules_profile_heads"].includes(object.name)) return object;
    assert(object.sql, "Reviewed profile table DDL is missing");
    const constraint = `CONSTRAINT "${object.name}_format_check" CHECK("${object.name}"."format" = 'commander-paper-multiplayer')`;
    assert.equal(object.sql.split(constraint).length, 2, "Reviewed profile constraint is missing or duplicated");
    return { ...object, sql: object.sql.replace(constraint, constraint.replace("'commander-paper-multiplayer'", "'commander'")) };
  });
  return [canonical, historical];
}
function assertKnownInputSchema(source: Database.Database, expected: Database.Database) {
  const actual = ddl.schemaObjects(source);
  assert(knownInputSchemas(expected).some(objects => isDeepStrictEqual(actual, objects)), "Unknown or changed table/index/trigger schema");
}
function queryDigest(db: Database.Database, sql: string) {
  const digest = createHash("sha256");
  let rows = 0;
  for (const row of db.prepare(sql).safeIntegers(true).iterate()) {
    digest.update(encode(row)).update("\n"); rows++;
    assert(Number.isSafeInteger(rows), "Row count exceeds supported conversion range");
  }
  return { rows, sha256: digest.digest("hex") };
}
function tableDigest(db: Database.Database, table: string) {
  return { table, ...queryDigest(db, `SELECT * FROM ${quote(table)} ORDER BY rowid`) };
}

function orderedSource(source: Database.Database, spec: CopySpec) {
  const columns = spec.columns ?? ddl.tableColumns(source, spec.sourceTable);
  const projection = spec.projection ?? columns.map(quote).join(",");
  let sql = `SELECT rowid AS __conversion_rowid,${projection} FROM ${quote(spec.sourceTable)} ORDER BY rowid`;
  // SQLite FKs remain enabled. Self-referencing history must be copied in actual
  // predecessor order, independent of physical insertion/revision assumptions.
  if (spec.sourceTable === "deck_versions" || spec.sourceTable === "collection_snapshots") {
    const deck = spec.sourceTable === "deck_versions";
    const parent = deck ? "previous_version_id" : "previous_snapshot_id";
    const key = "id";
    sql = `WITH RECURSIVE chain(rid,depth) AS (
      SELECT rowid,0 FROM ${quote(spec.sourceTable)} WHERE ${quote(parent)} IS NULL
      UNION ALL SELECT child.rowid,chain.depth+1 FROM ${quote(spec.sourceTable)} child
      JOIN ${quote(spec.sourceTable)} parent ON child.${quote(parent)}=parent.${quote(key)}
        ${deck ? "AND child.deck_id=parent.deck_id" : ""}
      JOIN chain ON chain.rid=parent.rowid
    ) SELECT ${quote(spec.sourceTable)}.rowid AS __conversion_rowid,${columns.map(name => `${quote(spec.sourceTable)}.${quote(name)}`).join(",")} FROM ${quote(spec.sourceTable)}
      JOIN chain ON chain.rid=${quote(spec.sourceTable)}.rowid ORDER BY chain.depth,${quote(spec.sourceTable)}.rowid`;
  }
  return { columns, sql };
}

function initialize(target: Database.Database, objects: ReturnType<typeof ddl.schemaObjects>, role: "catalog" | "user") {
  if (target.prepare("SELECT 1 FROM sqlite_master WHERE name='conversion_copy_progress'").get()) return;
  // DDL + journal identity are one transaction: interruption cannot leave a
  // partly initialized file mistaken for a resumable schema.
  target.transaction(() => {
    if (role === "catalog") ddl.createClonedTables(target, objects, ["source_snapshots", ...catalogTables]);
    else {
      ddl.createUserRegistries(target, "conversion_metadata");
      ddl.createClonedTables(target, objects, userTables, ddl.transformUserReferences);
      ddl.createClonedTriggers(target, objects, userTables);
      target.exec(importBatchHashIndexStatements);
    }
    target.exec(`CREATE TABLE conversion_copy_progress (
      table_name TEXT PRIMARY KEY, copied_rows INTEGER NOT NULL CHECK(copied_rows>=0), complete INTEGER NOT NULL CHECK(complete IN (0,1))
    ); CREATE TABLE conversion_schema (singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL CHECK(version=1));
      INSERT INTO conversion_schema VALUES(1,1);`);
  })();
}

function assertSplitSchema(target: Database.Database, objects: ReturnType<typeof ddl.schemaObjects>, role: "catalog" | "user", inputHash: string) {
  const expected = new Database(":memory:");
  try {
    ddl.configureDestination(expected); initialize(expected, objects, role);
    if (role === "catalog" && target.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_components'").get()) ddl.createCatalogMetadata(expected, inputHash);
    assert.deepEqual(ddl.schemaObjects(target), ddl.schemaObjects(expected), "Conversion destination schema drift");
    assert.deepEqual(target.prepare("SELECT * FROM conversion_schema").all(), [{ singleton: 1, version: 1 }], "Conversion schema identity drift");
  } finally { expected.close(); }
}

function copyBounded(source: Database.Database, target: Database.Database, spec: CopySpec, options: ProductionConversionOptions) {
  const { columns, sql } = orderedSource(source, spec);
  const cursor = target.prepare("SELECT copied_rows,complete FROM conversion_copy_progress WHERE table_name=?").get(spec.targetTable) as
    { copied_rows: number; complete: number } | undefined;
  const copied = cursor?.copied_rows ?? 0;
  assert.equal((target.prepare(`SELECT count(*) n FROM ${quote(spec.targetTable)}`).get() as { n: number }).n, copied, "Partial copy count/journal drift");
  const selectTarget = target.prepare(`SELECT ${columns.map(quote).join(",")} FROM ${quote(spec.targetTable)} WHERE rowid=?`).safeIntegers(true);
  const insert = target.prepare(`INSERT INTO ${quote(spec.targetTable)} (rowid,${columns.map(quote).join(",")}) VALUES (${["?", ...columns.map(() => "?")].join(",")})`);
  const journal = target.prepare(`INSERT INTO conversion_copy_progress VALUES(?,?,?)
    ON CONFLICT(table_name) DO UPDATE SET copied_rows=excluded.copied_rows,complete=excluded.complete`);
  let visited = 0;
  let batch: Row[] = [];
  const commit = (complete: boolean) => {
    options.signal?.throwIfAborted();
    const next = visited;
    target.transaction(() => {
      for (const row of batch) insert.run(row.__conversion_rowid!, ...columns.map(name => row[name]!));
      journal.run(spec.targetTable, next, complete ? 1 : 0);
      options.fault?.("before-batch-commit", spec.targetTable, next);
    })();
    batch = [];
    options.fault?.("after-batch-commit", spec.targetTable, next);
    options.onProgress?.({ table: spec.targetTable, rows: next });
  };
  for (const value of source.prepare(sql).safeIntegers(true).iterate()) {
    options.signal?.throwIfAborted();
    const row = value as Row;
    visited++;
    if (visited <= copied) {
      const expected = Object.fromEntries(columns.map(name => [name, row[name]]));
      assert.equal(encode(selectTarget.get(row.__conversion_rowid!)), encode(expected), "Partial copy row/journal drift");
    } else {
      assert(!cursor?.complete, "Completed copy source drift");
      batch.push(row);
      if (batch.length >= (options.batchSize ?? 1000)) commit(false);
    }
  }
  const total = (source.prepare(`SELECT count(*) n FROM ${quote(spec.sourceTable)}`).get() as { n: number }).n;
  assert.equal(visited, total, "History predecessor cycle or incomplete source traversal");
  assert(visited >= copied, "Partial copy cursor exceeds source");
  commit(true);
}

function copySequences(source: Database.Database, target: Database.Database, tables: readonly string[]) {
  const expected: { name: string; seq: bigint }[] = [];
  for (const row of source.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").safeIntegers(true).iterate() as Iterable<{ name: string; seq: bigint }>) {
    if (!tables.includes(row.name)) continue;
    expected.push(row);
    const existing = target.prepare("SELECT 1 FROM sqlite_sequence WHERE name=?").get(row.name);
    if (existing) target.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(row.seq, row.name);
    else target.prepare("INSERT INTO sqlite_sequence VALUES(?,?)").run(row.name, row.seq);
    assert.deepEqual(target.prepare("SELECT name,seq FROM sqlite_sequence WHERE name=?").safeIntegers(true).get(row.name), row, "Sequence reconciliation failed");
  }
  const actual = target.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()
    ? target.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").safeIntegers(true).all() : [];
  assert.deepEqual(actual, expected, "Complete sequence inventory reconciliation failed");
}

async function verifiedInput(path: string) {
  const info = await plainPath(path, "file");
  await plainPath(backupManifestPath(path), "file");
  await absent(`${path}-journal`);
  // Existing online backups can retain an empty WAL and SHM. Nonempty WAL is
  // never consumed: the manifested main file must be a complete backup itself.
  for (const suffix of ["-wal", "-shm"]) {
    try { const sidecar = await plainPath(`${path}${suffix}`, "file");
      if (suffix === "-wal") assert.equal(sidecar.size, 0, "Backup has a nonempty WAL; use a fresh verified backup");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const manifestBytes = await readFile(backupManifestPath(path), "utf8");
  const backupManifestSha256 = hash(manifestBytes);
  const manifest = z.strictObject({ formatVersion: z.literal(1), createdAt: z.iso.datetime(), schemaVersion: z.literal(15),
    sourceSnapshotIds: z.array(z.string().min(1)), databaseSha256: sha }).parse(JSON.parse(manifestBytes));
  assert.equal(await sha256File(path), manifest.databaseSha256, "Verified backup hash mismatch");
  const validationDirectory = await mkdtemp(join(tmpdir(), "mtg-conversion-input-"));
  let connection: ReturnType<typeof openDatabase> | undefined;
  const dispose = async () => {
    connection?.close();
    const child = relative(resolve(tmpdir()), resolve(validationDirectory));
    assert(!child.includes(sep) && child.startsWith("mtg-conversion-input-"), "Owned validation cleanup path escaped temporary root");
    await rm(validationDirectory, { recursive: true, force: true });
  };
  try {
    const validationPath = join(validationDirectory, "input.sqlite");
    await copyFile(path, validationPath, constants.COPYFILE_EXCL);
    assert.equal(await sha256File(validationPath), manifest.databaseSha256, "Backup changed while copying");
    // Only this owned copy is normalized. The input is never opened by SQLite.
    connection = openDatabase(validationPath, { fileMustExist: true });
    connection.sqlite.pragma("journal_mode=DELETE"); connection.sqlite.pragma("query_only=ON");
    assert.equal(getSchemaVersion(connection), 15, "Only schema 15 verified backups are supported");
    assertDatabaseIntegrity(connection.sqlite);
    const expected = openDatabase(":memory:");
    try { migrateSchema15Fixture(expected); assertKnownInputSchema(connection.sqlite, expected.sqlite); }
    finally { expected.close(); }
    const ids = (connection.sqlite.prepare("SELECT id FROM source_snapshots ORDER BY id").all() as { id: string }[]).map(row => row.id);
    assert.deepEqual(ids, manifest.sourceSnapshotIds, "Backup source list mismatch");
    assert.equal(await sha256File(backupManifestPath(path)), backupManifestSha256, "Backup manifest changed during input validation");
    const implementationSha256 = hash((await Promise.all([
      import.meta.url, new URL("./catalog-conversion-safety.ts", import.meta.url).href,
      new URL("./catalog-migration-split-converter.ts", import.meta.url).href,
    ].map(url => readFile(new URL(url), "utf8")))).join("\n"));
    return { connection, dispose, sourceBytes: info.size, input: { schemaVersion: 15 as const, databaseSha256: manifest.databaseSha256,
      backupManifestSha256, schemaSha256: schemaHash(connection.sqlite),
      sourceSnapshotIds: ids, implementationSha256, nodeVersion: process.version,
      sqliteVersion: (connection.sqlite.prepare("SELECT sqlite_version() v").get() as { v: string }).v,
      platform: process.platform === "win32" ? ("win32" as const) : ("linux" as const), architecture: process.arch } };
  } catch (error) { await dispose(); throw error; }
}

async function componentReceipt(path: string, schemaSha256: string) {
  const sealing = await sealWindowsFile(path);
  return { file: path.endsWith(files.catalog) ? files.catalog : files.user, sha256: await sha256File(path),
    sizeBytes: (await plainPath(path, "file")).size, schemaSha256, schemaVersion: 1 as const, sealing };
}

function sequencesDigest(db: Database.Database) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()
    ? queryDigest(db, "SELECT name,seq FROM sqlite_sequence ORDER BY name").sha256 : hash("");
}

function smoke(catalogPath: string, userPath: string, reports: ProductionConversionManifest["reconciliation"],
  registries: ProductionConversionManifest["registries"], input: ProductionConversionManifest["input"], sequences: ProductionConversionManifest["sequences"]) {
  const catalog = new Database(catalogPath, { readonly: true, fileMustExist: true });
  const user = new Database(userPath, { readonly: true, fileMustExist: true });
  try {
    assertDatabaseIntegrity(catalog); assertDatabaseIntegrity(user);
    assert.deepEqual(reports.map(r => r.table), ["source_snapshots", ...catalogTables, ...userTables], "Incomplete/duplicate reconciliation inventory");
    assert.deepEqual(registries.map(r => r.table), registrySpecs.map(r => r.targetTable), "Incomplete/duplicate registry inventory");
    for (const report of reports) assert.deepEqual(tableDigest(userTables.includes(report.table as typeof userTables[number]) ? user : catalog, report.table), report, "Readonly reconciliation failed");
    for (const report of registries) assert.deepEqual(tableDigest(user, report.table), report, "Readonly registry reconciliation failed");
    assert.deepEqual({ catalog: sequencesDigest(catalog), user: sequencesDigest(user) }, sequences, "Conversion sequences mismatch");
    const expected = openDatabase(":memory:");
    try {
      migrateSchema15Fixture(expected);
      const objects = knownInputSchemas(expected.sqlite).find(schema => hash(encode(schema)) === input.schemaSha256);
      assert(objects, "Unsupported input schema identity");
      assertSplitSchema(catalog, objects, "catalog", input.databaseSha256);
      assertSplitSchema(user, objects, "user", input.databaseSha256);
    } finally { expected.close(); }
    const sources = (catalog.prepare("SELECT id FROM source_snapshots ORDER BY id").all() as { id: string }[]).map(r => r.id);
    assert.deepEqual(sources, input.sourceSnapshotIds, "Conversion source closure mismatch");
    assert.deepEqual(catalog.prepare("SELECT * FROM catalog_components").all(), [{ component_id: "legacy-baseline", component_kind: "legacy-baseline", origin_schema_version: 15, origin_database_sha256: input.databaseSha256 }]);
    assert.deepEqual(catalog.prepare("SELECT * FROM catalog_component_sources ORDER BY source_snapshot_id").all(),
      catalog.prepare("SELECT 'legacy-baseline' component_id,id source_snapshot_id,status original_status FROM source_snapshots ORDER BY id").all(), "Source membership drift");
    assert.deepEqual(catalog.prepare("SELECT * FROM legacy_catalog_heads ORDER BY provider,feed").all(),
      catalog.prepare("SELECT provider,feed,id source_snapshot_id FROM source_snapshots WHERE status='active' ORDER BY provider,feed").all(), "Catalog head drift");
    assert.deepEqual(user.prepare("SELECT * FROM conversion_metadata ORDER BY key").all(), [
      { key: "format", value: productionConversionFormat }, { key: "origin_database_sha256", value: input.databaseSha256 },
      { key: "state", value: "reconciled" },
    ]);
  } finally { user.close(); catalog.close(); }
}

export async function convertVerifiedCatalogBackup(options: ProductionConversionOptions): Promise<ProductionConversionManifest> {
  assert(["win32", "linux"].includes(process.platform), "Conversion requires Windows or Linux");
  assert(Number.isSafeInteger(options.batchSize ?? 1000) && (options.batchSize ?? 1000) >= 1 && (options.batchSize ?? 1000) <= 10_000, "Invalid conversion batch size");
  options.signal?.throwIfAborted();
  const sourcePath = localConversionPath(options.verifiedBackupPath);
  const destination = localConversionPath(options.destinationDirectory);
  const containment = relative(destination, sourcePath);
  assert(containment.startsWith("..") || /^[A-Za-z]:/u.test(containment), "Source cannot be inside conversion destination");
  await plainPath(dirname(destination), "directory");
  // Check headroom before duplicating the input for inspection as well.
  await capacityForConversion(destination, (await plainPath(sourcePath, "file")).size);
  const verified = await verifiedInput(sourcePath);
  let owner: Database.Database | undefined;
  let catalog: Database.Database | undefined;
  let user: Database.Database | undefined;
  try {
    const capacity = await capacityForConversion(destination, verified.sourceBytes);
    if (!options.resume) {
      await absent(destination); await mkdir(destination);
      await writeFile(join(destination, markerFile), `${JSON.stringify(verified.input, null, 2)}\n`, { flag: "wx" });
      await flush(join(destination, markerFile));
    } else {
      await plainPath(destination, "directory");
      assert.deepEqual(JSON.parse(await readFile(join(destination, markerFile), "utf8")), verified.input, "Conversion resume input/version drift");
      await absent(join(destination, productionConversionManifest));
    }
    const allowed = new Set([markerFile, lockFile, `${lockFile}-journal`, pendingManifest, files.catalog, `${files.catalog}-journal`, files.user, `${files.user}-journal`]);
    for (const name of await readdir(destination)) {
      if (name === "recovery-smoke") { await plainPath(join(destination, name), "directory"); continue; }
      assert(allowed.has(name), "Unexpected conversion destination content"); await plainPath(join(destination, name), "file");
    }
    owner = new Database(join(destination, lockFile), { timeout: 0 });
    owner.exec("CREATE TABLE IF NOT EXISTS owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1)); BEGIN EXCLUSIVE");
    const expectedOwner = new Database(":memory:");
    try {
      expectedOwner.exec("CREATE TABLE IF NOT EXISTS owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1))");
      assert.deepEqual(ddl.schemaObjects(owner), ddl.schemaObjects(expectedOwner), "Conversion owner schema drift");
    } finally { expectedOwner.close(); }
    // An interrupted staging write is unpublished. Sole ownership and verified
    // input identity precede deleting this exact conversion-owned file.
    if ((await readdir(destination)).includes(pendingManifest)) await rm(join(destination, pendingManifest));
    // A crash after sealing is resumable only after input verification and sole ownership.
    if (options.resume) for (const name of [files.catalog, files.user]) {
      if ((await readdir(destination)).includes(name)) unsealOwnedWindowsFile(join(destination, name));
    }
    catalog = new Database(join(destination, files.catalog)); user = new Database(join(destination, files.user));
    ddl.configureDestination(catalog); ddl.configureDestination(user);
    const objects = ddl.schemaObjects(verified.connection.sqlite);
    initialize(catalog, objects, "catalog"); initialize(user, objects, "user");
    assertSplitSchema(catalog, objects, "catalog", verified.input.databaseSha256);
    assertSplitSchema(user, objects, "user", verified.input.databaseSha256);
    for (const table of ["source_snapshots", ...catalogTables]) copyBounded(verified.connection.sqlite, catalog, { sourceTable: table, targetTable: table }, options);
    if (!catalog.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_components'").get()) catalog.transaction(() => ddl.createCatalogMetadata(catalog!, verified.input.databaseSha256))();
    for (const spec of registrySpecs) copyBounded(verified.connection.sqlite, user, spec, options);
    for (const table of userTables) copyBounded(verified.connection.sqlite, user, { sourceTable: table, targetTable: table }, options);
    copySequences(verified.connection.sqlite, catalog, catalogTables); copySequences(verified.connection.sqlite, user, userTables);
    const reconciliation = ["source_snapshots", ...catalogTables, ...userTables].map(table => {
      const report = tableDigest(verified.connection.sqlite, table);
      assert.deepEqual(tableDigest(userTables.includes(table as typeof userTables[number]) ? user! : catalog!, table), report, `Row reconciliation failed: ${table}`);
      return report;
    });
    const registries = registrySpecs.map(spec => {
      const original = queryDigest(verified.connection.sqlite, `SELECT ${spec.projection} FROM ${quote(spec.sourceTable)} ORDER BY rowid`);
      assert.deepEqual(queryDigest(user!, `SELECT ${spec.columns!.map(quote).join(",")} FROM ${quote(spec.targetTable)} ORDER BY rowid`), original, "Registry reconciliation failed");
      return { table: spec.targetTable, ...original };
    });
    assertDatabaseIntegrity(catalog); assertDatabaseIntegrity(user);
    user.transaction(() => {
      const insert = user!.prepare("INSERT INTO conversion_metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
      insert.run("format", productionConversionFormat); insert.run("origin_database_sha256", verified.input.databaseSha256); insert.run("state", "reconciled");
    })();
    const sequences = { catalog: sequencesDigest(catalog), user: sequencesDigest(user) };
    options.fault?.("after-reconciliation", "", 0);
    const catalogSchemaHash = schemaHash(catalog); const userSchemaHash = schemaHash(user);
    catalog.close(); catalog = undefined; user.close(); user = undefined;
    const catalogReceipt = await componentReceipt(join(destination, files.catalog), catalogSchemaHash);
    const userReceipt = await componentReceipt(join(destination, files.user), userSchemaHash);
    options.fault?.("after-seal", "", 0);
    smoke(join(destination, files.catalog), join(destination, files.user), reconciliation, registries, verified.input, sequences);
    // Verify the original v1 backup can still restore and the converted stores
    // can be copied/reopened independently. No application startup selection changes.
    const validation = join(destination, "recovery-smoke");
    await mkdir(validation).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    await plainPath(validation, "directory");
    const recoveryFiles = new Set(["source.sqlite", "source.sqlite-wal", "source.sqlite-shm", files.catalog, files.user]);
    for (const name of await readdir(validation)) {
      assert(recoveryFiles.has(name), "Unexpected recovery smoke content"); await plainPath(join(validation, name), "file");
    }
    // Resume may find a torn unpublished recovery copy. These exact paths are
    // conversion-owned, never user inputs; reject unknown entries before repair.
    for (const name of await readdir(validation)) await rm(join(validation, name));
    await copyFile(sourcePath, join(validation, "source.sqlite"), constants.COPYFILE_EXCL);
    assert.equal(await sha256File(join(validation, "source.sqlite")), verified.input.databaseSha256, "Restored original backup hash mismatch");
    const restoredOriginal = openDatabase(join(validation, "source.sqlite"), { readonly: true, fileMustExist: true });
    try { assertDatabaseIntegrity(restoredOriginal.sqlite); assert.equal(getSchemaVersion(restoredOriginal), 15); }
    finally { restoredOriginal.close(); }
    for (const name of [files.catalog, files.user]) {
      await copyFile(join(destination, name), join(validation, name), constants.COPYFILE_EXCL);
      await flush(join(validation, name));
      assert.equal(await sha256File(join(validation, name)), await sha256File(join(destination, name)), "Restored component hash mismatch");
    }
    smoke(join(validation, files.catalog), join(validation, files.user), reconciliation, registries, verified.input, sequences);
    assert.equal(await sha256File(sourcePath), verified.input.databaseSha256, "Source changed during conversion");
    assert.equal(await sha256File(backupManifestPath(sourcePath)), verified.input.backupManifestSha256, "Backup manifest changed during conversion");
    const manifest = conversionManifestSchema.parse({ format: productionConversionFormat, formatVersion: 1,
      input: verified.input, capacity, catalog: catalogReceipt, user: userReceipt, reconciliation, registries, sequences,
      directoryProtection: await guardWindowsDirectory(destination),
      closure: { complete: true, componentIds: ["legacy-baseline"], sourceSnapshotIds: verified.input.sourceSnapshotIds,
        retention: "all-legacy-catalog-user-history-and-provenance" },
      validation: { integrity: "ok", foreignKeys: "ok", fullRowReconciliation: "ok", immutableHistoryTriggers: 6,
        readonlySmoke: "ok", sourceUnchanged: true, restoredDestination: "verified" }, publication: "ready-for-operator-review",
      limits: ["no-application-selection-changed", "owner-admin-can-override-acls", "fsync-and-process-crash-evidence-not-physical-power-loss-proof"] });
    options.fault?.("before-publication", "", 0);
    options.signal?.throwIfAborted();
    await publishManifest(destination, manifest, options);
    return manifest;
  } finally {
    catalog?.close(); user?.close(); await verified.dispose();
    if (owner) { if (owner.inTransaction) owner.exec("ROLLBACK"); owner.close(); }
  }
}

async function verifyPackage(directory: string, requireSealing: boolean) {
  await plainPath(directory, "directory");
  await plainPath(join(directory, productionConversionManifest), "file");
  const manifest = conversionManifestSchema.parse(JSON.parse(await readFile(join(directory, productionConversionManifest), "utf8")));
  assert.equal(manifest.catalog.file, files.catalog); assert.equal(manifest.user.file, files.user);
  assert.deepEqual(manifest.closure.sourceSnapshotIds, manifest.input.sourceSnapshotIds, "Conversion closure/source mismatch");
  if (requireSealing) assert.equal(windowsAclIdentity(directory), manifest.directoryProtection, "Conversion directory protection drift");
  for (const receipt of [manifest.catalog, manifest.user]) {
    const path = join(directory, receipt.file);
    for (const suffix of ["-journal", "-wal", "-shm"]) await absent(`${path}${suffix}`);
    assert.equal((await plainPath(path, "file")).size, receipt.sizeBytes, "Conversion component size mismatch");
    assert.equal(await sha256File(path), receipt.sha256, "Conversion component hash mismatch");
    if (requireSealing) assert.equal(windowsAclIdentity(path), receipt.sealing.sddl, "Conversion component protection drift");
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try { assert.equal(schemaHash(db), receipt.schemaSha256, "Conversion schema mismatch"); } finally { db.close(); }
  }
  smoke(join(directory, files.catalog), join(directory, files.user), manifest.reconciliation, manifest.registries, manifest.input, manifest.sequences);
  return manifest;
}

export async function verifyProductionConversion(directory: string) { return verifyPackage(directory, true); }

// This receipt stays inside a first-run attempt. It is not a user-history
// conversion package and cannot be used with the upgrade or restore commands.
export type FirstRunConversion = Pick<ProductionConversionManifest,
  "format" | "catalog" | "user" | "reconciliation" | "registries" | "sequences"> & {
  kind: "first-run-catalog-projection-v1";
  input: Pick<ProductionConversionManifest["input"], "databaseSha256" | "sourceSnapshotIds">;
};

/** The receipt a bundled first-run catalog carries; the unpacked copy is re-parsed with it. */
export const firstRunConversionSchema = conversionManifestSchema
  .pick({ format: true, catalog: true, user: true, reconciliation: true, registries: true, sequences: true })
  .extend({
    kind: z.literal("first-run-catalog-projection-v1"),
    input: z.strictObject({ databaseSha256: sha, sourceSnapshotIds: z.array(z.string().min(1)) }),
  });

export async function prepareFirstRunConversion(
  backup: VerifiedBackup,
  destination: string,
  signal?: AbortSignal,
): Promise<FirstRunConversion> {
  const tables = ["source_snapshots", ...catalogTables];
  const catalogPath = join(destination, files.catalog);
  const userPath = join(destination, files.user);
  const input = {
    databaseSha256: backup.manifest.databaseSha256,
    sourceSnapshotIds: backup.manifest.sourceSnapshotIds,
  };
  const backupInfo = await plainPath(backup.backupPath, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) await absent(backup.backupPath + suffix);
  await capacityForConversion(destination, backupInfo.size);
  await mkdir(destination);
  const guard = openCatalogFileGuard(backup.backupPath);
  let authority: ReturnType<typeof openDatabase> | undefined;
  let catalogConnection: Database.Database | undefined;
  let userConnection: Database.Database | undefined;
  let reconciliation: FirstRunConversion["reconciliation"];
  let registries: FirstRunConversion["registries"];
  let sequences: FirstRunConversion["sequences"];
  let catalogSchemaHash: string;
  let userSchemaHash: string;
  try {
    assert.equal(await sha256File(backup.backupPath), input.databaseSha256, "First-run backup hash changed");
    assert.equal(input.sourceSnapshotIds.length, 1, "First-run backup must have one source");
    authority = openDatabase(":memory:");
    const catalog = catalogConnection = new Database(catalogPath);
    const user = userConnection = new Database(userPath);
    migrateSchema15Fixture(authority);
    const objects = ddl.schemaObjects(authority.sqlite);
    if (backup.manifest.schemaVersion === CURRENT_SCHEMA_VERSION) migrateDatabase(authority);
    else assert.equal(backup.manifest.schemaVersion, 15, "Unsupported first-run source schema");
    const reviewedCatalogObjects = ddl.schemaObjects(authority.sqlite).filter(object => tables.includes(object.tbl_name));
    const sourceUri = pathToFileURL(backup.backupPath);
    sourceUri.search = "mode=ro&immutable=1";
    const source = new Database(sourceUri.href, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(ddl.schemaObjects(source).filter(object => tables.includes(object.tbl_name)),
        reviewedCatalogObjects, "First-run source catalog schema changed");
      ddl.configureDestination(catalog);
      ddl.configureDestination(user);
      const deferredIndexes = objects.filter(object => tables.includes(object.tbl_name)
        && object.type === "index" && object.sql?.startsWith("CREATE INDEX "));
      initialize(catalog, objects.filter(object => !deferredIndexes.includes(object)), "catalog");
      initialize(user, objects, "user");
      // The frozen schema-15 shape has no printing kinds; a current source holds them, so a new install keeps them (#2011).
      if (backup.manifest.schemaVersion === CURRENT_SCHEMA_VERSION)
        for (const sql of printingKindMigration().filter(statement => statement.trim().startsWith("ALTER TABLE `printings`")))
          catalog.exec(sql);
      catalog.prepare("ATTACH DATABASE ? AS incoming").run(sourceUri.href);
      catalog.transaction(() => {
        const journal = catalog.prepare("INSERT INTO conversion_copy_progress VALUES(?,?,1)");
        for (const table of tables) {
          signal?.throwIfAborted();
          const columns = ddl.tableColumns(catalog, table).map(quote).join(",");
          const from = `incoming.${quote(table)}`;
          // Schema 21 adds flavor names and aliases. The preserved schema-15
          // component has the same printed alias selected by historical staging.
          const predicate = table === "printing_name_aliases" && backup.manifest.schemaVersion >= 21
            ? "WHERE alias_kind='printed' AND face_index=-1" : "";
          const expectedRows = catalog.prepare(`SELECT count(*) FROM ${from} ${predicate}`).pluck().get();
          const copied = catalog.prepare(`INSERT INTO main.${quote(table)} (rowid,${columns})
            SELECT rowid,${columns} FROM ${from} ${predicate} ORDER BY rowid`).run().changes;
          assert.equal(copied, expectedRows, `Incomplete first-run catalog copy: ${table}`);
          journal.run(table, copied);
        }
        copySequences(source, catalog, catalogTables);
        for (const index of deferredIndexes) catalog.exec(index.sql!);
        ddl.createCatalogMetadata(catalog, input.databaseSha256);
      })();
      catalog.exec("DETACH DATABASE incoming");
    } finally {
      source.close();
    }
    assert.deepEqual(catalog.prepare("SELECT id FROM source_snapshots WHERE status='active'").pluck().all(),
      input.sourceSnapshotIds, "First-run source closure changed");
    reconciliation = tables.map(table => catalogTableDigest(catalog, table));
    reconciliation.push(...userTables.map(table => catalogTableDigest(user, table)));
    registries = registrySpecs.map(({ targetTable }) => catalogTableDigest(user, targetTable));
    sequences = { catalog: sequencesDigest(catalog), user: sequencesDigest(user) };
    assertDatabaseIntegrity(user);
    catalogSchemaHash = schemaHash(catalog);
    userSchemaHash = schemaHash(user);
    guard.assertHeld();
  } finally {
    try { catalogConnection?.close(); } finally {
      try { userConnection?.close(); } finally {
        try { authority?.close(); } finally { guard.close(); }
      }
    }
  }
  signal?.throwIfAborted();
  await flush(catalogPath);
  await flush(userPath);
  const result: FirstRunConversion = {
    kind: "first-run-catalog-projection-v1", format: productionConversionFormat, input, reconciliation, registries, sequences,
    catalog: await componentReceipt(catalogPath, catalogSchemaHash),
    user: await componentReceipt(userPath, userSchemaHash),
  };
  const receipt = join(destination, productionConversionManifest);
  await writeFile(receipt, JSON.stringify(result) + "\n", { flag: "wx" });
  await flush(receipt);
  return result;
}

/** Restores a closed review package only. Does not install a mutable app store or choose a profile. */
export async function restoreProductionConversion(sourceDirectory: string, destinationDirectory: string) {
  const source = localConversionPath(sourceDirectory); const destination = localConversionPath(destinationDirectory);
  for (const [parent, child] of [[source, destination], [destination, source]]) {
    const path = relative(parent!, child!);
    assert(path.startsWith(`..${sep}`) || path === ".." || /^[A-Za-z]:/u.test(path), "Restore source/destination cannot overlap");
  }
  await plainPath(dirname(destination), "directory"); await absent(destination);
  const originManifestSha256 = await sha256File(join(source, productionConversionManifest));
  // A transported package may inherit another machine/user's DACL. Byte/schema
  // validation precedes copying; the new owned destination receives native ACLs.
  const original = await verifyPackage(source, false);
  await capacityForConversion(destination, original.catalog.sizeBytes + original.user.sizeBytes);
  await mkdir(destination);
  for (const receipt of [original.catalog, original.user]) {
    const path = join(destination, receipt.file);
    await copyFile(join(source, receipt.file), path, constants.COPYFILE_EXCL); await flush(path);
    assert.equal(await sha256File(path), receipt.sha256, "Restore copy hash mismatch");
  }
  smoke(join(destination, files.catalog), join(destination, files.user), original.reconciliation, original.registries, original.input, original.sequences);
  const catalog = await componentReceipt(join(destination, files.catalog), original.catalog.schemaSha256);
  const user = await componentReceipt(join(destination, files.user), original.user.schemaSha256);
  assert.equal(await sha256File(join(source, productionConversionManifest)), originManifestSha256, "Restore source manifest changed");
  const manifest = conversionManifestSchema.parse({ ...original, catalog, user, directoryProtection: await guardWindowsDirectory(destination),
    restoration: { originManifestSha256, kind: "destination-only-closed-copy" } });
  await publishManifest(destination, manifest);
  return verifyProductionConversion(destination);
}
