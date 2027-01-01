import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { type ComponentSetAside, readComponentSetAsides } from "../src/catalog-production-activation.js";
import { classifyComponentProbeError } from "./catalog-production-maintenance.js";

const format = "mtg-tool-component-set-aside-v1";
const compositionFormat = "mtg-tool-catalog-composition-v1";
const receiptBody = (generationId: string) => ({ format: "authored-component-receipt-v1", generationId });
const receiptSha256 = (generationId: string) => catalogEvidenceSha256(receiptBody(generationId));

function composition(setId: string, current: string, members: string[], fallback: string[]) {
  const body = {
    format: compositionFormat,
    currentGenerationId: current,
    historicalFallbackOrder: fallback,
    referencePins: [],
    members: members.map((generationId) => ({ generationId, receiptSha256: receiptSha256(generationId) })),
  };
  return [setId, JSON.stringify(body), catalogEvidenceSha256(body)] as const;
}

function record(overrides: Partial<ComponentSetAside> = {}): ComponentSetAside {
  return {
    format,
    message: "A corrupt card-data file was set aside",
    failedSetId: "set-bad",
    failedJobId: "job-bad",
    failedSequence: "2",
    previousSetId: "set-old",
    generationId: "bad",
    receiptSha256: receiptSha256("bad"),
    quarantinePath: "set-aside/bad",
    observedState: "present",
    observedSizeBytes: "12",
    observedMtimeNs: "456",
    ...overrides,
  };
}

