// Slice 5E: isolated authored-offline candidates only. No application or live-file opener.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { assertDatabaseIntegrity, sha256File } from "../src/backup.js";
import { experimentalStagingPrimitives as staging, type StagedNormalizedScryfallCard } from "../src/catalog-staging.js";
import { SCRYFALL_ALL_CARDS_FEED, SCRYFALL_CATALOG_PROVIDER, SCRYFALL_CATALOG_SOURCE_SCHEMA } from "../src/catalog-source.js";
import { normalizeScryfallCommanderCatalogFacts } from "../src/commander-catalog-normalize.js";
import { assertCommanderCatalogFactSnapshot } from "../src/commander-catalog-store.js";
import { openDatabase, type DatabaseConnection } from "../src/database.js";
import { readGzipJsonLines } from "../src/gzip-jsonl.js";
import { getSchemaVersion, migrateSchema15Fixture } from "../src/migrations.js";
import type { ScryfallBulkItem } from "../src/scryfall-client.js";
import { normalizeScryfallCard } from "../src/scryfall-normalize.js";
import { auditSchema15, userTables } from "./catalog-migration-audit.js";
import type { SyntheticGeneration } from "./catalog-dependency-mapping.js";

export const candidateFormat = "mtg-tool-synthetic-sealed-candidate-v1";
export const candidateManifestFile = "candidate.json";
export const candidateDatabaseFile = "generation.sqlite";
const journalSql = `CREATE TABLE candidate_build_journal (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), fingerprint TEXT NOT NULL,
  source_json TEXT NOT NULL, records INTEGER NOT NULL CHECK(records>=0),
  phase TEXT NOT NULL CHECK(phase IN ('reading','validated'))
)`;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface CandidateBuildOptions {
  kind: "authored-offline-synthetic-archive";
  directory: string;
  generationId: string;
  compressedFilePath: string;
  compressedSha256: string;
  bulkItem: ScryfallBulkItem;
  retrievedAt: string;
  batchSize?: number;
  minimumRecords?: number;
  maximumLineBytes?: number;
  maximumUncompressedBytes?: number;
  signal?: AbortSignal;
  /** Synchronous fault/process-exit instrumentation; never schedule deferred mutations. */
  fault?: (point: "before-batch-commit" | "after-batch-commit" | "after-validation" | "after-seal" | "before-publication" | "after-publication", records: number) => void;
}
interface Manifest {
  format: typeof candidateFormat;
  generationId: string;
  fingerprint: string;
  snapshotId: string;
  records: number;
  sha256: string;
  sizeBytes: number;
  schemaVersion: 15;
  logicalSha256: string;
  sealing: "sqlite-dml-guards-readonly-file-and-verified-reader";
}

