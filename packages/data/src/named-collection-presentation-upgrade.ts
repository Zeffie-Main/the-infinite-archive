import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  catalogSchemaSha256,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
  type CatalogReferenceControlIdentity,
} from "./catalog-reference-control.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import {
  hasBinderPresentationFacet,
  installBinderPresentationSchema,
  validateBinderPresentationRows,
} from "./named-collection-schema.js";

/**
 * Called only on a separately copied/reconciled restore destination, never the
 * selected store. The new binder accent/cover table starts empty: browser-local
 * values are carried over by the web app after this store is selected, so the
 * upgrade never invents a presentation or rewrites an existing binder row.
 */
export function upgradeBinderPresentationSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-binder-presentation-ddl") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Binder presentation upgrade requires an owned writable copy");
  assert(!hasBinderPresentationFacet(db), "Binder presentation is already installed");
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
    "Binder presentation upgrade requires a healthy composition and writer gate",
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
    expected.transaction(() => installBinderPresentationSchema(expected)).immediate();
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    installBinderPresentationSchema(db);
    options.fault?.("after-binder-presentation-ddl");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected binder presentation upgrade DDL");
    validateBinderPresentationRows(db);
    assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    for (const row of preservedRows)
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Binder presentation upgrade changed ${row.table}`);
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Binder presentation upgrade changed sequences");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Binder presentation upgrade changed controls");
  });
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return {
    controls,
    preservedRows,
    preservedSequencesSha256,
    previousSnapshot: before,
    snapshot: readProductionActivationSnapshot(db),
  };
}
