import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { canonicalNamedCollectionNameKey } from "@mtg-tool/shared";
import {
  backfillNamedCollectionIdentities,
  createNamedImportedCollection,
  getNamedCollectionIdentity,
  installNamedCollectionSchema,
  listNamedCollectionIdentities,
  renameNamedCollectionIdentity,
  validateNamedCollectionRows,
} from "./named-collection-schema.js";

const timestamp = "2026-10-10T12:00:00.000Z";
/** A small native DDL/row/gate probe; full production authority/recovery is a separate fixture gate. */
function fixture(primaryKind?: "import" | "manual") {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.pragma("recursive_triggers=ON");
  db.exec(`CREATE TABLE collection_sources(namespace TEXT PRIMARY KEY,source_kind TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,0,'healthy');
    CREATE TRIGGER source_epoch AFTER INSERT ON collection_sources BEGIN
      UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
    END;`);
  if (primaryKind)
    db.prepare("INSERT INTO collection_sources VALUES('primary-collection',?,?,?)").run(
      primaryKind,
      timestamp,
      timestamp,
    );
  // A legacy namespace can be longer than generated namespaces.
  db.prepare("INSERT INTO collection_sources VALUES(?,'manual',?,?)").run("m".repeat(200), timestamp, timestamp);
  return db;
}

