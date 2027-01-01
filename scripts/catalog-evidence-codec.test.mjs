import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { iterateEvidence, MAX_CHUNK_BYTES, migrateEvidence } from "./catalog-evidence-codec.mjs";

test("migrates multiple sets, multiple chunks, and an empty set in source row order", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  const first = Array.from({ length: 300 }, (_, index) => [
    `family-${index % 4}`,
    JSON.stringify({ id: index, order: "first-set" }),
    JSON.stringify({ value: index, repeated: "x".repeat(40) }),
  ]);
  const second = Array.from({ length: 5 }, (_, index) => [
    "family",
    JSON.stringify({ id: index, order: "second-set" }),
    JSON.stringify({ note: `second-${index}` }),
  ]);
  createSource(source, [
    { id: "set-a", rows: first },
    { id: "set-b", rows: second },
    { id: "set-empty", rows: [] },
  ]);

  const summary = migrateEvidence(source, destination);

  assert.equal(summary.sets, 3);
  assert.equal(summary.rows, 305);
  assert.equal(summary.chunkReferences, 3);
  assert.equal(summary.uniqueChunks, 3);
  assert.equal(summary.deduplicatedChunkReferences, 0);
  assert.equal(summary.sourceBytes > 0, true);
  assert.equal(summary.destinationBytes > 0, true);
  assert.deepEqual(decodeSet(destination, "set-a"), first);
  assert.deepEqual(decodeSet(destination, "set-b"), second);
  assert.deepEqual(decodeSet(destination, "set-empty"), []);
});

test("preserves exact Unicode, literal JSON text, whitespace, and set metadata bytes", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  const rows = [
    [
      "family\u0000literal",
      '{"z":1, "a":[2, 3]}',
      ' { "z" : "\\u00e9", "emoji":"😀", "combining":"é", "line":"\u2028" } ',
    ],
    ["日本語/家族", '{"key":"a,b[c]"}', '{"nested":{"quote":"\\"","slash":"\\\\"}}'],
    ["emoji😀", '{"id":"\\u0000"}', '["literal", "spacing", 1.0]'],
    ["controls", '{"raw":"tab\\t"}', '{"raw":"tab\\tnewline\\nnull\\u0000"}'],
    ["surrogate pair", '{"x":"\\ud83d\\ude00"}', '{"x":"\\ud83d\\ude00"}'],
  ];
  const declaredDigest = evidenceDigest(rows.map((row) => row[2])).toUpperCase();
  createSource(source, [{ id: "tricky", rows, mappingsSha256: declaredDigest }]);

  migrateEvidence(source, destination);

  assert.deepEqual(decodeSet(destination, "tricky"), rows);
  const db = new DatabaseSync(destination, { readOnly: true });
  try {
    const metadata = db
      .prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id = ?")
      .get("tricky");
    assert.equal(metadata.mappings_count, rows.length);
    assert.equal(metadata.mappings_sha256, declaredDigest);
  } finally {
    db.close();
  }
});

test("deduplicates identical chunks across sets and produces a smaller authored file", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  const repeated = Array.from({ length: 300 }, (_, index) => [
    "repeated-family",
    JSON.stringify({ id: index, kind: "repeated", key: "same-shape" }),
    JSON.stringify({
      score: index % 7,
      traits: ["flying", "vigilance", "lifelink"],
      note: "repeated authored evidence for deduplication",
    }),
  ]);
  createSource(source, [
    { id: "set-a", rows: repeated },
    { id: "set-b", rows: repeated },
  ]);

  const summary = migrateEvidence(source, destination);

  assert.equal(summary.rows, 600);
  assert.equal(summary.chunkReferences, 4);
  assert.equal(summary.uniqueChunks, 2);
  assert.equal(summary.deduplicatedChunkReferences, 2);
  assert.equal(summary.uniqueCompressedChunkBytes < summary.uniqueRawChunkBytes, true);
  assert.equal(summary.destinationBytes < summary.sourceBytes, true);
  assert.deepEqual(decodeSet(destination, "set-a"), repeated);
  assert.deepEqual(decodeSet(destination, "set-b"), repeated);
});

