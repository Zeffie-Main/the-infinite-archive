import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  canonicalNamedCollectionNameKey,
  maximumCapacityMatching,
  type DeckDocument,
  deckIdSchema,
  registeredDeckDisplayName,
  registeredDeckSourceNamespace,
  timestampSchema,
  uuidSchema,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { catalogForUserWrite } from "./catalog-user-write-context.js";
import { createDeck } from "./deck-store.js";
import { lotCardSql } from "./lot-card-identity.js";
import {
  hasInventoryLotFlags,
  hasMergedProxyState,
  lotMergedProxyStateSql,
  type LotProxyStatus,
  lotProxyStatus,
  lotSourceRowJsonSql,
} from "./lot-proxy-status.js";
import { createEmptyNamedCollection } from "./named-collection-schema.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import { type ChildDeckIdentity, materializeRegisteredDeckChildDocument } from "./registered-deck-document.js";
import { RegisteredDeckError } from "./registered-deck-error.js";
import {
  type DeckOwnedCopy,
  getRegisteredDeck,
  RegisteredDeckSchemaError,
  type RegisteredDeckSummary,
  readDeckOwnedCopies,
} from "./registered-deck-read.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";

export { deleteRegisteredDeckCollection } from "./registered-deck-collection-deletion.js";
export { RegisteredDeckError } from "./registered-deck-error.js";

function assertFacet(connection: DatabaseConnection): void {
  if (!hasRegisteredDeckFacet(connection.sqlite)) throw new RegisteredDeckSchemaError();
}

function timestamp(input: string | undefined): string {
  const value = input ?? new Date().toISOString();
  assert(timestampSchema.safeParse(value).success, "A registered-deck change needs an ISO timestamp with an offset");
  return value;
}

function uuid(input: string, label: string): string {
  assert(uuidSchema.safeParse(input).success, `${label} must be a UUID`);
  return input;
}

interface WritableCollection {
  collectionId: string;
  sourceNamespace: string;
  activeSnapshotId: string;
}

function writableCollection(
  connection: DatabaseConnection,
  collectionId: string,
  allowInternal: boolean,
): WritableCollection {
  const scope = resolveNamedCollectionScope(connection, collectionId, { allowInternal });
  if (scope.state === "unavailable") throw new RegisteredDeckSchemaError();
  if (scope.state === "not-found" || scope.activeSnapshotId === null) {
    throw new RegisteredDeckError("That collection is unavailable.", "collection-unavailable");
  }
  return {
    collectionId: scope.collectionId,
    sourceNamespace: scope.sourceNamespace,
    activeSnapshotId: scope.activeSnapshotId,
  };
}

function assertExpectedSnapshot(expected: string | null | undefined, actual: string): void {
  if (expected !== undefined && expected !== actual) {
    throw new RegisteredDeckError(
      `Collection changed since it was read (expected ${expected ?? "none"}, found ${actual}).`,
      "stale-collection",
    );
  }
}

export interface CollectionLotMove {
  lotId: string;
  quantity: number;
}

export interface MoveCollectionLotsInput {
  sourceCollectionId: string;
  destinationCollectionId: string;
  moves: readonly CollectionLotMove[];
  changedAt?: string;
  expectedSourceActiveSnapshotId?: string | null;
  expectedDestinationActiveSnapshotId?: string | null;
  /** Registered-deck collections are internal; a user-facing binder move never sets this. */
  allowInternalSource?: boolean;
  allowInternalDestination?: boolean;
}

export interface MoveCollectionLotsReport {
  sourceCollectionId: string;
  destinationCollectionId: string;
  sourceSnapshotId: string;
  destinationSnapshotId: string;
  moved: Array<{ lotId: string; quantity: number; newLotId: string }>;
}

function normalizeMoves(moves: readonly CollectionLotMove[]): CollectionLotMove[] {
  if (moves.length === 0) throw new RegisteredDeckError("A move needs at least one lot.", "invalid-copy");
  const seen = new Set<string>();
  return moves.map((move) => {
    const lotId = uuid(move.lotId, "Moved lot ID");
    if (seen.has(lotId))
      throw new RegisteredDeckError(`Lot ${lotId} appears more than once in the move.`, "invalid-copy");
    seen.add(lotId);
    if (!Number.isSafeInteger(move.quantity) || move.quantity < 1 || move.quantity > 1_000_000) {
      throw new RegisteredDeckError("Moved quantity must be a whole number from 1 through 1,000,000.", "invalid-copy");
    }
    return { lotId, quantity: move.quantity };
  });
}

const lotFactColumns = `oracle_id, printing_id, finish, condition, language, source_kind, import_batch_id,
  import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at`;

