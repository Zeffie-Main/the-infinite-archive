import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { assertDatabaseIntegrity } from "./backup.js";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import {
  catalogSchemaSha256,
  hasCommanderProfileActivationStorage,
  installCommanderProfileActivationStorage,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
  type CatalogReferenceControlIdentity,
} from "./catalog-reference-control.js";

/** Add the journal on a separately restored, verified destination copy. */
export function upgradeCommanderProfileActivationSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: { signal?: AbortSignal; fault?: (point: "after-profile-activation-ddl") => void } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Profile activation upgrade requires an owned writable copy");
  assert(!hasCommanderProfileActivationStorage(db), "Profile activation already installed");
  validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db));
  const before = readProductionActivationSnapshot(db);
  assert.equal(before.head.state, "healthy", "Profile activation upgrade requires a healthy composition");
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  const preservedRows = tables.map((name) => catalogTableDigest(db, name));
  const preservedSequencesSha256 = catalogSequencesSha256(db);
  const expected = new Database(":memory:");
  let schemaSha256: string;
  try {
    for (const type of ["table", "index", "trigger"])
      for (const sql of db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
        )
        .pluck()
        .all(type) as string[])
        expected.exec(sql);
    assert.equal(
      catalogSchemaSha256(expected),
      previous.schemaSha256,
      "Upgrade source DDL cannot be reproduced exactly",
    );
    installCommanderProfileActivationStorage(expected);
    schemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  options.signal?.throwIfAborted();
  withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    installCommanderProfileActivationStorage(db);
    options.fault?.("after-profile-activation-ddl");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), schemaSha256, "Unexpected profile activation upgrade DDL");
    assertDatabaseIntegrity(db);
    for (const row of preservedRows)
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Profile activation upgrade changed ${row.table}`);
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Profile activation upgrade changed sequences");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Profile activation upgrade changed controls");
  });
  const controls = { ...previous, schemaSha256 };
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return { controls, preservedRows, preservedSequencesSha256, snapshot: before };
}
