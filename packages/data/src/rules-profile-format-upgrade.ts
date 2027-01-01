import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import {
  type CatalogReferenceControlIdentity,
  catalogSchemaSha256,
  enableRulesProfileFormats,
  hasRulesProfileFormats,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "./catalog-reference-control.js";

/**
 * Called only on a separately copied/reconciled destination, never the selected store. Lets the two rules-profile
 * tables hold a profile and a head per format. The rebuild keeps every row, rowid, index and trigger, and the next
 * schema hash is derived from the exact source DDL.
 */
export function upgradeRulesProfileFormatSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-rules-profile-format-ddl") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Rules-profile format upgrade requires an owned writable copy");
  assert(!hasRulesProfileFormats(db), "Rules-profile formats already upgraded");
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
    "Rules-profile format upgrade requires a healthy composition and writer gate",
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
    expected.transaction(() => enableRulesProfileFormats(expected)).immediate();
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  // Heads are dropped before the profiles they reference, so foreign keys stay enforced throughout.
  withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    // Also runs SQLite's integrity and foreign key checks.
    enableRulesProfileFormats(db);
    options.fault?.("after-rules-profile-format-ddl");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected rules-profile format upgrade DDL");
    for (const row of preservedRows)
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Rules-profile format upgrade changed ${row.table}`);
    assert.equal(
      catalogSequencesSha256(db),
      preservedSequencesSha256,
      "Rules-profile format upgrade changed sequences",
    );
    assert.deepEqual(
      readProductionActivationSnapshot(db),
      before,
      "Rules-profile format upgrade changed reference/activation control",
    );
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
