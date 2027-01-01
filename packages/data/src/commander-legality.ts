import {
  type CommanderCardFacts,
  type CommanderCatalogCharacteristic,
  type CommanderCatalogLegalityProjection,
  type CommanderPairingMarker,
  type CommanderLegalityResult,
  commanderCardFactsSchema,
  deckIdSchema,
  deckVersionSchema,
  type DeckDocument,
  type DeckVersion,
  deckVersionIdSchema,
  evaluateCommanderLegality,
} from "@mtg-tool/shared";
import { readActiveCommanderCatalogFacts } from "./commander-catalog-store.js";
import type { ModernLegalities } from "./card-legalities.js";
import { readIndependentCommanderFacts } from "./commander-facts-store.js";
import type { DatabaseConnection } from "./database.js";
import { getActiveDeck, getDeckVersion } from "./deck-store.js";
import {
  commanderRulesFormat,
  getActiveCommanderRulesProfile,
  type InstalledCommanderRulesProfile,
} from "./commander-rules-profile-store.js";

type SourceFact<T> =
  | { state: "known"; value: T }
  | { state: "unknown"; reason: "not-in-source" | "not-applicable" | "unresolved"; detail?: string }
  | {
      state: "unsupported";
      reason: "incomplete-characteristics" | "unmodeled-rule" | "unsupported-card-type";
      detail?: string;
    };

export interface AvailableCommanderDeckFacts {
  state: "available";
  installedProfile: InstalledCommanderRulesProfile;
  profileId: string;
  catalogSnapshotId: string;
  factsSnapshotId?: string;
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>;
}

export interface UnavailableCommanderDeckFacts {
  state: "unavailable";
  reason: "no-active-profile" | "profile-catalog-unavailable" | "catalog-snapshot-mismatch" | "missing-card-facts";
  profileId?: string;
  catalogSnapshotId?: string;
  factsSnapshotId?: string;
  unavailableOracleIds?: string[];
  detail?: string;
}

export type CommanderDeckFactAssembly = AvailableCommanderDeckFacts | UnavailableCommanderDeckFacts;

export interface EvaluateCommanderDeckLegalityInput {
  deckId: DeckDocument["deckId"];
  /** Omit to evaluate the deck's active immutable version. */
  versionId?: DeckVersion["versionId"];
  /** Per-card legality for a format whose card pool the card data decides; other formats ignore it. */
  cardLegalities?: ModernLegalities;
}

export interface AvailableCommanderDeckLegality {
  state: "evaluated";
  deckId: DeckDocument["deckId"];
  deckVersionId: DeckVersion["versionId"];
  deckRevision: DeckVersion["revision"];
  profileId: string;
  effectiveDate: string;
  catalogSnapshotId: string;
  factsSnapshotId?: string;
  result: CommanderLegalityResult;
}

export interface UnavailableCommanderDeckLegality {
  state: "unavailable";
  reason: "deck-not-found" | "version-not-found" | UnavailableCommanderDeckFacts["reason"];
  deckId: DeckDocument["deckId"];
  requestedVersionId?: DeckVersion["versionId"];
  deckVersionId?: DeckVersion["versionId"];
  deckRevision?: DeckVersion["revision"];
  profileId?: string;
  catalogSnapshotId?: string;
  factsSnapshotId?: string;
  unavailableOracleIds?: string[];
  detail?: string;
}

export type CommanderDeckLegalityEvaluation = AvailableCommanderDeckLegality | UnavailableCommanderDeckLegality;

interface SnapshotRouteRow {
  provider: string;
  feed: string;
  status: string;
}

const unknown = (reason: "not-in-source" | "not-applicable" | "unresolved", detail: string) => ({
  state: "unknown" as const,
  reason,
  detail,
});

function legalityOracleIds(version: DeckVersion): string[] {
  return [
    ...new Set(
      version.entries
        .filter(
          (entry) =>
            entry.board === "commander" ||
            entry.board === "mainboard" ||
            entry.board === "companion" ||
            (entry.board === "sideboard" && version.format !== commanderRulesFormat),
        )
        .flatMap((entry) => (entry.identity.state === "known" ? [entry.identity.oracleId] : [])),
    ),
  ];
}

function propagate<T>(fact: SourceFact<T>): SourceFact<T> {
  return fact;
}

function copyLimit(projection: CommanderCatalogLegalityProjection): CommanderCardFacts["copyLimit"] {
  const permission = projection.copyPermission;
  if (permission.state !== "known") return propagate(permission);
  if (permission.value.kind === "default-single") return { state: "known", value: { kind: "default" } };

  const knownNames =
    projection.interchangeableNames.state === "known"
      ? projection.interchangeableNames.value
      : [projection.englishName];
  if (!knownNames.includes(permission.value.targetEnglishName)) {
    return {
      state: "unsupported",
      reason: "unmodeled-rule",
      detail: `Copy permission targets ${permission.value.targetEnglishName}, not this card's exact English identity.`,
    };
  }
  return {
    state: "known",
    value: { kind: "explicit", maximum: permission.value.kind === "any-number" ? null : permission.value.maximum },
  };
}