async function regular(path: string) {
  const info = await lstat(path);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Expected regular unlinked file");
  const canonical = await realpath(path);
  assert.equal(canonical.toLowerCase(), resolve(path).toLowerCase(), "Path traverses a link");
  return info;
}
async function absent(path: string) {
  try { await lstat(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}
async function directory(path: string) {
  if (await absent(path)) await mkdir(path);
  const info = await lstat(path);
  assert(info.isDirectory() && !info.isSymbolicLink(), "Expected real candidate directory");
  assert.equal((await realpath(path)).toLowerCase(), resolve(path).toLowerCase(), "Directory traverses a link");
  const allowed = new Set(["builder.sqlite", "builder.sqlite-wal", "builder.sqlite-shm", "builder.sqlite-journal",
    "lock.sqlite", "lock.sqlite-journal", candidateDatabaseFile, `${candidateDatabaseFile}-wal`,
    `${candidateDatabaseFile}-shm`, `${candidateDatabaseFile}-journal`, candidateManifestFile, "candidate.pending"]);
  for (const name of await readdir(path)) {
    assert(allowed.has(name), "Unrecognized candidate directory contents");
    await regular(join(path, name));
  }
}

// Pin actual source/migrations and runtime, rather than relying on a manually bumped label.
async function implementationFingerprint() {
  const entries: [string, string][] = [];
  async function walk(url: URL, prefix: string) {
    for (const name of (await readdir(url)).sort()) {
      const child = new URL(name, url);
      const info = await lstat(child);
      assert(!info.isSymbolicLink(), "Implementation tree traverses a link");
      if (info.isDirectory()) await walk(new URL(`${name}/`, url), `${prefix}${name}/`);
      else if (info.isFile()) entries.push([`${prefix}${name}`, createHash("sha256").update(await readFile(child)).digest("hex")]);
    }
  }
  await walk(new URL("../src/", import.meta.url), "data/src/");
  await walk(new URL("../drizzle/", import.meta.url), "data/drizzle/");
  await walk(new URL("../../shared/src/", import.meta.url), "shared/src/");
  for (const name of ["catalog-candidate-builder.ts", "catalog-migration-audit.ts"]) {
    entries.push([name, createHash("sha256").update(await readFile(new URL(name, import.meta.url))).digest("hex")]);
  }
  entries.push(["lockfile", createHash("sha256").update(await readFile(new URL("../../../pnpm-lock.yaml", import.meta.url))).digest("hex")]);
  const db = new Database(":memory:");
  try { return digest([candidateFormat, entries, process.version, process.platform, process.arch,
    db.prepare("SELECT sqlite_version() AS version").get()]); }
  finally { db.close(); }
}

function sealDefinitions(connection: DatabaseConnection) {
  const tables = connection.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return tables.flatMap(({ name }) => ["INSERT", "UPDATE", "DELETE"].map(operation => {
    assert(/^[a-z_]+$/u.test(name), "Unexpected table name");
    const trigger = `candidate_sealed_${name}_${operation.toLowerCase()}`;
    return { name: trigger, sql: `CREATE TRIGGER ${trigger} BEFORE ${operation} ON "${name}" BEGIN SELECT RAISE(ABORT, 'sealed candidate'); END` };
  }));
}
function validateCatalog(connection: DatabaseConnection, records: number, snapshotId: string) {
  assert.equal(getSchemaVersion(connection), 15, "Unsupported candidate schema");
  assertDatabaseIntegrity(connection.sqlite);
  const counts = staging.catalogCounts(connection);
  assert.equal(counts.printings, records, "Duplicate printing IDs or mismatched cursor");
  assert(counts.oracleCards > 0, "Candidate has no Oracle identities");
  assertCommanderCatalogFactSnapshot(connection, snapshotId, counts.oracleCards);
  for (const table of userTables) assert.equal((connection.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 0, "Candidate contains user rows");
  return counts;
}

export async function validateSealedSyntheticCandidate(path: string): Promise<Manifest> {
  await regular(join(path, candidateManifestFile));
  const manifest = JSON.parse(await readFile(join(path, candidateManifestFile), "utf8")) as Manifest;
  await validateSealedFile(path, manifest);
  return manifest;
}

async function validateSealedFile(path: string, manifest: Manifest) {
  assert.equal(manifest.format, candidateFormat, "Unsupported sealed candidate format");
  assert.equal(manifest.schemaVersion, 15);
  assert.equal(manifest.sealing, "sqlite-dml-guards-readonly-file-and-verified-reader");
  assert(/^[a-z][a-z0-9-]{0,63}$/u.test(manifest.generationId) && manifest.generationId !== "legacy-baseline", "Invalid generation ID");
  assert(/^[0-9a-f]{64}$/u.test(manifest.fingerprint) && /^[0-9a-f]{64}$/u.test(manifest.sha256), "Invalid manifest hash");
  assert(Number.isSafeInteger(manifest.records) && manifest.records > 0, "Invalid record count");
  const file = join(path, candidateDatabaseFile);
  const info = await regular(file);
  assert.equal(info.size, manifest.sizeBytes, "Candidate size mismatch");
  assert.equal(info.mode & 0o222, 0, "Candidate file is not readonly");
  for (const suffix of ["-wal", "-shm", "-journal"]) assert(await absent(`${file}${suffix}`), "Sealed candidate has sidecars");
  assert.equal(await sha256File(file), manifest.sha256, "Sealed candidate hash mismatch");
  const connection = openDatabase(file, { readonly: true, fileMustExist: true });
  try {
    validateCatalog(connection, manifest.records, manifest.snapshotId);
    const sources = connection.sqlite.prepare("SELECT id,status FROM source_snapshots").all();
    assert.deepEqual(sources, [{ id: manifest.snapshotId, status: "staging" }], "Unexpected candidate provenance");
    for (const trigger of sealDefinitions(connection)) {
      assert.equal((connection.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(trigger.name) as { sql: string } | undefined)?.sql, trigger.sql, "Missing or changed seal guard");
    }
    assert.equal(digest(auditSchema15(connection)), manifest.logicalSha256, "Candidate logical evidence mismatch");
  } finally { connection.close(); }
  assert.equal(await sha256File(file), manifest.sha256, "Candidate changed during validation");
}

export async function buildSyntheticCandidate(options: CandidateBuildOptions): Promise<{ outcome: "sealed" | "reused"; manifest: Manifest; generation: SyntheticGeneration }> {
  options = { ...structuredClone({ ...options, signal: undefined, fault: undefined }), signal: options.signal, fault: options.fault };
  assert.equal(options.kind, "authored-offline-synthetic-archive", "Synthetic archive authorization required");
  assert(/^[a-z][a-z0-9-]{0,63}$/u.test(options.generationId) && options.generationId !== "legacy-baseline", "Invalid generation ID");
  const limits = { batchSize: options.batchSize ?? 1000, minimumRecords: options.minimumRecords ?? 1,
    maximumLineBytes: options.maximumLineBytes ?? 4 * 1024 * 1024, maximumUncompressedBytes: options.maximumUncompressedBytes ?? 8 * 1024 * 1024 * 1024 };
  for (const value of Object.values(limits)) assert(Number.isSafeInteger(value) && value > 0, "Invalid builder limit");
  assert(limits.batchSize <= 10_000, "Batch size exceeds bound");
  options.signal?.throwIfAborted();
  const archiveInfo = await regular(options.compressedFilePath);
  assert.equal(archiveInfo.size, options.bulkItem.compressed_size, "Archive size mismatch");
  assert.equal(await sha256File(options.compressedFilePath), options.compressedSha256, "Archive hash mismatch");
  assert.equal(options.bulkItem.type, "all_cards", "Expected all_cards feed");
  const fingerprint = digest({ implementation: await implementationFingerprint(), generationId: options.generationId,
    archive: options.compressedSha256, bulkItem: options.bulkItem, retrievedAt: options.retrievedAt, limits });
  const uuidHex = fingerprint.slice(0, 32);
  const snapshotId = `${uuidHex.slice(0, 8)}-${uuidHex.slice(8, 12)}-4${uuidHex.slice(13, 16)}-8${uuidHex.slice(17, 20)}-${uuidHex.slice(20)}`;
  const source = sourceSnapshotRefSchema.parse({ schemaVersion: 1, snapshotId, provider: SCRYFALL_CATALOG_PROVIDER,
    feed: SCRYFALL_ALL_CARDS_FEED, providerUpdatedAt: { state: "known", value: options.bulkItem.updated_at },
    retrievedAt: options.retrievedAt, contentSha256: options.compressedSha256, sourceSchema: SCRYFALL_CATALOG_SOURCE_SCHEMA });
  await directory(options.directory);
  // Independent OS-backed SQLite lock: no stale lock-file deletion, PID guesses or long catalog transaction.
  const lock = new Database(join(options.directory, "lock.sqlite"), { timeout: 50 });
  let connection: DatabaseConnection | undefined;
  try {
    lock.pragma("journal_mode=DELETE");
    lock.exec("BEGIN EXCLUSIVE");
    const result = (manifest: Manifest, outcome: "sealed" | "reused") => ({ outcome, manifest,
      generation: { kind: "newly-generated-synthetic-staging" as const, generationId: manifest.generationId,
        path: join(options.directory, candidateDatabaseFile), sha256: manifest.sha256 } });
    if (!await absent(join(options.directory, candidateManifestFile))) {
      const manifest = await validateSealedSyntheticCandidate(options.directory);
      assert.equal(manifest.fingerprint, fingerprint, "Published candidate input/version mismatch");
      return result(manifest, "reused");
    }
    const builder = join(options.directory, "builder.sqlite");
    const fresh = await absent(builder);
    connection = openDatabase(builder, { fileMustExist: !fresh });
    connection.sqlite.pragma("synchronous=FULL");
    connection.sqlite.pragma("busy_timeout=100");
    const empty = (connection.sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() as { n: number }).n === 0;
    if (fresh || empty) {
      migrateSchema15Fixture(connection);
      connection.sqlite.transaction(() => {
        connection!.sqlite.exec(journalSql);
        staging.insertStagingSnapshot(connection!, source);
        connection!.sqlite.prepare("INSERT INTO candidate_build_journal VALUES (1,?,?,0,'reading')").run(fingerprint, JSON.stringify(source));
      }).immediate();
    }
    const sql = connection.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='candidate_build_journal'").get() as { sql: string } | undefined;
    assert.equal(sql?.sql, journalSql, "Unknown or incomplete build journal");
    assert.equal(getSchemaVersion(connection), 15, "Unsupported builder schema");
    assertDatabaseIntegrity(connection.sqlite);
    const journal = connection.sqlite.prepare("SELECT * FROM candidate_build_journal").all() as { fingerprint: string; source_json: string; records: number; phase: string }[];
    assert.equal(journal.length, 1, "Invalid build journal");
    const progress = journal[0]!;
    assert.equal(progress.fingerprint, fingerprint, "Resume input/version mismatch");
    assert.equal(progress.source_json, JSON.stringify(source), "Resume source mismatch");
    assert.deepEqual(connection.sqlite.prepare(`SELECT id,provider,feed,provider_updated_at,provider_updated_state,
      provider_updated_reason,retrieved_at,content_sha256,source_schema,status FROM source_snapshots`).all(), [{
      id: snapshotId, provider: source.provider, feed: source.feed, provider_updated_at: options.bulkItem.updated_at,
      provider_updated_state: "known", provider_updated_reason: null, retrieved_at: source.retrievedAt,
      content_sha256: source.contentSha256, source_schema: source.sourceSchema, status: "staging",
    }], "Resume source rows mismatch");
    assert(Number.isSafeInteger(progress.records) && progress.records >= 0, "Invalid resume cursor");
    assert.equal(staging.catalogCounts(connection).printings, progress.records, "Resume cursor/row mismatch");
    let records = progress.records;
    if (progress.phase === "reading") {
      const write = staging.createBatchWriter(connection);
      const batch: StagedNormalizedScryfallCard[] = [];
      let replayed = 0;
      const commit = () => {
        options.signal?.throwIfAborted();
        connection!.sqlite.transaction(() => {
          write(batch);
          connection!.sqlite.prepare("UPDATE candidate_build_journal SET records=? WHERE singleton=1").run(records + batch.length);
          options.fault?.("before-batch-commit", records + batch.length);
          options.signal?.throwIfAborted();
        }).immediate();
        records += batch.length;
        batch.length = 0;
        options.fault?.("after-batch-commit", records);
      };
      for await (const line of readGzipJsonLines(options.compressedFilePath, { ...limits, signal: options.signal })) {
        options.signal?.throwIfAborted();
        if (replayed++ < progress.records) continue;
        const raw: unknown = JSON.parse(line.text);
        batch.push({ ...normalizeScryfallCard(raw, source), commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(raw, source) ?? undefined });
        if (batch.length === limits.batchSize) commit();
      }
      assert(replayed >= progress.records, "Archive is shorter than resume cursor");
      if (batch.length > 0) commit();
      assert(records >= limits.minimumRecords, "Candidate below minimum record threshold");
      connection.sqlite.transaction(() => {
        staging.resolveRelatedParts(connection!);
        staging.finalizeCommanderCatalogFacts(connection!, snapshotId);
        validateCatalog(connection!, records, snapshotId);
        connection!.sqlite.prepare("UPDATE candidate_build_journal SET phase='validated' WHERE singleton=1").run();
      }).immediate();
      options.fault?.("after-validation", records);
    } else assert.equal(progress.phase, "validated", "Unknown builder phase");
    options.signal?.throwIfAborted();
    // Recheck raw content after streaming, before any publication.
    assert.equal(await sha256File(options.compressedFilePath), options.compressedSha256, "Archive changed during construction");
    validateCatalog(connection, records, snapshotId);
    const sealedPath = join(options.directory, candidateDatabaseFile);
    // Only our declared unpublished scratch files can be replaced; never a published generation.
    for (const name of [`${candidateDatabaseFile}-wal`, `${candidateDatabaseFile}-shm`, `${candidateDatabaseFile}-journal`, candidateDatabaseFile, "candidate.pending"]) {
      const path = join(options.directory, name);
      if (!await absent(path)) { await regular(path); await chmod(path, 0o600); await rm(path); }
    }
    connection.sqlite.prepare("VACUUM INTO ?").run(sealedPath);
    const sealed = openDatabase(sealedPath, { fileMustExist: true });
    let logicalSha256: string;
    try {
      sealed.sqlite.pragma("synchronous=FULL");
      sealed.sqlite.transaction(() => {
        sealed.sqlite.exec("DROP TABLE candidate_build_journal");
        for (const trigger of sealDefinitions(sealed)) sealed.sqlite.exec(trigger.sql);
      }).immediate();
      validateCatalog(sealed, records, snapshotId);
      logicalSha256 = digest(auditSchema15(sealed));
      assert.equal(sealed.sqlite.pragma("journal_mode=DELETE", { simple: true }), "delete", "Cannot close sealed sidecars");
    } finally { sealed.close(); }
    const fileHandle = await open(sealedPath, "r+");
    try { await fileHandle.sync(); } finally { await fileHandle.close(); }
    await chmod(sealedPath, 0o444);
    const manifest: Manifest = { format: candidateFormat, generationId: options.generationId, fingerprint, snapshotId, records,
      sha256: await sha256File(sealedPath), sizeBytes: (await regular(sealedPath)).size, schemaVersion: 15, logicalSha256,
      sealing: "sqlite-dml-guards-readonly-file-and-verified-reader" };
    await validateSealedFile(options.directory, manifest);
    options.fault?.("after-seal", records);
    options.signal?.throwIfAborted();
    const pending = await open(join(options.directory, "candidate.pending"), "wx");
    try { await pending.writeFile(`${JSON.stringify(manifest, null, 2)}\n`); await pending.sync(); }
    finally { await pending.close(); }
    options.fault?.("before-publication", records);
    options.signal?.throwIfAborted();
    await rename(join(options.directory, "candidate.pending"), join(options.directory, candidateManifestFile));
    options.fault?.("after-publication", records);
    const verified = await validateSealedSyntheticCandidate(options.directory);
    return result(verified, "sealed");
  } finally {
    connection?.close();
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
  }
}