export function prepareCopyLotFacts(connection: DatabaseConnection) {
  const copyProxyColumn = hasMergedProxyState(connection.sqlite) ? ", merged_proxy_state" : "";
  const copyFlagColumns = hasInventoryLotFlags(connection.sqlite) ? ", signed, altered, misprint" : "";
  const columns = lotFactColumns + copyFlagColumns + copyProxyColumn;
  const copy = connection.sqlite.prepare(`
    INSERT INTO inventory_lots (id, source_namespace, quantity, ${columns})
    SELECT ?, ?, ?, ${columns} FROM inventory_lots WHERE id = ?
  `);
  return (sourceLotId: string, newLotId: string, quantity: number, sourceNamespace: string): void => {
    const changes = copy.run(newLotId, sourceNamespace, quantity, sourceLotId).changes;
    assert.equal(changes, 1, "Moved source lot is absent");
  };
}

export function insertSnapshot(
  connection: DatabaseConnection,
  namespace: string,
  previousSnapshotId: string,
  at: string,
): string {
  const snapshotId = randomUUID();
  connection.sqlite
    .prepare(`
      INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
      VALUES (?, ?, ?, NULL, 'manual-edit', ?)
    `)
    .run(snapshotId, namespace, previousSnapshotId, at);
  return snapshotId;
}

export function setSourceHead(connection: DatabaseConnection, namespace: string, snapshotId: string, at: string): void {
  connection.sqlite
    .prepare(`
      INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)
      ON CONFLICT (source_namespace) DO UPDATE SET active_snapshot_id = excluded.active_snapshot_id
    `)
    .run(namespace, snapshotId);
  connection.sqlite.prepare("UPDATE collection_sources SET updated_at = ? WHERE namespace = ?").run(at, namespace);
}

/**
 * Moves exact-fact copies out of one collection and into another in one
 * transaction. A partial source lot leaves an exact-fact remainder; the moved
 * quantity becomes a new destination lot. Nothing is mutated in place and no
 * move identity is tracked across locations (decision M7).
 */
export function moveCollectionLots(
  connection: DatabaseConnection,
  input: MoveCollectionLotsInput,
): MoveCollectionLotsReport {
  assertFacet(connection);
  const changedAt = timestamp(input.changedAt);
  const moves = normalizeMoves(input.moves);
  if (input.sourceCollectionId === input.destinationCollectionId) {
    throw new RegisteredDeckError("A move needs two different collections.", "invalid-destination");
  }
  const apply = connection.sqlite.transaction(() => {
    const source = writableCollection(connection, input.sourceCollectionId, input.allowInternalSource ?? false);
    const destination = writableCollection(
      connection,
      input.destinationCollectionId,
      input.allowInternalDestination ?? false,
    );
    assertExpectedSnapshot(input.expectedSourceActiveSnapshotId, source.activeSnapshotId);
    assertExpectedSnapshot(input.expectedDestinationActiveSnapshotId, destination.activeSnapshotId);
    const movedLotIds = JSON.stringify(moves.map((move) => move.lotId));
    const quantities = new Map(
      (
        connection.sqlite
          .prepare(`
            SELECT lot.id AS lotId, lot.quantity, lot.source_namespace AS sourceNamespace
            FROM collection_snapshot_lots member
            JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
            WHERE member.snapshot_id = ? AND member.inventory_lot_id IN (SELECT value FROM json_each(?))
          `)
          .all(source.activeSnapshotId, movedLotIds) as {
          lotId: string;
          quantity: number;
          sourceNamespace: string;
        }[]
      ).map((row) => [row.lotId, row]),
    );
    for (const move of moves) {
      const row = quantities.get(move.lotId);
      if (!row) {
        throw new RegisteredDeckError(
          `Lot ${move.lotId} is not in the source collection's active snapshot.`,
          "invalid-copy",
        );
      }
      assert.equal(row.sourceNamespace, source.sourceNamespace, "Source lot belongs to another collection");
      if (move.quantity > row.quantity) {
        throw new RegisteredDeckError(
          `Moved quantity for lot ${move.lotId} exceeds its current quantity.`,
          "invalid-copy",
        );
      }
    }

    const copyLotFacts = prepareCopyLotFacts(connection);
    const sourceSnapshotId = insertSnapshot(connection, source.sourceNamespace, source.activeSnapshotId, changedAt);
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots
        WHERE snapshot_id = ? AND inventory_lot_id NOT IN (SELECT value FROM json_each(?))
      `)
      .run(sourceSnapshotId, source.activeSnapshotId, movedLotIds);
    for (const move of moves) {
      const remaining = quantities.get(move.lotId)!.quantity - move.quantity;
      if (remaining === 0) continue;
      const remainderId = randomUUID();
      copyLotFacts(move.lotId, remainderId, remaining, source.sourceNamespace);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(sourceSnapshotId, remainderId);
    }
    setSourceHead(connection, source.sourceNamespace, sourceSnapshotId, changedAt);

    const destinationSnapshotId = insertSnapshot(
      connection,
      destination.sourceNamespace,
      destination.activeSnapshotId,
      changedAt,
    );
    connection.sqlite
      .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?
      `)
      .run(destinationSnapshotId, destination.activeSnapshotId);
    const moved: MoveCollectionLotsReport["moved"] = [];
    for (const move of moves) {
      const newLotId = randomUUID();
      copyLotFacts(move.lotId, newLotId, move.quantity, destination.sourceNamespace);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(destinationSnapshotId, newLotId);
      moved.push({ lotId: move.lotId, quantity: move.quantity, newLotId });
    }
    setSourceHead(connection, destination.sourceNamespace, destinationSnapshotId, changedAt);
    return {
      sourceCollectionId: source.collectionId,
      destinationCollectionId: destination.collectionId,
      sourceSnapshotId,
      destinationSnapshotId,
      moved,
    };
  });
  return apply.immediate();
}

