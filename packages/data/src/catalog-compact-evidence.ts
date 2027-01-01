import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type Database from "better-sqlite3";

export const compactEvidenceTables = [
  "catalog_dependency_storage",
  "catalog_dependency_chunks",
  "catalog_dependency_set_chunks",
] as const;
export const compactEvidenceTablesV3 = [...compactEvidenceTables, "catalog_dependency_retirements"] as const;

export interface StoredDependencyEvidence {
  family: string;
  key_json: string;
  evidence_json: string;
}

export interface EvidenceRetirementBasis {
  activeSetId: string;
  previousSetId: string | null;
  sequence: string;
  referenceEpoch: string;
  sourceSchemaSha256: string;
}

export interface CompactEvidenceRetirement {
  set_id: string;
  mappings_count: number;
  mappings_sha256: string;
  active_set_id: string;
  previous_set_id: string | null;
  activation_sequence: string;
  reference_epoch: string;
  source_schema_sha256: string;
  reason: "no-durable-proof-consumer";
}

const VERSION = 2;
const RETIREMENT_VERSION = 3;
const RETIREMENT_REASON = "no-durable-proof-consumer";
const MAX_COUNTER = 9223372036854775807n;
const CANONICAL_COUNTER_PATTERN = /^(?:0|[1-9][0-9]*)$/u;
const CODEC = "deflate-raw-json-tuples-v1";
const COMPRESSION = "deflate-raw";
const ROWS_PER_CHUNK = 256;
const MAX_RAW_CHUNK_BYTES = 1024 * 1024;
const MAX_COMPRESSED_CHUNK_BYTES = MAX_RAW_CHUNK_BYTES + 1024;
const MAX_CHUNK_INDEX = 9_007_199_254_740_991;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

type SetMeta = { mappings_count: number; mappings_sha256: string };
type ChunkMeta = { raw_bytes: number; compressed_bytes: number; compression: string; data: Buffer };
type ReadChunk = {
  chunk_index: number;
  chunk_sha256: string;
  row_count: number;
  stored_sha256: string | null;
  raw_bytes: number | null;
  compressed_bytes: number | null;
  compression: string | null;
  data: Buffer | null;
};

const hasTable = (db: Database.Database, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const isSha256 = (value: unknown): value is string =>
  typeof value === "string" && SHA256_PATTERN.test(value.toLowerCase());
const isLowerSha256 = (value: unknown): value is string => typeof value === "string" && SHA256_PATTERN.test(value);

function assertCanonicalCounter(value: unknown, label: string): asserts value is string {
  assert(
    typeof value === "string" && CANONICAL_COUNTER_PATTERN.test(value),
    `${label} is not a canonical decimal counter`,
  );
  assert(BigInt(value) <= MAX_COUNTER, `${label} is out of bounds`);
}

function assertBoundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): asserts value is number {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    `${label} is out of bounds`,
  );
}

function inflateChunk(compressed: Buffer, expectedBytes: number, label: string): Buffer {
  let raw: Buffer;
  try {
    raw = inflateRawSync(compressed, { maxOutputLength: MAX_RAW_CHUNK_BYTES });
  } catch (error) {
    throw new Error(`${label} is not valid ${COMPRESSION}`, { cause: error });
  }
  assert.equal(raw.length, expectedBytes, `${label} raw size mismatch`);
  return raw;
}

