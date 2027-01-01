import {
  type ApplyNamedCollectionRetirementOptions,
  type ApplyNamedCollectionRetirementReport,
  CollectionStoreError,
  prepareNamedCollectionRetirementForCatalogWrite,
} from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export interface NamedCollectionDeletionDeck {
  deckId: string;
  title: string;
  copies: number;
}

export interface NamedCollectionDeletionImpact {
  registeredDecks: NamedCollectionDeletionDeck[];
  registeredCopies: number;
  /** Kept at zero: a registered deck owns its own collection, so no moved copies refer to a binder. */
  relocatedCopies: number;
}

/** Deletion always needs the reviewed count; without it apply would guess confirmation authority from prepare. */
export interface ApplyNamedCollectionDeletionOptions extends ApplyNamedCollectionRetirementOptions {
  expectedRelocatedCopies: number;
}

const EMPTY_IMPACT: NamedCollectionDeletionImpact = {
  registeredDecks: [],
  registeredCopies: 0,
  relocatedCopies: 0,
};

/**
 * Read-only review of what Delete will do. A registered deck owns its own
 * collection, so deleting a binder never has a deck or moved-copy blocker.
 */
export function namedCollectionDeletionImpact(
  _catalog: DatabaseConnection,
  _collectionId: string,
): NamedCollectionDeletionImpact {
  return { ...EMPTY_IMPACT };
}

/**
 * Delete a binder in one guarded transaction. A registered-deck store has no
 * ledger and no retirement column: Delete removes this binder's current
 * ownership (its active head and identity). A registered deck owns its own
 * collection, so no deck row, head, lot or quantity is touched. A rerun of an
 * already-retired binder only replays the exact retirement receipt.
 */
export function prepareNamedCollectionDeletionForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionDeletionOptions,
): {
  readonly options: Readonly<ApplyNamedCollectionDeletionOptions & { retiredAt: string }>;
  apply(user: DatabaseConnection): ApplyNamedCollectionRetirementReport;
} {
  if (!hasRegisteredDeckFacet(catalog.sqlite))
    throw new CollectionStoreError(
      "This store has no registered-deck support.",
      "named-collection-metadata-unsupported",
    );
  // Runtime guard for untyped callers: a missing or nonzero count must never fall
  // back to the prepare-time impact, which would grant unreviewed authority.
  if (!Number.isInteger(options.expectedRelocatedCopies) || options.expectedRelocatedCopies !== 0)
    throw new CollectionStoreError(
      "Moved copies changed after they were reviewed; reload and try again.",
      "named-collection-relocation-stale",
    );
  const prepared = prepareNamedCollectionRetirementForCatalogWrite(catalog, options, "delete");
  return Object.freeze({
    options: Object.freeze({ ...prepared.options, expectedRelocatedCopies: 0 }),
    apply(user: DatabaseConnection): ApplyNamedCollectionRetirementReport {
      return prepared.apply(user);
    },
  });
}
