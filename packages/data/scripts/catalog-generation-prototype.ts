// Slice 5 experiment ONLY. No application schema, migrations, or runtime imports.
// Both layouts deliberately use identical generation-prefixed keys to isolate
// file/writer isolation; this understates the separate-file index advantage.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import BetterSqlite3 from "better-sqlite3";

export type Layout = "separate" | "snapshot";
type DB = BetterSqlite3.Database;
export const experimentVersion = "slice5-prototype-v1";
export const fixtureUrl = new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url);
const fixtureBytes = readFileSync(fixtureUrl);
export const fixtureHash = createHash("sha256").update(fixtureBytes).digest("hex");
const template = JSON.parse(fixtureBytes.toString("utf8").trim().split(/\r?\n/u)[0]!);
const payload = JSON.stringify(template);

function open(path: string, readonly = false): DB {
  const db = new BetterSqlite3(path, { readonly, fileMustExist: readonly, timeout: 50 });
  db.pragma("foreign_keys = ON");
  if (!readonly) {
    db.pragma("journal_mode = WAL");
    // Equal durability in both experiments; production currently uses NORMAL.
    db.pragma("synchronous = FULL");
  }
  return db;
}

const catalogSchema = `
  CREATE TABLE IF NOT EXISTS generations (
    g INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, expected INTEGER NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1))
  );
  CREATE TABLE IF NOT EXISTS oracles (
    g INTEGER NOT NULL REFERENCES generations(g), id INTEGER NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY(g,id)
  );
  CREATE TABLE IF NOT EXISTS printings (
    g INTEGER NOT NULL, id INTEGER NOT NULL, oracle_id INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(g,id), UNIQUE(g,id,oracle_id),
    FOREIGN KEY(g,oracle_id) REFERENCES oracles(g,id)
  );
  CREATE TABLE IF NOT EXISTS finishes (
    g INTEGER NOT NULL, id INTEGER NOT NULL, finish TEXT NOT NULL,
    PRIMARY KEY(g,id,finish), FOREIGN KEY(g,id) REFERENCES printings(g,id)
  );
  CREATE TABLE IF NOT EXISTS images (
    g INTEGER NOT NULL, id INTEGER NOT NULL, face INTEGER NOT NULL, uri TEXT NOT NULL,
    PRIMARY KEY(g,id,face), FOREIGN KEY(g,id) REFERENCES printings(g,id)
  );
  CREATE TABLE IF NOT EXISTS aliases (
    g INTEGER NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY(g,id,name), FOREIGN KEY(g,id) REFERENCES printings(g,id)
  );
  CREATE INDEX IF NOT EXISTS alias_lookup ON aliases(g,name,id);
  CREATE TABLE IF NOT EXISTS facts (
    g INTEGER NOT NULL, id INTEGER NOT NULL, projection TEXT NOT NULL,
    PRIMARY KEY(g,id), FOREIGN KEY(g,id) REFERENCES oracles(g,id)
  );
  CREATE TABLE IF NOT EXISTS prices (
    g INTEGER NOT NULL, id INTEGER NOT NULL, finish TEXT NOT NULL,
    currency TEXT NOT NULL, amount TEXT NOT NULL,
    PRIMARY KEY(g,id,finish,currency), FOREIGN KEY(g,id,finish) REFERENCES finishes(g,id,finish)
  );
`;

export class GenerationExperiment {
  readonly directory = mkdtempSync(join(tmpdir(), "mtg-slice5-experiment-"));
  readonly userPath = join(this.directory, "user.sqlite");
  readonly user: DB;
  readonly candidates = new Map<number, DB>();
  private readonly sealed = new Set<number>();

  constructor(readonly layout: Layout) {
    this.user = open(this.userPath);
    this.user.exec(`
      CREATE TABLE head (id INTEGER PRIMARY KEY CHECK(id=1), active INTEGER, previous INTEGER, epoch INTEGER NOT NULL);
      INSERT INTO head VALUES (1,NULL,NULL,0);
      CREATE TABLE user_refs (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, oracle_id INTEGER NOT NULL,
        printing_id INTEGER NOT NULL, finish TEXT NOT NULL, face INTEGER NOT NULL
      );
      CREATE TABLE profiles (id INTEGER PRIMARY KEY, pinned_generation INTEGER NOT NULL);
    `);
    if (layout === "snapshot") this.user.exec(catalogSchema);
  }

