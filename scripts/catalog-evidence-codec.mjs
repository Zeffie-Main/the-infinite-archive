/**
 * Developer prototype for compacting catalog dependency evidence.
 *
 * This module is deliberately standalone and is not an application storage
 * format. Destination databases identify themselves as
 * "catalog-evidence-prototype-v1" and must never be opened by production code.
 *
 * Source schema:
 *   catalog_dependency_sets(set_id, mappings_count, mappings_sha256)
 *   catalog_dependency_mappings(set_id, family, key_json, evidence_json)
 *
 * The source is read-only. The destination is reserved exclusively and is only
 * completed when every set count and evidence digest has been verified.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const EVIDENCE_CODEC_FORMAT = "catalog-evidence-prototype-v1";
export const MAX_CHUNK_ROWS = 256;
export const MAX_CHUNK_BYTES = 1024 * 1024;

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const COMPRESSION = "deflate-raw";

const SCHEMA_SQL = `
  CREATE TABLE prototype_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  CREATE TABLE catalog_dependency_sets (
    set_id TEXT PRIMARY KEY,
    mappings_count INTEGER NOT NULL CHECK (mappings_count >= 0),
    mappings_sha256 TEXT NOT NULL,
    chunk_count INTEGER NOT NULL CHECK (chunk_count >= 0)
  ) STRICT;

  CREATE TABLE prototype_catalog_chunks (
    sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
    uncompressed_bytes INTEGER NOT NULL
      CHECK (uncompressed_bytes > 0 AND uncompressed_bytes <= ${MAX_CHUNK_BYTES}),
    compressed_bytes INTEGER NOT NULL CHECK (compressed_bytes > 0),
    compression TEXT NOT NULL CHECK (compression = '${COMPRESSION}'),
    data BLOB NOT NULL
  ) STRICT;

  CREATE TABLE prototype_catalog_set_chunks (
    set_id TEXT NOT NULL
      REFERENCES catalog_dependency_sets(set_id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    chunk_sha256 TEXT NOT NULL
      REFERENCES prototype_catalog_chunks(sha256),
    row_count INTEGER NOT NULL CHECK (row_count >= 1 AND row_count <= ${MAX_CHUNK_ROWS}),
    PRIMARY KEY (set_id, chunk_index)
  ) STRICT;

  CREATE INDEX prototype_catalog_set_chunks_by_chunk
    ON prototype_catalog_set_chunks(chunk_sha256);
`;

/**
 * Migrate a legacy evidence source into the prototype destination.
 *
 * The destination path must not exist. It is reserved with O_EXCL before SQLite
 * opens it, and an occupied path is never removed or overwritten. On failure the
 * SQLite transaction is rolled back, the partial destination is left in place
 * for the caller to quarantine, and all owned handles are closed.
 *
 * @param {string} sourcePath
 * @param {string} destinationPath
 * @returns {{
 *   sets: number,
 *   rows: number,
 *   chunkReferences: number,
 *   uniqueChunks: number,
 *   deduplicatedChunkReferences: number,
 *   uniqueRawChunkBytes: number,
 *   uniqueCompressedChunkBytes: number,
 *   sourceBytes: number,
 *   destinationBytes: number,
 *   elapsedMs: number
 * }}
 */
