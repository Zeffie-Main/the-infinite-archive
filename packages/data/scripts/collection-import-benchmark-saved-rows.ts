// IA-796: an applied import writes a successor snapshot that carries every
// earlier lot in the binder, so the saved-row check must read only the batch
// that this apply just wrote. `collection_snapshots.import_batch_id` names it.
import assert from "node:assert/strict";
import type Database from "better-sqlite3";

export interface SavedImportRow {
  raw_values_json: string;
  quantity: number;
  printing_id: string;
  finish: string;
  language: string;
  import_row_ordinal: number;
}

export interface ParsedImportRow {
  raw: unknown;
  value?: { quantity: number } | null;
}

export interface SavedImportPrinting {
  printing_id: string;
  language: string;
}

export function selectSavedImportRows(user: Database.Database, snapshotId: string): SavedImportRow[] {
  return user
    .prepare(`SELECT row.raw_values_json,lot.quantity,lot.printing_id,lot.finish,lot.language,lot.import_row_ordinal
      FROM collection_snapshot_lots member JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
      JOIN import_rows row ON row.batch_id=lot.import_batch_id AND row.row_ordinal=lot.import_row_ordinal
      WHERE member.snapshot_id=? AND lot.import_batch_id=(SELECT import_batch_id FROM collection_snapshots WHERE id=?)
      ORDER BY lot.import_row_ordinal`)
    .all(snapshotId, snapshotId) as SavedImportRow[];
}

export function assertSavedImportRows(
  saved: SavedImportRow[],
  parsed: { rows: ParsedImportRow[] },
  imported: SavedImportPrinting[],
  expectedRows: number,
  expectedQuantity: number,
): void {
  assert.equal(saved.length, expectedRows, "Saved import must contain every reviewed row");
  assert.equal(
    saved.reduce((total, row) => total + row.quantity, 0),
    expectedQuantity,
    "Saved import must contain every reviewed copy",
  );
  saved.forEach((row, index) => {
    assert.deepEqual(JSON.parse(row.raw_values_json), parsed.rows[index]!.raw);
    assert.equal(row.import_row_ordinal, index + 1);
    assert.equal(row.printing_id, imported[index % imported.length]!.printing_id);
    assert.equal(row.finish, "nonfoil");
    assert.equal(row.language, imported[index % imported.length]!.language);
    assert.equal(row.quantity, parsed.rows[index]!.value!.quantity);
  });
}