  path(g: number): string {
    assert(Number.isSafeInteger(g) && g > 0);
    return this.layout === "snapshot" ? this.userPath : join(this.directory, `catalog-${g}.sqlite`);
  }

  candidate(g: number): DB {
    if (this.layout === "snapshot") return this.user;
    let db = this.candidates.get(g);
    if (!db) {
      db = open(this.path(g), this.sealed.has(g));
      this.candidates.set(g, db);
    }
    return db;
  }

  begin(g: number, count: number, fingerprint = fixtureHash): void {
    assert(Number.isSafeInteger(count) && count > 0, "Empty/invalid candidate");
    const db = this.candidate(g);
    db.exec(catalogSchema);
    db.prepare("INSERT OR IGNORE INTO generations(g,fingerprint,expected) VALUES (?,?,?)")
      .run(g, fingerprint, count);
    const row = db.prepare("SELECT * FROM generations WHERE g=?").get(g) as {
      fingerprint: string; expected: number; ready: number;
    };
    assert.equal(row.fingerprint, fingerprint, "Resume fingerprint mismatch");
    assert.equal(row.expected, count, "Resume count mismatch");
    assert.equal(row.ready, 0, "Cannot rebuild ready generation");
  }

  build(g: number, batchSize = 1000, options: { cancelAfter?: number; failAt?: number } = {}): number {
    assert(Number.isSafeInteger(batchSize) && batchSize > 0);
    const db = this.candidate(g);
    const manifest = db.prepare("SELECT * FROM generations WHERE g=?").get(g) as {
      expected: number; cursor: number; ready: number;
    };
    assert.equal(manifest.ready, 0);
    const oracle = db.prepare("INSERT INTO oracles VALUES (?,?,?)");
    const printing = db.prepare("INSERT INTO printings VALUES (?,?,?,?)");
    const finish = db.prepare("INSERT INTO finishes VALUES (?,?,?)");
    const image = db.prepare("INSERT INTO images VALUES (?,?,?,?)");
    const alias = db.prepare("INSERT INTO aliases VALUES (?,?,?)");
    const fact = db.prepare("INSERT INTO facts VALUES (?,?,?)");
    const price = db.prepare("INSERT INTO prices VALUES (?,?,?,?,?)");
    const cursor = db.prepare("UPDATE generations SET cursor=? WHERE g=?");
    for (let start = manifest.cursor; start < manifest.expected; start += batchSize) {
      if (options.cancelAfter !== undefined && start >= options.cancelAfter) return start;
      const end = Math.min(start + batchSize, manifest.expected);
      db.transaction(() => {
        for (let id = start + 1; id <= end; id += 1) {
          oracle.run(g, id, `Fixture ${id}`);
          printing.run(g, id, id, payload);
          for (const value of template.finishes) finish.run(g, id, value);
          for (const [face, value] of template.card_faces.entries()) {
            image.run(g, id, face, value.image_uris.normal);
          }
          alias.run(g, id, `Fixture ${id}`);
          fact.run(g, id, JSON.stringify({ schemaVersion: 1, colorIdentity: template.color_identity }));
          // Same two known dimensions as Slice 4; omitted amounts never become zero.
          price.run(g, id, "foil", "USD", template.prices.usd_foil);
          price.run(g, id, "foil", "EUR", template.prices.eur_foil);
          if (options.failAt === id) throw new Error("Injected batch interruption");
        }
        cursor.run(end, g);
      }).immediate();
    }
    return manifest.expected;
  }

  validate(g: number): void {
    const db = this.candidate(g);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    const manifest = db.prepare("SELECT expected,cursor FROM generations WHERE g=?").get(g) as {
      expected: number; cursor: number;
    };
    assert.equal(manifest.cursor, manifest.expected);
    for (const [table, factor] of [["oracles", 1], ["printings", 1], ["finishes", 3],
      ["images", 2], ["aliases", 1], ["facts", 1], ["prices", 2]] as const) {
      const { n } = db.prepare(`SELECT count(*) n FROM ${table} WHERE g=?`).get(g) as { n: number };
      assert.equal(n, manifest.expected * factor, `Count: ${table}`);
    }
    db.prepare("UPDATE generations SET ready=1 WHERE g=?").run(g);
  }