/** Installs the contract inside the caller's transaction; the caller owns the authorization context. */
export function installCompactEvidence(db: Database.Database, version: 2 | 3 = VERSION): void {
  assert(db.inTransaction, "Compact evidence must be installed inside the caller transaction");
  assert(
    version === VERSION || version === RETIREMENT_VERSION,
    `Unsupported compact evidence version ${JSON.stringify(version)}`,
  );
  const tables = version === RETIREMENT_VERSION ? compactEvidenceTablesV3 : compactEvidenceTables;
  for (const table of tables) assert(!hasTable(db, table), `Compact evidence table ${table} already exists`);

  const baseColumns = new Set(
    (db.prepare("SELECT name FROM pragma_table_info('catalog_dependency_sets')").all() as { name: string }[]).map(
      (row) => row.name,
    ),
  );
  for (const column of ["set_id", "mappings_count", "mappings_sha256"])
    assert(baseColumns.has(column), `catalog_dependency_sets is missing ${column}`);

  db.exec(`
    CREATE TABLE catalog_dependency_storage(
      singleton INTEGER PRIMARY KEY NOT NULL CHECK(typeof(singleton)='integer' AND singleton=1),
      version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version=${version}),
      codec TEXT NOT NULL CHECK(codec='${CODEC}'),
      rows_per_chunk INTEGER NOT NULL CHECK(typeof(rows_per_chunk)='integer' AND rows_per_chunk=${ROWS_PER_CHUNK}),
      raw_chunk_bytes INTEGER NOT NULL CHECK(typeof(raw_chunk_bytes)='integer' AND raw_chunk_bytes=${MAX_RAW_CHUNK_BYTES})
    ) STRICT;
    INSERT INTO catalog_dependency_storage VALUES (1,${version},'${CODEC}',${ROWS_PER_CHUNK},${MAX_RAW_CHUNK_BYTES});
    CREATE TABLE catalog_dependency_chunks(
      sha256 TEXT PRIMARY KEY NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      raw_bytes INTEGER NOT NULL CHECK(typeof(raw_bytes)='integer' AND raw_bytes>0 AND raw_bytes<=${MAX_RAW_CHUNK_BYTES}),
      compressed_bytes INTEGER NOT NULL CHECK(typeof(compressed_bytes)='integer' AND compressed_bytes>0 AND compressed_bytes<=${MAX_COMPRESSED_CHUNK_BYTES}),
      compression TEXT NOT NULL CHECK(compression='${COMPRESSION}'),
      data BLOB NOT NULL CHECK(typeof(data)='blob')
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE catalog_dependency_set_chunks(
      set_id TEXT NOT NULL REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
      chunk_index INTEGER NOT NULL CHECK(typeof(chunk_index)='integer' AND chunk_index>=0 AND chunk_index<=${MAX_CHUNK_INDEX}),
      chunk_sha256 TEXT NOT NULL REFERENCES catalog_dependency_chunks(sha256) ON DELETE RESTRICT,
      row_count INTEGER NOT NULL CHECK(typeof(row_count)='integer' AND row_count>=0 AND row_count<=${ROWS_PER_CHUNK}),
      PRIMARY KEY(set_id,chunk_index)
    ) STRICT, WITHOUT ROWID;
  `);

  const triggerPrefix = `compact_evidence_v${version}`;
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const)
    db.exec(`CREATE TRIGGER ${triggerPrefix}_storage_${operation.toLowerCase()} BEFORE ${operation}
      ON catalog_dependency_storage BEGIN SELECT RAISE(ABORT,'Compact evidence storage is immutable'); END`);
  for (const table of ["catalog_dependency_chunks", "catalog_dependency_set_chunks"] as const) {
    db.exec(`CREATE TRIGGER ${triggerPrefix}_${table}_insert_owner BEFORE INSERT ON ${table}
      BEGIN SELECT CASE WHEN catalog_activation_authorized() IS NOT 1
        THEN RAISE(ABORT,'Compact evidence owner required') END; END`);
    for (const operation of ["UPDATE", "DELETE"] as const)
      db.exec(`CREATE TRIGGER ${triggerPrefix}_${table}_${operation.toLowerCase()}_immutable
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Compact evidence is immutable'); END`);
  }

  if (version !== RETIREMENT_VERSION) return;
  db.exec(`
    CREATE TABLE catalog_dependency_retirements(
      set_id TEXT PRIMARY KEY NOT NULL REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
      mappings_count INTEGER NOT NULL CHECK(typeof(mappings_count)='integer' AND mappings_count>=0),
      mappings_sha256 TEXT NOT NULL CHECK(length(mappings_sha256)=64 AND mappings_sha256 NOT GLOB '*[^0-9a-f]*'),
      active_set_id TEXT NOT NULL REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
      previous_set_id TEXT REFERENCES catalog_dependency_sets(set_id) ON DELETE RESTRICT,
      activation_sequence TEXT NOT NULL,
      reference_epoch TEXT NOT NULL,
      source_schema_sha256 TEXT NOT NULL CHECK(length(source_schema_sha256)=64 AND source_schema_sha256 NOT GLOB '*[^0-9a-f]*'),
      reason TEXT NOT NULL CHECK(reason='${RETIREMENT_REASON}')
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER ${triggerPrefix}_catalog_dependency_retirements_insert_owner BEFORE INSERT
      ON catalog_dependency_retirements BEGIN SELECT CASE WHEN catalog_activation_authorized() IS NOT 1
        THEN RAISE(ABORT,'Compact evidence owner required') END; END;
    CREATE TRIGGER ${triggerPrefix}_catalog_dependency_retirements_update_immutable BEFORE UPDATE
      ON catalog_dependency_retirements BEGIN SELECT RAISE(ABORT,'Compact evidence is immutable'); END;
    CREATE TRIGGER ${triggerPrefix}_catalog_dependency_retirements_delete_immutable BEFORE DELETE
      ON catalog_dependency_retirements BEGIN SELECT RAISE(ABORT,'Compact evidence is immutable'); END;
  `);
}

