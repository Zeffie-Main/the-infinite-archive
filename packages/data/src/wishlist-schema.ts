import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { printingImageFaceIndexMaximum, printingImageFaceIndexMinimum } from "@mtg-tool/shared";
import { maximumCatalogCounter, type CatalogControlExtension } from "./catalog-reference-control.js";

const wishlistFormat = "mtg-tool-wishlist-v1";
export const wishlistTables = ["wishlist_schema", "wishlists", "wishlist_items"] as const;

/** Tables whose rows name catalog identities; they get the same writer gate and epoch advance as deck entries. */
const catalogReferencingTables = ["wishlists", "wishlist_items"] as const;

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function hasWishlistFacet(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wishlist_schema'").get());
}
/** False on a store that still keeps the single list with deck wants (before `upgradeWishlistLists`). */
export function hasWishlistLists(db: Database.Database): boolean {
  return (
    hasWishlistFacet(db) &&
    Boolean(db.prepare("SELECT 1 FROM pragma_table_info('wishlists') WHERE name='name_key'").get())
  );
}
export function wishlistTablesFor(db: Database.Database): readonly string[] {
  if (!hasWishlistFacet(db)) return [];
  return hasWishlistLists(db) ? wishlistTables : [...wishlistTables, "wishlist_deck_wants"];
}

/** Each list's cover, for the readers that keep saved original art open. Empty before the lists upgrade. */
export function wishlistCoverFaces(db: Database.Database): { printingId: string; faceIndex: number }[] {
  if (!hasWishlistLists(db)) return [];
  return db
    .prepare(`SELECT DISTINCT cover_printing_id AS printingId,cover_face_index AS faceIndex
      FROM wishlists WHERE cover_printing_id IS NOT NULL`)
    .all() as { printingId: string; faceIndex: number }[];
}

/** The two row tables, without their writer gates, so an upgrade can fill them first. */
export function createWishlistTables(db: Database.Database): void {
  db.exec(`CREATE TABLE wishlists(
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL CHECK(name=trim(name) AND length(name) BETWEEN 1 AND 100),
      name_key TEXT NOT NULL UNIQUE,
      accent_color TEXT CHECK(accent_color IS NULL OR accent_color GLOB
        '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
      cover_printing_id TEXT,
      cover_face_index INTEGER,
      cover_size TEXT CHECK(cover_size IS NULL OR cover_size IN ('small','normal')),
      revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0),
      created_at TEXT NOT NULL,updated_at TEXT,
      CHECK((cover_printing_id IS NULL AND cover_face_index IS NULL AND cover_size IS NULL)
        OR (cover_printing_id IS NOT NULL AND cover_face_index IS NOT NULL AND cover_size IS NOT NULL
          AND cover_face_index BETWEEN ${printingImageFaceIndexMinimum} AND ${printingImageFaceIndexMaximum})),
      FOREIGN KEY(cover_printing_id,cover_face_index) REFERENCES catalog_image_identities(printing_id,face_index)
        ON DELETE RESTRICT ON UPDATE CASCADE);
    CREATE TABLE wishlist_items(
      id TEXT PRIMARY KEY NOT NULL,
      wishlist_id TEXT NOT NULL REFERENCES wishlists(id) ON DELETE CASCADE,
      oracle_id TEXT NOT NULL REFERENCES catalog_oracle_identities(oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 500),
      quantity INTEGER NOT NULL CHECK(typeof(quantity)='integer' AND quantity BETWEEN 1 AND 10000),
      printing_id TEXT,
      finish TEXT CHECK(finish IS NULL OR finish IN('nonfoil','foil','etched')),
      note TEXT NOT NULL CHECK(length(note)<=500),
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      FOREIGN KEY(printing_id,oracle_id) REFERENCES catalog_printing_identities(printing_id,oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      FOREIGN KEY(printing_id,finish) REFERENCES catalog_finish_identities(printing_id,finish) ON UPDATE CASCADE ON DELETE RESTRICT);
    CREATE UNIQUE INDEX wishlist_items_entry_unique
      ON wishlist_items(wishlist_id,oracle_id,COALESCE(printing_id,''),COALESCE(finish,''));`);
}

export function createWishlistTriggers(db: Database.Database): void {
  for (const table of catalogReferencingTables) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const prefix = `production_reference_v1_${table}_${operation.toLowerCase()}`;
      db.exec(`CREATE TRIGGER ${quote(`${prefix}_gate`)} BEFORE ${operation} ON ${quote(table)} BEGIN
        SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
        SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
          THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
        SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
          THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
        SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
          THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
      END;
      CREATE TRIGGER ${quote(`${prefix}_advance`)} AFTER ${operation} ON ${quote(table)} BEGIN
        UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
      END`);
    }
  }
}

/**
 * Additive DDL only. Every catalog identity a wishlist row names is a foreign key into the stored registries, so
 * the dependency inventory can see it. Called inside a caller transaction, on a fresh store or on a copied
 * destination (see `upgradeWishlistSchema`).
 */
export function installWishlistSchema(db: Database.Database): void {
  assert(db.inTransaction && !db.readonly, "Wishlist schema requires an owned writable transaction");
  db.exec(`CREATE TABLE wishlist_schema(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL CHECK(version=1),
      format TEXT NOT NULL CHECK(format='${wishlistFormat}'));
    INSERT INTO wishlist_schema VALUES(1,1,'${wishlistFormat}');`);
  createWishlistTables(db);
  createWishlistTriggers(db);
  for (const operation of ["INSERT", "UPDATE", "DELETE"])
    db.exec(`CREATE TRIGGER wishlist_schema_${operation.toLowerCase()}_immutable BEFORE ${operation} ON wishlist_schema
      BEGIN SELECT RAISE(ABORT,'Wishlist schema marker is immutable'); END`);
}

/** Startup inventory: the marker and the reference closure of every wishlist table. No list is required. */
export function validateWishlistRows(db: Database.Database): void {
  assert.deepEqual(
    db.prepare("SELECT singleton,version,format FROM wishlist_schema").all(),
    [{ singleton: 1, version: 1, format: wishlistFormat }],
    "Wishlist schema marker differs",
  );
  for (const table of wishlistTablesFor(db))
    assert.deepEqual(db.pragma(`foreign_key_check(${quote(table)})`), [], "Wishlist reference closure differs");
}

/** Composes the wishlist facet over whichever composition base the store already has. */
export function withWishlistFacet(
  base: CatalogControlExtension,
  tables: readonly string[] = wishlistTables,
): CatalogControlExtension {
  return {
    tables: [...base.tables, ...tables],
    install(db) {
      base.install(db);
      installWishlistSchema(db);
    },
    validate(db) {
      base.validate(db);
      validateWishlistRows(db);
    },
  };
}
