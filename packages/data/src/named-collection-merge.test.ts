import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareNamedCollectionMergeUserWrite } from "./catalog-user-writes.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { reviewNamedCollectionMerge } from "./named-collection-merge-store.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const createdAt = "2026-11-29T05:00:00.000Z";
const timestamp = "2026-11-29T06:00:00.000Z";
const makeBinder = (displayName: string) => ({
  displayName,
  collectionId: randomUUID(),
  sourceNamespace: `collection-${randomUUID()}`,
  snapshotId: randomUUID(),
  createdAt,
});

async function fixture(sourceLotCount = 2) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-merge-"));
  const path = join(directory, "store.sqlite");
  const user = openDatabase(path);
  const db = user.sqlite;
  const source = makeBinder("Source");
  const destination = makeBinder("Destination");
  try {
    migrateDatabase(user);
    db.pragma("recursive_triggers=ON");
    db.transaction(() => {
      db.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(db);
      installRegisteredDeckSchema(db);
      createEmptyNamedCollection(db, { ...source, accentColor: "#F44336" });
      createEmptyNamedCollection(db, { ...destination, accentColor: "#03A9F4" });
      db.exec(`
        INSERT INTO source_snapshots (
          id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status
        ) VALUES ('catalog', 'fixture', 'all-cards', '${createdAt}', 'known',
          '${createdAt}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('oracle', 'Fixture Card', 'normal', '[]', 1, 'catalog');
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id
        ) VALUES ('printing', 'oracle', 'known', 'Fixture Card', 'tst', 'Test Set', '1',
          'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES ('printing', 'foil'), ('printing', 'nonfoil');
      `);
      db.prepare(`
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
        VALUES ('batch', ?, ?, 'fixture', 'applied', ?)
      `).run(source.sourceNamespace, "b".repeat(64), createdAt);
      db.exec(`
        INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
        VALUES ('batch', 1, '{"proxy":"true","source":"authored"}', 'matched', '{}');
      `);
      const insertLot = db.prepare(`
        INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
          purchase_price_currency, acquired_at, created_at)
        VALUES (?, 'oracle', 'printing', ?, 'near_mint', 'en', ?, 'import', ?, 'batch', 1, '1.25', 'USD', ?, ?)
      `);
      const insertMember = db.prepare("INSERT INTO collection_snapshot_lots VALUES (?, ?)");
      for (let index = 0; index < sourceLotCount; index += 1) {
        const id = randomUUID();
        insertLot.run(
          id,
          index === 0 ? "foil" : "nonfoil",
          index === 0 ? 2 : 1,
          source.sourceNamespace,
          createdAt,
          createdAt,
        );
        insertMember.run(source.snapshotId, id);
      }
      const id = randomUUID();
      insertLot.run(id, "nonfoil", 1, destination.sourceNamespace, createdAt, createdAt);
      insertMember.run(destination.snapshotId, id);
    })();
    const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    return {
      db,
      catalog,
      source,
      destination,
      review: () => reviewNamedCollectionMerge(catalog, source.collectionId, destination.collectionId),
      apply: (plan: ReturnType<typeof prepareNamedCollectionMergeUserWrite>) =>
        db.transaction(() => plan.apply(user)).immediate(),
      async close() {
        catalog.close();
        user.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    user.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const tables = [
  "collection_source_heads",
  "collection_sources",
  "named_collections",
  "collection_snapshots",
  "collection_snapshot_lots",
  "inventory_lots",
  "named_collection_presentations",
  "registered_decks",
  "import_batches",
  "import_rows",
  "catalog_reference_control",
] as const;

function rows(db: Awaited<ReturnType<typeof fixture>>["db"]) {
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

describe("guarded named collection merge", () => {
  it("rolls back every table when deletion fails after the lots move", async () => {
    const f = await fixture();
    try {
      const registered = makeBinder("Registered deck");
      f.db.transaction(() => {
        createEmptyNamedCollection(f.db, registered);
        f.db.exec(`
          INSERT INTO decks (id, created_at) VALUES ('deck', '${createdAt}');
          INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
          VALUES ('version', 'deck', 1, '${createdAt}', 'Registered deck', 'no-format', '', '{}');
        `);
        f.db
          .prepare(`
          INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
          VALUES ('deck', ?, ?, 'version')
        `)
          .run(registered.collectionId, createdAt);
      })();
      expect(() => reviewNamedCollectionMerge(f.catalog, f.source.collectionId, registered.collectionId)).toThrow(
        expect.objectContaining({ code: "named-collection-registered-deck" }),
      );
      expect(() => reviewNamedCollectionMerge(f.catalog, registered.collectionId, f.destination.collectionId)).toThrow(
        expect.objectContaining({ code: "named-collection-registered-deck" }),
      );
      const review = f.review();
      const plan = prepareNamedCollectionMergeUserWrite(f.catalog, { ...review, timestamp });
      const before = rows(f.db);
      f.db.exec(`
        CREATE TEMP TRIGGER fail_merge BEFORE DELETE ON named_collections
        WHEN OLD.id = '${f.source.collectionId}'
        BEGIN
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM collection_source_heads WHERE source_namespace = '${f.source.sourceNamespace}'
          ) OR 3 <> (
            SELECT count(*) FROM collection_snapshot_lots AS member
            JOIN collection_source_heads AS head ON head.active_snapshot_id = member.snapshot_id
            WHERE head.source_namespace = '${f.destination.sourceNamespace}'
          ) THEN RAISE(ABORT, 'merge did not reach the deletion boundary')
          ELSE RAISE(ABORT, 'authored deletion failure') END;
        END;
      `);
      expect(() => f.apply(plan)).toThrow("authored deletion failure");
      expect(rows(f.db)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("preserves exact facts, history and destination presentation and refuses replay", async () => {
    const f = await fixture();
    try {
      const before = rows(f.db);
      const review = f.review();
      expect(review).toMatchObject({ sourceLotCount: 2, sourceCopyCount: 3, destinationCopyCount: 1 });
      const plan = prepareNamedCollectionMergeUserWrite(f.catalog, { ...review, timestamp });
      const report = f.apply(plan);
      expect(report).toEqual({
        sourceId: f.source.collectionId,
        destinationId: f.destination.collectionId,
        destinationSnapshotId: expect.any(String),
        movedLots: 2,
        movedCopies: 3,
        timestamp,
      });
      const destHead = f.db
        .prepare(`
        SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?
      `)
        .pluck();
      expect(destHead.get(f.destination.sourceNamespace)).toBe(report.destinationSnapshotId);
      expect(destHead.get(f.source.sourceNamespace)).toBeUndefined();
      const facts = f.db.prepare(`
        SELECT oracle_id, printing_id, finish, condition, language, quantity, source_kind, import_batch_id,
          import_row_ordinal, raw_values_json, purchase_price_amount, purchase_price_currency, acquired_at, created_at
        FROM collection_snapshot_lots
        JOIN inventory_lots ON inventory_lots.id = inventory_lot_id
        LEFT JOIN import_rows ON batch_id = import_batch_id AND row_ordinal = import_row_ordinal
        WHERE snapshot_id = ? ORDER BY finish
      `);
      expect(facts.all(report.destinationSnapshotId)).toEqual([
        ...facts.all(f.source.snapshotId),
        ...facts.all(f.destination.snapshotId),
      ]);
      const after = rows(f.db);
      expect(after.named_collections).toEqual(before.named_collections.slice(1));
      expect(after.named_collection_presentations).toEqual(before.named_collection_presentations.slice(1));
      expect(after.collection_snapshots.slice(0, 2)).toEqual(before.collection_snapshots);
      expect(after.collection_snapshot_lots.slice(0, 3)).toEqual(before.collection_snapshot_lots);
      expect(after.inventory_lots.slice(0, 3)).toEqual(before.inventory_lots);
      expect(after.registered_decks).toEqual(before.registered_decks);
      expect(after.import_batches).toEqual(before.import_batches);
      expect(after.import_rows).toEqual(before.import_rows);
      expect(() => f.apply(plan)).toThrow(expect.objectContaining({ code: "named-collection-not-found" }));
      expect(rows(f.db)).toEqual(after);
    } finally {
      await f.close();
    }
  });

  it("refuses stale names, heads and counts without changing rows", async () => {
    const f = await fixture();
    try {
      const review = f.review();
      const before = rows(f.db);
      for (const [changes, code] of [
        [{ sourceDisplayName: "Old source" }, "named-collection-name-stale"],
        [{ destinationDisplayName: "Old destination" }, "named-collection-name-stale"],
        [{ sourceActiveSnapshotId: randomUUID() }, "named-collection-stale-head"],
        [{ destinationActiveSnapshotId: randomUUID() }, "named-collection-stale-head"],
        [{ sourceLotCount: 1 }, "named-collection-merge-counts-stale"],
        [{ sourceCopyCount: 2 }, "named-collection-merge-counts-stale"],
        [{ destinationCopyCount: 0 }, "named-collection-merge-counts-stale"],
      ] as const) {
        const plan = prepareNamedCollectionMergeUserWrite(f.catalog, { ...review, ...changes, timestamp });
        expect(() => f.apply(plan)).toThrow(expect.objectContaining({ code }));
        expect(rows(f.db)).toEqual(before);
      }
    } finally {
      await f.close();
    }
  });

  it("moves 32,765 source lots in one transaction past the SQLite parameter ceiling", async () => {
    const f = await fixture(32_765);
    try {
      const plan = prepareNamedCollectionMergeUserWrite(f.catalog, { ...f.review(), timestamp });
      const report = f.apply(plan);
      expect(report).toMatchObject({ movedLots: 32_765, movedCopies: 32_766 });
      expect(
        f.db
          .prepare(`
        SELECT count(*) AS lots, sum(quantity) AS copies
        FROM collection_snapshot_lots JOIN inventory_lots ON id = inventory_lot_id
        WHERE snapshot_id = ?
      `)
          .get(report.destinationSnapshotId),
      ).toEqual({ lots: 32_766, copies: 32_767 });
    } finally {
      await f.close();
    }
  });
});