/** Strictly reads the installed storage marker; missing and unknown versions are refused. */
export function compactEvidenceVersion(db: Database.Database): 2 | 3 {
  const rows = db
    .prepare("SELECT singleton, version, codec, rows_per_chunk, raw_chunk_bytes FROM catalog_dependency_storage")
    .safeIntegers(false)
    .all() as {
    singleton: number;
    version: number;
    codec: string;
    rows_per_chunk: number;
    raw_chunk_bytes: number;
  }[];
  assert.equal(rows.length, 1, "Compact evidence storage marker is missing or duplicated");
  const row = rows[0]!;
  assert(
    row.version === VERSION || row.version === RETIREMENT_VERSION,
    `Compact evidence storage version ${JSON.stringify(row.version)} is unknown`,
  );
  assert.deepEqual(
    row,
    {
      singleton: 1,
      version: row.version,
      codec: CODEC,
      rows_per_chunk: ROWS_PER_CHUNK,
      raw_chunk_bytes: MAX_RAW_CHUNK_BYTES,
    },
    "Compact evidence storage metadata mismatch",
  );
  return row.version as 2 | 3;
}

export function validateCompactEvidence(db: Database.Database): void {
  compactEvidenceVersion(db);
}

/**
 * Records a destination-only retirement receipt for a set whose obsolete payload is intentionally
 * absent. This grants no deletion or garbage-collection authority; the caller core must prove the
 * basis is the actual activation head before inserting inside its own transaction.
 */
