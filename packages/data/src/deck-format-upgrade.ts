import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  catalogSchemaSha256,
  enableCurrentDeckFormat,
  hasOpenDeckFormats,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
  type CatalogReferenceControlIdentity,
} from "./catalog-reference-control.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";

/**
 * Called only on a separately copied/reconciled restore destination, never the selected store. The next schema
 * hash is derived from the exact source DDL plus the repository's widening, so nothing is hardcoded. The rebuild
 * keeps every deck row, rowid, index and trigger, including the gate and registered-deck foreign key.
 */
export function upgradeDeckFormatSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-deck-format-ddl") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Deck-format upgrade requires an owned writable copy");
  assert(!hasOpenDeckFormats(db), "Deck format already upgraded");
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
    "Deck-format upgrade requires a healthy composition and writer gate",
  );
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const preservedRows = tables.map(({ name }) => catalogTableDigest(db, name));
  const preservedSequencesSha256 = catalogSequencesSha256(db);
  const expected = new Database(":memory:");
  let nextSchemaSha256: string;
  try {
    for (const type of ["table", "index", "trigger"])
      for (const row of db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
        )
        .all(type) as { sql: string }[])
        expected.exec(row.sql);
    assert.equal(
      catalogSchemaSha256(expected),
      previous.schemaSha256,
      "Upgrade source DDL cannot be reproduced exactly",
    );
    expected.transaction(() => enableCurrentDeckFormat(expected)).immediate();
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  // The RESTRICT children block the parent drop, so foreign-key enforcement is
  // disabled outside the transaction (the pragma is a no-op inside one).
  db.pragma("foreign_keys=OFF");
  try {
    withCatalogReferenceToken(db, before.reference, () => {
      assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
      assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
      enableCurrentDeckFormat(db);
      options.fault?.("after-deck-format-ddl");
      options.signal?.throwIfAborted();
      assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected deck-format upgrade DDL");
      assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
      assert.deepEqual(db.pragma("foreign_key_check"), []);
      for (const row of preservedRows)
        assert.deepEqual(catalogTableDigest(db, row.table), row, `Deck-format upgrade changed ${row.table}`);
      assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Deck-format upgrade changed sequences");
      assert.deepEqual(
        readProductionActivationSnapshot(db),
        before,
        "Deck-format upgrade changed reference/activation control",
      );
    });
  } finally {
    db.pragma("foreign_keys=ON");
  }
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return {
    controls,
    preservedRows,
    preservedSequencesSha256,
    previousSnapshot: before,
    snapshot: readProductionActivationSnapshot(db),
  };
}
