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
import { addTradesSql, hasTradesTable } from "./trades-schema.js";

/** Requires a separately copied and reconciled restore destination. Existing stores start without trades. */
export function upgradeTradesSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-trades-ddl") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Trades upgrade requires an owned writable copy");
  assert(!hasTradesTable(db), "Trades table already installed");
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
    "Trades upgrade requires a healthy composition and writer gate",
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
    expected.exec(addTradesSql);
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  const snapshot = withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    db.exec(addTradesSql);
    options.fault?.("after-trades-ddl");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected trades upgrade DDL");
    assertDatabaseIntegrity(db);
    assert.equal(db.prepare("SELECT 1 FROM trades LIMIT 1").get(), undefined, "The new trades table must be empty");
    for (const row of preservedRows) {
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Trades upgrade changed ${row.table}`);
    }
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Trades upgrade changed sequences");
    const after = readProductionActivationSnapshot(db);
    assert.deepEqual(after, before, "Trades upgrade changed controls");
    return after;
  });
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return { controls, preservedRows, preservedSequencesSha256, previousSnapshot: before, snapshot };
}