export function appendCompactEvidenceRetirement(
  db: Database.Database,
  setId: string,
  basis: EvidenceRetirementBasis,
): void {
  assert(db.inTransaction, "Compact evidence retirement requires the caller transaction");
  assert(typeof setId === "string" && setId.length > 0, "Retirement set id must be nonempty text");
  assert(basis !== null && typeof basis === "object", "Retirement basis must be an object");
  assert.equal(compactEvidenceVersion(db), RETIREMENT_VERSION, "Compact evidence retirement requires version 3");

  const { activeSetId, previousSetId, sequence, referenceEpoch, sourceSchemaSha256 } = basis;
  assert(typeof activeSetId === "string" && activeSetId.length > 0, "Retirement active set id must be nonempty text");
  assert(
    previousSetId === null || (typeof previousSetId === "string" && previousSetId.length > 0),
    "Retirement previous set id must be null or nonempty text",
  );
  assertCanonicalCounter(sequence, "Retirement activation_sequence");
  assertCanonicalCounter(referenceEpoch, "Retirement reference_epoch");
  assert(isLowerSha256(sourceSchemaSha256), "Retirement source_schema_sha256 is not a lowercase SHA-256 digest");

  const findSet = db.prepare("SELECT 1 FROM catalog_dependency_sets WHERE set_id=?");
  assert(findSet.get(activeSetId), `Unknown retirement active set ${JSON.stringify(activeSetId)}`);
  if (previousSetId !== null)
    assert(findSet.get(previousSetId), `Unknown retirement previous set ${JSON.stringify(previousSetId)}`);

  const set = db
    .prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?")
    .safeIntegers(false)
    .get(setId) as SetMeta | undefined;
  assert(set, `Unknown catalog dependency set ${JSON.stringify(setId)}`);
  assertBoundedInteger(set.mappings_count, 0, Number.MAX_SAFE_INTEGER, `mappings_count for ${setId}`);
  assert(isLowerSha256(set.mappings_sha256), `mappings_sha256 for ${setId} is not a lowercase SHA-256 digest`);
  assert(setId !== activeSetId, `Set ${JSON.stringify(setId)} is the active set and cannot be retired`);
  if (previousSetId !== null)
    assert(setId !== previousSetId, `Set ${JSON.stringify(setId)} is the previous set and cannot be retired`);
  assert(
    db.prepare("SELECT 1 FROM catalog_dependency_retirements WHERE set_id=?").get(setId) === undefined,
    `Set ${JSON.stringify(setId)} already has a retirement receipt`,
  );
  assert(
    db.prepare("SELECT 1 FROM catalog_dependency_set_chunks WHERE set_id=? LIMIT 1").get(setId) === undefined,
    `Set ${JSON.stringify(setId)} already has compact evidence`,
  );

  db.prepare(
    `INSERT INTO catalog_dependency_retirements(
       set_id,mappings_count,mappings_sha256,active_set_id,previous_set_id,
       activation_sequence,reference_epoch,source_schema_sha256,reason
     ) VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(
    setId,
    set.mappings_count,
    set.mappings_sha256,
    activeSetId,
    previousSetId,
    sequence,
    referenceEpoch,
    sourceSchemaSha256,
    RETIREMENT_REASON,
  );
}

/**
 * Reads a validated retirement receipt. A version 2 store or a set without a receipt returns
 * undefined; missing payload is never treated as proof unless this receipt exists.
 */
export function readCompactEvidenceRetirement(
  db: Database.Database,
  setId: string,
): CompactEvidenceRetirement | undefined {
  assert(typeof setId === "string", "setId must be text");
  const version = compactEvidenceVersion(db);
  if (version === VERSION) return undefined;

  const row = db
    .prepare("SELECT * FROM catalog_dependency_retirements WHERE set_id=?")
    .safeIntegers(false)
    .get(setId) as CompactEvidenceRetirement | undefined;
  if (row === undefined) return undefined;

  assert.equal(row.set_id, setId, "Retirement receipt set id mismatch");
  assertBoundedInteger(row.mappings_count, 0, Number.MAX_SAFE_INTEGER, `retired mappings_count for ${setId}`);
  assert(isLowerSha256(row.mappings_sha256), `Retirement mappings_sha256 for ${setId} is invalid`);
  assert(
    typeof row.active_set_id === "string" && row.active_set_id.length > 0,
    `Retirement active set id for ${setId} is invalid`,
  );
  assert(
    row.previous_set_id === null || (typeof row.previous_set_id === "string" && row.previous_set_id.length > 0),
    `Retirement previous set id for ${setId} is invalid`,
  );
  assertCanonicalCounter(row.activation_sequence, `Retirement activation_sequence for ${setId}`);
  assertCanonicalCounter(row.reference_epoch, `Retirement reference_epoch for ${setId}`);
  assert(isLowerSha256(row.source_schema_sha256), `Retirement source_schema_sha256 for ${setId} is invalid`);
  assert.equal(row.reason, RETIREMENT_REASON, `Retirement reason for ${setId} is invalid`);
  assert.notEqual(row.set_id, row.active_set_id, `Retired set ${JSON.stringify(setId)} is recorded as active`);
  if (row.previous_set_id !== null)
    assert.notEqual(row.set_id, row.previous_set_id, `Retired set ${JSON.stringify(setId)} is recorded as previous`);

  const set = db
    .prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?")
    .safeIntegers(false)
    .get(setId) as SetMeta | undefined;
  assert(set, `Unknown catalog dependency set ${JSON.stringify(setId)}`);
  assertBoundedInteger(set.mappings_count, 0, Number.MAX_SAFE_INTEGER, `mappings_count for ${setId}`);
  assert(isLowerSha256(set.mappings_sha256), `mappings_sha256 for ${setId} is not a lowercase SHA-256 digest`);
  assert.equal(row.mappings_count, set.mappings_count, `Retirement count for ${setId} does not match its set`);
  assert.equal(
    row.mappings_sha256,
    set.mappings_sha256,
    `Retirement digest for ${setId} does not match its immutable set metadata`,
  );
  assert(
    db.prepare("SELECT 1 FROM catalog_dependency_set_chunks WHERE set_id=? LIMIT 1").get(setId) === undefined,
    `Retired set ${JSON.stringify(setId)} still has compact evidence`,
  );

  const findSet = db.prepare("SELECT 1 FROM catalog_dependency_sets WHERE set_id=?");
  assert(
    findSet.get(row.active_set_id),
    `Unknown retirement active set ${JSON.stringify(row.active_set_id)} in receipt for ${setId}`,
  );
  if (row.previous_set_id !== null)
    assert(
      findSet.get(row.previous_set_id),
      `Unknown retirement previous set ${JSON.stringify(row.previous_set_id)} in receipt for ${setId}`,
    );
  return row;
}

/** Appends one complete set in the caller's transaction; failures propagate so the caller must roll back. */
export function appendCompactEvidence(
  db: Database.Database,
  setId: string,
  evidence: Iterable<StoredDependencyEvidence>,
): void {
  assert(db.inTransaction, "Compact evidence append requires the caller transaction");
  assert(typeof setId === "string", "setId must be text");
  validateCompactEvidence(db);

  const set = db
    .prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?")
    .safeIntegers(false)
    .get(setId) as SetMeta | undefined;
  assert(set, `Unknown catalog dependency set ${JSON.stringify(setId)}`);
  assertBoundedInteger(set.mappings_count, 0, Number.MAX_SAFE_INTEGER, `mappings_count for ${setId}`);
  assert(isSha256(set.mappings_sha256), `mappings_sha256 for ${setId} is not a SHA-256 digest`);
  assert(
    readCompactEvidenceRetirement(db, setId) === undefined,
    `Set ${JSON.stringify(setId)} has retired compact evidence and cannot be appended`,
  );
  assert(
    db.prepare("SELECT 1 FROM catalog_dependency_set_chunks WHERE set_id=? LIMIT 1").get(setId) === undefined,
    `Set ${JSON.stringify(setId)} already has compact evidence`,
  );

  const findChunk = db
    .prepare("SELECT raw_bytes, compressed_bytes, compression, data FROM catalog_dependency_chunks WHERE sha256=?")
    .safeIntegers(false);
  const insertChunk = db.prepare(
    "INSERT INTO catalog_dependency_chunks(sha256,raw_bytes,compressed_bytes,compression,data) VALUES(?,?,?,?,?)",
  );
  const insertReference = db.prepare(
    "INSERT INTO catalog_dependency_set_chunks(set_id,chunk_index,chunk_sha256,row_count) VALUES(?,?,?,?)",
  );

  const storeChunk = (raw: Buffer): string => {
    const sha = sha256Hex(raw);
    const existing = findChunk.get(sha) as ChunkMeta | undefined;
    if (existing !== undefined) {
      assertBoundedInteger(existing.raw_bytes, 1, MAX_RAW_CHUNK_BYTES, `stored raw size ${sha}`);
      assertBoundedInteger(existing.compressed_bytes, 1, MAX_COMPRESSED_CHUNK_BYTES, `stored compressed size ${sha}`);
      assert(existing.compression === COMPRESSION, `Stored chunk ${sha} has an unsupported codec`);
      assert(Buffer.isBuffer(existing.data), `Stored chunk ${sha} is not a BLOB`);
      const compressed = Buffer.from(existing.data);
      assert.equal(compressed.length, existing.compressed_bytes, `Stored chunk ${sha} compressed size mismatch`);
      const decoded = inflateChunk(compressed, existing.raw_bytes, `Stored chunk ${sha}`);
      assert(decoded.equals(raw), `SHA-256 collision or corrupt stored chunk ${sha}`);
      return sha;
    }
    const compressed = deflateRawSync(raw);
    assertBoundedInteger(compressed.length, 1, MAX_COMPRESSED_CHUNK_BYTES, `compressed size ${sha}`);
    insertChunk.run(sha, raw.length, compressed.length, COMPRESSION, compressed);
    return sha;
  };

  let chunkRows: [string, string, string][] = [];
  let chunkBytes = 0;
  let chunkIndex = 0;
  const flushChunk = (): void => {
    if (chunkRows.length === 0) return;
    const raw = Buffer.from(JSON.stringify(chunkRows), "utf8");
    assert.equal(raw.length, chunkBytes + 2, `Chunk ${chunkIndex} byte accounting mismatch`);
    assertBoundedInteger(raw.length, 1, MAX_RAW_CHUNK_BYTES, `chunk ${chunkIndex} raw size`);
    insertReference.run(setId, chunkIndex, storeChunk(raw), chunkRows.length);
    chunkIndex += 1;
    chunkRows = [];
    chunkBytes = 0;
  };

  const digest = createHash("sha256");
  digest.update("[");
  let setRows = 0;
  for (const row of evidence) {
    assert(row !== null && typeof row === "object", `Evidence row ${setRows} is not an object`);
    const { family, key_json, evidence_json } = row;
    assert(
      typeof family === "string" && typeof key_json === "string" && typeof evidence_json === "string",
      `Evidence row ${setRows} must contain exact string tuples`,
    );
    const tuple: [string, string, string] = [family, key_json, evidence_json];
    const rowBytes = Buffer.byteLength(JSON.stringify(tuple), "utf8");
    assert(
      rowBytes + 2 <= MAX_RAW_CHUNK_BYTES,
      `Evidence row ${setRows} for ${JSON.stringify(setId)} exceeds the raw chunk cap`,
    );
    if (
      chunkRows.length === ROWS_PER_CHUNK ||
      (chunkRows.length > 0 && chunkBytes + 1 + rowBytes + 2 > MAX_RAW_CHUNK_BYTES)
    )
      flushChunk();
    if (setRows > 0) digest.update(",");
    digest.update(evidence_json, "utf8");
    setRows += 1;
    assertBoundedInteger(setRows, 1, Number.MAX_SAFE_INTEGER, `row count for ${setId}`);
    assert(setRows <= set.mappings_count, `Set ${JSON.stringify(setId)} exceeds its declared row count`);
    if (chunkRows.length === 0) chunkBytes = rowBytes;
    else chunkBytes += 1 + rowBytes;
    chunkRows.push(tuple);
  }
  flushChunk();
  digest.update("]");
  const actualSha256 = digest.digest("hex");
  assert.equal(
    setRows,
    set.mappings_count,
    `Set ${JSON.stringify(setId)} has ${setRows} rows; metadata says ${set.mappings_count}`,
  );
  assert.equal(
    actualSha256,
    set.mappings_sha256.toLowerCase(),
    `Set ${JSON.stringify(setId)} evidence digest mismatch`,
  );
  if (setRows === 0) {
    // A single empty chunk marks a completed empty set and makes duplicate appends detectable.
    insertReference.run(setId, 0, storeChunk(Buffer.from("[]", "utf8")), 0);
  }
}

/**
 * Streams one set in stored order. Yielded prefixes are provisional: totals and the
 * literal evidence digest are verified only when the iterator is fully exhausted.
 */
export function* readCompactEvidence(
  db: Database.Database,
  setId: string,
): Generator<StoredDependencyEvidence, void, undefined> {
  assert(typeof setId === "string", "setId must be text");
  validateCompactEvidence(db);

  const set = db
    .prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?")
    .safeIntegers(false)
    .get(setId) as SetMeta | undefined;
  assert(set, `Unknown catalog dependency set ${JSON.stringify(setId)}`);
  assertBoundedInteger(set.mappings_count, 0, Number.MAX_SAFE_INTEGER, `mappings_count for ${setId}`);
  assert(isSha256(set.mappings_sha256), `mappings_sha256 for ${setId} is not a SHA-256 digest`);
  assert(
    readCompactEvidenceRetirement(db, setId) === undefined,
    `Set ${JSON.stringify(setId)} has retired compact evidence and cannot be read as a proof`,
  );

  const references = db
    .prepare(
      `SELECT refs.chunk_index, refs.chunk_sha256, refs.row_count,
              chunks.sha256 AS stored_sha256, chunks.raw_bytes, chunks.compressed_bytes,
              chunks.compression, chunks.data
         FROM catalog_dependency_set_chunks AS refs
         LEFT JOIN catalog_dependency_chunks AS chunks ON chunks.sha256=refs.chunk_sha256
        WHERE refs.set_id=? ORDER BY refs.chunk_index`,
    )
    .safeIntegers(false)
    .iterate(setId) as Iterable<ReadChunk>;

  const digest = createHash("sha256");
  digest.update("[");
  let seenChunks = 0;
  let totalRows = 0;

  for (const row of references) {
    const label = `Set ${JSON.stringify(setId)} chunk ${seenChunks}`;
    assert.equal(row.chunk_index, seenChunks, `${label} order is not contiguous`);
    assert(row.stored_sha256 !== null && row.data !== null, `${label} is missing stored data`);
    assertBoundedInteger(row.chunk_index, 0, MAX_CHUNK_INDEX, `${label} index`);
    assertBoundedInteger(row.row_count, 0, ROWS_PER_CHUNK, `${label} row count`);
    assert(
      row.row_count > 0 || (set.mappings_count === 0 && seenChunks === 0),
      `${label} has an unexpected empty chunk`,
    );
    assertBoundedInteger(row.raw_bytes, 1, MAX_RAW_CHUNK_BYTES, `${label} raw size`);
    assertBoundedInteger(row.compressed_bytes, 1, MAX_COMPRESSED_CHUNK_BYTES, `${label} compressed size`);
    assert(row.compression === COMPRESSION, `${label} has an invalid codec`);
    assert(isSha256(row.chunk_sha256), `${label} has an invalid hash`);
    assert.equal(row.stored_sha256.toLowerCase(), row.chunk_sha256.toLowerCase(), `${label} hash link mismatch`);
    assert(Buffer.isBuffer(row.data), `${label} is not a BLOB`);
    const compressed = Buffer.from(row.data);
    assert.equal(compressed.length, row.compressed_bytes, `${label} compressed size mismatch`);

    const raw = inflateChunk(compressed, row.raw_bytes, label);
    assert.equal(sha256Hex(raw), row.chunk_sha256.toLowerCase(), `${label} hash mismatch`);

    let chunkRows: unknown;
    try {
      chunkRows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch (error) {
      throw new Error(`${label} is not valid UTF-8 JSON`, { cause: error });
    }
    assert(Array.isArray(chunkRows) && chunkRows.length === row.row_count, `${label} row count mismatch`);
    for (const tuple of chunkRows) {
      assert(
        Array.isArray(tuple) && tuple.length === 3 && tuple.every((value: unknown) => typeof value === "string"),
        `${label} has an invalid tuple`,
      );
      const [family, keyJson, evidenceJson] = tuple as [string, string, string];
      if (totalRows > 0) digest.update(",");
      digest.update(evidenceJson, "utf8");
      totalRows += 1;
      assertBoundedInteger(totalRows, 1, Number.MAX_SAFE_INTEGER, `decoded row count for ${setId}`);
      assert(totalRows <= set.mappings_count, `Set ${JSON.stringify(setId)} exceeds its declared row count`);
      yield { family, key_json: keyJson, evidence_json: evidenceJson };
    }
    seenChunks += 1;
  }

  assert(seenChunks > 0, `Set ${JSON.stringify(setId)} has no compact evidence chunks`);
  if (set.mappings_count === 0) assert.equal(seenChunks, 1, "An empty set requires exactly one completion marker");
  digest.update("]");
  const actualSha256 = digest.digest("hex");
  assert.equal(
    totalRows,
    set.mappings_count,
    `Set ${JSON.stringify(setId)} decodes to ${totalRows} rows; metadata says ${set.mappings_count}`,
  );
  assert.equal(
    actualSha256,
    set.mappings_sha256.toLowerCase(),
    `Set ${JSON.stringify(setId)} decoded evidence digest mismatch`,
  );
}
