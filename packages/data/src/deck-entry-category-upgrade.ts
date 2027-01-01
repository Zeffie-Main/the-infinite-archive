import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { assertDatabaseIntegrity } from "./backup.js";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import {
  type CatalogReferenceControlIdentity,
  catalogSchemaSha256,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "./catalog-reference-control.js";
import { addDeckEntryCategorySql } from "./deck-entry-category-schema.js";

export { addDeckEntryCategorySql } from "./deck-entry-category-schema.js";

/** Requires a separately copied and reconciled restore destination. Existing entries keep a NULL category. */
export function upgradeDeckEntryCategorySchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-deck-entry-category-ddl") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Deck entry category upgrade requires an owned writable copy");
  const entryColumns = db
    .prepare("SELECT name FROM pragma_table_xinfo('deck_entries', 'main') ORDER BY cid")
    .pluck()
    .all() as string[];
  assert(entryColumns.length > 0, "Deck entry table is missing");
  assert(
    !entryColumns.some((name) => name.toLowerCase() === "category"),
    "Deck entry category column already installed",
  );
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "Upgrade requires foreign_keys=ON before review");
  assert.equal(
    db.pragma("recursive_triggers", { simple: true }),
    1,
    "Upgrade requires recursive_triggers=ON before review",
  );
  validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db));
  const before = readProductionActivationSnapshot(db);
  assert(
    before.reference.gateState === "healthy" && before.head.state === "healthy",
    "Deck entry category upgrade requires a healthy composition and writer gate",
  );
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  const preservedRows = tables.map((table) => catalogTableDigest(db, table));
  const preservedSequencesSha256 = catalogSequencesSha256(db);

  const expected = new Database(":memory:");
  let nextSchemaSha256: string;
  try {
    const ddl = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
      )
      .pluck();
    for (const type of ["table", "index", "view", "trigger"])
      for (const sql of ddl.iterate(type) as Iterable<string>) expected.exec(sql);
    assert.equal(
      catalogSchemaSha256(expected),
      previous.schemaSha256,
      "Upgrade source DDL cannot be reproduced exactly",
    );
    expected.exec(addDeckEntryCategorySql);
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  const snapshot = withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    db.exec(addDeckEntryCategorySql);
    options.fault?.("after-deck-entry-category-ddl");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected deck entry category upgrade DDL");
    assertDatabaseIntegrity(db);
    assert.equal(
      db.prepare("SELECT 1 FROM deck_entries WHERE category IS NOT NULL LIMIT 1").get(),
      undefined,
      "Existing deck entries must start with NULL category",
    );
    for (const row of preservedRows) {
      const columns = row.table === "deck_entries" ? entryColumns : undefined;
      assert.deepEqual(
        catalogTableDigest(db, row.table, columns),
        row,
        `Deck entry category upgrade changed ${row.table}`,
      );
    }
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Deck entry category upgrade changed sequences");
    const after = readProductionActivationSnapshot(db);
    assert.deepEqual(after, before, "Deck entry category upgrade changed controls");
    return after;
  });
  return { controls, preservedRows, preservedSequencesSha256, previousSnapshot: before, snapshot };
}
