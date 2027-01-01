import {
  type CommanderCardFacts,
  type CommanderCatalogContextResponse,
  type CommanderExplorerFilter,
  type CommanderPairingMarker,
  type CommanderRulesProfile,
  commanderCatalogSelectionSchema,
} from "@mtg-tool/shared";
import { readActiveCommanderCatalogFacts } from "./commander-catalog-store.js";
import { readIndependentCommanderFacts } from "./commander-facts-store.js";
import { commanderCardFactsFromCatalogProjection } from "./commander-legality.js";
import { getActiveCommanderRulesProfile } from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";

export type AvailableCommanderCatalogContext = Extract<CommanderCatalogContextResponse, { state: "available" }> & {
  profile: CommanderRulesProfile;
};
export type UnavailableCommanderCatalogContext = Extract<CommanderCatalogContextResponse, { state: "unavailable" }>;
export type ResolvedCommanderCatalogContext = AvailableCommanderCatalogContext | UnavailableCommanderCatalogContext;

type CommanderPairing = AvailableCommanderCatalogContext["pairing"];

interface SnapshotRouteRow {
  provider: string;
  feed: string;
  status: "staging" | "active" | "superseded" | "failed";
}

function unavailable(
  selection: CommanderCatalogContextResponse["selection"],
  reason: Extract<CommanderCatalogContextResponse, { state: "unavailable" }>["reason"],
  detail: string,
  provenance: Partial<
    Pick<AvailableCommanderCatalogContext, "profileId" | "effectiveDate" | "catalogSnapshotId" | "factsSnapshotId">
  > = {},
): UnavailableCommanderCatalogContext {
  return { state: "unavailable", selection, reason, detail, ...provenance };
}

function hasPairingMarker(facts: CommanderCardFacts, predicate: (marker: CommanderPairingMarker) => boolean): boolean {
  return facts.pairing.state === "known" && facts.pairing.value.some(predicate);
}

function resolvePairing(left: CommanderCardFacts, right: CommanderCardFacts): CommanderPairing | undefined {
  if (
    hasPairingMarker(left, (marker) => marker.kind === "partner") &&
    hasPairingMarker(right, (marker) => marker.kind === "partner")
  )
    return "partner";
  if (
    left.pairing.state === "known" &&
    left.pairing.value.some(
      (marker) =>
        marker.kind === "partner-keyed" &&
        hasPairingMarker(right, (other) => other.kind === "partner-keyed" && other.key === marker.key),
    )
  )
    return "partner-keyed";
  if (
    hasPairingMarker(left, (marker) => marker.kind === "friends-forever") &&
    hasPairingMarker(right, (marker) => marker.kind === "friends-forever")
  )
    return "friends-forever";
  if (
    hasPairingMarker(
      left,
      (marker) => marker.kind === "partner-with" && marker.targetEnglishName === right.englishName,
    ) &&
    hasPairingMarker(right, (marker) => marker.kind === "partner-with" && marker.targetEnglishName === left.englishName)
  )
    return "partner-with";
  if (
    (hasPairingMarker(left, (marker) => marker.kind === "choose-a-background") &&
      hasPairingMarker(right, (marker) => marker.kind === "background")) ||
    (hasPairingMarker(right, (marker) => marker.kind === "choose-a-background") &&
      hasPairingMarker(left, (marker) => marker.kind === "background"))
  )
    return "choose-a-background";
  if (
    (hasPairingMarker(left, (marker) => marker.kind === "doctors-companion") &&
      hasPairingMarker(right, (marker) => marker.kind === "doctor")) ||
    (hasPairingMarker(right, (marker) => marker.kind === "doctors-companion") &&
      hasPairingMarker(left, (marker) => marker.kind === "doctor"))
  )
    return "doctors-companion";
  return undefined;
}

/**
 * Resolve one explicit Commander selection against the active installed profile
 * and that profile's still-active pinned catalog. A two-card selection is
 * available only when it forms one supported official pair.
 */