test("decoder refuses changed, missing, extra, and digest-mismatched data", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  const rows = Array.from({ length: 600 }, (_, index) => [
    "family",
    JSON.stringify({ id: index }),
    JSON.stringify({ index, evidence: "corruption-check" }),
  ]);
  createSource(source, [{ id: "set-a", rows }]);
  migrateEvidence(source, destination);

  const changed = copyDestination(directory, destination, "changed.sqlite");
  mutate(changed, (db) => {
    const chunk = db.prepare("SELECT sha256 FROM prototype_catalog_chunks ORDER BY sha256 LIMIT 1").get();
    const replacement = Buffer.from('[["tampered","{}","{}"]]');
    const compressed = deflateRawSync(replacement);
    db.prepare(
      `UPDATE prototype_catalog_chunks
          SET data = ?, compressed_bytes = ?, uncompressed_bytes = ?
        WHERE sha256 = ?`,
    ).run(compressed, compressed.length, replacement.length, chunk.sha256);
  });
  assert.throws(() => decodeSet(changed, "set-a"), /hash mismatch/);

  const missingReference = copyDestination(directory, destination, "missing-reference.sqlite");
  mutate(missingReference, (db) => {
    db.prepare("DELETE FROM prototype_catalog_set_chunks WHERE set_id = ? AND chunk_index = ?").run("set-a", 1);
  });
  assert.throws(() => decodeSet(missingReference, "set-a"), /contiguous|chunks/);

  const missingData = copyDestination(directory, destination, "missing-data.sqlite");
  mutate(missingData, (db) => {
    db.exec("PRAGMA foreign_keys = OFF;");
    db.prepare(
      `DELETE FROM prototype_catalog_chunks
        WHERE sha256 = (SELECT chunk_sha256 FROM prototype_catalog_set_chunks LIMIT 1)`,
    ).run();
  });
  assert.throws(() => decodeSet(missingData, "set-a"), /missing chunk data/);

  const extraReference = copyDestination(directory, destination, "extra-reference.sqlite");
  mutate(extraReference, (db) => {
    const chunk = db.prepare("SELECT chunk_sha256, row_count FROM prototype_catalog_set_chunks LIMIT 1").get();
    db.prepare(
      `INSERT INTO prototype_catalog_set_chunks
         (set_id, chunk_index, chunk_sha256, row_count)
       VALUES (?, ?, ?, ?)`,
    ).run("set-a", 3, chunk.chunk_sha256, chunk.row_count);
  });
  assert.throws(() => decodeSet(extraReference, "set-a"), /extra chunk/);

  const badDigest = copyDestination(directory, destination, "bad-digest.sqlite");
  mutate(badDigest, (db) => {
    db.prepare("UPDATE catalog_dependency_sets SET mappings_sha256 = ? WHERE set_id = ?").run("0".repeat(64), "set-a");
  });
  assert.throws(() => decodeSet(badDigest, "set-a"), /digest mismatch/);
});

