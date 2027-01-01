import Database from "better-sqlite3";
import {
  catalogRegistryTables,
  catalogSchemaSha256,
  catalogUserTables,
  convertedUserMetadataTables,
  maximumCatalogCounter,
  productionStoreFormat,
  validateCatalogReferenceControl,
  type CatalogReferenceControlIdentity,
} from "./catalog-reference-control.js";
import { productionCompositionExtensionFor } from "./catalog-production-activation.js";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";
import { installNamedCollectionSchema } from "./named-collection-schema.js";
import { wishlistTablesFor } from "./wishlist-schema.js";

export const wishlistFixtureIds = {
  /** The list the fixture seeds itself. */
  wishlist: "00000000-0000-4000-8000-000000000001",
  oracleA: "10000000-0000-4000-8000-00000000000a",
  oracleB: "10000000-0000-4000-8000-00000000000b",
  printingA: "20000000-0000-4000-8000-00000000000a",
  printingB: "20000000-0000-4000-8000-00000000000b",
  deck: "30000000-0000-4000-8000-000000000001",
  deckB: "30000000-0000-4000-8000-000000000002",
};

/**
 * Minimal authored user store that validates under the production composition extension. Core user tables are
 * bare stubs; the catalog registries and `decks` are real, because the wishlist foreign-keys into them.
 * Not a production conversion fixture: native composition and file-guard behavior is rehearsed on Windows.
 */