describe("named collection metadata", () => {
  it("rejects malformed persisted identities and rolls back their source and epoch writes", () => {
    const db = fixture("import");
    try {
      db.transaction(() => {
        installNamedCollectionSchema(db);
        backfillNamedCollectionIdentities(db, timestamp);
      }).immediate();
      const sources = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
      const metadata = db.prepare("SELECT * FROM named_collections ORDER BY id").all();
      const epoch = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get();
      const valid = { id: randomUUID(), label: "Test collection", key: "test collection", created: timestamp };
      for (const invalid of [
        { ...valid, id: "123e4567-e89b-f2d3-a456-426655440000" },
        { ...valid, label: "Cafe\u0301", key: "café" },
        { ...valid, key: "wrong key" },
        { ...valid, created: "unknown" },
      ]) {
        let validationReached = false;
        expect(() =>
          db
            .transaction(() => {
              const namespace = `collection-${randomUUID()}`;
              db.prepare("INSERT INTO collection_sources VALUES(?,'import',?,?)").run(namespace, timestamp, timestamp);
              db.prepare("INSERT INTO named_collections VALUES(?,?,?,?,?,?)").run(
                invalid.id,
                namespace,
                invalid.label,
                invalid.key,
                invalid.created,
                timestamp,
              );
              validationReached = true;
              validateNamedCollectionRows(db);
            })
            .immediate(),
        ).toThrow();
        expect(validationReached).toBe(true);
        expect(db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all()).toEqual(sources);
        expect(db.prepare("SELECT * FROM named_collections ORDER BY id").all()).toEqual(metadata);
        expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epoch);
      }
    } finally {
      db.close();
    }
  });

  it("backfills each source, preserving a manual primary and long legacy namespace", () => {
    const db = fixture("manual");
    try {
      const before = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
      const epoch = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get() as number;
      const report = db
        .transaction(() => {
          installNamedCollectionSchema(db);
          return backfillNamedCollectionIdentities(db, timestamp);
        })
        .immediate();
      expect(report.mainSourceInserted).toBe(false);
      expect(report.expectedEpochAdvance).toBe("2");
      expect(db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all()).toEqual(before);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epoch + 2);
      expect(listNamedCollectionIdentities(db)).toHaveLength(2);
      const main = report.identities.find((row) => row.sourceNamespace === "primary-collection")!;
      expect(main.displayName).toBe("Main collection");
      expect(
        db.prepare("SELECT source_kind FROM collection_sources WHERE namespace=?").pluck().get(main.sourceNamespace),
      ).toBe("manual");
      validateNamedCollectionRows(db);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("adds only an empty main source when absent and rolls back DDL/backfill together", () => {
    const db = fixture();
    try {
      const beforeSources = db.prepare("SELECT * FROM collection_sources").all();
      const beforeEpoch = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get();
      expect(() =>
        db
          .transaction(() => {
            installNamedCollectionSchema(db);
            backfillNamedCollectionIdentities(db, timestamp);
            throw new Error("injected after backfill");
          })
          .immediate(),
      ).toThrow("injected after backfill");
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='named_collections'").get()).toBeUndefined();
      expect(db.prepare("SELECT * FROM collection_sources").all()).toEqual(beforeSources);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(beforeEpoch);
      const report = db
        .transaction(() => {
          installNamedCollectionSchema(db);
          return backfillNamedCollectionIdentities(db, timestamp);
        })
        .immediate();
      expect(report.mainSourceInserted).toBe(true);
      expect(report.expectedEpochAdvance).toBe("3");
      expect(
        db.prepare("SELECT source_kind FROM collection_sources WHERE namespace='primary-collection'").pluck().get(),
      ).toBe("import");
    } finally {
      db.close();
    }
  });

  it("blocks identity remapping, name collisions and metadata writes while gated", () => {
    const db = fixture("import");
    try {
      db.transaction(() => {
        installNamedCollectionSchema(db);
        backfillNamedCollectionIdentities(db, timestamp);
      }).immediate();
      const main = listNamedCollectionIdentities(db).find((row) => row.sourceNamespace === "primary-collection")!;
      for (const [column, replacement] of [
        ["id", randomUUID()],
        ["source_namespace", "m".repeat(200)],
        ["created_at", "2026-10-11T12:00:00.000Z"],
      ]) {
        expect(() =>
          db
            .transaction(() =>
              db.prepare(`UPDATE named_collections SET ${column}=? WHERE id=?`).run(replacement, main.id),
            )
            .immediate(),
        ).toThrow("immutable");
      }
      const sourcesBefore = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
      expect(() =>
        db
          .transaction(() =>
            createNamedImportedCollection(db, {
              id: randomUUID(),
              sourceNamespace: `collection-${randomUUID()}`,
              displayName: "main collection",
              nameKey: canonicalNamedCollectionNameKey("main collection"),
              createdAt: timestamp,
              updatedAt: timestamp,
            }),
          )
          .immediate(),
      ).toThrow();
      expect(db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all()).toEqual(sourcesBefore);
      db.prepare("UPDATE catalog_reference_control SET gate_state='blocked' WHERE id=1").run();
      expect(() =>
        db
          .transaction(() =>
            db
              .prepare("UPDATE named_collections SET display_name='Renamed',name_key='renamed' WHERE id=?")
              .run(main.id),
          )
          .immediate(),
      ).toThrow("gated");
      expect(getNamedCollectionIdentity(db, main.id)?.displayName).toBe("Main collection");
    } finally {
      db.close();
    }
  });
});

describe("named collection rename", () => {
  function seeded() {
    const db = fixture("import");
    db.transaction(() => {
      installNamedCollectionSchema(db);
      backfillNamedCollectionIdentities(db, timestamp);
    }).immediate();
    return db;
  }
  function identityNamed(db: Database.Database, displayName: string) {
    const found = listNamedCollectionIdentities(db).find((row) => row.displayName === displayName);
    expect(found).toBeDefined();
    return found!;
  }
  const renamedAt = "2026-10-11T00:00:00.000Z";

  it("normalizes the new label, updates only metadata and advances the revision epoch", () => {
    const db = seeded();
    try {
      const original = identityNamed(db, "Main collection");
      const sourcesBefore = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
      const epochBefore = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get() as number;
      const report = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: original.id,
            displayName: "  Cafe\u0301 Cube  ",
            expectedDisplayName: "Main collection",
            updatedAt: renamedAt,
          }),
        )
        .immediate();
      expect(report).toEqual({
        state: "renamed",
        id: original.id,
        displayName: "Caf\u00e9 Cube",
        previousDisplayName: "Main collection",
        accentColor: null,
        coverImage: null,
      });
      const after = getNamedCollectionIdentity(db, original.id)!;
      expect(after.displayName).toBe("Caf\u00e9 Cube");
      expect(after.nameKey).toBe(canonicalNamedCollectionNameKey("Caf\u00e9 Cube"));
      expect(after.id).toBe(original.id);
      expect(after.sourceNamespace).toBe(original.sourceNamespace);
      expect(after.createdAt).toBe(original.createdAt);
      expect(after.updatedAt).toBe(renamedAt);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epochBefore + 1);
      expect(db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all()).toEqual(sourcesBefore);
      validateNamedCollectionRows(db);
    } finally {
      db.close();
    }
  });

  it("treats the same normalized label as a no-op without touching rows or the epoch", () => {
    const db = seeded();
    try {
      const original = identityNamed(db, "Main collection");
      const before = db.prepare("SELECT * FROM named_collections ORDER BY id").all();
      const epochBefore = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get();
      const report = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: original.id,
            displayName: "  Main collection  ",
            expectedDisplayName: "Main collection",
            updatedAt: renamedAt,
          }),
        )
        .immediate();
      expect(report).toEqual({
        state: "no-op",
        id: original.id,
        displayName: "Main collection",
        previousDisplayName: "Main collection",
        accentColor: null,
        coverImage: null,
      });
      expect(db.prepare("SELECT * FROM named_collections ORDER BY id").all()).toEqual(before);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epochBefore);
    } finally {
      db.close();
    }
  });

  it("preserves requested casing and refuses an outdated case-sensitive label", () => {
    const db = seeded();
    try {
      const original = identityNamed(db, "Main collection");
      const rename = (displayName: string, expectedDisplayName: string) =>
        db
          .transaction(() =>
            renameNamedCollectionIdentity(db, {
              id: original.id,
              displayName,
              expectedDisplayName,
              updatedAt: renamedAt,
            }),
          )
          .immediate();
      expect(rename("MAIN collection", "Main collection")).toMatchObject({
        state: "renamed",
        displayName: "MAIN collection",
      });
      expect(rename("Another label", "Main collection")).toEqual({ state: "stale-name", id: original.id });
      expect(identityNamed(db, "MAIN collection")).toMatchObject({
        id: original.id,
        sourceNamespace: original.sourceNamespace,
      });
    } finally {
      db.close();
    }
  });

  it("refuses unknown, stale and colliding targets without writing", () => {
    const db = seeded();
    try {
      const main = identityNamed(db, "Main collection");
      const manual = identityNamed(db, "Manual collection 1");
      const before = db.prepare("SELECT * FROM named_collections ORDER BY id").all();
      const epochBefore = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get();
      const unknown = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: randomUUID(),
            displayName: "Whatever",
            expectedDisplayName: "Whatever",
            updatedAt: timestamp,
          }),
        )
        .immediate();
      expect(unknown).toEqual({ state: "not-found" });
      const stale = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: main.id,
            displayName: "Next",
            expectedDisplayName: "Not the current label",
            updatedAt: timestamp,
          }),
        )
        .immediate();
      expect(stale).toEqual({ state: "stale-name", id: main.id });
      const colliding = db
        .transaction(() =>
          renameNamedCollectionIdentity(db, {
            id: main.id,
            displayName: manual.displayName,
            expectedDisplayName: main.displayName,
            updatedAt: timestamp,
          }),
        )
        .immediate();
      expect(colliding).toEqual({ state: "name-collision", id: main.id });
      expect(db.prepare("SELECT * FROM named_collections ORDER BY id").all()).toEqual(before);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epochBefore);
    } finally {
      db.close();
    }
  });

  it("rejects blank, control-bearing, over-long and non-timestamp rename inputs", () => {
    const db = seeded();
    try {
      const main = identityNamed(db, "Main collection");
      for (const displayName of ["", "   ", "\u0000", "Ada\u0007Lovelace", "a".repeat(101)]) {
        expect(() =>
          db
            .transaction(() =>
              renameNamedCollectionIdentity(db, {
                id: main.id,
                displayName,
                expectedDisplayName: main.displayName,
                updatedAt: timestamp,
              }),
            )
            .immediate(),
        ).toThrow();
      }
      expect(() =>
        db
          .transaction(() =>
            renameNamedCollectionIdentity(db, {
              id: main.id,
              displayName: "Valid label",
              expectedDisplayName: main.displayName,
              updatedAt: "not-a-timestamp",
            }),
          )
          .immediate(),
      ).toThrow();
      expect(getNamedCollectionIdentity(db, main.id)!.displayName).toBe("Main collection");
    } finally {
      db.close();
    }
  });

  it("rolls back a rename when a later statement in the guarded transaction fails", () => {
    const db = seeded();
    try {
      const main = identityNamed(db, "Main collection");
      const epochBefore = db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get();
      expect(() =>
        db
          .transaction(() => {
            const outcome = renameNamedCollectionIdentity(db, {
              id: main.id,
              displayName: "Rolled Back",
              expectedDisplayName: main.displayName,
              updatedAt: timestamp,
            });
            expect(outcome.state).toBe("renamed");
            throw new Error("injected after rename");
          })
          .immediate(),
      ).toThrow("injected after rename");
      expect(getNamedCollectionIdentity(db, main.id)).toEqual(main);
      expect(db.prepare("SELECT reference_epoch FROM catalog_reference_control").pluck().get()).toBe(epochBefore);
    } finally {
      db.close();
    }
  });

  it("blocks rename while the catalog writer gate is not healthy", () => {
    const db = seeded();
    try {
      const main = identityNamed(db, "Main collection");
      db.prepare("UPDATE catalog_reference_control SET gate_state='blocked' WHERE id=1").run();
      expect(() =>
        db
          .transaction(() =>
            renameNamedCollectionIdentity(db, {
              id: main.id,
              displayName: "Gated",
              expectedDisplayName: main.displayName,
              updatedAt: timestamp,
            }),
          )
          .immediate(),
      ).toThrow("gated");
      expect(getNamedCollectionIdentity(db, main.id)!.displayName).toBe("Main collection");
    } finally {
      db.close();
    }
  });

  it("requires the guarded caller transaction", () => {
    const db = seeded();
    try {
      const main = identityNamed(db, "Main collection");
      expect(() =>
        renameNamedCollectionIdentity(db, {
          id: main.id,
          displayName: "No transaction",
          expectedDisplayName: main.displayName,
          updatedAt: timestamp,
        }),
      ).toThrow(/guarded caller transaction/u);
    } finally {
      db.close();
    }
  });
});