function assertDeckVersion(connection: DatabaseConnection, deckId: string, versionId: string): void {
  if (!connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(deckId)) {
    throw new RegisteredDeckError("Deck document is absent.", "deck-not-found");
  }
  if (!connection.sqlite.prepare("SELECT 1 FROM deck_versions WHERE deck_id = ? AND id = ?").get(deckId, versionId)) {
    throw new RegisteredDeckError("The built deck version does not belong to this deck.", "version-not-found");
  }
}

interface DeckRequirementEntry {
  identityState: string;
  oracleId: string | null;
  printingState: string;
  printingId: string | null;
  finishState: string | null;
  finish: string | null;
  quantity: number;
}

interface SelectedLotFacts {
  lotId: string;
  oracleId: string | null;
  printingId: string | null;
  finish: string | null;
  language: string | null;
  proxy: LotProxyStatus;
  oracleName: string | null;
  printingName: string | null;
}

function deckRequirementEntries(connection: DatabaseConnection, versionId: string): DeckRequirementEntry[] {
  return connection.sqlite
    .prepare(`
      SELECT identity_state AS identityState, oracle_id AS oracleId, printing_state AS printingState,
        printing_id AS printingId, finish_state AS finishState, finish, quantity
      FROM deck_entries WHERE version_id = ? ORDER BY entry_id
    `)
    .all(versionId) as DeckRequirementEntry[];
}

function documentRequirementEntries(document: DeckDocument): DeckRequirementEntry[] {
  return document.version.entries.map((entry) => ({
    identityState: entry.identity.state,
    oracleId: entry.identity.state === "known" ? entry.identity.oracleId : null,
    printingState: entry.printing.state,
    printingId: entry.printing.state === "printing" ? entry.printing.printingId : null,
    finishState: entry.printing.state === "printing" ? entry.printing.finish.state : null,
    finish:
      entry.printing.state === "printing" && entry.printing.finish.state === "exact"
        ? entry.printing.finish.value
        : null,
    quantity: entry.quantity,
  }));
}

function entryMatchesLot(entry: DeckRequirementEntry, lot: SelectedLotFacts, useSpecifiedVersions: boolean): boolean {
  return (
    entry.identityState === "known" &&
    entry.oracleId === lot.oracleId &&
    (!useSpecifiedVersions || entry.printingState !== "printing" || entry.printingId === lot.printingId) &&
    (!useSpecifiedVersions || entry.finishState !== "exact" || entry.finish === lot.finish)
  );
}

function describeLot(lot: SelectedLotFacts): string {
  const name = lot.oracleName ?? lot.printingName ?? "Unknown card",
    oracle = lot.oracleId ?? "unknown",
    printing = lot.printingId ?? "unknown";
  return `${name} (lot ${lot.lotId}, Oracle ${oracle}, printing ${printing})`;
}

/**
 * The reviewed selection is only meaningful for copies the built deck actually
 * requires: every selected lot must match a known entry, and the quantity
 * distributed over matching entries may not exceed each entry's requirement.
 * Retained copies reserve capacity first: exact locks, then Oracle identity.
 * That reservation does not certify an unknown finish or alternate printing as
 * satisfying a hard lock. New selections must satisfy the reviewed lock policy.
 * Lots carry no entry identity after the move.
 */