export function createWishlistFixture(): { db: Database.Database; previous: CatalogReferenceControlIdentity } {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.pragma("recursive_triggers=ON");
  db.exec(`
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY CHECK(id=1),store_id TEXT NOT NULL,
      reference_epoch INTEGER NOT NULL,gate_revision INTEGER NOT NULL,gate_state TEXT NOT NULL);
    CREATE TABLE catalog_store_metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
    CREATE TABLE collection_sources(namespace TEXT PRIMARY KEY NOT NULL,source_kind TEXT NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE collection_snapshots(id TEXT PRIMARY KEY NOT NULL,source_namespace TEXT NOT NULL,
      previous_snapshot_id TEXT,import_batch_id TEXT,operation TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE collection_source_heads(source_namespace TEXT PRIMARY KEY NOT NULL,active_snapshot_id TEXT NOT NULL);
    CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL,oracle_id TEXT,
      oracle_id_state TEXT NOT NULL,oracle_id_reason TEXT,UNIQUE(printing_id,oracle_id),
      FOREIGN KEY(oracle_id) REFERENCES catalog_oracle_identities(oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT);
    CREATE TABLE catalog_finish_identities(printing_id TEXT NOT NULL,finish TEXT NOT NULL,PRIMARY KEY(printing_id,finish),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id) ON UPDATE CASCADE ON DELETE RESTRICT);
    CREATE TABLE catalog_image_identities(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,
      PRIMARY KEY(printing_id,face_index),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id) ON UPDATE CASCADE ON DELETE RESTRICT);
    CREATE TABLE catalog_sources(source_snapshot_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE decks(id TEXT PRIMARY KEY NOT NULL,created_at TEXT NOT NULL,deleting INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE catalog_store_components(generation_id TEXT PRIMARY KEY NOT NULL,receipt_json TEXT NOT NULL,
      receipt_sha256 TEXT NOT NULL);
    CREATE TABLE catalog_dependency_sets(set_id TEXT PRIMARY KEY NOT NULL,generation_id TEXT NOT NULL,
      source_snapshot_id TEXT NOT NULL,reference_epoch TEXT NOT NULL,inventory_sha256 TEXT NOT NULL,
      mappings_sha256 TEXT NOT NULL,mappings_count INTEGER NOT NULL);
    CREATE TABLE catalog_dependency_mappings(set_id TEXT NOT NULL,family TEXT NOT NULL,key_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,PRIMARY KEY(set_id,family,key_json));
    CREATE TABLE catalog_activation_jobs(job_id TEXT PRIMARY KEY NOT NULL,set_id TEXT NOT NULL,
      revision INTEGER NOT NULL,state TEXT NOT NULL,expected_json TEXT NOT NULL,diagnostic TEXT);
    CREATE TABLE catalog_activation_control(id INTEGER PRIMARY KEY CHECK(id=1),activation_sequence INTEGER NOT NULL,
      active_set_id TEXT,previous_set_id TEXT,job_id TEXT,switched_reference_epoch INTEGER NOT NULL,state TEXT NOT NULL);
    CREATE TABLE catalog_composition_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL,
      format TEXT NOT NULL);
    CREATE TABLE catalog_set_compositions(set_id TEXT PRIMARY KEY NOT NULL,composition_json TEXT NOT NULL,
      composition_sha256 TEXT NOT NULL);
    CREATE TABLE catalog_reference_origins(family TEXT NOT NULL,key_json TEXT NOT NULL,generation_id TEXT NOT NULL,
      PRIMARY KEY(family,key_json));
  `);
  const real = new Set([
    "collection_sources",
    "collection_snapshots",
    "collection_source_heads",
    "catalog_oracle_identities",
    "catalog_printing_identities",
    "catalog_finish_identities",
    "catalog_image_identities",
    "catalog_sources",
    "decks",
  ]);
  for (const table of [...catalogUserTables, ...catalogRegistryTables, ...convertedUserMetadataTables])
    if (!real.has(table)) db.exec(`CREATE TABLE ${table}(id TEXT)`);

  const storeId = "authored-wishlist-store";
  const originUserSha256 = "a".repeat(64);
  const receipt = { format: "authored-wishlist-receipt" };
  db.prepare("INSERT INTO catalog_reference_control VALUES(1,?,0,0,'healthy')").run(storeId);
  for (const [key, value] of Object.entries({
    format: productionStoreFormat,
    store_id: storeId,
    origin_user_sha256: originUserSha256,
    user_schema_version: "1",
  }))
    db.prepare("INSERT INTO catalog_store_metadata VALUES (?,?)").run(key, value);
  db.prepare("INSERT INTO catalog_store_components VALUES (?,?,?)").run(
    "legacy-baseline",
    JSON.stringify(receipt),
    catalogEvidenceSha256(receipt),
  );
  db.prepare("INSERT INTO catalog_dependency_sets VALUES (?,?,?,?,?,?,0)").run(
    "set-wishlist",
    "legacy-baseline",
    "fixture-source",
    "0",
    "b".repeat(64),
    "c".repeat(64),
  );
  db.prepare("INSERT INTO catalog_activation_jobs VALUES (?,?,1,'succeeded','{}',NULL)").run(
    "job-wishlist",
    "set-wishlist",
  );
  db.prepare(
    "INSERT INTO catalog_activation_control VALUES (1,1,'set-wishlist',NULL,'job-wishlist',0,'healthy')",
  ).run();
  db.prepare("INSERT INTO catalog_composition_schema VALUES (1,1,'mtg-tool-catalog-composition-v1')").run();
  const composition = {
    format: "mtg-tool-catalog-composition-v1",
    currentGenerationId: "legacy-baseline",
    historicalFallbackOrder: [],
    referencePins: [],
    members: [{ generationId: "legacy-baseline", receiptSha256: catalogEvidenceSha256(receipt) }],
  };
  db.prepare("INSERT INTO catalog_set_compositions VALUES (?,?,?)").run(
    "set-wishlist",
    JSON.stringify(composition),
    catalogEvidenceSha256(composition),
  );
  db.transaction(() => installNamedCollectionSchema(db)).immediate();

  const ids = wishlistFixtureIds;
  // Registry rows are seeded before any gate trigger exists; the fixture then pins the control identity.
  db.prepare("INSERT INTO catalog_oracle_identities VALUES (?)").run(ids.oracleA);
  db.prepare("INSERT INTO catalog_oracle_identities VALUES (?)").run(ids.oracleB);
  db.prepare("INSERT INTO catalog_printing_identities VALUES (?,?,'known',NULL)").run(ids.printingA, ids.oracleA);
  db.prepare("INSERT INTO catalog_printing_identities VALUES (?,?,'known',NULL)").run(ids.printingB, ids.oracleB);
  for (const printing of [ids.printingA, ids.printingB]) {
    for (const finish of ["nonfoil", "foil"])
      db.prepare("INSERT INTO catalog_finish_identities VALUES (?,?)").run(printing, finish);
    for (const face of [-1, 0]) db.prepare("INSERT INTO catalog_image_identities VALUES (?,?)").run(printing, face);
  }
  db.prepare("INSERT INTO catalog_sources VALUES (?)").run("fixture-source");
  db.prepare("INSERT INTO decks VALUES (?,?,0)").run(ids.deck, "2026-10-25T12:00:00.000Z");
  db.prepare("INSERT INTO decks VALUES (?,?,0)").run(ids.deckB, "2026-10-25T12:00:00.000Z");

  const previous: CatalogReferenceControlIdentity = {
    format: productionStoreFormat,
    storeId,
    originUserSha256,
    schemaSha256: catalogSchemaSha256(db),
  };
  validateCatalogReferenceControl(db, previous, productionCompositionExtensionFor(db));
  return { db, previous };
}

