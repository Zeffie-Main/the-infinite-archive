import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import { catalogSchemaSha256, validateCatalogReferenceControl } from "./catalog-reference-control.js";
import { upgradeInventoryLotFlagsSchema, upgradeInventoryLotProxySchema } from "./inventory-lot-proxy-upgrade.js";
import { createWishlistFixture, wishlistFixtureIds } from "./wishlist-fixture.js";

function previousStore(onTestFinished: (cleanup: () => void) => void) {
  const { db, previous } = createWishlistFixture();
  onTestFinished(() => db.close());
  db.exec(`
    DROP TABLE inventory_lots;
    DROP TABLE import_rows;
    DROP TABLE collection_snapshot_lots;
    CREATE TABLE import_rows (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, row_ordinal INTEGER NOT NULL,
      raw_cells_json TEXT NOT NULL, UNIQUE(batch_id, row_ordinal)
    );
    CREATE TABLE inventory_lots (
      id TEXT PRIMARY KEY NOT NULL, printing_id TEXT NOT NULL, finish TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0), import_batch_id TEXT NOT NULL, import_row_ordinal INTEGER NOT NULL,
      FOREIGN KEY(printing_id, finish) REFERENCES catalog_finish_identities(printing_id, finish),
      FOREIGN KEY(import_batch_id, import_row_ordinal) REFERENCES import_rows(batch_id, row_ordinal)
    );
    CREATE INDEX inventory_lots_printing_idx ON inventory_lots(printing_id);
    CREATE TABLE collection_snapshot_lots (
      snapshot_id TEXT NOT NULL REFERENCES collection_snapshots(id),
      inventory_lot_id TEXT NOT NULL REFERENCES inventory_lots(id),
      PRIMARY KEY(snapshot_id, inventory_lot_id)
    ) WITHOUT ROWID;
    CREATE TRIGGER import_rows_no_delete BEFORE DELETE ON import_rows
    BEGIN SELECT RAISE(ABORT, 'immutable import provenance'); END;

    INSERT INTO import_rows(batch_id, row_ordinal, raw_cells_json) VALUES
      ('batch', 1, '{"Proxy":"true"}'), ('batch', 2, '{"Proxy":"false"}');
    INSERT INTO collection_sources VALUES ('binder', 'import', 't0', 't1');
    INSERT INTO collection_snapshots VALUES
      ('first', 'binder', NULL, 'batch', 'import', 't0'),
      ('latest', 'binder', 'first', NULL, 'edit', 't1');
    INSERT INTO collection_source_heads VALUES ('binder', 'latest');
  `);
  const insertLot = db.prepare("INSERT INTO inventory_lots VALUES (?, ?, ?, ?, 'batch', ?)");
  insertLot.run("lot-b", wishlistFixtureIds.printingA, "foil", 1, 1);
  insertLot.run("lot-a", wishlistFixtureIds.printingA, "nonfoil", 2, 2);
  db.exec("INSERT INTO collection_snapshot_lots VALUES ('first','lot-a'), ('first','lot-b'), ('latest','lot-a')");
  return { db, previous: { ...previous, schemaSha256: catalogSchemaSha256(db) } };
}

function history(db: Database.Database) {
  return {
    rows: [
      "import_rows",
      "collection_snapshots",
      "collection_snapshot_lots",
      "collection_source_heads",
      "catalog_store_metadata",
      "catalog_set_compositions",
    ].map((table) => catalogTableDigest(db, table)),
    sequence: catalogSequencesSha256(db),
    snapshot: readProductionActivationSnapshot(db),
  };
}

