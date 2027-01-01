import { describe, it, expect } from "vitest";
import fc from "fast-check";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { catalogTableDigest, catalogSequencesSha256 } from "./catalog-legacy-component.js";

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

it("digests WITHOUT ROWID evidence by explicit composite key while preserving existing rowid order", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE chunks(set_id TEXT,ordinal INTEGER,payload BLOB,PRIMARY KEY(set_id,ordinal)) WITHOUT ROWID; CREATE TABLE prior(id TEXT PRIMARY KEY,value TEXT);");
    db.prepare("INSERT INTO chunks VALUES(?,?,?)").run("b",2,Buffer.from("second"));
    db.prepare("INSERT INTO chunks VALUES(?,?,?)").run("a",1,Buffer.from("first"));
    const expected = createHash("sha256");
    for(const row of db.prepare("SELECT * FROM chunks ORDER BY set_id,ordinal").safeIntegers().iterate())
      expected.update(JSON.stringify(row,(_k,value)=>typeof value==="bigint"?{sqliteInteger:String(value)}:value)+"\n");
    expect(catalogTableDigest(db,"chunks")).toEqual({table:"chunks",rows:2,sha256:expected.digest("hex")});
    db.exec("INSERT INTO prior VALUES('z','first'),('a','second')");
    expect(catalogTableDigest(db,"prior")).toEqual({table:"prior",rows:2,sha256:priorTableDigest(db,"prior")});
  } finally {db.close();}
});

function priorTableDigest(db: Database.Database, table: string) {
  const sql = `SELECT * FROM ${q(table)} ORDER BY rowid`;
  const h = createHash("sha256");
  for (const row of db.prepare(sql).safeIntegers().iterate() as Iterable<Record<string, unknown>>) {
    h.update(
      JSON.stringify(row, (_k, item) => (typeof item === "bigint" ? { sqliteInteger: String(item) } : item)) + "\n",
    );
  }
  return h.digest("hex");
}

function priorSequencesSha256(db: Database.Database) {
  const h = createHash("sha256");
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get())
    return h.digest("hex");
  for (const row of db
    .prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name")
    .safeIntegers()
    .iterate() as Iterable<Record<string, unknown>>) {
    h.update(
      JSON.stringify(row, (_k, item) => (typeof item === "bigint" ? { sqliteInteger: String(item) } : item)) + "\n",
    );
  }
  return h.digest("hex");
}

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(":memory:");
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe("catalogTableDigest matches prior byte encoding", () => {
  it("empty table digest equals sha256 of empty stream", () => {
    withDb((db) => {
      db.exec(`CREATE TABLE ${q("t")} (a)`);
      const got = catalogTableDigest(db, "t");
      expect(got).toEqual({ table: "t", rows: 0, sha256: createHash("sha256").digest("hex") });
      expect(got.sha256).toBe(priorTableDigest(db, "t"));
    });
  });

  it("covers integers, text, real, null, blobs, and quoted identifiers", () => {
    withDb((db) => {
      const table = 'weird "table"';
      db.exec(
        `CREATE TABLE ${q(table)} (${q("select")}, ${q("toJSON")}, ${q("__proto__")}, ${q("constructor")}, ${q("b")}, ${q("10")}, ${q("2")}, ${q("")})`,
      );
      const insert = db.prepare(`INSERT INTO ${q(table)} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      insert.run(-(1n << 63n), 'quote"back\\slash\nnul\0astral😀', 1.5, null, Buffer.from([0, 255]), "ten", "two", "");
      insert.run((1n << 63n) - 1n, "", -(1n << 63n), "x", Buffer.alloc(0), null, -0, "日本語");
      insert.run(0n, "plain", Number.POSITIVE_INFINITY, "y", Buffer.from("abc"), "10", "2", "\uD800");
      insert.run(null, (1n << 63n) - 1n, Buffer.from([0, 255]), null, null, 10n, 2n, null);
      insert.run(null, Buffer.from([0, 255]), null, null, null, -(1n << 63n), 0n, null);
      const got = catalogTableDigest(db, table);
      expect(got.rows).toBe(5);
      expect(got.sha256).toBe(priorTableDigest(db, table));
    });
  });

  it("does not call column toJSON and preserves driver key order", () => {
    withDb((db) => {
      db.exec(`CREATE TABLE ${q("t")} (${q("toJSON")}, ${q("a")}, ${q("__proto__")})`);
      db.prepare(`INSERT INTO ${q("t")} VALUES (?, ?, ?)`).run("text", 1n, "proto");
      const got = catalogTableDigest(db, "t");
      expect(got.sha256).toBe(priorTableDigest(db, "t"));
    });
  });

  it("handles NaN normalization and negative zero", () => {
    withDb((db) => {
      db.exec(`CREATE TABLE ${q("t")} (r)`);
      db.prepare(`INSERT INTO ${q("t")} VALUES (?)`).run(Number.NaN);
      db.prepare(`INSERT INTO ${q("t")} VALUES (?)`).run(-0);
      const got = catalogTableDigest(db, "t");
      expect(got.sha256).toBe(priorTableDigest(db, "t"));
    });
  });
});

describe("catalogSequencesSha256 matches prior byte encoding", () => {
  it("hashes empty stream when sqlite_sequence is absent", () => {
    withDb((db) => {
      db.exec(`CREATE TABLE ${q("t")} (a)`);
      expect(catalogSequencesSha256(db)).toBe(createHash("sha256").digest("hex"));
      expect(catalogSequencesSha256(db)).toBe(priorSequencesSha256(db));
    });
  });

  it("retains AUTOINCREMENT high-water mark after deletes", () => {
    withDb((db) => {
      db.exec(`CREATE TABLE ${q("t")} (id INTEGER PRIMARY KEY AUTOINCREMENT, v)`);
      const ins = db.prepare(`INSERT INTO ${q("t")} (v) VALUES (?)`);
      ins.run("a");
      ins.run("b");
      ins.run("c");
      db.exec(`DELETE FROM ${q("t")}`);
      expect(catalogSequencesSha256(db)).toBe(priorSequencesSha256(db));
    });
  });
});

describe("generated regression against prior algorithm", () => {
  const rowArb = fc.record({
    t: fc.oneof(
      fc.string({ maxLength: 60 }),
      fc
        .array(fc.constantFrom("é", "中", "😀", '"', "\\", "\n", "\0", "\uD800"), { maxLength: 20 })
        .map((a) => a.join("")),
    ),
    i: fc.bigInt({ min: -(1n << 63n), max: (1n << 63n) - 1n }),
    r: fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e12, max: 1e12 }),
    b: fc.uint8Array({ maxLength: 20 }),
    n: fc.constantFrom(null, null, null, "x"),
  });

  it("fixed seed 20261010, 100 runs", () => {
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 20 }), (rows) => {
        withDb((db) => {
          db.exec(`CREATE TABLE ${q("t")} (t, i, r, b, n)`);
          const ins = db.prepare(`INSERT INTO ${q("t")} VALUES (?, ?, ?, ?, ?)`);
          for (const row of rows) {
            ins.run(row.t, row.i, row.r, Buffer.from(row.b), row.n);
          }
          const got = catalogTableDigest(db, "t");
          expect(got.rows).toBe(rows.length);
          expect(got.sha256).toBe(priorTableDigest(db, "t"));
        });
      }),
      { seed: 20261010, numRuns: 100 },
    );
  });
});