function preGameChoice(projection: CommanderCatalogLegalityProjection): SourceFact<"none" | "required"> {
  const choice = projection.preGameChoice;
  if (choice.state !== "known") return propagate(choice);
  return { state: "known", value: choice.value.kind === "none" ? "none" : "required" };
}

function doctorTypeLine(typeLine: string): boolean {
  const [cardTypes, ...subtypeParts] = typeLine.split(/\s+[—-]\s+/u);
  if (!cardTypes || subtypeParts.length === 0) return false;
  return (
    /\bLegendary\b/i.test(cardTypes) &&
    /\bCreature\b/i.test(cardTypes) &&
    subtypeParts.join(" — ").trim().toLocaleLowerCase("en-US") === "time lord doctor"
  );
}

function pairing(projection: CommanderCatalogLegalityProjection): SourceFact<CommanderPairingMarker[]> {
  if (projection.pairing.state !== "known") return propagate(projection.pairing);
  const unavailable = characteristicsUnavailable(projection);
  if (unavailable) return unavailable;
  for (const characteristic of projection.characteristics) {
    if (characteristic.typeLine.state !== "known") return propagate(characteristic.typeLine);
  }

  const markers: CommanderPairingMarker[] = [...projection.pairing.value];
  if (
    projection.characteristics.some(
      (characteristic) =>
        ["single", "front", "meld-result"].includes(characteristic.role) &&
        characteristic.typeLine.state === "known" &&
        doctorTypeLine(characteristic.typeLine.value),
    )
  ) {
    markers.push({ kind: "doctor" });
  }
  return { state: "known", value: markers };
}

function characteristicsUnavailable(
  projection: CommanderCatalogLegalityProjection,
): Exclude<SourceFact<boolean>, { state: "known" }> | undefined {
  if (projection.characteristicsComplete.state !== "known") return projection.characteristicsComplete;
  if (!projection.characteristicsComplete.value) {
    return unknown("not-in-source", "The catalog snapshot does not contain complete card characteristics.");
  }
  return undefined;
}

function eligibleCharacteristic(characteristic: CommanderCatalogCharacteristic): boolean | undefined {
  if (!["single", "front", "meld-result"].includes(characteristic.role)) return false;
  if (characteristic.typeLine.state !== "known") return undefined;
  const typeLine = characteristic.typeLine.value;
  const eligibleType =
    /\bCreature\b/i.test(typeLine) || /\bVehicle\b/i.test(typeLine) || /\bSpacecraft\b/i.test(typeLine);
  if (!/\bLegendary\b/i.test(typeLine) || !eligibleType) return false;
  return characteristic.power.state === "known" && characteristic.toughness.state === "known" ? true : undefined;
}

function commanderEligibility(projection: CommanderCatalogLegalityProjection): SourceFact<boolean> {
  const permissions = projection.commanderPermissions;
  if (
    permissions.state === "known" &&
    permissions.value.some(
      (permission) => permission === "can-be-commander" || permission === "can-be-one-of-commanders",
    )
  ) {
    return { state: "known", value: true };
  }

  const unavailable = characteristicsUnavailable(projection);
  if (unavailable) return unavailable;
  const candidates = projection.characteristics.map(eligibleCharacteristic);
  if (candidates.includes(true)) return { state: "known", value: true };
  if (candidates.includes(undefined)) {
    return unknown("not-in-source", "Commander eligibility requires a complete type line and power/toughness box.");
  }
  if (permissions.state !== "known") return propagate(permissions);
  return { state: "known", value: false };
}

function isBasicLand(projection: CommanderCatalogLegalityProjection): SourceFact<boolean> {
  // Unsupported layouts stay explicit, but missing face colors or text do not
  // prevent classification from the independently sourced type lines.
  if (projection.characteristicsComplete.state !== "known") return projection.characteristicsComplete;
  for (const characteristic of projection.characteristics) {
    if (characteristic.typeLine.state !== "known") return propagate(characteristic.typeLine);
  }
  return {
    state: "known",
    value: projection.characteristics.some(
      (characteristic) =>
        characteristic.typeLine.state === "known" && /\bBasic\b.*\bLand\b/i.test(characteristic.typeLine.value),
    ),
  };
}

/** Convert one validated catalog projection without inventing unavailable rules facts. */
export function commanderCardFactsFromCatalogProjection(
  projection: CommanderCatalogLegalityProjection,
): CommanderCardFacts {
  return commanderCardFactsSchema.parse({
    schemaVersion: 1,
    oracleId: projection.oracleId,
    englishName: projection.englishName,
    interchangeableNames: projection.interchangeableNames,
    colorIdentity: projection.colorIdentity,
    commanderEligibility: commanderEligibility(projection),
    isBasicLand: isBasicLand(projection),
    basicLandTypes: projection.basicLandTypes,
    pairing: pairing(projection),
    copyLimit: copyLimit(projection),
    preGameChoice: preGameChoice(projection),
    companionPredicateInputs: projection.companionPredicateInputs,
    sourceSnapshotId: projection.sourceSnapshotId,
  });
}

