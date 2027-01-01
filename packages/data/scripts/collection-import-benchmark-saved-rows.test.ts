import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  assertSavedImportRows,
  selectSavedImportRows,
  type SavedImportPrinting,
} from "./collection-import-benchmark-saved-rows.js";

const imported: SavedImportPrinting[] = [{ printing_id: "printing-1", language: "en" }];
const parsed = {
  rows: [
    { raw: { quantity: "2" }, value: { quantity: 2 } },
    { raw: { quantity: "1" }, value: { quantity: 1 } },
  ],
};

function authoredStore(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE collection_snapshots(id TEXT PRIMARY KEY, import_batch_id TEXT);
    CREATE TABLE collection_snapshot_lots(snapshot_id TEXT, inventory_lot_id TEXT);
    CREATE TABLE inventory_lots(id TEXT PRIMARY KEY, quantity INTEGER, printing_id TEXT, finish TEXT, language TEXT, import_batch_id TEXT, import_row_ordinal INTEGER);
    CREATE TABLE import_rows(batch_id TEXT, row_ordinal INTEGER, raw_values_json TEXT);
    INSERT INTO collection_snapshots VALUES ('snapshot-1','old-batch'),('snapshot-2','new-batch');
    INSERT INTO import_rows VALUES ('old-batch',1,'{"quantity":"2"}'),('old-batch',2,'{"quantity":"1"}'),
      ('new-batch',1,'{"quantity":"2"}'),('new-batch',2,'{"quantity":"1"}');
    INSERT INTO inventory_lots VALUES
      ('old-lot-1',2,'printing-1','nonfoil','en','old-batch',1),
      ('old-lot-2',1,'printing-1','nonfoil','en','old-batch',2),
      ('new-lot-1',2,'printing-1','nonfoil','en','new-batch',1),
      ('new-lot-2',1,'printing-1','nonfoil','en','new-batch',2);
    INSERT INTO collection_snapshot_lots VALUES
      ('snapshot-1','old-lot-1'),('snapshot-1','old-lot-2'),
      ('snapshot-2','old-lot-1'),('snapshot-2','old-lot-2'),
      ('snapshot-2','new-lot-1'),('snapshot-2','new-lot-2');
  `);
  return db;
}

describe("import benchmark saved-row verification", () => {
  // Protects #796: a successor snapshot carries earlier binder lots, so the count must be the applied batch only.
  it("counts only the rows the applied import wrote and still refuses a short save", () => {
    const db = authoredStore();
    try {
      const saved = selectSavedImportRows(db, "snapshot-2");
      expect(saved.map((row) => row.quantity)).toEqual([2, 1]);
      expect(saved.map((row) => row.import_row_ordinal)).toEqual([1, 2]);
      expect(() => assertSavedImportRows(saved, parsed, imported, 2, 3)).not.toThrow();
      expect(() => assertSavedImportRows(saved.slice(0, 1), parsed, imported, 2, 3)).toThrow(
        /every reviewed row/u,
      );
      expect(() => assertSavedImportRows(saved, parsed, imported, 2, 4)).toThrow(/every reviewed copy/u);
    } finally {
      db.close();
    }
  });
});
