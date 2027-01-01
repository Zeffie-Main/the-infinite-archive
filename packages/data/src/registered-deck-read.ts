import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export class RegisteredDeckSchemaError extends Error {
  constructor() {
    super("This store has no registered-deck schema; create a new empty store before registering decks.");
    this.name = "RegisteredDeckSchemaError";
  }
}

export class CollectionConservationError extends Error {
  constructor(
    readonly kind: "duplicate-active-membership" | "source-namespace-mismatch",
    readonly lotIds: readonly string[],
  ) {
    super(
      kind === "duplicate-active-membership"
        ? `A copy is in more than one active collection (${lotIds.join(", ")}). The collection totals are unavailable until it is repaired.`
        : `A copy does not belong to its active collection's source (${lotIds.join(", ")}). The collection totals are unavailable until it is repaired.`,
    );
    this.name = "CollectionConservationError";
  }
}

export function assertRegisteredDeckFacet(connection: DatabaseConnection): void {
  if (!hasRegisteredDeckFacet(connection.sqlite)) throw new RegisteredDeckSchemaError();
}

export interface RegisteredDeckSummary {
  deckId: string;
  collectionId: string;
  registeredAt: string;
  builtVersionId: string;
  copyCount: number;
}

export interface DeckOwnedCopy {
  lotId: string;
  oracleId: string | null;
  printingId: string | null;
  finish: string | null;
  condition: string;
  language: string | null;
  quantity: number;
  sourceKind: string;
  importBatchId: string | null;
  importRowOrdinal: number | null;
  purchasePriceAmount: string | null;
  purchasePriceCurrency: string | null;
  acquiredAt: string | null;
  createdAt: string;
}

export interface CollectionOwnedTotals {
  owned: number;
  deckOwned: number;
  binderOwned: number;
}

/**
 * One current place per copy: every inventory lot is a member of at most one
 * active collection snapshot, and its source namespace is that collection's
 * source. Historical snapshots keep their own rows and are never counted.
 *
 * This is a read-time diagnosis. The copy-owned overview, location detail and
 * comparison call it and surface a failure as an explicit repair conflict; it
 * is never a startup throw and never a silently plausible total.
 */
export function assertCollectionConservation(connection: DatabaseConnection): void {
  assertRegisteredDeckFacet(connection);
  const duplicates = connection.sqlite
    .prepare(`
      SELECT member.inventory_lot_id AS lotId
      FROM collection_source_heads head
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      GROUP BY member.inventory_lot_id
      HAVING count(*) > 1
      ORDER BY member.inventory_lot_id
      LIMIT 20
    `)
    .all() as { lotId: string }[];
  if (duplicates.length > 0) {
    throw new CollectionConservationError(
      "duplicate-active-membership",
      duplicates.map((row) => row.lotId),
    );
  }
  const misplaced = connection.sqlite
    .prepare(`
      SELECT member.inventory_lot_id AS lotId
      FROM collection_source_heads head
      JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE lot.source_namespace <> snapshot.source_namespace
      ORDER BY member.inventory_lot_id
      LIMIT 20
    `)
    .all() as { lotId: string }[];
  if (misplaced.length > 0) {
    throw new CollectionConservationError(
      "source-namespace-mismatch",
      misplaced.map((row) => row.lotId),
    );
  }
}

const summarySelect = `
  SELECT registration.deck_id AS deckId,
    registration.collection_id AS collectionId,
    registration.registered_at AS registeredAt,
    registration.built_version_id AS builtVersionId,
    COALESCE((
      SELECT sum(lot.quantity)
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE collection.id = registration.collection_id
    ), 0) AS copyCount
  FROM registered_decks registration
`;

export function getRegisteredDeck(connection: DatabaseConnection, deckId: string): RegisteredDeckSummary | null {
  assertRegisteredDeckFacet(connection);
  const row = connection.sqlite.prepare(`${summarySelect} WHERE registration.deck_id = ?`).get(deckId) as
    | RegisteredDeckSummary
    | undefined;
  return row ?? null;
}

export function listRegisteredDecks(connection: DatabaseConnection): RegisteredDeckSummary[] {
  assertRegisteredDeckFacet(connection);
  return connection.sqlite
    .prepare(`${summarySelect} ORDER BY registration.registered_at, registration.deck_id`)
    .all() as RegisteredDeckSummary[];
}

