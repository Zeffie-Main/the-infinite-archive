import { createHash } from "node:crypto";
import {
  type BuildabilityLot,
  compareDeckBuildability,
  type DeckBuildabilityInput,
  deckIdSchema,
  registeredDeckSourceNamespace,
  type DeckDocument,
  type DeckEntry,
  deckVersionIdSchema,
  type CollectionLocationCards,
  collectionLocationCardsQuerySchema,
  collectionLocationCardsSchema,
  type CollectionLocationCardsQuery,
  type CollectionLocationOverview,
  collectionLocationOverviewSchema,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { readBuildabilityBasicFacts } from "./deck-buildability-facts.js";
import { getActiveDeck, getDeckVersion } from "./deck-store.js";
import { lotCardSql } from "./lot-card-identity.js";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { listNamedCollectionIdentities } from "./named-collection-schema.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import {
  assertCollectionConservation,
  getRegisteredDeck,
  listRegisteredDecks,
  readCollectionOwnedTotals,
} from "./registered-deck-read.js";

/** Read-time disagreement between a location and the active collection ownership. */
export class RegisteredDeckLocationIntegrityError extends Error {
  readonly code = "registered-deck-location-integrity";
  constructor(
    message = "Copy locations could not be verified against the active collection. Your cards are unchanged.",
  ) {
    super(message);
    this.name = "RegisteredDeckLocationIntegrityError";
  }
}

export type RegisteredDeckFacetScope =
  | {
      state: "available";
      /** Public location identity: a binder collection id or a registered deck id. */
      publicId: string;
      kind: "binder" | "registered-deck";
      displayName: string;
      /** Underlying named collection that owns the active snapshot. */
      collectionId: string;
      sourceNamespace: string;
      activeSnapshotId: string | null;
    }
  | { state: "not-found" };

export interface RegisteredDeckFacetLot {
  lotId: string;
  oracleId: BuildabilityLot["oracleId"];
  printingId: BuildabilityLot["printingId"];
  finish: BuildabilityLot["finish"];
  language: string | null;
  quantity: number;
  setCode?: string;
  collectorNumber?: string;
  proxy: BuildabilityLot["proxy"];
}

/**
 * Resolve one location on the copy-owned model. A deck's own collection is
 * internal, so only the registered-deck read may opt into it; every binder stays
 * a public named collection.
 */
export function resolveRegisteredDeckFacetScope(
  connection: DatabaseConnection,
  publicId: unknown,
): RegisteredDeckFacetScope {
  const named = resolveNamedCollectionScope(connection, publicId);
  if (named.state === "unavailable") throw new RegisteredDeckLocationIntegrityError();
  if (named.state === "available")
    return {
      state: "available",
      publicId: named.collectionId,
      kind: "binder",
      displayName: named.displayName,
      collectionId: named.collectionId,
      sourceNamespace: named.sourceNamespace,
      activeSnapshotId: named.activeSnapshotId,
    };
  const registrationId = deckIdSchema.safeParse(publicId);
  if (!registrationId.success) return { state: "not-found" };
  const registration = getRegisteredDeck(connection, registrationId.data);
  if (!registration) return { state: "not-found" };
  const current = getActiveDeck(connection, registrationId.data);
  const own = resolveNamedCollectionScope(connection, registration.collectionId, { allowInternal: true });
  if (
    !current ||
    own.state !== "available" ||
    own.sourceNamespace !== registeredDeckSourceNamespace(registrationId.data)
  )
    throw new RegisteredDeckLocationIntegrityError();
  return {
    state: "available",
    publicId: registrationId.data,
    kind: "registered-deck",
    displayName: current.version.title,
    collectionId: registration.collectionId,
    sourceNamespace: own.sourceNamespace,
    activeSnapshotId: own.activeSnapshotId,
  };
}

export type RegisteredDeckFacetLots =
  | { state: "available"; lots: RegisteredDeckFacetLot[] }
  | { state: "unavailable"; reason: "inventory-too-large" };

/**
 * Active-head lots only. Historical snapshots keep their rows and are never
 * counted here, and every lot must belong to the resolved source. A valid
 * location over the read limit is unavailable, not corrupt.
 */