export function resolveCommanderCatalogContext(
  connection: DatabaseConnection,
  selectionInput: unknown,
): ResolvedCommanderCatalogContext {
  const selection = commanderCatalogSelectionSchema.parse(selectionInput);
  const installed = getActiveCommanderRulesProfile(connection);
  if (!installed) {
    return unavailable(selection, "no-active-profile", "No active installed Commander rules profile is available.");
  }
  const provenance = {
    profileId: installed.profile.profileId,
    effectiveDate: installed.profile.effectiveDate,
    catalogSnapshotId: installed.catalogSourceSnapshotId,
    ...(installed.factsSourceSnapshotId ? { factsSnapshotId: installed.factsSourceSnapshotId } : {}),
  };
  const route = connection.sqlite
    .prepare(`
    SELECT provider, feed, status
    FROM source_snapshots
    WHERE id = ?
  `)
    .get(installed.catalogSourceSnapshotId) as SnapshotRouteRow | undefined;
  if (!route || (!installed.factsSourceSnapshotId && route.status !== "active")) {
    return unavailable(
      selection,
      "profile-catalog-unavailable",
      "The active Commander profile's pinned catalog snapshot is not active.",
      provenance,
    );
  }
  const read = installed.factsSourceSnapshotId
    ? readIndependentCommanderFacts(connection, selection.commanderOracleIds, installed.factsSourceSnapshotId)
    : readActiveCommanderCatalogFacts(connection, selection.commanderOracleIds, {
        provider: route.provider,
        feed: route.feed,
      });
  if (read.state === "unavailable") {
    return unavailable(
      selection,
      "profile-catalog-unavailable",
      read.detail ?? `Commander catalog facts are unavailable: ${read.reason}.`,
      provenance,
    );
  }
  if (read.snapshotId !== (installed.factsSourceSnapshotId ?? installed.catalogSourceSnapshotId)) {
    return unavailable(
      selection,
      "catalog-snapshot-mismatch",
      `The active catalog is ${read.snapshotId}; the Commander profile is pinned to ${installed.catalogSourceSnapshotId}.`,
      provenance,
    );
  }
  if (read.unavailableOracleIds.length > 0) {
    return unavailable(
      selection,
      "missing-commander-facts",
      `Commander facts are missing for ${read.unavailableOracleIds.join(", ")}.`,
      provenance,
    );
  }

  const facts = selection.commanderOracleIds.map((oracleId) => {
    const projection = read.projections.find((candidate) => candidate.oracleId === oracleId);
    return projection ? commanderCardFactsFromCatalogProjection(projection) : undefined;
  });
  if (facts.some((value) => value === undefined)) {
    return unavailable(
      selection,
      "missing-commander-facts",
      "At least one selected Commander has no pinned catalog facts.",
      provenance,
    );
  }
  const commanders = facts as CommanderCardFacts[];
  const unavailableFact = commanders
    .flatMap((card) => [
      card.commanderEligibility,
      card.colorIdentity,
      card.preGameChoice,
      ...(commanders.length === 2 ? [card.pairing] : []),
    ])
    .find((fact) => fact.state !== "known");
  if (unavailableFact) {
    return unavailable(
      selection,
      unavailableFact.state === "unsupported" ? "unsupported-commander-facts" : "unknown-commander-facts",
      unavailableFact.detail ?? "The selected Commander context has incomplete source-backed facts.",
      provenance,
    );
  }
  if (commanders.some((card) => card.preGameChoice.state === "known" && card.preGameChoice.value === "required")) {
    return unavailable(
      selection,
      "unknown-commander-facts",
      "A selected Commander requires an unrecorded pre-game choice, so its final color identity is unknown.",
      provenance,
    );
  }
  const restrictionFact =
    installed.profile.bannedOracleIds.state !== "known"
      ? installed.profile.bannedOracleIds
      : installed.profile.companionBannedOracleIds.state !== "known"
        ? installed.profile.companionBannedOracleIds
        : undefined;
  if (restrictionFact) {
    return unavailable(
      selection,
      restrictionFact.state === "unsupported" ? "unsupported-commander-facts" : "unknown-commander-facts",
      restrictionFact.detail ?? "The pinned Commander profile has incomplete restriction facts.",
      provenance,
    );
  }
  if (installed.profile.bannedOracleIds.state !== "known") {
    throw new Error("Commander restriction availability check did not narrow the banned list.");
  }
  const banned = new Set(installed.profile.bannedOracleIds.value);
  if (commanders.some((card) => banned.has(card.oracleId))) {
    return unavailable(
      selection,
      "invalid-commander",
      "A selected Commander is banned by the pinned profile.",
      provenance,
    );
  }

  let pairing: CommanderPairing = "single";
  if (commanders.length === 2) {
    pairing = resolvePairing(commanders[0]!, commanders[1]!) ?? "single";
    if (pairing === "single") {
      return unavailable(
        selection,
        "invalid-pair",
        "The two selected identities do not form a supported official Commander pair.",
        provenance,
      );
    }
  }
  const invalidEligibility = commanders.find((card) => {
    const pairedBackground =
      pairing === "choose-a-background" && hasPairingMarker(card, (marker) => marker.kind === "background");
    return !pairedBackground && card.commanderEligibility.state === "known" && !card.commanderEligibility.value;
  });
  if (invalidEligibility) {
    return unavailable(
      selection,
      "invalid-commander",
      `${invalidEligibility.englishName} is not eligible to be a Commander under the pinned profile.`,
      provenance,
    );
  }

  const colors = new Set<"W" | "U" | "B" | "R" | "G">();
  for (const card of commanders) {
    if (card.colorIdentity.state === "known") {
      for (const color of card.colorIdentity.value) colors.add(color);
    }
  }
  return {
    state: "available",
    selection,
    ...provenance,
    commanders: commanders.map((card) => ({ oracleId: card.oracleId, englishName: card.englishName })),
    colorIdentity: [...colors],
    pairing,
    profile: installed.profile,
  };
}

