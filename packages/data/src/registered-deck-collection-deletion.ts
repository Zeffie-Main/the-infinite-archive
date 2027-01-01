import assert from "node:assert/strict";
import { registeredDeckSourceNamespace, uuidSchema } from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { RegisteredDeckError } from "./registered-deck-error.js";
import { RegisteredDeckSchemaError } from "./registered-deck-read.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

function assertFacet(connection: DatabaseConnection): void {
  if (!hasRegisteredDeckFacet(connection.sqlite)) throw new RegisteredDeckSchemaError();
}

/**
 * Removes a disassembled deck's internal collection with the deck. Called by
 * deleteDeck after the deck row is removed so both go in one transaction, and
 * the active collection must be empty; older internal snapshot and lot rows
 * belong to that deck and are removed with it.
 */
export function deleteRegisteredDeckCollection(connection: DatabaseConnection, deckIdInput: string): boolean {
  assertFacet(connection);
  assert(uuidSchema.safeParse(deckIdInput).success, "Deck ID must be a UUID");
  const deckId = deckIdInput;
  const remove = connection.sqlite.transaction(() => {
    if (connection.sqlite.prepare("SELECT 1 FROM registered_decks WHERE deck_id = ?").get(deckId)) {
      throw new RegisteredDeckError(
        "This deck is in your collection. You need to disassemble it first.",
        "active-registration",
      );
    }
    const namespace = registeredDeckSourceNamespace(deckId);
    const collectionId = connection.sqlite
      .prepare("SELECT id FROM named_collections WHERE source_namespace = ?")
      .pluck()
      .get(namespace) as string | undefined;
    if (!collectionId) return false;
    const activeSnapshotId = connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(namespace) as string | undefined;
    if (!activeSnapshotId) {
      throw new RegisteredDeckError("The deck-owned collection is unavailable.", "collection-unavailable");
    }
    if (
      Number(
        connection.sqlite
          .prepare("SELECT count(*) FROM collection_snapshot_lots WHERE snapshot_id = ?")
          .pluck()
          .get(activeSnapshotId),
      ) > 0
    ) {
      throw new RegisteredDeckError(
        "The deck-owned collection still has cards; disassemble the deck before deleting it.",
        "collection-not-empty",
      );
    }
    connection.sqlite.prepare("DELETE FROM named_collections WHERE id = ?").run(collectionId);
    connection.sqlite.prepare("DELETE FROM collection_source_heads WHERE source_namespace = ?").run(namespace);
    const snapshots = connection.sqlite
      .prepare("SELECT id FROM collection_snapshots WHERE source_namespace = ? ORDER BY created_at DESC, rowid DESC")
      .pluck()
      .all(namespace) as string[];
    const deleteSnapshot = connection.sqlite.prepare("DELETE FROM collection_snapshots WHERE id = ?");
    for (const snapshotId of snapshots) deleteSnapshot.run(snapshotId);
    connection.sqlite.prepare("DELETE FROM inventory_lots WHERE source_namespace = ?").run(namespace);
    connection.sqlite.prepare("DELETE FROM collection_sources WHERE namespace = ?").run(namespace);
    return true;
  });
  return remove.immediate();
}