describe("inventory lot proxy copy-only upgrade", () => {
  it("adds nullable TEXT and keeps exact lots, provenance, history, controls and enforcement", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    const before = history(db);
    const lots = db.prepare("SELECT * FROM inventory_lots ORDER BY rowid").all() as Record<string, unknown>[];
    const lotDigest = catalogTableDigest(db, "inventory_lots");
    const result = upgradeInventoryLotProxySchema(db, previous);
    validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
    expect(result.controls).toEqual({ ...previous, schemaSha256: catalogSchemaSha256(db) });
    expect(result.controls.schemaSha256).not.toBe(previous.schemaSha256);
    expect(result.preservedRows).toContainEqual(lotDigest);
    expect(result.preservedSequencesSha256).toBe(before.sequence);
    expect(result.previousSnapshot).toEqual(before.snapshot);
    expect(result.snapshot).toEqual(before.snapshot);
    expect(history(db)).toEqual(before);
    expect(db.pragma("table_info(inventory_lots)")).toContainEqual(
      expect.objectContaining({ name: "merged_proxy_state", type: "TEXT", notnull: 0, dflt_value: null }),
    );
    expect(db.prepare("SELECT * FROM inventory_lots ORDER BY rowid").all()).toEqual(
      lots.map((lot) => ({ ...lot, merged_proxy_state: null })),
    );
    expect(() => db.exec("UPDATE inventory_lots SET import_row_ordinal=99")).toThrow(/FOREIGN KEY constraint failed/u);
    expect(() => db.exec("INSERT OR REPLACE INTO import_rows VALUES (1, 'batch', 1, '{}')")).toThrow(
      /immutable import provenance/u,
    );
    expect(() => upgradeInventoryLotProxySchema(db, result.controls)).toThrow(/already installed/u);
    const pageBytes =
      Number(db.pragma("page_size", { simple: true })) * Number(db.pragma("page_count", { simple: true }));
    expect(pageBytes).toBeLessThanOrEqual(1024 * 1024);
  });

  it("adds the Signed, Altered and Misprint columns as unknown and keeps every lot", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    const before = history(db);
    const lots = db.prepare("SELECT * FROM inventory_lots ORDER BY rowid").all() as Record<string, unknown>[];
    expect(() => upgradeInventoryLotFlagsSchema(db, { ...previous, schemaSha256: "f".repeat(64) })).toThrow(
      /schema changed/u,
    );
    const { controls } = upgradeInventoryLotFlagsSchema(db, previous);
    validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
    expect(history(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM inventory_lots ORDER BY rowid").all()).toEqual(
      lots.map((lot) => ({ ...lot, signed: null, altered: null, misprint: null })),
    );
    expect(() => upgradeInventoryLotFlagsSchema(db, controls)).toThrow(/marks column already installed/u);
  });

  it("rolls back the column and history when work fails after ALTER", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    const before = history(db);
    const lots = catalogTableDigest(db, "inventory_lots");
    expect(() =>
      upgradeInventoryLotProxySchema(db, previous, {
        fault: (point) => {
          expect(point).toBe("after-inventory-lot-proxy-ddl");
          expect(db.inTransaction).toBe(true);
          db.exec(`
          UPDATE inventory_lots SET merged_proxy_state='true';
          INSERT INTO import_rows(batch_id, row_ordinal, raw_cells_json) VALUES ('batch', 3, '{}');
          UPDATE collection_source_heads SET active_snapshot_id='first';
        `);
          throw new Error("injected after-ALTER failure");
        },
      }),
    ).toThrow(/injected after-ALTER failure/u);
    expect(catalogSchemaSha256(db)).toBe(previous.schemaSha256);
    expect(history(db)).toEqual(before);
    expect(catalogTableDigest(db, "inventory_lots")).toEqual(lots);
    expect(upgradeInventoryLotProxySchema(db, previous).snapshot).toEqual(before.snapshot);
  });

  it("refuses a stale schema pin, disabled safeguards or a blocked writer gate", ({ onTestFinished }) => {
    const { db, previous } = previousStore(onTestFinished);
    expect(() => upgradeInventoryLotProxySchema(db, { ...previous, schemaSha256: "f".repeat(64) })).toThrow(
      /schema changed/u,
    );
    for (const pragma of ["foreign_keys", "recursive_triggers"]) {
      db.pragma(`${pragma}=OFF`);
      expect(() => upgradeInventoryLotProxySchema(db, previous)).toThrow(`${pragma}=ON`);
      db.pragma(`${pragma}=ON`);
    }
    db.exec(`
      UPDATE catalog_reference_control SET gate_state='blocked';
      UPDATE catalog_activation_control SET state='blocked';
      UPDATE catalog_activation_jobs SET state='blocked';
    `);
    expect(() => upgradeInventoryLotProxySchema(db, previous)).toThrow(/healthy composition and writer gate/u);
    expect(catalogSchemaSha256(db)).toBe(previous.schemaSha256);
  });
});
