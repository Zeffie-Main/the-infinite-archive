import {
  isInternalCollectionNamespace,
  namedCollectionIdSchema,
  type NamedCollectionMergeResponse,
  type NamedCollectionMergeReview,
  namedCollectionMergeReviewSchema,
  timestampSchema,
} from "@mtg-tool/shared";
import { isCatalogReadView } from "./catalog-read-view.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import { CollectionStoreError, deleteRegisteredDeckFacetBinder } from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import { type CollectionLotMove, moveCollectionLots } from "./registered-deck-store.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export function assertMergeSupported(connection: DatabaseConnection) {
  if (!hasRegisteredDeckFacet(connection.sqlite))
    throw new CollectionStoreError(
      "Binder merge requires the current collection store.",
      "named-collection-metadata-unsupported",
    );
}

/** An ordinary, existing binder with its head; anything else is refused. */
export function mergeBinder(connection: DatabaseConnection, collectionId: string) {
  const scope = resolveNamedCollectionScope(connection, collectionId, { allowInternal: true });
  if (scope.state === "unavailable")
    throw new CollectionStoreError(
      "Named collection metadata is unavailable.",
      "named-collection-metadata-unsupported",
    );
  if (scope.state === "not-found")
    throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
  if (connection.sqlite.prepare("SELECT 1 FROM registered_decks WHERE collection_id = ?").get(collectionId))
    throw new CollectionStoreError(
      "A registered deck is changed in Decks, not in a binder.",
      "named-collection-registered-deck",
    );
  if (isInternalCollectionNamespace(scope.sourceNamespace))
    throw new CollectionStoreError(
      "Reserved internal collections cannot be changed.",
      "named-collection-internal-protected",
    );
  if (scope.activeSnapshotId === null)
    throw new CollectionStoreError("Binder has no active editable snapshot.", "named-collection-stale-head");
  return { ...scope, activeSnapshotId: scope.activeSnapshotId };
}

export function reviewNamedCollectionMerge(
  connection: DatabaseConnection,
  sourceId: string,
  destinationId: string,
): NamedCollectionMergeReview {
  sourceId = namedCollectionIdSchema.parse(sourceId);
  destinationId = namedCollectionIdSchema.parse(destinationId);
  if (sourceId === destinationId)
    throw new CollectionStoreError("Choose a different destination binder.", "named-collection-merge-same-binder");
  assertMergeSupported(connection);
  const source = mergeBinder(connection, sourceId);
  const destination = mergeBinder(connection, destinationId);
  const counts = connection.sqlite.prepare(`
    SELECT count(*) AS lots, coalesce(sum(lot.quantity), 0) AS copies
    FROM collection_snapshot_lots AS member
    JOIN inventory_lots AS lot ON lot.id = member.inventory_lot_id
    WHERE member.snapshot_id = ?
  `);
  const sourceCounts = counts.get(source.activeSnapshotId) as { lots: number; copies: number };
  if (sourceCounts.lots === 0)
    throw new CollectionStoreError(
      "The source binder is empty. Use Delete to remove it.",
      "named-collection-merge-empty-source",
    );
  const destinationCounts = counts.get(destination.activeSnapshotId) as { copies: number };
  return {
    sourceId,
    destinationId,
    sourceDisplayName: source.displayName,
    destinationDisplayName: destination.displayName,
    sourceActiveSnapshotId: source.activeSnapshotId,
    destinationActiveSnapshotId: destination.activeSnapshotId,
    sourceLotCount: sourceCounts.lots,
    sourceCopyCount: sourceCounts.copies,
    destinationCopyCount: destinationCounts.copies,
  };
}

export function prepareNamedCollectionMergeForCatalogWrite(
  catalog: DatabaseConnection,
  options: NamedCollectionMergeReview & { timestamp: string },
) {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  assertMergeSupported(catalog);
  const { timestamp, ...input } = options;
  const reviewed = Object.freeze(namedCollectionMergeReviewSchema.parse(input));
  const changedAt = timestampSchema.parse(timestamp);
  return Object.freeze({
    reviewed,
    apply(user: DatabaseConnection): NamedCollectionMergeResponse {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared binder merge requires its exact catalog user-write context");
      const current = reviewNamedCollectionMerge(user, reviewed.sourceId, reviewed.destinationId);
      if (
        current.sourceDisplayName !== reviewed.sourceDisplayName ||
        current.destinationDisplayName !== reviewed.destinationDisplayName
      )
        throw new CollectionStoreError("A binder name changed. Review the merge again.", "named-collection-name-stale");
      if (
        current.sourceActiveSnapshotId !== reviewed.sourceActiveSnapshotId ||
        current.destinationActiveSnapshotId !== reviewed.destinationActiveSnapshotId
      )
        throw new CollectionStoreError("A binder changed. Review the merge again.", "named-collection-stale-head");
      if (
        current.sourceLotCount !== reviewed.sourceLotCount ||
        current.sourceCopyCount !== reviewed.sourceCopyCount ||
        current.destinationCopyCount !== reviewed.destinationCopyCount
      )
        throw new CollectionStoreError(
          "Binder counts changed. Review the merge again.",
          "named-collection-merge-counts-stale",
        );
      const moves = user.sqlite
        .prepare(`
        SELECT lot.id AS lotId, lot.quantity
        FROM collection_snapshot_lots AS member
        JOIN inventory_lots AS lot ON lot.id = member.inventory_lot_id
        WHERE member.snapshot_id = ?
        ORDER BY lot.id
      `)
        .all(current.sourceActiveSnapshotId) as CollectionLotMove[];
      const moved = moveCollectionLots(user, {
        sourceCollectionId: current.sourceId,
        destinationCollectionId: current.destinationId,
        expectedSourceActiveSnapshotId: current.sourceActiveSnapshotId,
        expectedDestinationActiveSnapshotId: current.destinationActiveSnapshotId,
        moves,
        changedAt,
      });
      deleteRegisteredDeckFacetBinder(user, {
        collectionId: current.sourceId,
        expectedDisplayName: current.sourceDisplayName,
        expectedActiveSnapshotId: moved.sourceSnapshotId,
        expectedRelocatedCopies: 0,
        retiredAt: changedAt,
      });
      return {
        sourceId: current.sourceId,
        destinationId: current.destinationId,
        destinationSnapshotId: moved.destinationSnapshotId,
        movedLots: current.sourceLotCount,
        movedCopies: current.sourceCopyCount,
        timestamp: changedAt,
      };
    },
  });
}