export function readRegisteredDeckFacetLots(
  connection: DatabaseConnection,
  scope: Extract<RegisteredDeckFacetScope, { state: "available" }>,
): RegisteredDeckFacetLots {
  if (scope.activeSnapshotId === null) return { state: "available", lots: [] };
  const rows = connection.sqlite
    .prepare(`
      SELECT lot.id AS lotId, ${lotCardSql("lot", connection.sqlite)} AS oracleId,
        lot.printing_id AS printingId, lot.finish, lot.language, lot.quantity,
        lot.source_namespace AS sourceNamespace, printing.set_code AS setCode,
        printing.collector_number AS collectorNumber, ${lotSourceRowJsonSql("lot")} AS sourceRowJson,
        ${lotMergedProxyStateSql("lot", connection.sqlite)} AS mergedProxyState
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      LEFT JOIN printings printing ON printing.printing_id = lot.printing_id
      WHERE member.snapshot_id = ?
      ORDER BY lot.id
      LIMIT 20001
    `)
    .all(scope.activeSnapshotId) as Array<{
    lotId: string;
    oracleId: RegisteredDeckFacetLot["oracleId"];
    printingId: RegisteredDeckFacetLot["printingId"];
    finish: RegisteredDeckFacetLot["finish"];
    language: string | null;
    quantity: number;
    sourceNamespace: string;
    setCode: string | null;
    collectorNumber: string | null;
    sourceRowJson: string | null;
    mergedProxyState: unknown;
  }>;
  if (rows.length > 20000) return { state: "unavailable", reason: "inventory-too-large" };
  return {
    state: "available",
    lots: rows.map((row) => {
      if (row.sourceNamespace !== scope.sourceNamespace) throw new RegisteredDeckLocationIntegrityError();
      return {
        lotId: row.lotId,
        oracleId: row.oracleId,
        printingId: row.printingId,
        finish: row.finish,
        language: row.language,
        quantity: row.quantity,
        ...(row.setCode ? { setCode: row.setCode } : {}),
        ...(row.collectorNumber ? { collectorNumber: row.collectorNumber } : {}),
        proxy: lotProxyStatus(row.sourceRowJson, row.mergedProxyState),
      };
    }),
  };
}

function activeQuantity(connection: DatabaseConnection, snapshotId: string | null): number {
  if (snapshotId === null) return 0;
  return connection.sqlite
    .prepare(`
      SELECT COALESCE(sum(lot.quantity), 0)
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ?
    `)
    .pluck()
    .get(snapshotId) as number;
}

/**
 * Binders plus registered decks from active-head membership. There is no
 * allocation revision on this model and a deck's own collection is never a
 * public binder. Every listed quantity is reconciled with the conserved total;
 * a disagreement is a repair result, never a plausible partial total.
 */
export function getRegisteredDeckLocationOverview(connection: DatabaseConnection): CollectionLocationOverview {
  return connection.sqlite
    .transaction((): CollectionLocationOverview => {
      const locations: Extract<CollectionLocationOverview, { state: "available" }>["locations"] = [];
      const sourceHeads: { collectionId: string; activeSnapshotId: string | null }[] = [];
      let binderQuantity = 0;
      for (const identity of listNamedCollectionIdentities(connection.sqlite)) {
        const scope = resolveNamedCollectionScope(connection, identity.id);
        if (scope.state !== "available") throw new RegisteredDeckLocationIntegrityError();
        const quantity = activeQuantity(connection, scope.activeSnapshotId);
        binderQuantity += quantity;
        sourceHeads.push({ collectionId: identity.id, activeSnapshotId: scope.activeSnapshotId });
        locations.push({
          kind: "binder",
          id: identity.id,
          displayName: scope.displayName,
          quantity,
          activeSnapshotId: scope.activeSnapshotId,
        });
      }
      let registeredQuantity = 0;
      for (const registration of listRegisteredDecks(connection)) {
        // Resolve through the deck so a missing display document or detached
        // collection is an explicit failure rather than a zero-copy deck.
        const scope = resolveRegisteredDeckFacetScope(connection, registration.deckId);
        if (scope.state !== "available" || scope.kind !== "registered-deck")
          throw new RegisteredDeckLocationIntegrityError();
        const currentVersionId = connection.sqlite
          .prepare("SELECT active_version_id FROM deck_heads WHERE deck_id = ?")
          .pluck()
          .get(registration.deckId) as string | undefined;
        if (!currentVersionId) throw new RegisteredDeckLocationIntegrityError();
        registeredQuantity += registration.copyCount;
        locations.push({
          kind: "registered-deck",
          id: deckIdSchema.parse(registration.deckId),
          displayName: scope.displayName,
          quantity: registration.copyCount,
          builtVersionId: deckVersionIdSchema.parse(registration.builtVersionId),
          currentVersionId: deckVersionIdSchema.parse(currentVersionId),
        });
      }
      // readCollectionOwnedTotals also runs the read-time conservation check.
      const totals = readCollectionOwnedTotals(connection);
      if (
        binderQuantity !== totals.binderOwned ||
        registeredQuantity !== totals.deckOwned ||
        binderQuantity + registeredQuantity !== totals.owned
      )
        throw new RegisteredDeckLocationIntegrityError();
      const result = collectionLocationOverviewSchema.safeParse({
        state: "available",
        sourceHeads,
        ownedQuantity: totals.owned,
        binderQuantity,
        registeredQuantity,
        locations,
      });
      if (!result.success)
        throw new RegisteredDeckLocationIntegrityError("Copy locations disagree with the active collection.");
      return result.data;
    })
    .deferred();
}

