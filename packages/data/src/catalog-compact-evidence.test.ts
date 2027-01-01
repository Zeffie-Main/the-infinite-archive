import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  appendCompactEvidence,
  appendCompactEvidenceRetirement,
  compactEvidenceTables,
  compactEvidenceTablesV3,
  compactEvidenceVersion,
  installCompactEvidence,
  readCompactEvidence,
  readCompactEvidenceRetirement,
  type EvidenceRetirementBasis,
  type StoredDependencyEvidence,
  validateCompactEvidence,
} from "./catalog-compact-evidence.js";

const CHUNK_INSERT =
  "INSERT INTO catalog_dependency_chunks(sha256,raw_bytes,compressed_bytes,compression,data) VALUES(?,?,?,?,?)";
const REF_INSERT =
  "INSERT INTO catalog_dependency_set_chunks(set_id,chunk_index,chunk_sha256,row_count) VALUES(?,?,?,?)";
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const literalDigest = (rows: readonly StoredDependencyEvidence[]): string =>
  sha256(Buffer.from(`[${rows.map((row) => row.evidence_json).join(",")}]`, "utf8"));
const makeRows = (count: number, prefix: string): StoredDependencyEvidence[] =>
  Array.from({ length: count }, (_, index) => ({
    family: "printing",
    key_json: `["card-${prefix}-${index}"]`,
    evidence_json: `{"family":"printing","key":["card-${prefix}-${index}"],"index":${index}}`,
  }));

function fixture(options: { registerOwner?: boolean; version?: 2 | 3 } = {}) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(
    `CREATE TABLE catalog_dependency_sets(set_id TEXT PRIMARY KEY NOT NULL,mappings_count INTEGER NOT NULL CHECK(typeof(mappings_count)='integer' AND mappings_count>=0),mappings_sha256 TEXT NOT NULL) STRICT;`,
  );
  const owner = { allowed: true };
  if (options.registerOwner !== false) db.function("catalog_activation_authorized", () => (owner.allowed ? 1 : 0));
  db.exec("BEGIN");
  installCompactEvidence(db, options.version ?? 2);
  db.exec("COMMIT");
  const addSet = (setId: string, rows: readonly StoredDependencyEvidence[]): void => {
    db.prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?)").run(setId, rows.length, literalDigest(rows));
  };
  const append = (setId: string, rows: readonly StoredDependencyEvidence[], allowed = true): void => {
    owner.allowed = allowed;
    try {
      db.transaction(() => appendCompactEvidence(db, setId, rows))();
    } finally {
      owner.allowed = true;
    }
  };
  return { db, owner, addSet, append };
}
type Fixture = ReturnType<typeof fixture>;

const readAll = (db: Database.Database, setId: string) => [...readCompactEvidence(db, setId)];
const refsFor = (db: Database.Database, setId: string) =>
  db
    .prepare(
      "SELECT chunk_index, chunk_sha256, row_count FROM catalog_dependency_set_chunks WHERE set_id=? ORDER BY chunk_index",
    )
    .all(setId) as { chunk_index: number; chunk_sha256: string; row_count: number }[];
const counts = (db: Database.Database, setId: string) => ({
  chunks: (db.prepare("SELECT count(*) AS n FROM catalog_dependency_chunks").get() as { n: number }).n,
  refs: (
    db.prepare("SELECT count(*) AS n FROM catalog_dependency_set_chunks WHERE set_id=?").get(setId) as { n: number }
  ).n,
});
const insertChunk = (db: Database.Database, sha: string, raw: Buffer): void => {
  const compressed = deflateRawSync(raw);
  db.prepare(CHUNK_INSERT).run(sha, raw.length, compressed.length, "deflate-raw", compressed);
};
const insertRef = (db: Database.Database, setId: string, index: number, sha: string, rowCount: number): void => {
  db.prepare(REF_INSERT).run(setId, index, sha, rowCount);
};
const replaceChunk = (db: Database.Database, sha: string, data: Buffer): void =>
  db
    .prepare("UPDATE catalog_dependency_chunks SET data=?, compressed_bytes=? WHERE sha256=?")
    .run(data, data.length, sha);