export function readDeckOwnedCopies(connection: DatabaseConnection, deckId: string): DeckOwnedCopy[] {
  assertRegisteredDeckFacet(connection);
  return connection.sqlite
    .prepare(`
      SELECT lot.id AS lotId, lot.oracle_id AS oracleId, lot.printing_id AS printingId, lot.finish,
        lot.condition, lot.language, lot.quantity, lot.source_kind AS sourceKind,
        lot.import_batch_id AS importBatchId, lot.import_row_ordinal AS importRowOrdinal,
        lot.purchase_price_amount AS purchasePriceAmount, lot.purchase_price_currency AS purchasePriceCurrency,
        lot.acquired_at AS acquiredAt, lot.created_at AS createdAt
      FROM registered_decks registration
      JOIN named_collections collection ON collection.id = registration.collection_id
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE registration.deck_id = ?
      ORDER BY lot.id
    `)
    .all(deckId) as DeckOwnedCopy[];
}

/**
 * Active ownership is exactly the sum of active-head membership for sources
 * that are still visible. Retired collections keep their historical rows and
 * are excluded from the total; an empty deck collection contributes zero.
 * Conservation still checks every active head, retired or not, so a duplicate
 * placement there still refuses a silently wrong total.
 *
 * The deck-owned subset is identified through `registered_decks`, not the
 * reserved namespace alone. A fresh registered-deck store has no legacy
 * per-revision hidden pools, but an authored store could hold both shapes;
 * `deck-owned-<hash>` pools are not registered decks and stay out of this sum.
 */
export function readCollectionOwnedTotals(connection: DatabaseConnection): CollectionOwnedTotals {
  assertCollectionConservation(connection);
  // shortcut: a registered-deck store is a V1 named-collection store (the facets
  // cannot be combined), so `retired_at` is absent by design there. The probe is
  // load-bearing, not a legacy-fixture accommodation; replace it when a
  // registered-deck store can retire collections.
  const hasRetirement = Boolean(
    connection.sqlite.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name = 'retired_at'").get(),
  );
  const row = connection.sqlite
    .prepare(`
      SELECT COALESCE(sum(lot.quantity), 0) AS owned,
        COALESCE(sum(CASE WHEN registration.deck_id IS NOT NULL THEN lot.quantity ELSE 0 END), 0) AS deckOwned
      FROM collection_source_heads head
      JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      LEFT JOIN named_collections collection ON collection.source_namespace = snapshot.source_namespace
      LEFT JOIN registered_decks registration ON registration.collection_id = collection.id
      WHERE ${hasRetirement ? "(collection.id IS NULL OR collection.retired_at IS NULL)" : "1"}
    `)
    .get() as {
    owned: number;
    deckOwned: number;
  };
  return { owned: row.owned, deckOwned: row.deckOwned, binderOwned: row.owned - row.deckOwned };
}

/**
 * Active copies per requested Oracle ID, either for one binder source or for
 * every active binder. Every requested ID is present and unheld IDs are 0.
 * Without a namespace, retired collections are excluded like the owned total.
 */
export function readOwnedCountsByOracle(
  connection: DatabaseConnection,
  oracleIds: readonly string[],
  sourceNamespace?: string,
): Map<string, number> {
  const counts = new Map(oracleIds.map((oracleId) => [oracleId, 0]));
  if (oracleIds.length === 0) return counts;
  const hasRetirement = Boolean(
    connection.sqlite.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name = 'retired_at'").get(),
  );
  const oracleId = lotCardSql("lot", connection.sqlite);
  const scope = sourceNamespace
    ? "snapshot.source_namespace = ?"
    : hasRetirement
      ? "(collection.id IS NULL OR collection.retired_at IS NULL)"
      : "1";
  const rows = connection.sqlite
    .prepare(`
      SELECT ${oracleId} AS oracleId, COALESCE(sum(lot.quantity), 0) AS quantity
      FROM collection_source_heads head
      JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      ${hasRetirement ? "LEFT JOIN named_collections collection ON collection.source_namespace = snapshot.source_namespace" : ""}
      WHERE ${scope} AND ${oracleId} IN (SELECT value FROM json_each(?))
      GROUP BY oracleId
    `)
    .all(...(sourceNamespace ? [sourceNamespace, JSON.stringify(oracleIds)] : [JSON.stringify(oracleIds)])) as Array<{
    oracleId: string;
    quantity: number;
  }>;
  for (const row of rows) counts.set(row.oracleId, row.quantity);
  return counts;
}