/** Display grouping only: which built-version entries the own copies currently cover. */
function deckAssignments(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  builtVersionId: DeckDocument["version"]["versionId"],
  scope: Extract<RegisteredDeckFacetScope, { state: "available" }>,
  lots: readonly RegisteredDeckFacetLot[],
): Map<string, { entryId: string; board: DeckEntry["board"]; quantity: number }[]> {
  const built = getDeckVersion(connection, deckId, builtVersionId);
  if (!built) throw new RegisteredDeckLocationIntegrityError();
  const assignments = new Map<string, { entryId: string; board: DeckEntry["board"]; quantity: number }[]>();
  const snapshotId = scope.activeSnapshotId;
  if (snapshotId === null || lots.length === 0 || built.version.entries.length === 0) return assignments;
  const boardByEntry = new Map(built.version.entries.map((entry) => [entry.entryId, entry.board]));
  const input = {
    deckId: built.deckId,
    versionId: built.version.versionId,
    entries: built.version.entries,
    scopes: [
      {
        collectionId: deckId,
        displayName: scope.displayName,
        kind: "registered-deck" as const,
        state: "available" as const,
        activeSnapshotId: snapshotId,
      },
    ],
    lots: lots.map(
      (row): BuildabilityLot => ({
        lotId: row.lotId,
        collectionId: deckId,
        snapshotId,
        oracleId: row.oracleId,
        printingId: row.printingId,
        finish: row.finish,
        language: row.language,
        ...(row.setCode ? { setCode: row.setCode } : {}),
        ...(row.collectorNumber ? { collectorNumber: row.collectorNumber } : {}),
        quantity: row.quantity,
        freeQuantity: { state: "known" as const, value: row.quantity },
        proxy: row.proxy,
      }),
    ),
    basicLandFacts: readBuildabilityBasicFacts(connection, built.version.entries, true),
    options: {
      collectionIds: [deckId],
      boards: ["commander" as const, "companion" as const, "mainboard" as const],
      includeBasicLands: true,
      // The detail's "covered" grouping must agree with the strict Build
      // comparison: alternate printings/finishes are surplus, never coverage.
      useSpecifiedVersions: true,
      lookInOtherDecks: true,
      allowProxies: true,
      languages: null,
    },
  } satisfies DeckBuildabilityInput;
  const compared = compareDeckBuildability(input);
  if (compared.state !== "compared") throw new RegisteredDeckLocationIntegrityError();
  for (const row of compared.rows) {
    for (const candidate of row.candidates) {
      if (candidate.matchedQuantity <= 0) continue;
      const list = assignments.get(candidate.lot.lotId) ?? [];
      list.push({ entryId: row.entryId, board: boardByEntry.get(row.entryId)!, quantity: candidate.matchedQuantity });
      assignments.set(candidate.lot.lotId, list);
    }
  }
  return assignments;
}

function sourceHeadsSha256(sourceHeads: { collectionId: string; activeSnapshotId: string | null }[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        [...sourceHeads].sort((a, b) =>
          a.collectionId < b.collectionId ? -1 : a.collectionId > b.collectionId ? 1 : 0,
        ),
      ),
    )
    .digest("hex");
}

/**
 * Current active-head cards for one binder or registered deck. A registered
 * deck's own copies come from its internal collection; no binder, removed
 * identity or historical snapshot contributes. Staleness uses the active head
 * instead of a ledger revision.
 */
