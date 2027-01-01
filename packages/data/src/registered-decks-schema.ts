import assert from "node:assert/strict";
import type Database from "better-sqlite3";

/** One current registration row per deck. Deck-owned collection lifecycle arrives in slice 2. */
export const registeredDeckTables = ["registered_decks"] as const;

export function hasRegisteredDeckFacet(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registered_decks'").get());
}

export const CURRENT_STORE_REQUIRED =
  "This store uses an older format. Create a new empty store and select that instead.";

/** Read-only refusal for a retired store; callers open the file read-only and write nothing. */
export function assertCurrentUserStore(db: Database.Database): void {
  const legacy = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='physical_allocation_schema'")
    .get();
  if (legacy || !hasRegisteredDeckFacet(db)) throw new Error(CURRENT_STORE_REQUIRED);
}

export function installRegisteredDeckSchema(db: Database.Database): void {
  assert(db.inTransaction && !db.readonly, "Registered deck schema requires an owned writable transaction");
  db.exec(`CREATE TABLE registered_decks(
    deck_id TEXT PRIMARY KEY NOT NULL REFERENCES decks(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    collection_id TEXT NOT NULL UNIQUE REFERENCES named_collections(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    registered_at TEXT NOT NULL CHECK(registered_at=trim(registered_at) AND length(registered_at) BETWEEN 1 AND 64),
    built_version_id TEXT NOT NULL,
    FOREIGN KEY(deck_id,built_version_id) REFERENCES deck_versions(deck_id,id) ON DELETE RESTRICT ON UPDATE CASCADE);`);
}

export function validateRegisteredDeckRows(db: Database.Database): void {
  for (const row of db.prepare("SELECT * FROM registered_decks").iterate() as Iterable<{
    deck_id: string;
    collection_id: string;
    built_version_id: string;
  }>) {
    assert(
      db.prepare("SELECT 1 FROM decks WHERE id=?").get(row.deck_id),
      "Registered deck is missing its deck document",
    );
    assert(
      db.prepare("SELECT 1 FROM deck_versions WHERE deck_id=? AND id=?").get(row.deck_id, row.built_version_id),
      "Registered deck version does not belong to the deck",
    );
    assert(
      db.prepare("SELECT 1 FROM named_collections WHERE id=?").get(row.collection_id),
      "Registered deck is missing its collection",
    );
  }
}