test("chunks split before JSON brackets would exceed the byte cap", (t) => {
  const directory = makeTempDirectory(t),
    source = path.join(directory, "source.sqlite"),
    destination = path.join(directory, "compact.sqlite");
  const desired = MAX_CHUNK_BYTES / 2 - 1;
  const rows = ["first", "other"].map((key) => {
    const tuple = ["family", JSON.stringify(key), JSON.stringify("")];
    tuple[2] = JSON.stringify("x".repeat(desired - Buffer.byteLength(JSON.stringify(tuple))));
    assert.equal(Buffer.byteLength(JSON.stringify(tuple)), desired);
    return tuple;
  });
  createSource(source, [{ id: "boundary", rows }]);
  assert.equal(migrateEvidence(source, destination).chunkReferences, 2);
  assert.deepEqual(decodeSet(destination, "boundary"), rows);
  for (const extra of [0, 1]) {
    const tuple = ["family", '["boundary"]', JSON.stringify("")];
    tuple[2] = JSON.stringify("x".repeat(MAX_CHUNK_BYTES - 2 + extra - Buffer.byteLength(JSON.stringify(tuple))));
    const exactSource = path.join(directory, `exact-${extra}.sqlite`),
      exactTarget = path.join(directory, `exact-${extra}-compact.sqlite`);
    createSource(exactSource, [{ id: "exact", rows: [tuple] }]);
    if (extra) assert.throws(() => migrateEvidence(exactSource, exactTarget), /limit/);
    else {
      assert.equal(migrateEvidence(exactSource, exactTarget).chunkReferences, 1);
      assert.deepEqual(decodeSet(exactTarget, "exact"), [tuple]);
    }
  }
});

test("migration rejects an oversized raw chunk and leaves no completed destination", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  createSource(source, [
    {
      id: "oversized",
      rows: [["family", "{}", "x".repeat(MAX_CHUNK_BYTES)]],
    },
  ]);

  assert.throws(() => migrateEvidence(source, destination), /limit/);
  assert.equal(fs.existsSync(destination), true);
  assert.throws(() => decodeSet(destination, "oversized"), /not a completed/);
});

test("decoder caps decompression output for a stored bomb", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  createSource(source, [
    {
      id: "bomb",
      rows: [["family", "{}", '{"note":"bounded"}']],
    },
  ]);
  migrateEvidence(source, destination);

  mutate(destination, (db) => {
    const chunk = db.prepare("SELECT sha256 FROM prototype_catalog_chunks LIMIT 1").get();
    const bomb = deflateRawSync(Buffer.alloc(MAX_CHUNK_BYTES + 1, 0x61));
    db.prepare(
      `UPDATE prototype_catalog_chunks
          SET data = ?, compressed_bytes = ?, uncompressed_bytes = ?
        WHERE sha256 = ?`,
    ).run(bomb, bomb.length, MAX_CHUNK_BYTES, chunk.sha256);
  });

  assert.throws(() => decodeSet(destination, "bomb"), /maxOutputLength|larger than|buffer|too large/i);
});

test("read-only source remains byte-for-byte unchanged", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const destination = path.join(directory, "destination.sqlite");
  const rows = Array.from({ length: 300 }, (_, index) => [
    "family",
    JSON.stringify({ id: index }),
    JSON.stringify({ value: index }),
  ]);
  createSource(source, [{ id: "set-a", rows }]);
  const before = fs.readFileSync(source);
  const beforeHash = createHash("sha256").update(before).digest("hex");

  migrateEvidence(source, destination);

  const after = fs.readFileSync(source);
  assert.equal(createHash("sha256").update(after).digest("hex"), beforeHash);
  assert.deepEqual(after, before);
  assert.equal(fs.existsSync(`${source}-wal`), false);
  assert.equal(fs.existsSync(`${source}-journal`), false);
  assert.deepEqual(decodeSet(destination, "set-a"), rows);
});

test("occupied destination is untouched and failed migrations close their handles", (t) => {
  const directory = makeTempDirectory(t);
  const source = path.join(directory, "source.sqlite");
  const occupied = path.join(directory, "occupied.sqlite");
  const sentinel = Buffer.from("occupied destination must never change", "utf8");
  createSource(source, [{ id: "set-a", rows: [["family", "{}", '{"value":1}']] }]);
  fs.writeFileSync(occupied, sentinel);

  assert.throws(() => migrateEvidence(source, occupied), /EEXIST|exist/i);
  assert.deepEqual(fs.readFileSync(occupied), sentinel);

  const badSource = path.join(directory, "bad-source.sqlite");
  const incomplete = path.join(directory, "incomplete.sqlite");
  createSource(badSource, [
    {
      id: "set-a",
      rows: [["family", "{}", '{"value":1}']],
      mappingsSha256: "0".repeat(64),
    },
  ]);
  const nativeClose = DatabaseSync.prototype.close;
  const closes = t.mock.method(DatabaseSync.prototype, "close", function (...args) {
    return nativeClose.apply(this, args);
  });
  assert.throws(() => migrateEvidence(badSource, incomplete), /digest/);
  assert.equal(closes.mock.calls.length, 2);
  assert.equal(new Set(closes.mock.calls.map((call) => call.this)).size, 2);
  for (const call of closes.mock.calls) assert.equal(call.this.isOpen, false);
  assert.equal(fs.existsSync(incomplete), true);
  fs.rmSync(incomplete);
  fs.renameSync(badSource, `${badSource}.renamed`);
});