  seal(g: number): void {
    if (this.layout === "separate") {
      this.candidate(g).close(); // Last writer closes/checkpoints only a disposable candidate.
      this.candidates.delete(g);
      assert(!readdirSync(this.directory).includes(`catalog-${g}.sqlite-wal`));
      this.sealed.add(g);
      this.candidate(g); // Smoke open read-only; never replace an open file on Windows.
    }
  }

  restartCandidate(g: number): void {
    if (this.layout === "separate") {
      this.candidate(g).close();
      this.candidates.delete(g);
    } else {
      // Reopen through a second connection, checking the persisted batch cursor.
      const reopened = open(this.userPath);
      assert(reopened.prepare("SELECT cursor FROM generations WHERE g=?").get(g));
      reopened.close();
    }
  }

  seedReferences(count: number): void {
    const insert = this.user.prepare("INSERT INTO user_refs VALUES (?,?,?,?,?,?)");
    this.user.transaction(() => {
      for (let id = 1; id <= count; id += 1) {
        insert.run(id, ["lot", "historical-import", "deck-version", "deck-art"][id % 4], id, id, "foil", 1);
      }
      this.user.prepare("INSERT INTO profiles VALUES (1,1)").run();
    }).immediate();
  }

  attach(g: number): string {
    if (this.layout === "snapshot") return "main";
    this.user.prepare("ATTACH DATABASE ? AS candidate").run(this.path(g));
    return "candidate";
  }

  detach(): void {
    if (this.layout === "separate") this.user.exec("DETACH DATABASE candidate");
  }

  validateReferences(g: number, schema: string): void {
    assert(schema === "main" || schema === "candidate");
    const result = this.user.prepare(`
      SELECT count(*) n FROM user_refs r
      LEFT JOIN ${schema}.printings p ON p.g=? AND p.id=r.printing_id AND p.oracle_id=r.oracle_id
      LEFT JOIN ${schema}.finishes f ON f.g=? AND f.id=r.printing_id AND f.finish=r.finish
      LEFT JOIN ${schema}.images i ON i.g=? AND i.id=r.printing_id AND i.face=r.face
      WHERE p.id IS NULL OR f.id IS NULL OR i.id IS NULL
    `).get(g, g, g) as { n: number };
    assert.equal(result.n, 0, "Candidate missing exact user identity");
  }

  activate(g: number, expectedEpoch: number, failBeforeCommit = false): void {
    const schema = this.attach(g);
    try {
      this.user.transaction(() => {
        const row = this.user.prepare(`SELECT ready FROM ${schema}.generations WHERE g=?`).get(g) as {
          ready: number;
        };
        assert.equal(row?.ready, 1, "Candidate not ready");
        this.validateReferences(g, schema);
        const changed = this.user.prepare(
          "UPDATE head SET previous=active,active=?,epoch=epoch+1 WHERE id=1 AND epoch=?",
        ).run(g, expectedEpoch);
        assert.equal(changed.changes, 1, "Stale activation epoch");
        if (failBeforeCommit) throw new Error("Injected pre-commit interruption");
      }).immediate();
    } finally {
      this.detach();
    }
  }

  head(): { active: number | null; previous: number | null; epoch: number } {
    return this.user.prepare("SELECT active,previous,epoch FROM head").get() as ReturnType<GenerationExperiment["head"]>;
  }

  bytes(): { database: number; wal: number } {
    return readdirSync(this.directory).reduce((total, name) => {
      const bytes = statSync(join(this.directory, name)).size;
      if (name.endsWith(".sqlite")) total.database += bytes;
      if (name.endsWith("-wal")) total.wal += bytes;
      return total;
    }, { database: 0, wal: 0 });
  }

  dispose(): void {
    for (const db of this.candidates.values()) if (db.open) db.close();
    if (this.user.open) this.user.close();
    // Only remove this class's unique temp directory, never an input path.
    const child = relative(resolve(tmpdir()), resolve(this.directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-experiment-"));
    rmSync(this.directory, { recursive: true, force: true });
  }
}
