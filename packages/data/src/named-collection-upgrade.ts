import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { z } from "zod";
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
  backfillNamedCollectionIdentities,
  installNamedCollectionSchema,
  validateNamedCollectionRows,
} from "./named-collection-schema.js";

export interface NamedCollectionsUpgradeOptions {
  migratedAt?: string;
  signal?: AbortSignal;
  fault?: (point: "after-named-collections-ddl" | "after-named-collections-backfill") => void;
}
function existingRows(db: Database.Database) {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[]
  ).map(({ name }) => catalogTableDigest(db, name));
}

/** Caller must supply only an owned copied/reconciled destination; this is not a live upgrader. */
export function upgradeNamedCollectionsSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: NamedCollectionsUpgradeOptions = {},
) {
  assert(!db.inTransaction && !db.readonly, "Named collection upgrade requires an owned writable copy");
  validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db));
  assert(
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collections'").get(),
    "Named collections already installed",
  );
  const before = readProductionActivationSnapshot(db);
  assert.equal(before.head.state, "healthy", "Named collection upgrade requires healthy composition");
  assert.equal(before.reference.gateState, "healthy", "Named collection upgrade requires healthy writer gate");
  const migratedAt = z.iso.datetime({ offset: true }).parse(options.migratedAt ?? new Date().toISOString());
  const preservedRows = existingRows(db),
    preservedSequencesSha256 = catalogSequencesSha256(db);
  const oldSources = db.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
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
    expected.transaction(() => installNamedCollectionSchema(expected)).immediate();
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  const backfill = withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    installNamedCollectionSchema(db);
    options.fault?.("after-named-collections-ddl");
    options.signal?.throwIfAborted();
    const result = backfillNamedCollectionIdentities(db, migratedAt);
    options.fault?.("after-named-collections-backfill");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected named collection upgrade DDL");
    validateNamedCollectionRows(db);
    assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    for (const row of preservedRows) {
      if (
        row.table === "catalog_reference_control" ||
        (row.table === "collection_sources" && result.mainSourceInserted)
      )
        continue;
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Upgrade changed ${row.table}`);
    }
    const afterSources = db
      .prepare("SELECT * FROM collection_sources WHERE namespace!='primary-collection' ORDER BY namespace")
      .all();
    if (result.mainSourceInserted) {
      assert.deepEqual(afterSources, oldSources, "Upgrade changed existing source rows");
      assert.deepEqual(
        db.prepare("SELECT * FROM collection_sources WHERE namespace='primary-collection'").get(),
        {
          namespace: "primary-collection",
          source_kind: "import",
          created_at: migratedAt,
          updated_at: migratedAt,
        },
        "Upgrade inserted unexpected main source",
      );
      assert.equal(
        db.prepare("SELECT 1 FROM collection_source_heads WHERE source_namespace='primary-collection'").get(),
        undefined,
      );
    }
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Upgrade changed sequences");
    const after = readProductionActivationSnapshot(db);
    assert.deepEqual(after.head, before.head, "Upgrade changed catalog activation head");
    assert.deepEqual(
      after.reference,
      {
        ...before.reference,
        referenceEpoch: String(BigInt(before.reference.referenceEpoch) + BigInt(result.expectedEpochAdvance)),
      },
      "Upgrade changed reference/gate state beyond accounted metadata writes",
    );
    return result;
  });
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  return {
    controls,
    preservedRows,
    preservedSequencesSha256,
    backfill,
    previousSnapshot: before,
    snapshot: readProductionActivationSnapshot(db),
  };
}
