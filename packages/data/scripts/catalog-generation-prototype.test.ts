import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { GenerationExperiment, type Layout } from "./catalog-generation-prototype.js";

function withExperiment(layout: Layout, run: (x: GenerationExperiment) => void): void {
  const x = new GenerationExperiment(layout);
  try { run(x); } finally { x.dispose(); }
}

function ready(x: GenerationExperiment, g: number, count = 12): void {
  x.begin(g, count);
  x.build(g, 4);
  x.validate(g);
  x.seal(g);
}

// Abrupt process exit deliberately bypasses connection.close/finally; SQLite
// must recover the transaction on next open. This is not a power-loss test.
function exitDuringTransaction(path: string, sql: string, commit: boolean): void {
  const code = `const DB=require('better-sqlite3'); const db=new DB(process.argv[1]);
    db.pragma('synchronous=FULL'); db.exec('BEGIN IMMEDIATE');
    db.exec(process.argv[2]); if(process.argv[3]==='yes') db.exec('COMMIT'); process.exit(37);`;
  const result = spawnSync(process.execPath, ["-e", code, path, sql, commit ? "yes" : "no"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8",
  });
  assert.equal(result.status, 37, result.stderr);
}

for (const layout of ["separate", "snapshot"] as const) {
  describe(`${layout} disposable generation prototype`, () => {
    it("resumes committed batches after cancellation and rejects changed input", () => withExperiment(layout, x => {
      ready(x, 1); x.activate(1, 0);
      x.begin(2, 12);
      expect(x.build(2, 4, { cancelAfter: 4 })).toBe(4);
      x.restartCandidate(2);
      expect(x.head().active).toBe(1);
      expect(() => x.begin(2, 12, "changed")).toThrow("fingerprint");
      expect(() => x.begin(2, 13)).toThrow("count");
      x.begin(2, 12); x.build(2, 4); x.validate(2); x.seal(2); x.activate(2, 1);
      expect(x.head()).toEqual({ active: 2, previous: 1, epoch: 2 });
    }));

    it("rolls back a partially written batch and its cursor", () => withExperiment(layout, x => {
      x.begin(1, 12);
      expect(() => x.build(1, 4, { failAt: 6 })).toThrow("interruption");
      expect(x.candidate(1).prepare("SELECT cursor FROM generations").get()).toEqual({ cursor: 4 });
      expect(x.candidate(1).prepare("SELECT count(*) n FROM printings").get()).toEqual({ n: 4 });
      x.build(1, 4); x.validate(1);
    }));

    it("refuses empty, incomplete, and wrong-count candidates", () => withExperiment(layout, x => {
      expect(() => x.begin(1, 0)).toThrow();
      x.begin(1, 12); x.build(1, 4, { cancelAfter: 4 });
      expect(() => x.validate(1)).toThrow();
      expect(() => x.activate(1, 0)).toThrow("not ready");
      x.build(1, 4);
      x.candidate(1).prepare("DELETE FROM facts WHERE g=1 AND id=12").run();
      expect(() => x.validate(1)).toThrow("facts");
      expect(x.head().active).toBeNull();
    }));

    it("rejects missing printing, mismatched Oracle, finish, and exact face", () => withExperiment(layout, x => {
      ready(x, 1); x.activate(1, 0); x.seedReferences(4); ready(x, 2);
      for (const update of ["printing_id=999", "oracle_id=999", "finish='missing'", "face=9"]) {
        x.user.exec(`UPDATE user_refs SET ${update} WHERE id=1`);
        expect(() => x.activate(2, 1)).toThrow("exact user identity");
        expect(x.head().active).toBe(1);
        x.user.exec("UPDATE user_refs SET printing_id=1,oracle_id=1,finish='foil',face=1 WHERE id=1");
      }
      x.activate(2, 1);
      expect(x.user.prepare("SELECT pinned_generation FROM profiles").get()).toEqual({ pinned_generation: 1 });
    }));

    it("rejects stale activation and rolls back before commit", () => withExperiment(layout, x => {
      ready(x, 1); x.activate(1, 0); ready(x, 2);
      expect(() => x.activate(2, 0)).toThrow("Stale");
      expect(() => x.activate(2, 1, true)).toThrow("pre-commit");
      expect(x.head()).toEqual({ active: 1, previous: null, epoch: 1 });
      x.activate(2, 1);
    }));

    it("recovers old or new complete head after abrupt subprocess exit", () => withExperiment(layout, x => {
      ready(x, 1); x.activate(1, 0); ready(x, 2);
      const sql = "UPDATE head SET active=2,previous=1,epoch=2 WHERE id=1";
      exitDuringTransaction(x.userPath, sql, false);
      expect(x.head().active).toBe(1);
      exitDuringTransaction(x.userPath, sql, true);
      expect(x.head()).toEqual({ active: 2, previous: 1, epoch: 2 });
      expect(x.candidate(2).prepare("SELECT count(*) n FROM printings WHERE g=2").get()).toEqual({ n: 12 });
    }));

    it("recovers a build interrupted without closing the writer", () => withExperiment(layout, x => {
      x.begin(1, 12); x.build(1, 4, { cancelAfter: 4 });
      exitDuringTransaction(x.path(1), "INSERT INTO oracles VALUES (1,5,'partial'); UPDATE generations SET cursor=5", false);
      x.restartCandidate(1); x.build(1, 4); x.validate(1);
    }));

    it("keeps a pinned reader coherent through a head switch", () => withExperiment(layout, x => {
      ready(x, 1); x.activate(1, 0); ready(x, 2);
      const reader = new BetterSqlite3(x.path(1), { readonly: true });
      try {
        reader.exec("BEGIN");
        expect(reader.prepare("SELECT count(*) n FROM printings WHERE g=1").get()).toEqual({ n: 12 });
        x.activate(2, 1);
        expect(reader.prepare("SELECT count(*) n FROM printings WHERE g=1").get()).toEqual({ n: 12 });
        if (layout === "snapshot") expect(reader.prepare("SELECT active FROM head").get()).toEqual({ active: 1 });
        reader.exec("COMMIT");
      } finally { reader.close(); }
      expect(x.head().previous).toBe(1);
    }));
  });
}

it("isolates candidate writer contention only with separate files", () => {
  for (const layout of ["separate", "snapshot"] as const) withExperiment(layout, x => {
    x.begin(1, 12);
    const other = new BetterSqlite3(x.userPath, { timeout: 1 });
    try {
      x.candidate(1).exec("BEGIN IMMEDIATE");
      const write = () => other.prepare("UPDATE head SET epoch=epoch+1").run();
      if (layout === "snapshot") expect(write).toThrow(/locked/u);
      else expect(write).not.toThrow();
      x.candidate(1).exec("ROLLBACK");
    } finally { other.close(); }
  });
});

it("does not write a sealed separate generation during activation", () => withExperiment("separate", x => {
  ready(x, 1);
  const before = readFileSync(x.path(1));
  x.activate(1, 0);
  expect(readFileSync(x.path(1))).toEqual(before);
  expect(() => x.candidate(1).prepare("DELETE FROM prices").run()).toThrow(/readonly/u);
}));