function fixture(diagnostic = JSON.stringify(record())) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,store_id TEXT NOT NULL,
      reference_epoch INTEGER NOT NULL,gate_revision INTEGER NOT NULL,gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,'store',2,1,'blocked');
    CREATE TABLE catalog_activation_control(id INTEGER PRIMARY KEY,activation_sequence INTEGER NOT NULL,
      active_set_id TEXT,previous_set_id TEXT,job_id TEXT,switched_reference_epoch INTEGER NOT NULL,state TEXT NOT NULL);
    INSERT INTO catalog_activation_control VALUES(1,2,'set-bad','set-old','job-bad',0,'blocked');
    CREATE TABLE catalog_store_components(generation_id TEXT PRIMARY KEY,receipt_json TEXT NOT NULL,receipt_sha256 TEXT NOT NULL);
    CREATE TABLE catalog_dependency_sets(set_id TEXT PRIMARY KEY,generation_id TEXT NOT NULL,
      source_snapshot_id TEXT NOT NULL,reference_epoch TEXT NOT NULL,inventory_sha256 TEXT NOT NULL,
      mappings_sha256 TEXT NOT NULL,mappings_count INTEGER NOT NULL);
    CREATE TABLE catalog_activation_jobs(job_id TEXT PRIMARY KEY,set_id TEXT NOT NULL,revision INTEGER NOT NULL,
      state TEXT NOT NULL,expected_json TEXT NOT NULL,diagnostic TEXT);
    CREATE TABLE catalog_set_compositions(set_id TEXT PRIMARY KEY,composition_json TEXT NOT NULL,
      composition_sha256 TEXT NOT NULL);
  `);
  for (const generationId of ["legacy-baseline", "old", "bad"])
    db.prepare("INSERT INTO catalog_store_components VALUES(?,?,?)").run(
      generationId,
      JSON.stringify(receiptBody(generationId)),
      receiptSha256(generationId),
    );
  for (const [setId, generationId] of [
    ["set-old", "old"],
    ["set-bad", "bad"],
  ] as const)
    db.prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?,?,?,?,?)").run(
      setId,
      generationId,
      "source",
      "2",
      "0".repeat(64),
      "0".repeat(64),
      0,
    );
  db.prepare("INSERT INTO catalog_set_compositions VALUES(?,?,?)").run(
    ...composition("set-old", "old", ["legacy-baseline", "old"], ["legacy-baseline"]),
  );
  db.prepare("INSERT INTO catalog_set_compositions VALUES(?,?,?)").run(
    ...composition("set-bad", "bad", ["legacy-baseline", "bad"], ["legacy-baseline"]),
  );
  db.prepare("INSERT INTO catalog_activation_jobs VALUES(?,?,0,'succeeded','{}',NULL)").run("job-old", "set-old");
  db.prepare("INSERT INTO catalog_activation_jobs VALUES(?,?,1,'blocked','{}',?)").run("job-bad", "set-bad", diagnostic);
  return db;
}

describe("component set-aside journal record", () => {
  it("reads the canonical blocked-job record", () => {
    const db = fixture();
    try {
      expect(readComponentSetAsides(db)).toEqual([record()]);
    } finally {
      db.close();
    }
  });

  it("rejects a record whose registry receipt changed", () => {
    const db = fixture();
    try {
      db.prepare("UPDATE catalog_activation_jobs SET diagnostic=? WHERE job_id='job-bad'").run(
        JSON.stringify(record({ receiptSha256: "a".repeat(64) })),
      );
      expect(() => readComponentSetAsides(db)).toThrow(/receipt changed/u);
    } finally {
      db.close();
    }
  });

  it("rejects a set-aside generation whose set has served", () => {
    const db = fixture();
    try {
      db.prepare("INSERT INTO catalog_activation_jobs VALUES(?,?,0,'succeeded','{}',NULL)").run("job-served", "set-bad");
      expect(() => readComponentSetAsides(db)).toThrow(/cannot be set aside/u);
    } finally {
      db.close();
    }
  });

  it("rejects a record whose generation is in the previous composition", () => {
    const db = fixture();
    try {
      db.prepare("UPDATE catalog_set_compositions SET composition_json=?,composition_sha256=? WHERE set_id='set-old'").run(
        ...composition("set-old", "old", ["legacy-baseline", "bad", "old"], ["bad", "legacy-baseline"]).slice(1),
      );
      expect(() => readComponentSetAsides(db)).toThrow(/previous composition|exactly one composition/u);
    } finally {
      db.close();
    }
  });

  it("rejects a generation that appears in more than one composition", () => {
    const db = fixture();
    try {
      db.prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?,?,?,?,?)").run(
        "set-cancelled",
        "bad",
        "source",
        "2",
        "0".repeat(64),
        "0".repeat(64),
        0,
      );
      db.prepare("INSERT INTO catalog_set_compositions VALUES(?,?,?)").run(
        ...composition("set-cancelled", "bad", ["legacy-baseline", "bad"], ["legacy-baseline"]),
      );
      expect(() => readComponentSetAsides(db)).toThrow(/exactly one composition/u);
    } finally {
      db.close();
    }
  });

  it("never accepts the legacy baseline", () => {
    const db = fixture();
    try {
      db.prepare("UPDATE catalog_dependency_sets SET generation_id='legacy-baseline' WHERE set_id='set-bad'").run();
      db.prepare("UPDATE catalog_set_compositions SET composition_json=?,composition_sha256=? WHERE set_id='set-bad'").run(
        ...composition("set-bad", "legacy-baseline", ["legacy-baseline"], []).slice(1),
      );
      db.prepare("UPDATE catalog_activation_jobs SET diagnostic=? WHERE job_id='job-bad'").run(
        JSON.stringify(
          record({
            generationId: "legacy-baseline",
            receiptSha256: receiptSha256("legacy-baseline"),
            quarantinePath: "set-aside/legacy-baseline",
          }),
        ),
      );
      expect(() => readComponentSetAsides(db)).toThrow(/legacy baseline/u);
    } finally {
      db.close();
    }
  });

  it("rejects noncanonical and extra-field records", () => {
    const pretty = fixture(JSON.stringify(record(), null, 2));
    try {
      expect(() => readComponentSetAsides(pretty)).toThrow();
    } finally {
      pretty.close();
    }
    const extra = fixture(JSON.stringify({ ...record(), extra: true }));
    try {
      expect(() => readComponentSetAsides(extra)).toThrow();
    } finally {
      extra.close();
    }
  });
});

describe("component probe classification", () => {
  it("sets aside only verification failures and absence", () => {
    expect(classifyComponentProbeError(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe("absent");
    expect(classifyComponentProbeError(new assert.AssertionError({ message: "Catalog hash mismatch" }))).toBe("corrupt");
    expect(classifyComponentProbeError(Object.assign(new Error("malformed"), { code: "SQLITE_CORRUPT" }))).toBe(
      "corrupt",
    );
    expect(classifyComponentProbeError(new Error("database disk image is malformed"))).toBe("corrupt");
  });

  it("keeps the existing block for permission, lock, I/O and unknown errors", () => {
    for (const code of ["EACCES", "EPERM", "EBUSY", "EIO", "EMFILE", "ENFILE", "SQLITE_BUSY"])
      expect(classifyComponentProbeError(Object.assign(new Error(code), { code }))).toBeUndefined();
    expect(classifyComponentProbeError(new Error("unexpected"))).toBeUndefined();
    expect(classifyComponentProbeError("unknown")).toBeUndefined();
  });
});