export function getRegisteredDeckLocationCards(
  connection: DatabaseConnection,
  kind: "binder" | "registered-deck",
  locationId: string,
  rawOptions: CollectionLocationCardsQuery,
): CollectionLocationCards {
  const options = collectionLocationCardsQuerySchema.parse(rawOptions);
  const deckId = deckIdSchema.safeParse(locationId);
  if (!deckId.success) return { state: "not-found" };
  return connection.sqlite
    .transaction((): CollectionLocationCards => {
      const scope = resolveRegisteredDeckFacetScope(connection, deckId.data);
      if (scope.state !== "available" || scope.kind !== kind) return { state: "not-found" };
      assertCollectionConservation(connection);
      const sourceHeads = [{ collectionId: scope.publicId, activeSnapshotId: scope.activeSnapshotId }];
      const hash = sourceHeadsSha256(sourceHeads);
      if (options.expectedSourceHeadsSha256 !== undefined && options.expectedSourceHeadsSha256 !== hash)
        return { state: "stale" };
      const read = readRegisteredDeckFacetLots(connection, scope);
      if (read.state === "unavailable") return { state: "unavailable", reason: read.reason };
      const lots = read.lots;
      const registration = kind === "registered-deck" ? getRegisteredDeck(connection, deckId.data) : null;
      if (kind === "registered-deck" && !registration) return { state: "not-found" };
      const current = kind === "registered-deck" ? getActiveDeck(connection, deckId.data) : undefined;
      if (kind === "registered-deck" && !current) throw new RegisteredDeckLocationIntegrityError();
      const assignments =
        kind === "registered-deck"
          ? deckAssignments(
              connection,
              deckId.data,
              deckVersionIdSchema.parse(registration!.builtVersionId),
              scope,
              lots,
            )
          : new Map<string, { entryId: string; board: DeckEntry["board"]; quantity: number }[]>();
      const oracleName = connection.sqlite.prepare("SELECT name FROM oracle_cards WHERE oracle_id = ?").pluck();
      const names = new Map<string, string | null>();
      const items = lots.map((row) => {
        let name: string | null = null;
        if (row.oracleId !== null) {
          if (!names.has(row.oracleId))
            names.set(row.oracleId, (oracleName.get(row.oracleId) as string | undefined) ?? null);
          name = names.get(row.oracleId)!;
        }
        const assigned = assignments.get(row.lotId) ?? [];
        const assignedQuantity = assigned.reduce((sum, part) => sum + part.quantity, 0);
        return {
          lotId: row.lotId,
          originCollectionId: scope.publicId,
          originCollectionName: scope.displayName,
          originSnapshotId: scope.activeSnapshotId!,
          ownedQuantity: row.quantity,
          locationQuantity: row.quantity,
          name,
          oracleId: row.oracleId,
          printingId: row.printingId,
          finish: row.finish,
          language: row.language,
          setCode: row.setCode ?? null,
          collectorNumber: row.collectorNumber ?? null,
          assignments: assigned,
          ...(kind === "registered-deck" && assignedQuantity < row.quantity
            ? { surplusQuantity: row.quantity - assignedQuantity }
            : {}),
        };
      });
      items.sort((left, right) => {
        const a = `${left.name ?? ""}|${left.setCode ?? ""}|${left.collectorNumber ?? ""}|${left.finish ?? ""}|${left.language ?? ""}|${left.lotId}`;
        const b = `${right.name ?? ""}|${right.setCode ?? ""}|${right.collectorNumber ?? ""}|${right.finish ?? ""}|${right.language ?? ""}|${right.lotId}`;
        return a < b ? -1 : a > b ? 1 : 0;
      });
      const query = options.query.toLowerCase();
      const matched = items.filter((item) => !query || (item.name ?? "").toLowerCase().includes(query));
      const result = collectionLocationCardsSchema.safeParse({
        state: "available",
        kind,
        locationId,
        displayName: scope.displayName,
        sourceHeadsSha256: hash,
        sourceHeads,
        registration:
          kind === "registered-deck"
            ? {
                builtVersionId: registration!.builtVersionId,
                currentVersionId: current!.version.versionId,
              }
            : null,
        offset: options.offset,
        limit: options.limit,
        query: options.query,
        totalLots: items.length,
        matchedLots: matched.length,
        locationQuantity: items.reduce((sum, row) => sum + row.locationQuantity, 0),
        matchedQuantity: matched.reduce((sum, row) => sum + row.locationQuantity, 0),
        items: matched.slice(options.offset, options.offset + options.limit),
      });
      if (!result.success) throw new RegisteredDeckLocationIntegrityError();
      return result.data;
    })
    .deferred();
}