const dropAuthoredFixtureGuards = (db: Database.Database): void => {
  for (const table of compactEvidenceTablesV3)
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?")
      .all(table) as { name: string }[])
      db.exec(`DROP TRIGGER "${name}"`);
};
const appendTwoChunkSet = (f: Fixture, setId: string) => {
  const rows = makeRows(300, setId);
  f.addSet(setId, rows);
  f.append(setId, rows);
  return refsFor(f.db, setId);
};
const setMeta = (db: Database.Database, setId: string) =>
  db.prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?").get(setId) as
    | { mappings_count: number; mappings_sha256: string }
    | undefined;
const receiptRow = (db: Database.Database, setId: string) =>
  db.prepare("SELECT * FROM catalog_dependency_retirements WHERE set_id=?").get(setId) as
    | Record<string, unknown>
    | undefined;
const retirementBasis = (
  activeSetId: string,
  previousSetId: string | null = null,
  overrides: Partial<EvidenceRetirementBasis> = {},
): EvidenceRetirementBasis => ({
  activeSetId,
  previousSetId,
  sequence: "7",
  referenceEpoch: "11",
  sourceSchemaSha256: "a".repeat(64),
  ...overrides,
});
const retire = (f: Fixture, setId: string, basis: EvidenceRetirementBasis, allowed = true): void => {
  f.owner.allowed = allowed;
  try {
    f.db.transaction(() => appendCompactEvidenceRetirement(f.db, setId, basis))();
  } finally {
    f.owner.allowed = true;
  }
};