test("inconsistent declared source counts, orphan rows and non-text data cannot publish a completed format", (t) => {
  const directory = makeTempDirectory(t);
  for (const variant of ["count", "orphan", "non-text"]) {
    const source = path.join(directory, `${variant}-source.sqlite`),
      target = path.join(directory, `${variant}-partial.sqlite`);
    createSource(source, [{ id: "known", rows: [["family", '["key"]', '{"value":1}']] }]);
    mutate(source, (db) => {
      if (variant === "count") db.exec("UPDATE catalog_dependency_sets SET mappings_count=2");
      else if (variant === "orphan") db.exec("UPDATE catalog_dependency_mappings SET set_id='unknown'");
      else db.exec("UPDATE catalog_dependency_mappings SET evidence_json=NULL");
    });
    assert.throws(() => migrateEvidence(source, target), /source metadata says|unknown set|non-text/);
    if (fs.existsSync(target)) {
      const db = new DatabaseSync(target, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='prototype_metadata'").get().n, 0);
      } finally {
        db.close();
      }
    }
  }
});

function makeTempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mtg-evidence-codec-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function createSource(sourcePath, sets) {
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec(`
      CREATE TABLE catalog_dependency_sets (
        set_id TEXT PRIMARY KEY,
        mappings_count INTEGER,
        mappings_sha256 TEXT
      );
      CREATE TABLE catalog_dependency_mappings (
        set_id TEXT,
        family TEXT,
        key_json TEXT,
        evidence_json TEXT,
        PRIMARY KEY (set_id, family, key_json)
      );
    `);
    const insertSet = db.prepare(
      "INSERT INTO catalog_dependency_sets (set_id, mappings_count, mappings_sha256) VALUES (?, ?, ?)",
    );
    const insertMapping = db.prepare(
      `INSERT INTO catalog_dependency_mappings
         (set_id, family, key_json, evidence_json)
       VALUES (?, ?, ?, ?)`,
    );
    for (const set of sets) {
      const digest = set.mappingsSha256 ?? evidenceDigest(set.rows.map((row) => row[2]));
      insertSet.run(set.id, set.rows.length, digest);
      for (const row of set.rows) {
        insertMapping.run(set.id, row[0], row[1], row[2]);
      }
    }
  } finally {
    db.close();
  }
}

function evidenceDigest(evidenceValues) {
  const digest = createHash("sha256");
  digest.update("[");
  evidenceValues.forEach((value, index) => {
    if (index > 0) {
      digest.update(",");
    }
    digest.update(value, "utf8");
  });
  digest.update("]");
  return digest.digest("hex");
}

function decodeSet(destinationPath, setId) {
  const db = new DatabaseSync(destinationPath, { readOnly: true });
  try {
    return Array.from(iterateEvidence(db, setId));
  } finally {
    db.close();
  }
}

function copyDestination(directory, destination, name) {
  const copy = path.join(directory, name);
  fs.copyFileSync(destination, copy);
  return copy;
}

function mutate(destinationPath, operation) {
  const db = new DatabaseSync(destinationPath);
  try {
    operation(db);
  } finally {
    db.close();
  }
}