function assertLotsFitEntries(
  connection: DatabaseConnection,
  entries: readonly DeckRequirementEntry[],
  lots: readonly CollectionLotMove[],
  context: string,
  existing: readonly CollectionLotMove[] = [],
  useSpecifiedVersions = true,
  languages: readonly string[] | null = null,
  allowProxies?: boolean,
): void {
  if (lots.length === 0) return;
  const all = [
    ...existing.map((lot) => ({ ...lot, required: false })),
    ...lots.map((lot) => ({ ...lot, required: true })),
  ];
  const oracleSql = lotCardSql("lot", connection.sqlite);
  const rows = (
    connection.sqlite
      .prepare(`
      SELECT lot.id AS lotId, ${oracleSql} AS oracleId, lot.printing_id AS printingId, lot.finish,
        lot.language, ${lotSourceRowJsonSql("lot")} AS sourceRowJson,
        ${lotMergedProxyStateSql("lot", connection.sqlite)} AS mergedProxyState
      FROM inventory_lots lot
      WHERE lot.id IN (SELECT value FROM json_each(?))
    `)
      .all(JSON.stringify(all.map((lot) => lot.lotId))) as Array<
      Omit<SelectedLotFacts, "proxy"> & { sourceRowJson: string | null; mergedProxyState: unknown }
    >
  ).map(({ sourceRowJson, mergedProxyState, ...row }) => ({
    ...row,
    proxy: lotProxyStatus(sourceRowJson, mergedProxyState),
  }));
  const names = catalogForUserWrite(connection)
    .sqlite.prepare(`
    SELECT printing.printing_id AS printingId, printing.name AS printingName, oracle.name AS oracleName
    FROM printings printing LEFT JOIN oracle_cards oracle ON oracle.oracle_id = printing.oracle_id
    WHERE printing.printing_id IN (SELECT value FROM json_each(?))
  `)
    .all(JSON.stringify(rows.map((row) => row.printingId))) as Pick<
    SelectedLotFacts,
    "printingId" | "printingName" | "oracleName"
  >[];
  const namesByPrinting = new Map(names.map((row) => [row.printingId, row]));
  for (const row of rows) Object.assign(row, namesByPrinting.get(row.printingId));
  const byId = new Map(rows.map((row) => [row.lotId, row]));
  const remaining = entries.map((entry) => entry.quantity);
  const allocation = all
    .map((lot) => {
      const row = byId.get(lot.lotId);
      if (!row) throw new RegisteredDeckError(`Selected lot ${lot.lotId} is absent.`, "invalid-copy");
      return { row, quantity: lot.quantity, required: lot.required };
    })
    .sort((left, right) => left.row.lotId.localeCompare(right.row.lotId));
  const allocate = (pool: typeof allocation, strict: boolean, tier?: "exact-finish" | "any-finish"): number[] => {
    const pairs = entries.flatMap((entry, demand) =>
      pool.flatMap((lot, index) =>
        entryMatchesLot(entry, lot.row, strict) &&
        (!tier || (entry.printingState === "printing" && (entry.finishState === "exact") === (tier === "exact-finish")))
          ? [{ demand, pool: index }]
          : [],
      ),
    );
    const matched = maximumCapacityMatching(
      remaining,
      pool.map((lot) => lot.quantity),
      pairs,
    );
    const totals = pool.map(() => 0);
    pairs.forEach((pair, index) => {
      remaining[pair.demand]! -= matched[index]!;
      totals[pair.pool]! += matched[index]!;
    });
    return totals;
  };
  let retained = allocation.filter((lot) => !lot.required);
  for (const tier of ["exact-finish", "any-finish"] as const) {
    const matched = allocate(retained, true, tier);
    retained = retained.map((lot, index) => ({ ...lot, quantity: lot.quantity - matched[index]! }));
  }
  allocate(retained, false);
  const selected = allocation.filter((lot) => lot.required);
  // Matching options are reviewed with the copies: a selected lot the planner
  // could not have offered under the same language/proxy rules is refused before
  // any move, so preview and writer eligibility cannot drift apart.
  if (languages !== null) {
    const refused = selected.filter((lot) => lot.row.language === null || !languages.includes(lot.row.language));
    if (refused.length > 0) {
      throw new RegisteredDeckError(
        `Selected cards do not match the language filter: ${refused
          .slice(0, 10)
          .map((lot) => describeLot(lot.row))
          .join("; ")}.`,
        "invalid-copy",
      );
    }
  }
  if (allowProxies === false) {
    const refused = selected.filter((lot) => lot.row.proxy.state !== "known" || lot.row.proxy.value);
    if (refused.length > 0) {
      throw new RegisteredDeckError(
        `Selected cards are not confirmed non-proxy: ${refused
          .slice(0, 10)
          .map((lot) => describeLot(lot.row))
          .join("; ")}.`,
        "invalid-copy",
      );
    }
  }
  const unmatched = selected
    .filter((lot) => !entries.some((entry) => entryMatchesLot(entry, lot.row, useSpecifiedVersions)))
    .map((lot) => describeLot(lot.row));
  if (unmatched.length > 0) {
    throw new RegisteredDeckError(
      `Selected cards are not in the ${context}: ${unmatched.slice(0, 10).join("; ")}.`,
      "unmatched-copies",
    );
  }
  const matched = allocate(selected, useSpecifiedVersions);
  for (const [index, lot] of selected.entries()) {
    if (matched[index] !== lot.quantity) {
      throw new RegisteredDeckError(
        `Selected quantity for ${describeLot(lot.row)} exceeds the ${context} requirement (${lot.quantity} selected, ${matched[index]} available).`,
        "invalid-copy",
      );
    }
  }
}

