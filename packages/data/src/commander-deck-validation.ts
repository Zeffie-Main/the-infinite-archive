import {
  type CommanderCardFacts,
  type CommanderDeckValidationResult,
  type CommanderPartnerHint,
  type DeckDocument,
  type DeckVersion,
  commanderPartnerHint,
  deckIdSchema,
  deckVersionIdSchema,
  evaluateCommanderDeckValidation as evaluatePassiveCommanderDeck,
} from "@mtg-tool/shared";
import { readActiveCommanderCatalogFacts, getActiveCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import { commanderCardFactsFromCatalogProjection } from "./commander-legality.js";
import type { DatabaseConnection } from "./database.js";
import { getActiveDeck, getDeckVersion } from "./deck-store.js";

export interface EvaluateCommanderDeckValidationInput {
  deckId: DeckDocument["deckId"];
  /** Omit to evaluate the deck's active immutable version. */
  versionId?: DeckVersion["versionId"];
}

export type CommanderDeckValidationEvaluation =
  | {
      state: "evaluated";
      deckId: DeckDocument["deckId"];
      deckVersionId: DeckVersion["versionId"];
      deckRevision: DeckVersion["revision"];
      catalogSnapshotId?: string;
      factsSnapshotId?: string;
      commanderPartnerHint?: CommanderPartnerHint;
      result: CommanderDeckValidationResult;
    }
  | {
      state: "unavailable";
      reason: "deck-not-found" | "version-not-found";
      deckId: DeckDocument["deckId"];
      requestedVersionId?: DeckVersion["versionId"];
      detail: string;
    };

function playableOracleIds(version: DeckVersion): string[] {
  return [
    ...new Set(
      version.entries
        .filter((entry) => entry.board === "commander" || entry.board === "mainboard")
        .flatMap((entry) => (entry.identity.state === "known" ? [entry.identity.oracleId] : [])),
    ),
  ];
}

/**
 * Evaluate the passive construction summary against the active local catalog.
 * Missing catalog coverage is represented as UNKNOWN facts, not as a failed
 * request and never as a valid result.
 */
export function evaluateCommanderDeckValidation(
  connection: DatabaseConnection,
  input: EvaluateCommanderDeckValidationInput,
): CommanderDeckValidationEvaluation {
  const deckId = deckIdSchema.parse(input.deckId);
  const requestedVersionId = input.versionId === undefined ? undefined : deckVersionIdSchema.parse(input.versionId);
  const evaluate = connection.sqlite.transaction(() => {
    const document =
      requestedVersionId === undefined
        ? getActiveDeck(connection, deckId)
        : getDeckVersion(connection, deckId, requestedVersionId);
    if (!document) {
      return {
        state: "unavailable" as const,
        reason: requestedVersionId === undefined ? ("deck-not-found" as const) : ("version-not-found" as const),
        deckId,
        ...(requestedVersionId === undefined ? {} : { requestedVersionId }),
        detail:
          requestedVersionId === undefined
            ? `Deck ${deckId} does not exist.`
            : `Deck version ${requestedVersionId} does not exist for deck ${deckId}.`,
      };
    }

    const read = readActiveCommanderCatalogFacts(connection, playableOracleIds(document.version));
    const factsByOracleId = new Map<string, CommanderCardFacts>();
    if (read.state === "available") {
      for (const projection of read.projections) {
        factsByOracleId.set(projection.oracleId, commanderCardFactsFromCatalogProjection(projection));
      }
    }
    const partnerHint =
      document.version.format === "no-format" ? undefined : commanderPartnerHint(document.version, factsByOracleId);
    return {
      state: "evaluated" as const,
      deckId: document.deckId,
      deckVersionId: document.version.versionId,
      deckRevision: document.version.revision,
      ...(read.feed === "oracle_cards"
        ? {
            factsSnapshotId: read.snapshotId,
            catalogSnapshotId: getActiveCommanderCatalogFactSnapshot(connection, {
              provider: "scryfall",
              feed: "all_cards",
            }).snapshotId,
          }
        : read.snapshotId === undefined
          ? {}
          : { catalogSnapshotId: read.snapshotId }),
      ...(partnerHint === undefined ? {} : { commanderPartnerHint: partnerHint }),
      result: evaluatePassiveCommanderDeck(document.version, factsByOracleId),
    };
  });
  return evaluate.deferred();
}
