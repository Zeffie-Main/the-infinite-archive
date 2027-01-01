import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { wishlistItemsMaximum } from "@mtg-tool/shared";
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
  createWishlistTables,
  createWishlistTriggers,
  hasWishlistFacet,
  hasWishlistLists,
  validateWishlistRows,
} from "./wishlist-schema.js";

/** The tables this upgrade rebuilds; every other table must keep its exact rows. */
export const wishlistListsUpgradeTables: readonly string[] = ["wishlists", "wishlist_items", "wishlist_deck_wants"];

const takesOwnChoice =
  "(item.printing_state='printing' AND (want.printing_state='unlocked' OR item.manual_quantity=0))";
const randomUuidSql = `lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||
  substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))`;

/**
 * Rebuilds the single list as the first of many. Every wanted copy survives: the item's own copies keep its printing
 * choice, and each deck want becomes copies in the printing that deck asked for. A want without a printing, or one on
 * an item the user only chose a printing for, takes the item's own choice, as the old screen showed it. The part that
 * comes first (own copies, then the oldest want) keeps the item's id and note. Migration 0028 does the same for the
 * single-file store.
 */
function convertWishlist(db: Database.Database): void {
  db.exec(`CREATE TEMP TABLE wishlist_old_lists AS SELECT id,name,revision,created_at,updated_at FROM main.wishlists;
    CREATE TEMP TABLE wishlist_old_items AS
      SELECT id,wishlist_id,oracle_id,name,note,created_at,updated_at FROM main.wishlist_items;
    CREATE TEMP TABLE wishlist_parts AS
      SELECT id AS item_id,'' AS added_at,'' AS deck_id,manual_quantity AS copies,printing_id,finish
        FROM main.wishlist_items WHERE manual_quantity>0
      UNION ALL SELECT item.id,want.added_at,want.deck_id,want.missing_quantity,
        iif(${takesOwnChoice},item.printing_id,want.printing_id),iif(${takesOwnChoice},item.finish,want.finish)
        FROM main.wishlist_deck_wants want JOIN main.wishlist_items item ON item.id=want.item_id;
    DROP TABLE main.wishlist_deck_wants;
    DROP TABLE main.wishlist_items;
    DROP TABLE main.wishlists;`);
  createWishlistTables(db);
  db.exec(`INSERT INTO wishlists(id,name,name_key,revision,created_at,updated_at)
      SELECT id,name,lower(name),revision,created_at,updated_at FROM temp.wishlist_old_lists;
    INSERT INTO wishlist_items(id,wishlist_id,oracle_id,name,quantity,printing_id,finish,note,created_at,updated_at)
      SELECT iif(part.place=1,item.id,${randomUuidSql}),item.wishlist_id,item.oracle_id,item.name,
        part.copies,part.printing_id,part.finish,iif(part.place=1,item.note,''),item.created_at,item.updated_at
      FROM temp.wishlist_old_items item JOIN (
        SELECT item_id,printing_id,finish,sum(copies) AS copies,
          row_number() OVER (PARTITION BY item_id ORDER BY min(added_at),min(deck_id)) AS place
        FROM temp.wishlist_parts GROUP BY item_id,printing_id,finish) part ON part.item_id=item.id;
    DROP TABLE temp.wishlist_parts;
    DROP TABLE temp.wishlist_old_items;
    DROP TABLE temp.wishlist_old_lists;`);
  createWishlistTriggers(db);
}

/**
 * Called only on a separately copied/reconciled destination, never the selected store. A sum over the entry limit
 * fails the table's own check, so the upgrade stops instead of losing copies.
 */
export function upgradeWishlistLists(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  options: {
    signal?: AbortSignal;
    fault?: (point: "after-wishlist-lists") => void;
  } = {},
) {
  assert(!db.inTransaction && !db.readonly, "Wishlist lists upgrade requires an owned writable copy");
  assert(hasWishlistFacet(db) && !hasWishlistLists(db), "Wishlist lists upgrade requires the single-list wishlist");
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
    "Wishlist lists upgrade requires a healthy composition and writer gate",
  );
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  const preservedRows = tables
    .filter((name) => !wishlistListsUpgradeTables.includes(name))
    .map((name) => catalogTableDigest(db, name));
  const preservedSequencesSha256 = catalogSequencesSha256(db);
  const expected = new Database(":memory:");
  let nextSchemaSha256: string;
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
    expected.transaction(() => convertWishlist(expected)).immediate();
    nextSchemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256: nextSchemaSha256 };
  options.signal?.throwIfAborted();
  withCatalogReferenceToken(db, before.reference, () => {
    assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Upgrade source schema changed");
    assert.deepEqual(readProductionActivationSnapshot(db), before, "Upgrade source head changed");
    const wanted = db
      .prepare(
        `SELECT (SELECT coalesce(sum(manual_quantity),0) FROM wishlist_items)
           + (SELECT coalesce(sum(missing_quantity),0) FROM wishlist_deck_wants)`,
      )
      .pluck()
      .get();
    convertWishlist(db);
    options.fault?.("after-wishlist-lists");
    options.signal?.throwIfAborted();
    assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected wishlist lists upgrade DDL");
    const { copies, entries } = db
      .prepare("SELECT coalesce(sum(quantity),0) AS copies,count(*) AS entries FROM wishlist_items")
      .get() as { copies: number; entries: number };
    assert.equal(copies, wanted, "Wishlist lists upgrade changed the number of wanted copies");
    assert(entries <= wishlistItemsMaximum, "Wishlist lists upgrade would pass the entry limit of one list");
    validateWishlistRows(db);
    assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    for (const row of preservedRows)
      assert.deepEqual(catalogTableDigest(db, row.table), row, `Wishlist lists upgrade changed ${row.table}`);
    assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Wishlist lists upgrade changed sequences");
    assert.deepEqual(
      readProductionActivationSnapshot(db),
      before,
      "Wishlist lists upgrade changed reference/activation control",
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