/** Seeds the Wishlist list tests expect on a store whose schema installer no longer adds one. */
export function seedWishlistFixtureList(db: Database.Database): void {
  db.exec(`INSERT INTO wishlists(id,name,name_key,revision,created_at)
    VALUES('${wishlistFixtureIds.wishlist}','Wishlist','wishlist',0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
}

const printingColumns = `printing_state TEXT NOT NULL CHECK(printing_state IN('unlocked','printing')),
      printing_id TEXT,finish_state TEXT,finish TEXT,`;
const printingCheck = `CHECK((printing_state='unlocked' AND printing_id IS NULL AND finish_state IS NULL AND finish IS NULL)
        OR (printing_state='printing' AND printing_id IS NOT NULL AND finish_state='any' AND finish IS NULL)
        OR (printing_state='printing' AND printing_id IS NOT NULL AND finish_state='exact' AND finish IN('nonfoil','foil','etched')))`;

/** The wishlist as it was installed before `upgradeWishlistLists`: one permanent list with deck wants. Frozen DDL. */
export function installSingleWishlistSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE wishlist_schema(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL CHECK(version=1),
      format TEXT NOT NULL CHECK(format='mtg-tool-wishlist-v1'));
    INSERT INTO wishlist_schema VALUES(1,1,'mtg-tool-wishlist-v1');
    CREATE TABLE wishlists(
      id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
      revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0),
      created_at TEXT NOT NULL,updated_at TEXT);
    INSERT INTO wishlists VALUES('${wishlistFixtureIds.wishlist}','Wishlist',0,strftime('%Y-%m-%dT%H:%M:%fZ','now'),NULL);
    CREATE TABLE wishlist_items(
      id TEXT PRIMARY KEY NOT NULL,
      wishlist_id TEXT NOT NULL REFERENCES wishlists(id) ON DELETE CASCADE,
      oracle_id TEXT NOT NULL REFERENCES catalog_oracle_identities(oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 500),
      manual_quantity INTEGER NOT NULL CHECK(typeof(manual_quantity)='integer' AND manual_quantity BETWEEN 0 AND 10000),
      ${printingColumns}
      note TEXT NOT NULL CHECK(length(note)<=500),
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(wishlist_id,oracle_id),
      FOREIGN KEY(printing_id,oracle_id) REFERENCES catalog_printing_identities(printing_id,oracle_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      FOREIGN KEY(printing_id,finish) REFERENCES catalog_finish_identities(printing_id,finish) ON UPDATE CASCADE ON DELETE RESTRICT,
      ${printingCheck});
    CREATE TABLE wishlist_deck_wants(
      item_id TEXT NOT NULL REFERENCES wishlist_items(id) ON DELETE CASCADE,
      deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
      deck_title TEXT NOT NULL CHECK(length(deck_title) BETWEEN 1 AND 500),
      version_id TEXT NOT NULL,
      missing_quantity INTEGER NOT NULL CHECK(typeof(missing_quantity)='integer' AND missing_quantity BETWEEN 1 AND 10000),
      ${printingColumns}
      added_at TEXT NOT NULL,
      PRIMARY KEY(item_id,deck_id),
      FOREIGN KEY(printing_id) REFERENCES catalog_printing_identities(printing_id) ON UPDATE CASCADE ON DELETE RESTRICT,
      FOREIGN KEY(printing_id,finish) REFERENCES catalog_finish_identities(printing_id,finish) ON UPDATE CASCADE ON DELETE RESTRICT,
      ${printingCheck});
    CREATE INDEX wishlist_deck_wants_deck_idx ON wishlist_deck_wants(deck_id);`);
  for (const table of ["wishlist_items", "wishlist_deck_wants"]) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const prefix = `production_reference_v1_${table}_${operation.toLowerCase()}`;
      db.exec(`CREATE TRIGGER "${prefix}_gate" BEFORE ${operation} ON "${table}" BEGIN
        SELECT CASE WHEN (SELECT count(*) FROM catalog_reference_control)!=1 THEN RAISE(ABORT,'Missing catalog reference control') END;
        SELECT CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys)!=1 OR (SELECT recursive_triggers FROM pragma_recursive_triggers)!=1
          THEN RAISE(ABORT,'Required catalog writer pragmas disabled') END;
        SELECT CASE WHEN (SELECT gate_state FROM catalog_reference_control WHERE id=1)!='healthy'
          THEN RAISE(ABORT,'Catalog-dependent writers are gated') END;
        SELECT CASE WHEN (SELECT reference_epoch FROM catalog_reference_control WHERE id=1)>=${maximumCatalogCounter}
          THEN RAISE(ABORT,'Catalog reference epoch exhausted') END;
      END;
      CREATE TRIGGER "${prefix}_advance" AFTER ${operation} ON "${table}" BEGIN
        UPDATE catalog_reference_control SET reference_epoch=reference_epoch+1 WHERE id=1;
      END`);
    }
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"])
    db.exec(`CREATE TRIGGER wishlist_schema_${operation.toLowerCase()}_immutable BEFORE ${operation} ON wishlist_schema
      BEGIN SELECT RAISE(ABORT,'Wishlist schema marker is immutable'); END`);
  db.exec(`CREATE TRIGGER wishlists_no_delete BEFORE DELETE ON wishlists
    BEGIN SELECT RAISE(ABORT,'The wishlist cannot be removed'); END`);
}

/** Puts a store back to the single-list wishlist, empty, as the previous app version left it. */
export function revertToSingleWishlist(db: Database.Database): void {
  db.transaction(() => {
    for (const table of [...wishlistTablesFor(db)].reverse()) db.exec(`DROP TABLE ${table}`);
    installSingleWishlistSchema(db);
  }).immediate();
}
