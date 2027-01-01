import {
  type BuildabilityLot,
  type BuildabilityOptions,
  buildabilityOptionsSchema,
  compareDeckBuildability,
  type DeckBuildabilityInput,
  type DeckBuildabilityResult,
  type DeckDocument,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { readBuildabilityBasicFacts } from "./deck-buildability-facts.js";
import { getActiveDeck, getDeckVersion } from "./deck-store.js";
import { resolveNamedCollectionScope } from "./named-collection-read.js";
import {
  readRegisteredDeckFacetLots,
  RegisteredDeckLocationIntegrityError,
  resolveRegisteredDeckFacetScope,
} from "./registered-deck-facet-read.js";
import { assertCollectionConservation, getRegisteredDeck } from "./registered-deck-read.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { lotCardSql } from "./lot-card-identity.js";

export type StoredDeckBuildabilityResult =
  | DeckBuildabilityResult
  | { state: "not-found"; reason: "deck-version" | "collection" }
  | { state: "unavailable"; reason: "named-collection-metadata-absent" };

/** Read-only snapshot data, never authority for a write or a later database read. */
export type StoredDeckBuildabilityPreparation =
  | { state: "prepared"; input: DeckBuildabilityInput }
  | Exclude<StoredDeckBuildabilityResult, { state: "compared" }>;

export function getStoredDeckBuildability(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  versionId: DeckDocument["version"]["versionId"],
  rawOptions: BuildabilityOptions,
): StoredDeckBuildabilityResult {
  const prepared = prepareStoredDeckBuildability(connection, deckId, versionId, rawOptions);
  return prepared.state === "prepared" ? compareDeckBuildability(prepared.input) : prepared;
}

/** The registered-deck facet compares active-head copies; there is no allocation revision. */
function prepareRegisteredDeckFacetBuildability(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  versionId: DeckDocument["version"]["versionId"],
  options: BuildabilityOptions,
): StoredDeckBuildabilityPreparation {
  const document = getDeckVersion(connection, deckId, versionId);
  if (!document) return { state: "not-found", reason: "deck-version" };
  assertCollectionConservation(connection);
  const own = getRegisteredDeck(connection, deckId);
  // A registration with no current deck head is damaged, not an empty own pool.
  if (own && !getActiveDeck(connection, deckId)) throw new RegisteredDeckLocationIntegrityError();
  const collectionIds = [...options.collectionIds];
  // A registered deck always compares against its own copies; only other
  // registrations depend on lookInOtherDecks.
  if (own && !collectionIds.includes(deckId)) collectionIds.push(deckId);
  collectionIds.sort();
  if (collectionIds.length > 100) return { state: "unavailable", reason: "comparison-too-large", deckId, versionId };
  const scopes: DeckBuildabilityInput["scopes"] = [];
  const lots: BuildabilityLot[] = [];
  const heads = new Map<string, string | null>();
  for (const id of collectionIds) {
    const scope = resolveRegisteredDeckFacetScope(connection, id);
    if (scope.state !== "available") return { state: "not-found", reason: "collection" };
    if (scope.kind === "registered-deck" && id !== deckId && !options.lookInOtherDecks) continue;
    scopes.push({
      collectionId: id,
      displayName: scope.displayName,
      kind: scope.kind,
      state: "available",
      activeSnapshotId: scope.activeSnapshotId,
    });
    if (scope.activeSnapshotId === null) continue;
    heads.set(id, scope.activeSnapshotId);
    const read = readRegisteredDeckFacetLots(connection, scope);
    if (read.state === "unavailable")
      return { state: "unavailable", reason: "comparison-too-large", deckId, versionId };
    if (lots.length + read.lots.length > 20_000)
      return { state: "unavailable", reason: "comparison-too-large", deckId, versionId };
    for (const row of read.lots)
      lots.push({
        lotId: row.lotId,
        collectionId: id,
        snapshotId: scope.activeSnapshotId,
        poolKey: `${scope.kind === "registered-deck" ? "deck" : "binder"}:${id}:lot:${row.lotId}`,
        origin: { collectionId: id, snapshotId: scope.activeSnapshotId },
        oracleId: row.oracleId,
        printingId: row.printingId,
        finish: row.finish,
        language: row.language,
        ...(row.setCode ? { setCode: row.setCode } : {}),
        ...(row.collectorNumber ? { collectorNumber: row.collectorNumber } : {}),
        quantity: row.quantity,
        freeQuantity: { state: "known", value: row.quantity },
        proxy: row.proxy,
      });
  }
  return {
    state: "prepared",
    input: {
      deckId,
      versionId,
      entries: document.version.entries,
      scopes,
      lots,
      basicLandFacts: readBuildabilityBasicFacts(connection, document.version.entries, options.includeBasicLands),
      options: { ...options, collectionIds: scopes.map((scope) => scope.collectionId) },
      sourceHeads: [...heads].map(([collectionId, activeSnapshotId]) => ({ collectionId, activeSnapshotId })),
    },
  };
}

/** All deck, head and lot reads share one native read transaction. No writer. */
export function prepareStoredDeckBuildability(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
  versionId: DeckDocument["version"]["versionId"],
  rawOptions: BuildabilityOptions,
): StoredDeckBuildabilityPreparation {
  const options = buildabilityOptionsSchema.parse(rawOptions);
  return connection.sqlite
    .transaction((): StoredDeckBuildabilityPreparation => {
      if (hasRegisteredDeckFacet(connection.sqlite))
        return prepareRegisteredDeckFacetBuildability(connection, deckId, versionId, options);
      // Plain named-collection stores compare their binder holdings directly.
      const document = getDeckVersion(connection, deckId, versionId);
      if (!document) return { state: "not-found", reason: "deck-version" };
      const scopes: DeckBuildabilityInput["scopes"] = [],
        lots: BuildabilityLot[] = [];
      const mergedProxySql = lotMergedProxyStateSql("lot", connection.sqlite);
      for (const collectionId of options.collectionIds) {
        const scope = resolveNamedCollectionScope(connection, collectionId);
        if (scope.state === "not-found") return { state: "not-found", reason: "collection" };
        if (scope.state === "unavailable") return scope;
        scopes.push({
          collectionId,
          displayName: scope.displayName,
          kind: "binder",
          state: "available",
          activeSnapshotId: scope.activeSnapshotId,
        });
        if (scope.activeSnapshotId === null) continue;
        const stored = connection.sqlite
          .prepare(`SELECT lot.id, ${lotCardSql("lot")} AS oracle_id, lot.printing_id,
          lot.finish, lot.language, lot.quantity, lot.source_namespace, printing.set_code, printing.collector_number,
          ${lotSourceRowJsonSql("lot")} AS source_row_json, ${mergedProxySql} AS merged_proxy_state
        FROM collection_snapshot_lots member JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
        LEFT JOIN printings printing ON printing.printing_id=lot.printing_id
        WHERE member.snapshot_id=? ORDER BY lot.id LIMIT 20001`)
          .all(scope.activeSnapshotId) as {
          id: string;
          oracle_id: BuildabilityLot["oracleId"];
          printing_id: BuildabilityLot["printingId"];
          finish: BuildabilityLot["finish"];
          language: string | null;
          quantity: number;
          source_namespace: string;
          set_code: string | null;
          collector_number: string | null;
          source_row_json: string | null;
          merged_proxy_state: unknown;
        }[];
        if (lots.length + stored.length > 20_000)
          return { state: "unavailable", reason: "comparison-too-large", deckId, versionId };
        for (const lot of stored) {
          if (lot.source_namespace !== scope.sourceNamespace)
            throw new Error("Collection lot belongs to a different source");
          lots.push({
            lotId: lot.id,
            collectionId,
            snapshotId: scope.activeSnapshotId,
            oracleId: lot.oracle_id,
            printingId: lot.printing_id,
            finish: lot.finish,
            language: lot.language,
            quantity: lot.quantity,
            ...(lot.set_code ? { setCode: lot.set_code } : {}),
            ...(lot.collector_number ? { collectorNumber: lot.collector_number } : {}),
            freeQuantity: { state: "known", value: lot.quantity },
            proxy: lotProxyStatus(lot.source_row_json, lot.merged_proxy_state),
          });
        }
      }
      const basicLandFacts = readBuildabilityBasicFacts(
        connection,
        document.version.entries,
        options.includeBasicLands,
      );
      return {
        state: "prepared",
        input: {
          deckId,
          versionId,
          entries: document.version.entries,
          scopes,
          lots,
          basicLandFacts,
          options,
        },
      };
    })
    .deferred();
}
