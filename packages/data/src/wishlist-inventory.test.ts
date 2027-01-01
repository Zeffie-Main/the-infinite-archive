import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { catalogUserTables } from "./catalog-reference-control.js";
import { captureCatalogReferences, catalogUserRowTablesFor } from "./catalog-dependency-inventory.js";
import { revertToSingleWishlist, seedWishlistFixtureList, wishlistFixtureIds as ids } from "./wishlist-fixture.js";
import { installWishlistSchema, wishlistTables } from "./wishlist-schema.js";

const at = "2026-10-25T12:00:00.000Z";
const metadata = ["catalog_reference_control"];
const oracle = "oracle_id TEXT REFERENCES catalog_oracle_identities(oracle_id)";
const printing = "printing_id TEXT REFERENCES catalog_printing_identities(printing_id)";
const finish = "finish TEXT,FOREIGN KEY(printing_id,finish) REFERENCES catalog_finish_identities(printing_id,finish)";
const pairing = "FOREIGN KEY(printing_id,oracle_id) REFERENCES catalog_printing_identities(printing_id,oracle_id)";
/** Core user tables carry exactly the catalog foreign-key shapes the inventory pins; the rest are bare. */
const shaped: Record<string, string> = {
  import_rows: `id TEXT PRIMARY KEY,${oracle},${printing},${finish}`,
  inventory_lots: `id TEXT PRIMARY KEY,${oracle},${printing},${finish},${pairing}`,
  deck_entries: `id TEXT PRIMARY KEY,${oracle},${printing},${finish},${pairing}`.replace(printing, "printing_id TEXT"),
  deck_presentations:
    "id TEXT PRIMARY KEY,artwork_printing_id TEXT,artwork_face_index INTEGER,FOREIGN KEY(artwork_printing_id,artwork_face_index) REFERENCES catalog_image_identities(printing_id,face_index)",
  commander_rules_profiles:
    "id TEXT PRIMARY KEY,source_snapshot_id TEXT REFERENCES catalog_sources(source_snapshot_id)",
};

function inventoryStore() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.pragma("recursive_triggers=ON");
  db.exec(`
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,0,'healthy');
    CREATE TABLE catalog_sources(source_snapshot_id TEXT PRIMARY KEY);
    CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY);
    CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY,oracle_id TEXT,UNIQUE(printing_id,oracle_id),
      FOREIGN KEY(oracle_id) REFERENCES catalog_oracle_identities(oracle_id));
    CREATE TABLE catalog_finish_identities(printing_id TEXT NOT NULL,finish TEXT NOT NULL,PRIMARY KEY(printing_id,finish),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id));
    CREATE TABLE catalog_image_identities(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,PRIMARY KEY(printing_id,face_index),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id));`);
  for (const table of catalogUserTables) db.exec(`CREATE TABLE ${table}(${shaped[table] ?? "id TEXT PRIMARY KEY"})`);
  db.prepare("INSERT INTO catalog_oracle_identities VALUES (?)").run(ids.oracleA);
  db.prepare("INSERT INTO catalog_printing_identities VALUES (?,?)").run(ids.printingA, ids.oracleA);
  db.prepare("INSERT INTO catalog_finish_identities VALUES (?,'foil')").run(ids.printingA);
  db.prepare("INSERT INTO catalog_image_identities VALUES (?,0)").run(ids.printingA);
  db.prepare("INSERT INTO decks VALUES (?)").run(ids.deck);
  return db;
}