function deckOwnedCollectionId(connection: DatabaseConnection, deckId: string): string | undefined {
  return connection.sqlite
    .prepare("SELECT id FROM named_collections WHERE source_namespace = ?")
    .pluck()
    .get(registeredDeckSourceNamespace(deckId)) as string | undefined;
}

function ensureDeckOwnedCollection(connection: DatabaseConnection, deckId: string, at: string): string {
  const namespace = registeredDeckSourceNamespace(deckId);
  const existing = deckOwnedCollectionId(connection, deckId);
  if (existing) {
    const activeSnapshotId = connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(namespace) as string | undefined;
    if (!activeSnapshotId) {
      throw new RegisteredDeckError("The deck-owned collection is unavailable.", "collection-unavailable");
    }
    const cards = Number(
      connection.sqlite
        .prepare("SELECT count(*) FROM collection_snapshot_lots WHERE snapshot_id = ?")
        .pluck()
        .get(activeSnapshotId),
    );
    if (cards > 0) {
      throw new RegisteredDeckError(
        "The deck-owned collection still has cards; disassemble the deck before registering it.",
        "collection-not-empty",
      );
    }
    return existing;
  }
  const collectionId = randomUUID();
  const displayName = registeredDeckDisplayName(deckId);
  const snapshotId = randomUUID();
  connection.sqlite
    .prepare(
      "INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at) VALUES (?, 'manual', ?, ?)",
    )
    .run(namespace, at, at);
  connection.sqlite
    .prepare(`
      INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
      VALUES (?, ?, NULL, NULL, 'manual-edit', ?)
    `)
    .run(snapshotId, namespace, at);
  connection.sqlite
    .prepare("INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)")
    .run(namespace, snapshotId);
  connection.sqlite
    .prepare(`
      INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(collectionId, namespace, displayName, canonicalNamedCollectionNameKey(displayName), at, at);
  return collectionId;
}

export interface RegisteredDeckCopySelection {
  collectionId: string;
  expectedActiveSnapshotId?: string | null;
  lots: readonly CollectionLotMove[];
}

export interface RegisterDeckInput {
  deckId: string;
  builtVersionId: string;
  selections?: readonly RegisteredDeckCopySelection[];
  registeredAt?: string;
  useSpecifiedVersions?: boolean;
  languages?: readonly string[] | null;
  allowProxies?: boolean;
}

function normalizedSelections(selections: readonly RegisteredDeckCopySelection[]): RegisteredDeckCopySelection[] {
  const seen = new Set<string>();
  return selections.filter((selection) => {
    if (!uuidSchema.safeParse(selection.collectionId).success) {
      throw new RegisteredDeckError("A source collection ID must be a UUID.", "collection-unavailable");
    }
    if (selection.lots.length === 0) return false;
    if (seen.has(selection.collectionId)) {
      throw new RegisteredDeckError("A source collection appears more than once in the selection.", "invalid-copy");
    }
    seen.add(selection.collectionId);
    return true;
  });
}

function registeredDeckForCollection(connection: DatabaseConnection, collectionId: string): string | undefined {
  return connection.sqlite
    .prepare("SELECT deck_id FROM registered_decks WHERE collection_id = ?")
    .pluck()
    .get(collectionId) as string | undefined;
}

/**
 * One reviewed source selection. A registered deck's own collection is taken
 * through the take path so the source deck stays registered with its remainder;
 * a binder is an ordinary move.
 */
function moveReviewedSelection(
  connection: DatabaseConnection,
  targetDeckId: string,
  selection: RegisteredDeckCopySelection,
  at: string,
  options: { useSpecifiedVersions: boolean; languages: readonly string[] | null; allowProxies?: boolean },
): void {
  const sourceDeckId = registeredDeckForCollection(connection, selection.collectionId);
  if (sourceDeckId) {
    if (sourceDeckId === targetDeckId)
      throw new RegisteredDeckError("A deck cannot take copies from itself.", "invalid-destination");
    takeRegisteredDeckCards(connection, {
      sourceDeckId,
      targetDeckId,
      moves: selection.lots,
      changedAt: at,
      ...(selection.expectedActiveSnapshotId !== undefined
        ? { expectedSourceActiveSnapshotId: selection.expectedActiveSnapshotId }
        : {}),
      useSpecifiedVersions: options.useSpecifiedVersions,
      languages: options.languages,
      ...(options.allowProxies !== undefined ? { allowProxies: options.allowProxies } : {}),
    });
    return;
  }
  moveCollectionLots(connection, {
    sourceCollectionId: selection.collectionId,
    destinationCollectionId: getRegisteredDeck(connection, targetDeckId)!.collectionId,
    moves: selection.lots,
    changedAt: at,
    ...(selection.expectedActiveSnapshotId !== undefined
      ? { expectedSourceActiveSnapshotId: selection.expectedActiveSnapshotId }
      : {}),
    allowInternalDestination: true,
  });
}

/**
 * First registration: create the deck's one stable collection and move the
 * reviewed owned copies into it. A deck with no owned copy still registers with
 * an empty collection; missing deck entries never create a lot. A registered
 * source deck keeps its registration and loses only the reviewed copies.
 */
export function registerDeck(connection: DatabaseConnection, input: RegisterDeckInput): RegisteredDeckSummary {
  assertFacet(connection);
  const deckId = uuid(input.deckId, "Deck ID"),
    builtVersionId = uuid(input.builtVersionId, "Built version ID"),
    registeredAt = timestamp(input.registeredAt),
    selections = normalizedSelections(input.selections ?? []),
    languages = input.languages ?? null;
  const register = connection.sqlite.transaction(() => {
    assertDeckVersion(connection, deckId, builtVersionId);
    if (getRegisteredDeck(connection, deckId)) {
      throw new RegisteredDeckError("Deck is already registered.", "already-registered");
    }
    assertLotsFitEntries(
      connection,
      deckRequirementEntries(connection, builtVersionId),
      selections.flatMap((selection) => selection.lots),
      "built deck version",
      [],
      input.useSpecifiedVersions,
      languages,
      input.allowProxies,
    );
    const collectionId = ensureDeckOwnedCollection(connection, deckId, registeredAt);
    // Insert the registration before any take so a registered source can be
    // validated against this deck as a registered target in the same transaction.
    connection.sqlite
      .prepare(
        "INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id) VALUES (?, ?, ?, ?)",
      )
      .run(deckId, collectionId, registeredAt, builtVersionId);
    for (const selection of selections) {
      moveReviewedSelection(connection, deckId, selection, registeredAt, {
        useSpecifiedVersions: input.useSpecifiedVersions ?? true,
        languages,
        ...(input.allowProxies !== undefined ? { allowProxies: input.allowProxies } : {}),
      });
    }
    const summary = getRegisteredDeck(connection, deckId);
    assert(summary, "Registered deck row is absent after registration");
    return summary;
  });
  return register.immediate();
}

export interface UpdateRegisteredDeckInput {
  deckId: string;
  builtVersionId: string;
  selections?: readonly RegisteredDeckCopySelection[];
  changedAt?: string;
  expectedDestinationActiveSnapshotId?: string | null;
  useSpecifiedVersions?: boolean;
  languages?: readonly string[] | null;
  allowProxies?: boolean;
}

/**
 * Rebinds the built version and adds newly selected owned copies. Existing
 * deck-owned copies are never removed here; removing them is a disassemble.
 */
export function updateRegisteredDeck(
  connection: DatabaseConnection,
  input: UpdateRegisteredDeckInput,
): RegisteredDeckSummary {
  assertFacet(connection);
  const deckId = uuid(input.deckId, "Deck ID"),
    builtVersionId = uuid(input.builtVersionId, "Built version ID"),
    changedAt = timestamp(input.changedAt),
    selections = normalizedSelections(input.selections ?? []),
    languages = input.languages ?? null;
  const update = connection.sqlite.transaction(() => {
    const registration = getRegisteredDeck(connection, deckId);
    if (!registration) throw new RegisteredDeckError("Deck is not registered.", "not-registered");
    assertDeckVersion(connection, deckId, builtVersionId);
    assertLotsFitEntries(
      connection,
      deckRequirementEntries(connection, builtVersionId),
      selections.flatMap((selection) => selection.lots),
      "built deck version",
      readDeckOwnedCopies(connection, deckId).map((lot) => ({ lotId: lot.lotId, quantity: lot.quantity })),
      input.useSpecifiedVersions,
      languages,
      input.allowProxies,
    );
    // Every selection moves into the same collection, whose head advances after
    // the first move. Check the reviewed head once, then let the moves proceed.
    if (input.expectedDestinationActiveSnapshotId !== undefined) {
      const destination = writableCollection(connection, registration.collectionId, true);
      assertExpectedSnapshot(input.expectedDestinationActiveSnapshotId, destination.activeSnapshotId);
    }
    // Rebind before any take so a registered source is validated against the
    // version the review named, not the previous built version.
    connection.sqlite
      .prepare("UPDATE registered_decks SET built_version_id = ? WHERE deck_id = ?")
      .run(builtVersionId, deckId);
    for (const selection of selections) {
      moveReviewedSelection(connection, deckId, selection, changedAt, {
        useSpecifiedVersions: input.useSpecifiedVersions ?? true,
        languages,
        ...(input.allowProxies !== undefined ? { allowProxies: input.allowProxies } : {}),
      });
    }
    return getRegisteredDeck(connection, deckId)!;
  });
  return update.immediate();
}

export interface TakeRegisteredDeckCardsInput {
  sourceDeckId: string;
  targetDeckId: string;
  moves: readonly CollectionLotMove[];
  changedAt?: string;
  expectedSourceActiveSnapshotId?: string | null;
  expectedTargetActiveSnapshotId?: string | null;
  useSpecifiedVersions?: boolean;
  languages?: readonly string[] | null;
  allowProxies?: boolean;
}

export interface TakeRegisteredDeckCardsReport {
  movedQuantity: number;
  source: RegisteredDeckSummary;
  target: RegisteredDeckSummary;
}

/**
 * Takes copies from one registered deck's collection into another. The source
 * deck stays registered with its saved version and simply loses the copy, so
 * its agreement reports the shortfall.
 */
export function takeRegisteredDeckCards(
  connection: DatabaseConnection,
  input: TakeRegisteredDeckCardsInput,
): TakeRegisteredDeckCardsReport {
  assertFacet(connection);
  const sourceDeckId = uuid(input.sourceDeckId, "Source deck ID"),
    targetDeckId = uuid(input.targetDeckId, "Target deck ID"),
    changedAt = timestamp(input.changedAt);
  if (sourceDeckId === targetDeckId) {
    throw new RegisteredDeckError("A deck cannot take copies from itself.", "invalid-destination");
  }
  const take = connection.sqlite.transaction(() => {
    const source = getRegisteredDeck(connection, sourceDeckId);
    const target = getRegisteredDeck(connection, targetDeckId);
    if (!source) throw new RegisteredDeckError("Source deck is not registered.", "not-registered");
    if (!target) throw new RegisteredDeckError("Target deck is not registered.", "not-registered");
    assertLotsFitEntries(
      connection,
      deckRequirementEntries(connection, target.builtVersionId),
      input.moves,
      "target deck version",
      readDeckOwnedCopies(connection, targetDeckId).map((lot) => ({ lotId: lot.lotId, quantity: lot.quantity })),
      input.useSpecifiedVersions,
      input.languages ?? null,
      input.allowProxies,
    );
    moveCollectionLots(connection, {
      sourceCollectionId: source.collectionId,
      destinationCollectionId: target.collectionId,
      moves: input.moves,
      changedAt,
      ...(input.expectedSourceActiveSnapshotId !== undefined
        ? { expectedSourceActiveSnapshotId: input.expectedSourceActiveSnapshotId }
        : {}),
      ...(input.expectedTargetActiveSnapshotId !== undefined
        ? { expectedDestinationActiveSnapshotId: input.expectedTargetActiveSnapshotId }
        : {}),
      allowInternalSource: true,
      allowInternalDestination: true,
    });
    return {
      movedQuantity: input.moves.reduce((total, move) => total + move.quantity, 0),
      source: getRegisteredDeck(connection, sourceDeckId)!,
      target: getRegisteredDeck(connection, targetDeckId)!,
    };
  });
  return take.immediate();
}

export type RegisteredDeckDisassembleDestination =
  | { mode: "move"; collectionId: string; expectedActiveSnapshotId?: string | null }
  | { mode: "move-new"; displayName: string }
  /** The child document is materialized from the current owned copies inside the write transaction. */
  | { mode: "new-deck"; title: string; identity: ChildDeckIdentity }
  | { mode: "delete" };

export interface DisassembleRegisteredDeckInput {
  deckId: string;
  destination: RegisteredDeckDisassembleDestination;
  changedAt?: string;
  /** The card count the dialog showed; a mismatch means act on nothing. */
  expectedCopyCount?: number;
}

export interface DisassembleRegisteredDeckReport {
  deckId: string;
  collectionId: string;
  releasedQuantity: number;
  mode: RegisteredDeckDisassembleDestination["mode"];
  destinationCollectionId?: string;
  newDeckId?: string;
}

function clearCollectionSnapshot(connection: DatabaseConnection, collection: WritableCollection, at: string): void {
  const snapshotId = insertSnapshot(connection, collection.sourceNamespace, collection.activeSnapshotId, at);
  setSourceHead(connection, collection.sourceNamespace, snapshotId, at);
}

/**
 * The only way out of a registration: move every own copy to a binder, build a
 * new deck from them, or remove current ownership (no purge, no tombstone, no
 * move record). The deck document and its empty collection stay so the deck can
 * register again or be deleted later.
 */
export function disassembleRegisteredDeck(
  connection: DatabaseConnection,
  input: DisassembleRegisteredDeckInput,
): DisassembleRegisteredDeckReport {
  assertFacet(connection);
  const deckId = uuid(input.deckId, "Deck ID"),
    changedAt = timestamp(input.changedAt);
  const disassemble = connection.sqlite.transaction(() => {
    const registration = getRegisteredDeck(connection, deckId);
    if (!registration) throw new RegisteredDeckError("Deck is not registered.", "not-registered");
    const collection = writableCollection(connection, registration.collectionId, true);
    const owned = readDeckOwnedCopies(connection, deckId);
    const releasedQuantity = owned.reduce((total, lot) => total + lot.quantity, 0);
    if (input.expectedCopyCount !== undefined && input.expectedCopyCount !== releasedQuantity) {
      throw new RegisteredDeckError(
        `The deck's cards changed since the dialog opened (expected ${input.expectedCopyCount}, found ${releasedQuantity}).`,
        "stale-copy-count",
      );
    }
    const moves = owned.map((lot) => ({ lotId: lot.lotId, quantity: lot.quantity }));
    let destinationCollectionId: string | undefined, newDeckId: string | undefined;
    switch (input.destination.mode) {
      case "move":
      case "move-new": {
        let destination: WritableCollection;
        if (input.destination.mode === "move-new") {
          // "Unfiled" is created only when there is something to move, in the
          // same transaction, so a zero-copy disassembly leaves no empty binder.
          if (moves.length === 0) break;
          const collectionId = randomUUID();
          createEmptyNamedCollection(connection.sqlite, {
            collectionId,
            sourceNamespace: `collection-${collectionId}`,
            snapshotId: randomUUID(),
            displayName: input.destination.displayName,
            createdAt: changedAt,
          });
          destinationCollectionId = collectionId;
          destination = writableCollection(connection, collectionId, false);
        } else {
          destinationCollectionId = uuid(input.destination.collectionId, "Destination collection ID");
          destination = writableCollection(connection, destinationCollectionId, false);
          assertExpectedSnapshot(input.destination.expectedActiveSnapshotId, destination.activeSnapshotId);
        }
        if (moves.length > 0) {
          moveCollectionLots(connection, {
            sourceCollectionId: registration.collectionId,
            destinationCollectionId: destination.collectionId,
            moves,
            changedAt,
            expectedDestinationActiveSnapshotId: destination.activeSnapshotId,
            expectedSourceActiveSnapshotId: collection.activeSnapshotId,
            allowInternalSource: true,
            allowInternalDestination: false,
          });
        }
        break;
      }
      case "new-deck": {
        // Materialize after the transaction opened and read the current owned
        // copies, so a stale request cannot carry a short child decklist.
        const document = materializeRegisteredDeckChildDocument(
          connection,
          deckIdSchema.parse(deckId),
          input.destination.title,
          input.destination.identity,
        );
        newDeckId = document.deckId;
        if (newDeckId === deckId) {
          throw new RegisteredDeckError("A new deck needs its own identity.", "invalid-destination");
        }
        // Refuse before any write when an owned copy has no place in the new
        // document, or when the document asks for fewer copies than it owns.
        assertLotsFitEntries(connection, documentRequirementEntries(document), moves, "new deck");
        createDeck(connection, document);
        registerDeck(connection, {
          deckId: newDeckId,
          builtVersionId: document.version.versionId,
          registeredAt: changedAt,
        });
        if (moves.length > 0) {
          takeRegisteredDeckCards(connection, {
            sourceDeckId: deckId,
            targetDeckId: newDeckId,
            moves,
            changedAt,
            expectedSourceActiveSnapshotId: collection.activeSnapshotId,
          });
        }
        destinationCollectionId = getRegisteredDeck(connection, newDeckId)!.collectionId;
        break;
      }
      case "delete":
        if (moves.length > 0) clearCollectionSnapshot(connection, collection, changedAt);
        break;
    }
    connection.sqlite.prepare("DELETE FROM registered_decks WHERE deck_id = ?").run(deckId);
    return {
      deckId,
      collectionId: registration.collectionId,
      releasedQuantity,
      mode: input.destination.mode,
      ...(destinationCollectionId ? { destinationCollectionId } : {}),
      ...(newDeckId ? { newDeckId } : {}),
    };
  });
  return disassemble.immediate();
}

export type { DeckOwnedCopy, RegisteredDeckSummary };
