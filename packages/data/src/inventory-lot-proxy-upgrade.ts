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
import { addInventoryLotFlagsSql, addMergedProxyStateSql } from "./lot-proxy-status.js";

interface AddedLotColumns {
  label: string;
  names: readonly string[];
  sql: string;
}

/** Requires a separately copied and reconciled restore destination. NULL retains legacy proxy resolution. */
export function upgradeInventoryLotProxySchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-inventory-lot-proxy-ddl") => void;
  } = {},
) {
  return addInventoryLotColumns(
    db,
    previous,
    { label: "Inventory lot proxy", names: ["merged_proxy_state"], sql: addMergedProxyStateSql },
    options.signal,
    () => options.fault?.("after-inventory-lot-proxy-ddl"),
  );
}

/** Requires a separately copied destination. NULL keeps the marks each lot's import row already carries. */
export function upgradeInventoryLotFlagsSchema(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: { signal?: AbortSignal } = {},
) {
  return addInventoryLotColumns(
    db,
    previous,
    { label: "Inventory lot marks", names: ["signed", "altered", "misprint"], sql: addInventoryLotFlagsSql },
    options.signal,
  );
}

function addInventoryLotColumns(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  added: AddedLotColumns,
  signal?: AbortSignal,
  afterDdl?: () => void,
) {
  assert(!db.inTransaction && !db.readonly, `${added.label} upgrade requires an owned writable copy`);
  const lotColumns = db
    .prepare("SELECT name FROM pragma_table_xinfo('inventory_lots', 'main') ORDER BY cid")
    .pluck()
    .all() as string[];
  assert(lotColumns.length > 0, "Inventory lot table is missing");
  assert(
    !lotColumns.some((name) => added.names.includes(name.toLowerCase())),
    `${added.label} column already installed`,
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
    `${added.label} upgrade requires a healthy composition and writer gate`,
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
    expected.exec(added.sql);
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  signal?.throwIfAborted();
  const snapshot = withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    db.exec(added.sql);
    afterDdl?.();
    signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, `Unexpected ${added.label} upgrade DDL`);
    assertDatabaseIntegrity(db);
    assert.equal(
      db
        .prepare(
          `SELECT 1 FROM inventory_lots WHERE ${added.names.map((name) => `${name} IS NOT NULL`).join(" OR ")} LIMIT 1`,
        )
        .get(),
      undefined,
      `Existing inventory lots must start with NULL ${added.names.join(", ")}`,
    );
    for (const row of preservedRows) {
      const columns = row.table === "inventory_lots" ? lotColumns : undefined;
      assert.deepEqual(catalogTableDigest(db, row.table, columns), row, `${added.label} upgrade changed ${row.table}`);
    }
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, `${added.label} upgrade changed sequences`);
    const after = readProductionActivationSnapshot(db);
    assert.deepEqual(after, before, `${added.label} upgrade changed controls`);
    return after;
  });
  return { controls, preservedRows, preservedSequencesSha256, previousSnapshot: before, snapshot };
}