export function commanderFiltersFrom<T extends { kind: string }>(filters: readonly T[]): CommanderExplorerFilter[] {
  return filters.filter(
    (filter): filter is T & CommanderExplorerFilter =>
      filter.kind === "commander-color" || filter.kind === "commander-legality",
  );
}

export function commanderSelectionFromFilters(
  filters: readonly CommanderExplorerFilter[],
): CommanderCatalogContextResponse["selection"] | undefined {
  const first = filters[0]?.context;
  if (!first) return undefined;
  const serialized = JSON.stringify(first.commanderOracleIds);
  if (filters.some((filter) => JSON.stringify(filter.context.commanderOracleIds) !== serialized)) {
    throw new Error("Commander filters must use one identical explicit Commander context.");
  }
  const kinds = new Set(filters.map((filter) => filter.kind));
  if (kinds.size !== filters.length) {
    throw new Error("Commander filter kinds may be applied at most once.");
  }
  return first;
}

export interface CommanderFilterSql {
  clause: string;
  parameters: string[];
}

function commanderFactTable(context: AvailableCommanderCatalogContext): string {
  return context.factsSnapshotId ? "commander_facts" : "commander_catalog_facts";
}

function commanderFactSnapshotId(context: AvailableCommanderCatalogContext): string {
  return context.factsSnapshotId ?? context.catalogSnapshotId;
}

function candidateColorExpression(context: AvailableCommanderCatalogContext): { sql: string; parameters: string[] } {
  const colors = context.colorIdentity;
  const colorPlaceholders = colors.map(() => "?").join(", ");
  const colorOutside =
    colors.length > 0
      ? `EXISTS (SELECT 1 FROM json_each(json_extract(candidate.facts_json, '$.colorIdentity.value')) color WHERE color.value NOT IN (${colorPlaceholders}))`
      : "json_array_length(json_extract(candidate.facts_json, '$.colorIdentity.value')) > 0";
  const landOutside =
    colors.length > 0
      ? `EXISTS (
        SELECT 1
        FROM json_each(json_extract(candidate.facts_json, '$.basicLandTypes.value')) land
        WHERE CASE land.value
          WHEN 'Plains' THEN 'W' WHEN 'Island' THEN 'U' WHEN 'Swamp' THEN 'B'
          WHEN 'Mountain' THEN 'R' WHEN 'Forest' THEN 'G' ELSE NULL
        END NOT IN (${colorPlaceholders})
      )`
      : `EXISTS (
        SELECT 1
        FROM json_each(json_extract(candidate.facts_json, '$.basicLandTypes.value')) land
        WHERE land.value <> 'Wastes'
      )`;
  return {
    sql: `CASE
        WHEN json_extract(candidate.facts_json, '$.colorIdentity.state') = 'unsupported'
          OR json_extract(candidate.facts_json, '$.basicLandTypes.state') = 'unsupported'
          THEN 'unsupported'
        WHEN json_extract(candidate.facts_json, '$.colorIdentity.state') <> 'known'
          OR json_extract(candidate.facts_json, '$.basicLandTypes.state') <> 'known'
          THEN 'unknown'
        WHEN ${colorOutside} OR ${landOutside} THEN 'outside'
        ELSE 'within'
      END`,
    parameters: [...colors, ...colors],
  };
}