export function migrateEvidence(sourcePath, destinationPath) {
  const startedAt = process.hrtime.bigint();
  const sourceBytes = fs.statSync(sourcePath).size;
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let reservationFd = null;
  let destination = null;
  let transactionOpen = false;

  let sets = 0;
  let rows = 0;
  let chunkReferences = 0;
  let uniqueChunks = 0;
  let deduplicatedChunkReferences = 0;
  let uniqueRawChunkBytes = 0;
  let uniqueCompressedChunkBytes = 0;

  try {
    source.exec("PRAGMA query_only = ON;");

    const orphan = source
      .prepare(
        `SELECT mappings.set_id
           FROM catalog_dependency_mappings AS mappings
           LEFT JOIN catalog_dependency_sets AS sets ON sets.set_id = mappings.set_id
          WHERE sets.set_id IS NULL
          LIMIT 1`,
      )
      .get();
    if (orphan !== undefined) {
      throw new Error(`source has mappings for unknown set ${JSON.stringify(orphan.set_id)}`);
    }

    reservationFd = fs.openSync(destinationPath, "wx", 0o600);
    fs.closeSync(reservationFd);
    reservationFd = null;

    destination = new DatabaseSync(destinationPath, { enableForeignKeyConstraints: true });
    destination.exec("PRAGMA foreign_keys = ON;");
    destination.exec("BEGIN IMMEDIATE;");
    transactionOpen = true;
    destination.exec(SCHEMA_SQL);

    const insertMetadata = destination.prepare("INSERT INTO prototype_metadata (key, value) VALUES (?, ?)");
    insertMetadata.run("format", EVIDENCE_CODEC_FORMAT);
    insertMetadata.run("app_compatible", "false");
    insertMetadata.run("state", "building");

    const insertSet = destination.prepare(
      `INSERT INTO catalog_dependency_sets
         (set_id, mappings_count, mappings_sha256, chunk_count)
       VALUES (?, ?, ?, 0)`,
    );
    const updateSetChunkCount = destination.prepare(
      "UPDATE catalog_dependency_sets SET chunk_count = ? WHERE set_id = ?",
    );
    const findChunk = destination.prepare(
      `SELECT uncompressed_bytes, compressed_bytes, compression, data
         FROM prototype_catalog_chunks
        WHERE sha256 = ?`,
    );
    const insertChunk = destination.prepare(
      `INSERT INTO prototype_catalog_chunks
         (sha256, uncompressed_bytes, compressed_bytes, compression, data)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertChunkReference = destination.prepare(
      `INSERT INTO prototype_catalog_set_chunks
         (set_id, chunk_index, chunk_sha256, row_count)
       VALUES (?, ?, ?, ?)`,
    );

    const sourceSets = source
      .prepare(
        `SELECT set_id, mappings_count, mappings_sha256
           FROM catalog_dependency_sets
          ORDER BY set_id`,
      )
      .iterate();
    const sourceRows = source.prepare(
      `SELECT family, key_json, evidence_json
         FROM catalog_dependency_mappings
        WHERE set_id = ?
        ORDER BY rowid`,
    );

    function storeChunk(raw) {
      const sha256 = sha256Hex(raw);
      const existing = findChunk.get(sha256);
      if (existing !== undefined) {
        const compressed = Buffer.from(existing.data);
        if (
          existing.compression !== COMPRESSION ||
          !Number.isSafeInteger(existing.compressed_bytes) ||
          existing.compressed_bytes !== compressed.length ||
          !Number.isSafeInteger(existing.uncompressed_bytes)
        ) {
          throw new Error(`stored chunk ${sha256} has inconsistent metadata`);
        }
        const decoded = inflateRawSync(compressed, { maxOutputLength: MAX_CHUNK_BYTES });
        if (decoded.length !== existing.uncompressed_bytes || !Buffer.from(decoded).equals(raw)) {
          throw new Error(`SHA-256 collision or corrupt stored chunk ${sha256}`);
        }
        return { sha256, created: false, rawBytes: 0, compressedBytes: 0 };
      }

      const compressed = deflateRawSync(raw);
      insertChunk.run(sha256, raw.length, compressed.length, COMPRESSION, compressed);
      return { sha256, created: true, rawBytes: raw.length, compressedBytes: compressed.length };
    }

    for (const set of sourceSets) {
      const setId = set.set_id;
      const mappingsCount = set.mappings_count;
      const mappingsSha256 = set.mappings_sha256;
      if (typeof setId !== "string") {
        throw new Error("source set_id is not text");
      }
      assertNonNegativeSafeInteger(mappingsCount, `source mappings_count for ${setId}`);
      if (typeof mappingsSha256 !== "string" || !SHA256_PATTERN.test(mappingsSha256)) {
        throw new Error(`source mappings_sha256 for ${JSON.stringify(setId)} is not a SHA-256 digest`);
      }

      insertSet.run(setId, mappingsCount, mappingsSha256);

      const digest = createHash("sha256");
      digest.update("[");
      let setRows = 0;
      let setChunks = 0;
      let chunkRows = [];
      let chunkBytes = 0;

      function storeChunkReference() {
        if (chunkRows.length === 0) {
          return;
        }
        const raw = Buffer.from(JSON.stringify(chunkRows), "utf8");
        if (raw.length > MAX_CHUNK_BYTES) {
          throw new Error(`chunk for set ${JSON.stringify(setId)} is ${raw.length} bytes; limit is ${MAX_CHUNK_BYTES}`);
        }
        const stored = storeChunk(raw);
        insertChunkReference.run(setId, setChunks, stored.sha256, chunkRows.length);
        chunkReferences += 1;
        if (stored.created) {
          uniqueChunks += 1;
          uniqueRawChunkBytes += stored.rawBytes;
          uniqueCompressedChunkBytes += stored.compressedBytes;
        } else {
          deduplicatedChunkReferences += 1;
        }
        setChunks += 1;
        chunkRows = [];
        chunkBytes = 0;
      }

      for (const row of sourceRows.iterate(setId)) {
        const family = row.family;
        const keyJson = row.key_json;
        const evidenceJson = row.evidence_json;
        if (typeof family !== "string" || typeof keyJson !== "string" || typeof evidenceJson !== "string") {
          throw new Error(`source mapping for set ${JSON.stringify(setId)} contains non-text fields`);
        }

        const tuple = [family, keyJson, evidenceJson];
        const rowBytes = Buffer.byteLength(JSON.stringify(tuple), "utf8");
        if (rowBytes + 2 > MAX_CHUNK_BYTES) {
          throw new Error(
            `mapping for set ${JSON.stringify(setId)} encodes to ${rowBytes} bytes; limit is ${MAX_CHUNK_BYTES}`,
          );
        }
        if (
          chunkRows.length === MAX_CHUNK_ROWS ||
          (chunkRows.length > 0 && chunkBytes + 1 + rowBytes + 2 > MAX_CHUNK_BYTES)
        ) {
          storeChunkReference();
        }

        if (setRows > 0) {
          digest.update(",");
        }
        digest.update(evidenceJson, "utf8");
        setRows += 1;
        assertNonNegativeSafeInteger(setRows, `row count for ${setId}`);

        chunkRows.push(tuple);
        chunkBytes = chunkRows.length === 1 ? rowBytes : chunkBytes + 1 + rowBytes;
      }

      storeChunkReference();
      digest.update("]");

      if (setRows !== mappingsCount) {
        throw new Error(`set ${JSON.stringify(setId)} has ${setRows} mappings; source metadata says ${mappingsCount}`);
      }
      const actualSha256 = digest.digest("hex");
      if (actualSha256 !== mappingsSha256.toLowerCase()) {
        throw new Error(`set ${JSON.stringify(setId)} evidence digest ${actualSha256} does not match source metadata`);
      }

      updateSetChunkCount.run(setChunks, setId);
      sets += 1;
      rows += setRows;
      assertNonNegativeSafeInteger(rows, "total row count");
    }

    destination.prepare("UPDATE prototype_metadata SET value = 'complete' WHERE key = 'state'").run();
    destination.exec("COMMIT;");
    transactionOpen = false;

    destination.close();
    destination = null;

    return {
      sets,
      rows,
      chunkReferences,
      uniqueChunks,
      deduplicatedChunkReferences,
      uniqueRawChunkBytes,
      uniqueCompressedChunkBytes,
      sourceBytes,
      destinationBytes: fs.statSync(destinationPath).size,
      elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
    };
  } catch (error) {
    if (destination !== null && transactionOpen) {
      try {
        destination.exec("ROLLBACK;");
      } catch {
        // Preserve the original failure; the incomplete destination is quarantined by the caller.
      }
      transactionOpen = false;
    }
    throw error;
  } finally {
    if (reservationFd !== null) {
      try {
        fs.closeSync(reservationFd);
      } catch {
        // The reservation descriptor is best-effort closed; the path is never removed here.
      }
    }
    if (destination !== null) {
      try {
        destination.close();
      } catch {
        // Do not mask the migration failure.
      }
    }
    try {
      source.close();
    } catch {
      // Do not mask the migration result.
    }
  }
}

/**
 * Decode one set from a completed prototype destination.
 *
 * Chunks are streamed in order and checked for contiguity, exact counts, tuple
 * types, compression bounds, content hashes, set totals, and the literal
 * evidence sequence digest. Corrupt output throws instead of yielding silently
 * altered data.
 * A yielded prefix is provisional: set-wide totals/digest are checked only
 * when the iterator is fully exhausted. Never publish authority from a prefix.
 *
 * @param {DatabaseSync} db
 * @param {string} setId
 * @returns {Generator<[string, string, string]>}
 */
export function* iterateEvidence(db, setId) {
  if (typeof setId !== "string") {
    throw new Error("setId must be text");
  }

  let metadata;
  try {
    metadata = db.prepare("SELECT key, value FROM prototype_metadata").all();
  } catch {
    throw new Error("database is not a completed catalog-evidence-prototype-v1 destination");
  }
  const metadataMap = new Map(metadata.map((row) => [row.key, row.value]));
  if (
    metadataMap.get("format") !== EVIDENCE_CODEC_FORMAT ||
    metadataMap.get("app_compatible") !== "false" ||
    metadataMap.get("state") !== "complete"
  ) {
    throw new Error("database is not a completed catalog-evidence-prototype-v1 destination");
  }

  const set = db
    .prepare(
      `SELECT set_id, mappings_count, mappings_sha256, chunk_count
         FROM catalog_dependency_sets
        WHERE set_id = ?`,
    )
    .get(setId);
  if (set === undefined) {
    throw new Error(`set ${JSON.stringify(setId)} is missing`);
  }
  const mappingsCount = set.mappings_count;
  const mappingsSha256 = set.mappings_sha256;
  const chunkCount = set.chunk_count;
  assertNonNegativeSafeInteger(mappingsCount, `mappings_count for ${setId}`);
  assertNonNegativeSafeInteger(chunkCount, `chunk_count for ${setId}`);
  if (typeof mappingsSha256 !== "string" || !SHA256_PATTERN.test(mappingsSha256)) {
    throw new Error(`mappings_sha256 for ${JSON.stringify(setId)} is not a SHA-256 digest`);
  }

  const references = db
    .prepare(
      `SELECT refs.chunk_index,
              refs.chunk_sha256,
              refs.row_count,
              chunks.uncompressed_bytes,
              chunks.compressed_bytes,
              chunks.compression,
              chunks.data
         FROM prototype_catalog_set_chunks AS refs
         LEFT JOIN prototype_catalog_chunks AS chunks
           ON chunks.sha256 = refs.chunk_sha256
        WHERE refs.set_id = ?
        ORDER BY refs.chunk_index`,
    )
    .iterate(setId);

  const digest = createHash("sha256");
  digest.update("[");
  let seenChunks = 0;
  let totalRows = 0;

  for (const reference of references) {
    if (seenChunks >= chunkCount) {
      throw new Error(`set ${JSON.stringify(setId)} has extra chunk references`);
    }
    if (!Number.isSafeInteger(reference.chunk_index) || reference.chunk_index !== seenChunks) {
      throw new Error(`set ${JSON.stringify(setId)} chunk order is not contiguous at index ${seenChunks}`);
    }
    if (reference.uncompressed_bytes === null || reference.data === null) {
      throw new Error(`set ${JSON.stringify(setId)} references missing chunk data`);
    }
    if (
      reference.compression !== COMPRESSION ||
      !Number.isSafeInteger(reference.uncompressed_bytes) ||
      !Number.isSafeInteger(reference.compressed_bytes) ||
      !Number.isSafeInteger(reference.row_count)
    ) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} has invalid metadata`);
    }
    const compressed = Buffer.from(reference.data);
    if (reference.compressed_bytes !== compressed.length) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} compressed size mismatch`);
    }
    if (reference.uncompressed_bytes > MAX_CHUNK_BYTES) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} exceeds raw byte cap`);
    }
    if (reference.row_count < 1 || reference.row_count > MAX_CHUNK_ROWS) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} row count is out of bounds`);
    }

    const raw = inflateRawSync(compressed, { maxOutputLength: MAX_CHUNK_BYTES });
    if (raw.length !== reference.uncompressed_bytes) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} raw size mismatch`);
    }
    const rawSha256 = sha256Hex(raw);
    if (typeof reference.chunk_sha256 !== "string" || rawSha256 !== reference.chunk_sha256.toLowerCase()) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} hash mismatch`);
    }

    let chunkRows;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      chunkRows = JSON.parse(text);
    } catch {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} is not valid UTF-8 JSON`);
    }
    if (!Array.isArray(chunkRows) || chunkRows.length !== reference.row_count) {
      throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} row count mismatch`);
    }

    for (const tuple of chunkRows) {
      if (
        !Array.isArray(tuple) ||
        tuple.length !== 3 ||
        typeof tuple[0] !== "string" ||
        typeof tuple[1] !== "string" ||
        typeof tuple[2] !== "string"
      ) {
        throw new Error(`set ${JSON.stringify(setId)} chunk ${seenChunks} has an invalid tuple`);
      }
      if (totalRows > 0) {
        digest.update(",");
      }
      digest.update(tuple[2], "utf8");
      totalRows += 1;
      assertNonNegativeSafeInteger(totalRows, `decoded row count for ${setId}`);
      yield tuple;
    }

    seenChunks += 1;
  }

  if (seenChunks !== chunkCount) {
    throw new Error(`set ${JSON.stringify(setId)} has ${seenChunks} chunks; metadata says ${chunkCount}`);
  }
  if (totalRows !== mappingsCount) {
    throw new Error(`set ${JSON.stringify(setId)} decodes to ${totalRows} rows; metadata says ${mappingsCount}`);
  }
  digest.update("]");
  const actualSha256 = digest.digest("hex");
  if (actualSha256 !== mappingsSha256.toLowerCase()) {
    throw new Error(`set ${JSON.stringify(setId)} decoded evidence digest mismatch`);
  }
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertNonNegativeSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is not a non-negative safe integer`);
  }
}