/**
 * Assemble all source-backed facts for the known playable identities in a deck
 * from the active profile's one pinned, still-active catalog snapshot.
 */
export function assembleActiveCommanderDeckFacts(
  connection: DatabaseConnection,
  versionInput: DeckVersion,
): CommanderDeckFactAssembly {
  const version = deckVersionSchema.parse(versionInput);
  const installedProfile = getActiveCommanderRulesProfile(connection, version.format);
  if (!installedProfile) return { state: "unavailable", reason: "no-active-profile" };

  const catalogSnapshotId = installedProfile.catalogSourceSnapshotId;
  const factsSnapshotId = installedProfile.factsSourceSnapshotId;
  const base = {
    profileId: installedProfile.profile.profileId,
    catalogSnapshotId,
    ...(factsSnapshotId ? { factsSnapshotId } : {}),
  };
  const route = connection.sqlite
    .prepare(`
    SELECT provider, feed, status
    FROM source_snapshots
    WHERE id = ?
  `)
    .get(catalogSnapshotId) as SnapshotRouteRow | undefined;
  if (!route || (!factsSnapshotId && route.status !== "active")) {
    return {
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      ...base,
      detail: "The active rules profile's pinned catalog snapshot is no longer active.",
    };
  }

  const read = factsSnapshotId
    ? readIndependentCommanderFacts(connection, legalityOracleIds(version), factsSnapshotId)
    : readActiveCommanderCatalogFacts(connection, legalityOracleIds(version), {
        provider: route.provider,
        feed: route.feed,
      });
  if (read.state === "unavailable") {
    return {
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      ...base,
      detail: read.detail ?? `Commander catalog facts are unavailable: ${read.reason}.`,
    };
  }
  if (read.snapshotId !== (factsSnapshotId ?? catalogSnapshotId)) {
    return {
      state: "unavailable",
      reason: "catalog-snapshot-mismatch",
      ...base,
      detail: `The active catalog is ${read.snapshotId}; the rules profile is pinned to ${catalogSnapshotId}.`,
    };
  }
  if (read.unavailableOracleIds.length > 0) {
    return {
      state: "unavailable",
      reason: "missing-card-facts",
      ...base,
      unavailableOracleIds: read.unavailableOracleIds,
      detail: "At least one known playable Oracle identity has no fact projection in the pinned snapshot.",
    };
  }

  return {
    state: "available",
    installedProfile,
    ...base,
    factsByOracleId: new Map(
      read.projections.map((projection) => [projection.oracleId, commanderCardFactsFromCatalogProjection(projection)]),
    ),
  };
}

/**
 * Evaluate one immutable deck version using the active installed Commander
 * profile and that profile's pinned active catalog snapshot. This is a
 * read-only application boundary: it never refreshes sources, changes a deck,
 * or consults collection/allocation data.
 */
export function evaluateCommanderDeckLegality(
  connection: DatabaseConnection,
  input: EvaluateCommanderDeckLegalityInput,
): CommanderDeckLegalityEvaluation {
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

    const facts = assembleActiveCommanderDeckFacts(connection, document.version);
    if (facts.state === "unavailable") {
      return {
        state: "unavailable" as const,
        reason: facts.reason,
        deckId: document.deckId,
        deckVersionId: document.version.versionId,
        deckRevision: document.version.revision,
        ...(requestedVersionId === undefined ? {} : { requestedVersionId }),
        ...(facts.profileId === undefined ? {} : { profileId: facts.profileId }),
        ...(facts.catalogSnapshotId === undefined ? {} : { catalogSnapshotId: facts.catalogSnapshotId }),
        ...(facts.factsSnapshotId === undefined ? {} : { factsSnapshotId: facts.factsSnapshotId }),
        ...(facts.unavailableOracleIds === undefined ? {} : { unavailableOracleIds: facts.unavailableOracleIds }),
        ...(facts.detail === undefined ? {} : { detail: facts.detail }),
      };
    }

    const result = evaluateCommanderLegality(
      facts.installedProfile.profile,
      document.version,
      facts.factsByOracleId,
      facts.catalogSnapshotId,
      facts.factsSnapshotId,
      document.version.format === commanderRulesFormat
        ? undefined
        : (input.cardLegalities ?? { values: new Map<string, string>() }),
    );
    return {
      state: "evaluated" as const,
      deckId: document.deckId,
      deckVersionId: document.version.versionId,
      deckRevision: document.version.revision,
      profileId: result.profileId,
      effectiveDate: result.effectiveDate,
      catalogSnapshotId: result.catalogSnapshotId,
      ...(result.factsSnapshotId ? { factsSnapshotId: result.factsSnapshotId } : {}),
      result,
    };
  });
  return evaluate.deferred();
}