describe("catalog compact evidence", () => {
  it("requires the production owner stub for chunk and reference inserts", () => {
    const missing = fixture({ registerOwner: false });
    const missingRows = makeRows(2, "missing-owner");
    missing.addSet("s", missingRows);
    expect(() => missing.append("s", missingRows)).toThrow(/no such function/i);
    const emptyRaw = Buffer.from("[]");
    const emptySha = sha256(emptyRaw);
    expect(() => insertChunk(missing.db, emptySha, emptyRaw)).toThrow(/no such function/i);
    expect(() => insertRef(missing.db, "s", 0, emptySha, 1)).toThrow(/no such function/i);

    const f = fixture();
    const rows = makeRows(2, "owner");
    f.addSet("s", rows);
    expect(() => f.append("s", rows, false)).toThrow(/owner required/);
    expect(() => appendCompactEvidence(f.db, "s", rows)).toThrow(/caller transaction/);
    expect(() => f.append("unknown", rows)).toThrow(/Unknown catalog dependency set/);
    f.db.function("catalog_activation_authorized", () => null);
    expect(() => f.append("s", rows)).toThrow(/owner required/);
    f.db.function("catalog_activation_authorized", () => (f.owner.allowed ? 1 : 0));
    f.append("s", rows);
    f.owner.allowed = false;
    expect(() => insertChunk(f.db, emptySha, emptyRaw)).toThrow(/owner required/);
    expect(() => insertRef(f.db, "s", 7, emptySha, 1)).toThrow(/owner required/);
    f.owner.allowed = true;
    expect(readAll(f.db, "s")).toEqual(rows);
  });
  it("denies raw updates, deletes and singleton writes even with owner authority", () => {
    const f = fixture();
    const rows = makeRows(2, "immutable");
    f.addSet("s", rows);
    f.append("s", rows);
    f.owner.allowed = true;
    for (const sql of [
      "UPDATE catalog_dependency_chunks SET raw_bytes=raw_bytes",
      "DELETE FROM catalog_dependency_chunks",
      "UPDATE catalog_dependency_set_chunks SET row_count=row_count",
      "DELETE FROM catalog_dependency_set_chunks",
      "UPDATE catalog_dependency_storage SET version=version",
      "DELETE FROM catalog_dependency_storage",
      "INSERT INTO catalog_dependency_storage SELECT * FROM catalog_dependency_storage",
    ])
      expect(() => f.db.exec(sql)).toThrow(/immutable/);
  });
  it("preserves exact tuples, order, counts and digests across sets and chunks while deduplicating chunks", () => {
    const f = fixture();
    const shared = makeRows(256, "shared");
    const aTail = makeRows(43, "a");
    aTail.push({ family: 'f\n"\\', key_json: '["é😀"]', evidence_json: '{"csv":"a,b","n":1}' });
    const a = [...shared, ...aTail];
    const b = [...shared, ...makeRows(44, "b")];
    f.addSet("a", a);
    f.addSet("b", b);
    f.append("a", a);
    f.append("b", b);

    expect(readAll(f.db, "a")).toEqual(a);
    expect(readAll(f.db, "b")).toEqual(b);
    const [aFirst, aSecond] = refsFor(f.db, "a");
    const [bFirst, bSecond] = refsFor(f.db, "b");
    expect([aFirst!.row_count, aSecond!.row_count]).toEqual([256, 44]);
    expect([bFirst!.row_count, bSecond!.row_count]).toEqual([256, 44]);
    expect(aFirst!.chunk_sha256).toBe(bFirst!.chunk_sha256);
    expect(aSecond!.chunk_sha256).not.toBe(bSecond!.chunk_sha256);
    expect(counts(f.db, "a").chunks).toBe(3);
    const stored = f.db
      .prepare("SELECT data FROM catalog_dependency_chunks WHERE sha256=?")
      .get(aFirst!.chunk_sha256) as { data: Buffer };
    expect(inflateRawSync(stored.data, { maxOutputLength: 1024 * 1024 })).toEqual(
      Buffer.from(JSON.stringify(shared.map((row) => [row.family, row.key_json, row.evidence_json])), "utf8"),
    );
    expect(
      f.db.prepare("SELECT mappings_count, mappings_sha256 FROM catalog_dependency_sets WHERE set_id='a'").get(),
    ).toEqual({ mappings_count: 300, mappings_sha256: literalDigest(a) });
    expect(() => validateCompactEvidence(f.db)).not.toThrow();
  });
  it("stores one completion marker for an empty set and rejects duplicate appends", () => {
    const f = fixture();
    f.addSet("empty", []);
    f.append("empty", []);
    const refs = refsFor(f.db, "empty");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ chunk_index: 0, row_count: 0 });
    const marker = f.db
      .prepare("SELECT raw_bytes, data FROM catalog_dependency_chunks WHERE sha256=?")
      .get(refs[0]!.chunk_sha256) as { raw_bytes: number; data: Buffer };
    expect(marker.raw_bytes).toBe(2);
    expect(inflateRawSync(marker.data, { maxOutputLength: 1024 * 1024 }).toString("utf8")).toBe("[]");
    expect(readAll(f.db, "empty")).toEqual([]);
    expect(() => f.append("empty", [])).toThrow(/already has compact evidence/);

    const rows = makeRows(2, "duplicate");
    f.addSet("duplicate", rows);
    f.append("duplicate", rows);
    expect(() => f.append("duplicate", rows)).toThrow(/already has compact evidence/);
  });
  it("rolls back the caller transaction on count, early-bound and digest failures", () => {
    const countFixture = fixture();
    const expected = makeRows(2, "count");
    countFixture.addSet("count", expected);
    expect(() => countFixture.append("count", expected.slice(0, 1))).toThrow(/has 1 rows; metadata says 2/);
    expect(countFixture.db.inTransaction).toBe(false);
    expect(counts(countFixture.db, "count")).toEqual({ chunks: 0, refs: 0 });

    const earlyFixture = fixture();
    earlyFixture.addSet("early", expected.slice(0, 1));
    expect(() => earlyFixture.append("early", expected)).toThrow(/exceeds its declared row count/);
    expect(counts(earlyFixture.db, "early")).toEqual({ chunks: 0, refs: 0 });

    const digestFixture = fixture();
    const actual = makeRows(2, "digest-actual");
    digestFixture.db
      .prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?)")
      .run("digest", actual.length, literalDigest(makeRows(2, "digest-claimed")));
    expect(() => digestFixture.append("digest", actual)).toThrow(/evidence digest mismatch/);
    expect(digestFixture.db.inTransaction).toBe(false);
    expect(counts(digestFixture.db, "digest")).toEqual({ chunks: 0, refs: 0 });
  });
  it("refuses corrupt, missing and misordered chunk evidence", () => {
    const corrupt = fixture();
    const corruptRefs = appendTwoChunkSet(corrupt, "corrupt");
    dropAuthoredFixtureGuards(corrupt.db);
    replaceChunk(corrupt.db, corruptRefs[0]!.chunk_sha256, Buffer.from("not-deflate"));
    expect(() => readAll(corrupt.db, "corrupt")).toThrow(/not valid deflate-raw/);

    const missing = fixture();
    const missingRefs = appendTwoChunkSet(missing, "missing");
    dropAuthoredFixtureGuards(missing.db);
    missing.db.pragma("foreign_keys = OFF");
    missing.db.prepare("DELETE FROM catalog_dependency_chunks WHERE sha256=?").run(missingRefs[1]!.chunk_sha256);
    expect(() => readAll(missing.db, "missing")).toThrow(/missing stored data/);

    const order = fixture();
    appendTwoChunkSet(order, "order");
    dropAuthoredFixtureGuards(order.db);
    order.db
      .prepare("UPDATE catalog_dependency_set_chunks SET chunk_index=2 WHERE set_id=? AND chunk_index=1")
      .run("order");
    expect(() => readAll(order.db, "order")).toThrow(/order is not contiguous/);
  });
  it("refuses extra empty chunks and decompression beyond the bounded cap", () => {
    const extra = fixture();
    appendTwoChunkSet(extra, "extra");
    dropAuthoredFixtureGuards(extra.db);
    const emptyRaw = Buffer.from("[]");
    const emptySha = sha256(emptyRaw);
    insertChunk(extra.db, emptySha, emptyRaw);
    insertRef(extra.db, "extra", 2, emptySha, 0);
    expect(() => readAll(extra.db, "extra")).toThrow(/unexpected empty chunk/);

    const bomb = fixture();
    const bombRefs = appendTwoChunkSet(bomb, "bomb");
    dropAuthoredFixtureGuards(bomb.db);
    replaceChunk(bomb.db, bombRefs[1]!.chunk_sha256, deflateRawSync(Buffer.alloc(1024 * 1024 + 1)));
    expect(() => readAll(bomb.db, "bomb")).toThrow(/not valid deflate-raw/);
  });
  it("accepts an exact 1 MiB encoded chunk boundary and rejects one byte over", () => {
    const exactEvidence = "e".repeat(1_048_562);
    const exact = { family: "f", key_json: "k", evidence_json: exactEvidence };
    const f = fixture();
    f.addSet("exact", [exact]);
    f.append("exact", [exact]);
    expect(readAll(f.db, "exact")).toEqual([exact]);

    const tooLarge = { ...exact, evidence_json: `${exactEvidence}e` };
    f.addSet("too-large", [tooLarge]);
    expect(() => f.append("too-large", [tooLarge])).toThrow(/raw chunk cap/);
    expect(counts(f.db, "too-large")).toEqual({ chunks: 1, refs: 0 });
  });
  it("keeps the exact default v2 marker and schema without retirement receipts", () => {
    const f = fixture();
    expect(compactEvidenceVersion(f.db)).toBe(2);
    expect(compactEvidenceTablesV3).toEqual([...compactEvidenceTables, "catalog_dependency_retirements"]);
    expect(
      f.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_retirements'").get(),
    ).toBeUndefined();
    const triggers = f.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as {
      name: string;
    }[];
    expect(triggers).toHaveLength(9);
    expect(triggers.every(({ name }) => name.startsWith("compact_evidence_v2_"))).toBe(true);
    expect(readCompactEvidenceRetirement(f.db, "anything")).toBeUndefined();

    const rows = makeRows(1, "v2-default");
    f.addSet("v2", rows);
    f.append("v2", rows);
    expect(readAll(f.db, "v2")).toEqual(rows);
  });
  it("installs v3 and records a tiny retirement receipt while preserving set metadata", () => {
    const f = fixture({ version: 3 });
    expect(compactEvidenceVersion(f.db)).toBe(3);
    f.addSet("active", makeRows(1, "active"));
    f.addSet("previous", makeRows(2, "previous"));
    f.addSet("retired", []);
    f.addSet("null-previous", []);
    const before = setMeta(f.db, "retired");
    retire(f, "retired", retirementBasis("active", "previous"));

    expect(readCompactEvidenceRetirement(f.db, "retired")).toEqual({
      set_id: "retired",
      mappings_count: 0,
      mappings_sha256: before!.mappings_sha256,
      active_set_id: "active",
      previous_set_id: "previous",
      activation_sequence: "7",
      reference_epoch: "11",
      source_schema_sha256: "a".repeat(64),
      reason: "no-durable-proof-consumer",
    });
    expect(setMeta(f.db, "retired")).toEqual(before);
    expect(counts(f.db, "retired")).toEqual({ chunks: 0, refs: 0 });

    retire(f, "null-previous", retirementBasis("active"));
    expect(readCompactEvidenceRetirement(f.db, "null-previous")).toMatchObject({ previous_set_id: null });
    expect(() => validateCompactEvidence(f.db)).not.toThrow();
  });
  it("rejects retirement of active, previous, unknown, payload-bearing and duplicate sets", () => {
    const f = fixture({ version: 3 });
    f.addSet("active", []);
    f.addSet("previous", []);
    f.addSet("retired", []);
    const payload = makeRows(2, "payload");
    f.addSet("payload", payload);
    f.append("payload", payload);
    const basis = retirementBasis("active", "previous");

    expect(() => retire(f, "active", basis)).toThrow(/is the active set/);
    expect(() => retire(f, "previous", basis)).toThrow(/is the previous set/);
    expect(() => retire(f, "missing", basis)).toThrow(/Unknown catalog dependency set/);
    expect(() => retire(f, "payload", basis)).toThrow(/already has compact evidence/);
    retire(f, "retired", basis);
    expect(() => retire(f, "retired", basis)).toThrow(/already has a retirement receipt/);
    expect(receiptRow(f.db, "retired")).toBeDefined();
  });
  it("validates retirement basis counters, hashes and set existence", () => {
    const f = fixture({ version: 3 });
    f.addSet("active", []);
    f.addSet("retired", []);
    const basis = retirementBasis("active");

    expect(() => retire(f, "retired", retirementBasis(""))).toThrow(/nonempty text/);
    expect(() => retire(f, "retired", retirementBasis("missing"))).toThrow(/Unknown retirement active set/);
    expect(() => retire(f, "retired", { ...basis, sequence: "01" })).toThrow(/canonical decimal/);
    expect(() => retire(f, "retired", { ...basis, sequence: "9223372036854775808" })).toThrow(/out of bounds/);
    expect(() => retire(f, "retired", { ...basis, referenceEpoch: "-1" })).toThrow(/canonical decimal/);
    expect(() => retire(f, "retired", { ...basis, sourceSchemaSha256: "A".repeat(64) })).toThrow(/lowercase SHA-256/);
    expect(() => retire(f, "retired", retirementBasis("active", "missing"))).toThrow(/Unknown retirement previous set/);
    expect(receiptRow(f.db, "retired")).toBeUndefined();

    const v2 = fixture();
    v2.addSet("active", []);
    v2.addSet("retired", []);
    expect(() => v2.db.transaction(() => appendCompactEvidenceRetirement(v2.db, "retired", basis))()).toThrow(
      /requires version 3/,
    );
  });
  it("requires owner authority for retirement inserts and refuses raw receipt mutation", () => {
    const f = fixture({ version: 3 });
    f.addSet("active", []);
    f.addSet("retired", []);
    const basis = retirementBasis("active");
    expect(() => retire(f, "retired", basis, false)).toThrow(/owner required/);
    expect(receiptRow(f.db, "retired")).toBeUndefined();

    f.db.function("catalog_activation_authorized", () => null);
    expect(() => f.db.transaction(() => appendCompactEvidenceRetirement(f.db, "retired", basis))()).toThrow(
      /owner required/,
    );
    f.db.function("catalog_activation_authorized", () => (f.owner.allowed ? 1 : 0));
    retire(f, "retired", basis);
    f.owner.allowed = true;
    expect(() => f.db.exec("UPDATE catalog_dependency_retirements SET mappings_count=mappings_count")).toThrow(
      /immutable/,
    );
    expect(() => f.db.exec("DELETE FROM catalog_dependency_retirements")).toThrow(/immutable/);

    const missing = fixture({ version: 3, registerOwner: false });
    missing.addSet("active", []);
    missing.addSet("retired", []);
    expect(() => missing.db.transaction(() => appendCompactEvidenceRetirement(missing.db, "retired", basis))()).toThrow(
      /no such function/,
    );
  });
  it("detects retirement receipt corruption and payload coexistence after authored guard removal", () => {
    const make = (): Fixture => {
      const f = fixture({ version: 3 });
      f.addSet("active", []);
      f.addSet("retired", []);
      retire(f, "retired", retirementBasis("active"));
      return f;
    };

    const count = make();
    dropAuthoredFixtureGuards(count.db);
    count.db
      .prepare("UPDATE catalog_dependency_retirements SET mappings_count=mappings_count+1 WHERE set_id=?")
      .run("retired");
    expect(() => readCompactEvidenceRetirement(count.db, "retired")).toThrow(/does not match its set/);

    const digest = make();
    dropAuthoredFixtureGuards(digest.db);
    digest.db
      .prepare("UPDATE catalog_dependency_retirements SET mappings_sha256=? WHERE set_id=?")
      .run("c".repeat(64), "retired");
    expect(() => readCompactEvidenceRetirement(digest.db, "retired")).toThrow(/immutable set metadata/);

    const counter = make();
    dropAuthoredFixtureGuards(counter.db);
    counter.db
      .prepare("UPDATE catalog_dependency_retirements SET activation_sequence='01' WHERE set_id=?")
      .run("retired");
    expect(() => readCompactEvidenceRetirement(counter.db, "retired")).toThrow(/canonical decimal/);

    const active = make();
    dropAuthoredFixtureGuards(active.db);
    active.db
      .prepare("UPDATE catalog_dependency_retirements SET active_set_id='retired' WHERE set_id=?")
      .run("retired");
    expect(() => readCompactEvidenceRetirement(active.db, "retired")).toThrow(/recorded as active/);

    const reason = make();
    dropAuthoredFixtureGuards(reason.db);
    reason.db.pragma("ignore_check_constraints = ON");
    reason.db.prepare("UPDATE catalog_dependency_retirements SET reason='other' WHERE set_id=?").run("retired");
    expect(() => readCompactEvidenceRetirement(reason.db, "retired")).toThrow(/reason/);

    const source = make();
    dropAuthoredFixtureGuards(source.db);
    source.db.pragma("ignore_check_constraints = ON");
    source.db
      .prepare("UPDATE catalog_dependency_retirements SET source_schema_sha256='x' WHERE set_id=?")
      .run("retired");
    expect(() => readCompactEvidenceRetirement(source.db, "retired")).toThrow(/source_schema_sha256/);

    const refs = make();
    dropAuthoredFixtureGuards(refs.db);
    const emptyRaw = Buffer.from("[]");
    const emptySha = sha256(emptyRaw);
    insertChunk(refs.db, emptySha, emptyRaw);
    insertRef(refs.db, "retired", 0, emptySha, 0);
    expect(() => readCompactEvidenceRetirement(refs.db, "retired")).toThrow(/still has compact evidence/);

    const missingActive = make();
    dropAuthoredFixtureGuards(missingActive.db);
    missingActive.db.pragma("foreign_keys = OFF");
    missingActive.db.prepare("DELETE FROM catalog_dependency_sets WHERE set_id='active'").run();
    expect(() => readCompactEvidenceRetirement(missingActive.db, "retired")).toThrow(/Unknown retirement active set/);
  });
  it("refuses retired reads and appends and unknown receipt-only versions without defaults", () => {
    const f = fixture({ version: 3 });
    f.addSet("active", []);
    f.addSet("retired", []);
    retire(f, "retired", retirementBasis("active"));
    expect(() => readAll(f.db, "retired")).toThrow(/retired compact evidence/);
    expect(() => f.append("retired", [])).toThrow(/retired compact evidence/);

    const unretired = fixture({ version: 3 });
    unretired.addSet("empty", []);
    expect(() => readAll(unretired.db, "empty")).toThrow(/no compact evidence chunks/);

    dropAuthoredFixtureGuards(f.db);
    f.db.pragma("ignore_check_constraints = ON");
    f.db.prepare("UPDATE catalog_dependency_storage SET version=4").run();
    expect(() => compactEvidenceVersion(f.db)).toThrow(/version 4 is unknown/);
    expect(() => readCompactEvidenceRetirement(f.db, "retired")).toThrow(/version 4 is unknown/);
    expect(() => readAll(f.db, "retired")).toThrow(/version 4 is unknown/);

    const missing = fixture({ version: 3 });
    dropAuthoredFixtureGuards(missing.db);
    missing.db.prepare("DELETE FROM catalog_dependency_storage").run();
    expect(() => compactEvidenceVersion(missing.db)).toThrow(/marker is missing/);
  });
});