function candidateLegalityExpression(context: AvailableCommanderCatalogContext): { sql: string; parameters: string[] } {
  const colors = context.colorIdentity;
  const colorPlaceholders = colors.map(() => "?").join(", ");
  const colorOutside =
    colors.length > 0
      ? `EXISTS (SELECT 1 FROM json_each(json_extract(candidate.facts_json, '$.colorIdentity.value')) color WHERE color.value NOT IN (${colorPlaceholders}))`
      : "json_array_length(json_extract(candidate.facts_json, '$.colorIdentity.value')) > 0";
  const landOutside =
    colors.length > 0
      ? `EXISTS (
        SELECT 1 FROM json_each(json_extract(candidate.facts_json, '$.basicLandTypes.value')) land
        WHERE CASE land.value
          WHEN 'Plains' THEN 'W' WHEN 'Island' THEN 'U' WHEN 'Swamp' THEN 'B'
          WHEN 'Mountain' THEN 'R' WHEN 'Forest' THEN 'G' ELSE NULL
        END NOT IN (${colorPlaceholders})
      )`
      : `EXISTS (
        SELECT 1 FROM json_each(json_extract(candidate.facts_json, '$.basicLandTypes.value')) land
        WHERE land.value <> 'Wastes'
      )`;
  const banned = context.profile.bannedOracleIds.state === "known" ? context.profile.bannedOracleIds.value : [];
  const bannedIds = [...new Set(banned)];
  const bannedExpression =
    bannedIds.length > 0 ? `candidate.oracle_id IN (${bannedIds.map(() => "?").join(", ")})` : "0";
  return {
    sql: `CASE
        WHEN ${bannedExpression} THEN 'illegal'
        WHEN json_extract(candidate.facts_json, '$.preGameChoice.state') = 'unsupported'
          OR json_extract(candidate.facts_json, '$.colorIdentity.state') = 'unsupported'
          OR json_extract(candidate.facts_json, '$.basicLandTypes.state') = 'unsupported'
          THEN 'unsupported'
        WHEN json_extract(candidate.facts_json, '$.preGameChoice.state') <> 'known'
          OR json_extract(candidate.facts_json, '$.colorIdentity.state') <> 'known'
          OR json_extract(candidate.facts_json, '$.basicLandTypes.state') <> 'known'
          THEN 'unknown'
        WHEN json_extract(candidate.facts_json, '$.preGameChoice.value.kind') <> 'none' THEN 'unknown'
        WHEN ${colorOutside} OR ${landOutside} THEN 'illegal'
        ELSE 'legal'
      END`,
    parameters: [...bannedIds, ...colors, ...colors],
  };
}

function correlatedCommanderExpression(
  oracleIdSql: string,
  expression: { sql: string; parameters: string[] },
  context: AvailableCommanderCatalogContext,
): { sql: string; parameters: string[] } {
  return {
    sql: `COALESCE((
      SELECT ${expression.sql}
      FROM ${commanderFactTable(context)} candidate
      WHERE candidate.source_snapshot_id = ? AND candidate.oracle_id = ${oracleIdSql}
    ), 'unknown')`,
    parameters: [...expression.parameters, commanderFactSnapshotId(context)],
  };
}

/** Build read-only correlated predicates without collapsing the caller's row grain. */
export function commanderFilterSql(
  oracleIdSql: string,
  filters: readonly CommanderExplorerFilter[],
  context: AvailableCommanderCatalogContext | undefined,
): CommanderFilterSql {
  if (filters.length === 0) return { clause: "", parameters: [] };
  if (!context) throw new Error("Resolved Commander context is required for Commander filters.");
  const clauses: string[] = [];
  const parameters: string[] = [];
  for (const filter of filters) {
    const expression = correlatedCommanderExpression(
      oracleIdSql,
      filter.kind === "commander-color" ? candidateColorExpression(context) : candidateLegalityExpression(context),
      context,
    );
    const placeholders = filter.outcomes.map(() => "?").join(", ");
    clauses.push(`${expression.sql} IN (${placeholders})`);
    parameters.push(...expression.parameters, ...filter.outcomes);
  }
  return {
    clause: clauses.length > 0 ? ` AND ${clauses.map((clause) => `(${clause})`).join(" AND ")}` : "",
    parameters,
  };
}

/** Build uncorrelated set predicates so SQLite evaluates the fact table once per filter. */
export function commanderOracleSetSql(
  oracleIdSql: string,
  filters: readonly CommanderExplorerFilter[],
  context: AvailableCommanderCatalogContext | undefined,
): CommanderFilterSql {
  if (filters.length === 0) return { clause: "", parameters: [] };
  if (!context) throw new Error("Resolved Commander context is required for Commander filters.");
  const table = commanderFactTable(context);
  const sourceId = commanderFactSnapshotId(context);
  const conditions: string[] = [];
  const parameters: string[] = [sourceId];
  for (const filter of filters) {
    const expression =
      filter.kind === "commander-color" ? candidateColorExpression(context) : candidateLegalityExpression(context);
    const placeholders = filter.outcomes.map(() => "?").join(", ");
    conditions.push(`COALESCE(${expression.sql}, 'unknown') IN (${placeholders})`);
    parameters.push(...expression.parameters, ...filter.outcomes);
  }
  let clause = ` AND (${oracleIdSql} IN (SELECT candidate.oracle_id FROM ${table} candidate WHERE candidate.source_snapshot_id = ? AND ${conditions.join(" AND ")})`;
  if (filters.every((filter) => (filter.outcomes as readonly string[]).includes("unknown"))) {
    clause += ` OR ${oracleIdSql} NOT IN (SELECT candidate.oracle_id FROM ${table} candidate WHERE candidate.source_snapshot_id = ?)`;
    parameters.push(sourceId);
  }
  clause += ")";
  return { clause, parameters };
}