describe("dependency inventory with the wishlist facet", () => {
  it("scans nothing extra without the facet and rejects an unclassified wishlist table", () => {
    const db = inventoryStore();
    try {
      expect(catalogUserRowTablesFor(db)).toEqual([...catalogUserTables]);
      expect(() => captureCatalogReferences(db, metadata)).not.toThrow();
      db.transaction(() => installWishlistSchema(db)).immediate();
      // With the marker present the scan must account for every wishlist table exactly.
      expect(catalogUserRowTablesFor(db)).toEqual([...catalogUserTables, ...wishlistTables]);
      db.exec("CREATE TABLE wishlist_stray(id TEXT PRIMARY KEY)");
      expect(() => captureCatalogReferences(db, metadata)).toThrow(/Unclassified or missing user-store table/u);
    } finally {
      db.close();
    }
  });

  it("sees every catalog identity a wishlist row names, including printing, finish and the list's cover", () => {
    const db = inventoryStore();
    try {
      db.transaction(() => {
        installWishlistSchema(db);
        seedWishlistFixtureList(db);
      }).immediate();
      const item = "80000000-0000-4000-8000-000000000001";
      db.prepare(
        `INSERT INTO wishlist_items (id,wishlist_id,oracle_id,name,quantity,printing_id,finish,note,created_at,updated_at)
         VALUES (?,?,?,'Card A',1,?,'foil','',?,?)`,
      ).run(item, ids.wishlist, ids.oracleA, ids.printingA, at, at);
      db.prepare("UPDATE wishlists SET cover_printing_id=?,cover_face_index=0,cover_size='normal'").run(ids.printingA);
      db.prepare(
        `INSERT INTO wishlist_items (id,wishlist_id,oracle_id,name,quantity,note,created_at,updated_at)
         VALUES (?,?,?,'Card A',1,'',?,?)`,
      ).run("80000000-0000-4000-8000-000000000002", ids.wishlist, ids.oracleA, at, at);
      const { requirements, tableCoverage, unconstrainedReferences } = captureCatalogReferences(db, metadata);
      const coverage = Object.fromEntries(tableCoverage.map((row) => [row.table, row]));
      expect(coverage.wishlist_items).toMatchObject({ rows: 2, catalogForeignKeyGroups: 3 });
      expect(coverage.wishlists).toMatchObject({ rows: 1, catalogForeignKeyGroups: 1 });
      const fromWishlist = (family: string) =>
        requirements.filter(
          (requirement) =>
            requirement.family === family &&
            requirement.references.some((reference) => reference.table.startsWith("wishlist")),
        );
      expect(fromWishlist("oracle").map((r) => r.key)).toEqual([[ids.oracleA]]);
      // An entry's printing is always named together with its card.
      expect(fromWishlist("printing")).toEqual([]);
      expect(fromWishlist("printing-oracle").map((r) => r.key)).toEqual([[ids.printingA, ids.oracleA]]);
      expect(fromWishlist("finish").map((r) => r.key)).toEqual([[ids.printingA, "foil"]]);
      expect(fromWishlist("image").map((r) => r.key)).toEqual([[ids.printingA, 0]]);
      // An entry with no printing or finish is a nullable reference, not a missing one.
      expect(unconstrainedReferences.some((reference) => reference.table === "wishlist_items")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("still accounts for the single-list wishlist with deck wants before its upgrade", () => {
    const db = inventoryStore();
    try {
      revertToSingleWishlist(db);
      expect(catalogUserRowTablesFor(db)).toEqual([...catalogUserTables, ...wishlistTables, "wishlist_deck_wants"]);
      const item = "80000000-0000-4000-8000-000000000001";
      db.prepare(
        `INSERT INTO wishlist_items (id,wishlist_id,oracle_id,name,manual_quantity,printing_state,note,created_at,updated_at)
         VALUES (?,?,?,'Card A',0,'unlocked','',?,?)`,
      ).run(item, ids.wishlist, ids.oracleA, at, at);
      db.prepare(
        `INSERT INTO wishlist_deck_wants (item_id,deck_id,deck_title,version_id,missing_quantity,printing_state,printing_id,finish_state,added_at)
         VALUES (?,?,'Deck A','v',1,'printing',?,'any',?)`,
      ).run(item, ids.deck, ids.printingA, at);
      const { requirements, tableCoverage } = captureCatalogReferences(db, metadata);
      const coverage = Object.fromEntries(tableCoverage.map((row) => [row.table, row]));
      expect(coverage.wishlists).toMatchObject({ rows: 1, catalogForeignKeyGroups: 0 });
      expect(coverage.wishlist_deck_wants).toMatchObject({ rows: 1, catalogForeignKeyGroups: 2 });
      expect(requirements.filter(({ family }) => family === "printing").map(({ key }) => key)).toEqual([
        [ids.printingA],
      ]);
    } finally {
      db.close();
    }
  });
});
