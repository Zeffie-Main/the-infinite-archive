import {
  type CardVersionFacts,
  type CatalogExplorerFilter,
  type DeckTokenRelation,
  type Finish,
  internalCollectionNamespacePrefix,
  joinManaCostFaces,
  normalizeCatalogName,
  paperRefusal,
  type SearchFilter,
} from "@mtg-tool/shared";
export { normalizeCatalogName };
import { cardVersionFacts, type DirectoryVersionScope, directoryVersionScope } from "./card-version.js";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import {
  type AvailableCommanderCatalogContext,
  commanderOracleSetSql,
  commanderFiltersFrom,
} from "./commander-catalog-filter.js";
import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import { anyOfSql, type SearchFilterContext, searchFilterSql } from "./search-filter-sql.js";

const searchTable = (connection: DatabaseConnection, table: string) =>
  isCatalogReadView(connection) ? `active_search_${table}` : table;
const catalogPriceOperatorSql = { eq: "=", lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;

type PreparedStatement = ReturnType<DatabaseConnection["sqlite"]["prepare"]>;
const preparedByConnection = new WeakMap<object, Map<string, PreparedStatement>>();

/**
 * Compiling a lookup against the composed read view expands every attached
 * component's UNION branch. Reuse one compiled statement for the request's read
 * connection instead of recompiling it once per unresolved import row.
 */
function prepareOnce(connection: DatabaseConnection, sql: string): PreparedStatement {
  let prepared = preparedByConnection.get(connection);
  if (!prepared) {
    prepared = new Map();
    preparedByConnection.set(connection, prepared);
  }
  let statement = prepared.get(sql);
  if (!statement) {
    statement = connection.sqlite.prepare(sql);
    prepared.set(sql, statement);
  }
  return statement;
}

export type CatalogMatchKind = "primary" | "face" | "printed";

const CARD_KIND_TYPE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["Token", "Token"],
  ["Emblem", "Emblem"],
  ["Plane", "Plane"],
  ["Phenomenon", "Phenomenon"],
  ["Scheme", "Scheme"],
  ["Vanguard", "Vanguard"],
  ["Conspiracy", "Conspiracy"],
  ["Dungeon", "Dungeon"],
  ["Stickers", "Sticker sheet"],
  ["Hero", "Hero card"],
  ["Rank", "Rank card"],
];
const CARD_KIND_SUBTYPE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["Attraction", "Attraction"],
  ["Contraption", "Contraption"],
];
const typeLineHasWord = (text: string, word: string) => new RegExp(`\\b${word}\\b`, "i").test(text);

export function cardKindFromTypeLine(typeLine: string): string | undefined {
  const firstFace = typeLine.split(" // ")[0] ?? "";
  const [types = "", subtypes = ""] = firstFace.split("—");
  for (const [word, label] of CARD_KIND_TYPE_LABELS) if (typeLineHasWord(types, word)) return label;
  if (types.trim().toLowerCase() === "card") return "Game piece";
  for (const [word, label] of CARD_KIND_SUBTYPE_LABELS) if (typeLineHasWord(subtypes, word)) return label;
  return undefined;
}

export interface CatalogSearchMatch {
  oracleId: string;
  canonicalName: string;
  matchedName: string;
  matchKind: CatalogMatchKind;
  /** What the card is when it is not an ordinary deck card, e.g. "Plane". */
  cardKind?: string;
  faceIndex?: number;
  printingId?: string;
  sourceSnapshotId: string;
  /** Supported default for the selected preview printing (or exact match without art). */
  defaultFinish?: Finish;
  preview?: {
    printingId: string;
    faceIndex: number;
    setCode: string;
    rarity?: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
    /** True only when this exact face has a cached small scan; otherwise request normal. */
    smallImage?: boolean;
  };
}

export interface CatalogCardDirectoryMatch extends Partial<CardVersionFacts> {
  oracleId: string;
  canonicalName: string;
  matchedName: string;
  matchKind: "primary";
  imageUri?: string;
  imageFace?: number;
  imageSize?: "small" | "normal";
  /** True only when the representative face has a cached small scan. */
  smallImage?: boolean;
  printingId?: string;
  priceMatch?: { printingId: string; finish: Finish; amount: string };
  setCode?: string;
  printingCount?: number;
  /** Distinct set+collector groups among the identity's active paper printings (all languages). */
  printCount?: number;
  /** Listed-finish rows across those same paper printings — the expanded view's finish choices. */
  finishChoiceCount?: number;
  rarity?: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
}

export interface CatalogCardDirectoryPage {
  offset: number;
  limit: number;
  totalCards: number;
  cards: CatalogCardDirectoryMatch[];
  /** The digital platforms with something to list in this mode, so the page offers no choice that is always empty. */
  digitalPlatforms: Array<"arena" | "mtgo">;
}

export interface CatalogCardDirectoryOptions {
  offset?: number;
  limit?: number;
  query?: string;
  filters?: CatalogExplorerFilter[];
  groupPrintings?: boolean;
  includePriceMatch?: boolean;
  sort?: "name" | "rarity" | "price";
  direction?: "asc" | "desc";
  commanderContext?: AvailableCommanderCatalogContext;
}

export interface CatalogReference {
  oracleId?: string;
  printingId?: string;
  name?: string;
}

export const catalogRepresentativePolicy = "catalog-representative-v1" as const;

export type CatalogRepresentativePolicy = typeof catalogRepresentativePolicy;

export type CatalogRepresentativeUnavailableReason =
  | "oracle-identity-unknown"
  | "no-eligible-printing"
  | "language-not-supported"
  | "finish-not-supported";

export type CatalogRepresentativeSelection =
  | {
      state: "selected";
      policy: CatalogRepresentativePolicy;
      requestedLanguage: string;
      printingId: string;
      setCode: string;
      collectorNumber: string;
      language: string;
      languageDefaulted: boolean;
    }
  | {
      state: "unavailable";
      policy: CatalogRepresentativePolicy;
      reason: CatalogRepresentativeUnavailableReason;
      requestedLanguage: string;
      languageDefaulted: boolean;
      requestedFinish?: Finish;
    };

export interface CatalogRepresentativeInput {
  oracleId: string;
  language?: string;
  finish?: Finish;
  /** Decks are paper: their export refuses a digital printing. */
  paperOnly?: boolean;
}

export type CatalogResolution =
  | {
      state: "resolved";
      oracleId: { state: "known"; value: string } | { state: "unknown"; reason: string };
      printingId?: string;
      canonicalName: string;
      matchedBy: Array<"oracle-id" | "printing-id" | "name">;
    }
  | {
      state: "ambiguous";
      reason: "name-matches-multiple-oracle-identities";
      candidates: CatalogSearchMatch[];
    }
  | {
      state: "unresolved";
      reason:
        | "empty-reference"
        | "oracle-id-not-found"
        | "printing-id-not-found"
        | "name-not-found"
        | "name-matches-non-playable-piece"
        | "no-paper-printing";
      relatedPrintingIds?: string[];
    }
  | {
      state: "conflict";
      reason: "identifier-mismatch" | "name-mismatch";
      detail: string;
    };

interface PrintingRow {
  printing_id: string;
  oracle_id: string | null;
  oracle_id_state: string;
  oracle_id_reason: string | null;
  name: string;
}

interface OracleRow {
  oracle_id: string;
  name: string;
}

interface SearchRow {
  oracle_id: string;
  canonical_name: string;
  matched_name: string;
  match_kind: CatalogMatchKind;
  face_index: number;
  printing_id: string | null;
  source_snapshot_id: string;
  match_rank?: number;
  kind_rank?: number;
}

export function resolveCatalogReference(
  connection: DatabaseConnection,
  reference: CatalogReference,
): CatalogResolution {
  const suppliedName = reference.name?.trim();
  if (!reference.oracleId && !reference.printingId && !suppliedName) {
    return { state: "unresolved", reason: "empty-reference" };
  }

  let printing: PrintingRow | undefined;
  if (reference.printingId) {
    for (const table of catalogLookupTables(connection, "printings")) {
      printing = connection.sqlite
        .prepare(`
        SELECT printing_id, oracle_id, oracle_id_state, oracle_id_reason, name
        FROM ${table} WHERE printing_id = ?
      `)
        .get(reference.printingId) as PrintingRow | undefined;
      if (printing) break;
    }
    if (!printing) return { state: "unresolved", reason: "printing-id-not-found" };
  }

  let oracle: OracleRow | undefined;
  const expectedOracleId = reference.oracleId ?? printing?.oracle_id ?? undefined;
  if (reference.oracleId) {
    for (const table of catalogLookupTables(connection, "oracle_cards")) {
      oracle = connection.sqlite
        .prepare(`
        SELECT oracle.oracle_id, oracle.name
        FROM ${table} oracle
        JOIN ${table.startsWith("active_search_") ? "active_search_source_snapshots" : "source_snapshots"} source
          ON source.id = oracle.source_snapshot_id
        WHERE oracle.oracle_id = ? AND source.status = 'active'
      `)
        .get(reference.oracleId) as OracleRow | undefined;
      if (oracle) break;
    }
    if (!oracle) return { state: "unresolved", reason: "oracle-id-not-found" };
  } else if (printing?.oracle_id) {
    for (const table of catalogLookupTables(connection, "oracle_cards")) {
      oracle = connection.sqlite
        .prepare(`SELECT oracle_id, name FROM ${table} WHERE oracle_id = ?`)
        .get(printing.oracle_id) as OracleRow | undefined;
      if (oracle) break;
    }
  }

  if (reference.oracleId && printing && (!printing.oracle_id || printing.oracle_id !== reference.oracleId)) {
    return {
      state: "conflict",
      reason: "identifier-mismatch",
      detail: `Printing ${printing.printing_id} does not belong to Oracle identity ${reference.oracleId}.`,
    };
  }

  let nameCandidates: CatalogSearchMatch[] | undefined;
  if (suppliedName) {
    const normalizedName = normalizeCatalogName(suppliedName);
    if (!normalizedName) return { state: "unresolved", reason: "name-not-found" };
    const exactCanonicalCandidates = exactCanonicalNameMatches(connection, suppliedName, normalizedName);
    nameCandidates =
      exactCanonicalCandidates.length > 0 ? exactCanonicalCandidates : exactNameMatches(connection, normalizedName);
    const printingTable = searchTable(connection, "printings");
    if (
      nameCandidates.length === 0 &&
      prepareOnce(connection, "SELECT 1 FROM pragma_table_info(?) WHERE name = 'flavor_name'").get(printingTable)
    ) {
      const rows = prepareOnce(
        connection,
        `
        SELECT printing.oracle_id, oracle.name AS canonical_name, printing.flavor_name AS matched_name,
          'printed' AS match_kind, -1 AS face_index, printing.printing_id, printing.source_snapshot_id
        FROM ${searchTable(connection, "printings")} printing
        JOIN ${searchTable(connection, "oracle_cards")} oracle ON oracle.oracle_id = printing.oracle_id
        JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = printing.source_snapshot_id
        WHERE source.status = 'active' AND printing.flavor_name IS NOT NULL
          AND (? IS NULL OR printing.printing_id = ?)
        ORDER BY oracle.name, printing.oracle_id, printing.printing_id
      `,
      ).all([printing?.printing_id ?? null, printing?.printing_id ?? null]) as SearchRow[];
      const matches = rows.filter((row) => normalizeCatalogName(row.matched_name) === normalizedName);
      nameCandidates = deduplicateOracleMatches(matches, 100);
      for (const candidate of nameCandidates) {
        if (matches.filter((row) => row.oracle_id === candidate.oracleId).length !== 1) delete candidate.printingId;
      }
    }
    const selectedFlavor =
      printing &&
      prepareOnce(connection, "SELECT 1 FROM pragma_table_info(?) WHERE name = 'flavor_name'").get(printingTable)
        ? (
            prepareOnce(connection, `SELECT flavor_name FROM ${printingTable} WHERE printing_id = ?`).get(
              printing.printing_id,
            ) as { flavor_name: string | null } | undefined
          )?.flavor_name
        : null;
    const selectedFlavorMatches = !!selectedFlavor && normalizeCatalogName(selectedFlavor) === normalizedName;
    const printingWithoutOracleMatches =
      printing && !printing.oracle_id
        ? normalizeCatalogName(printing.name) === normalizedName ||
          printingAliasMatches(connection, printing.printing_id, normalizedName)
        : false;
    if (
      (expectedOracleId &&
        !nameCandidates.some((candidate) => candidate.oracleId === expectedOracleId) &&
        !selectedFlavorMatches) ||
      (printing && !printing.oracle_id && !printingWithoutOracleMatches && !selectedFlavorMatches)
    ) {
      return {
        state: "conflict",
        reason: "name-mismatch",
        detail: `Name ${JSON.stringify(suppliedName)} does not match the supplied identifier.`,
      };
    }
    if (!reference.oracleId && !reference.printingId) {
      const primaryCandidates = nameCandidates.filter((candidate) => candidate.matchKind === "primary");
      const preferredCandidates = primaryCandidates.length > 0 ? primaryCandidates : nameCandidates;
      if (preferredCandidates.length > 1) {
        return {
          state: "ambiguous",
          reason: "name-matches-multiple-oracle-identities",
          candidates: preferredCandidates,
        };
      }
      if (preferredCandidates.length === 1) {
        const match = preferredCandidates[0]!;
        return {
          state: "resolved",
          oracleId: { state: "known", value: match.oracleId },
          printingId: match.printingId,
          canonicalName: match.canonicalName,
          matchedBy: ["name"],
        };
      }

      const relatedPrintingIds = nonPlayableNameMatches(connection, normalizedName);
      if (relatedPrintingIds.length > 0) {
        return {
          state: "unresolved",
          reason: "name-matches-non-playable-piece",
          relatedPrintingIds,
        };
      }
      return { state: "unresolved", reason: "name-not-found" };
    }
  }

  if (printing) {
    return {
      state: "resolved",
      oracleId: printing.oracle_id
        ? { state: "known", value: printing.oracle_id }
        : { state: "unknown", reason: printing.oracle_id_reason ?? "not-in-source" },
      printingId: printing.printing_id,
      canonicalName: oracle?.name ?? printing.name,
      matchedBy: [
        "printing-id",
        ...(reference.oracleId ? (["oracle-id"] as const) : []),
        ...(suppliedName ? (["name"] as const) : []),
      ],
    };
  }

  if (oracle) {
    return {
      state: "resolved",
      oracleId: { state: "known", value: oracle.oracle_id },
      canonicalName: oracle.name,
      matchedBy: ["oracle-id", ...(suppliedName ? (["name"] as const) : [])],
    };
  }

  return { state: "unresolved", reason: "name-not-found" };
}

/** Resolve a reference for a paper deck: a card whose printings are all digital is never the answer. */
export function resolvePaperCatalogReference(
  connection: DatabaseConnection,
  reference: CatalogReference,
): CatalogResolution {
  const resolution = resolveCatalogReference(connection, reference);
  if (resolution.state !== "resolved" && resolution.state !== "ambiguous") return resolution;
  const oracleIds =
    resolution.state === "ambiguous"
      ? resolution.candidates.map((candidate) => candidate.oracleId)
      : resolution.oracleId.state === "known"
        ? [resolution.oracleId.value]
        : [];
  if (oracleIds.length === 0) return resolution;
  const version = cardVersionFacts(connection, "oracle_id", oracleIds);
  const paper = new Set(oracleIds.filter((oracleId) => !paperRefusal(version.get(oracleId) ?? {})));
  if (paper.size === 0) return { state: "unresolved", reason: "no-paper-printing" };
  if (resolution.state === "resolved" || paper.size === oracleIds.length) return resolution;
  const candidates = resolution.candidates.filter((candidate) => paper.has(candidate.oracleId));
  if (candidates.length > 1) return { ...resolution, candidates };
  const match = candidates[0]!;
  return {
    state: "resolved",
    oracleId: { state: "known", value: match.oracleId },
    printingId: match.printingId,
    canonicalName: match.canonicalName,
    matchedBy: ["name"],
  };
}

/**
 * Select the deterministic catalog representation used by collection imports
 * when a CSV supplies only a card name. This mirrors the Cards directory's
 * representative printing policy: active paper printings in the requested
 * language (English when absent), a sharp picture first, then earliest known
 * release date, then stable set/collector/printing ordering. A card with no paper printing at all
 * uses its digital printings in the same order. Artwork is not an eligibility fact,
 * and this selection never asserts the physical copy's printing or finish.
 */
export function selectCatalogRepresentativePrinting(
  connection: DatabaseConnection,
  input: CatalogRepresentativeInput,
): CatalogRepresentativeSelection {
  const requestedLanguage = input.language?.trim().toLocaleLowerCase("en-US") || "en";
  const languageDefaulted = !input.language?.trim();
  const policy = catalogRepresentativePolicy;
  const eligibleWhere = `
    FROM ${searchTable(connection, "printings")} printing
    JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = printing.source_snapshot_id
    WHERE source.status = 'active'
      AND printing.oracle_id = ?
      AND printing.language = ?
      AND (instr(printing.games_json, '"paper"') > 0${
        input.paperOnly
          ? ""
          : ` OR NOT EXISTS (
            SELECT 1 FROM ${searchTable(connection, "printings")} paper
            JOIN ${searchTable(connection, "source_snapshots")} paper_source ON paper_source.id = paper.source_snapshot_id
            WHERE paper_source.status = 'active' AND paper.oracle_id = printing.oracle_id
              AND instr(paper.games_json, '"paper"') > 0
          )`
      })
      AND ${notFrontCard("printing")}`;
  const row = connection.sqlite
    .prepare(`
    SELECT printing.printing_id, printing.set_code, printing.collector_number, printing.language
    ${eligibleWhere}
      ${
        input.finish
          ? `AND EXISTS (
            SELECT 1
            FROM ${searchTable(connection, "printing_finishes")} printing_finish
            WHERE printing_finish.printing_id = printing.printing_id
              AND printing_finish.finish = ?
          )`
          : ""
      }
    ORDER BY
      ${sharpPictureFirst("printing", searchTable(connection, "printing_images"))},
      CASE WHEN printing.released_at_state = 'known' THEN 0 ELSE 1 END,
      printing.released_at,
      printing.set_code,
      printing.collector_number,
      printing.printing_id
    LIMIT 1
  `)
    .get(input.oracleId, requestedLanguage, ...(input.finish ? [input.finish] : [])) as
    | {
        printing_id: string;
        set_code: string;
        collector_number: string;
        language: string;
      }
    | undefined;
  if (row) {
    return {
      state: "selected",
      policy,
      requestedLanguage,
      languageDefaulted,
      printingId: row.printing_id,
      setCode: row.set_code,
      collectorNumber: row.collector_number,
      language: row.language,
    };
  }

  const languageEligible = Boolean(
    connection.sqlite.prepare(`SELECT 1 ${eligibleWhere} LIMIT 1`).get(input.oracleId, requestedLanguage),
  );
  return {
    state: "unavailable",
    policy,
    requestedLanguage,
    languageDefaulted,
    ...(input.finish ? { requestedFinish: input.finish } : {}),
    reason: !languageEligible
      ? languageDefaulted
        ? "no-eligible-printing"
        : "language-not-supported"
      : input.finish
        ? "finish-not-supported"
        : "no-eligible-printing",
  };
}

function printingAliasMatches(connection: DatabaseConnection, printingId: string, normalizedName: string): boolean {
  for (const table of catalogLookupTables(connection, "printing_name_aliases"))
    if (
      connection.sqlite
        .prepare(`SELECT 1 FROM ${table} WHERE printing_id = ? AND normalized_name = ?`)
        .get(printingId, normalizedName)
    )
      return true;
  return false;
}

// Jumpstart theme ("front") cards are catalog printings but never playable cards; card
// search and the directory hide them, while set browsing and collections keep them.
export function notFrontCard(printingAlias: string): string {
  return `lower(coalesce(${printingAlias}.set_name, '')) NOT LIKE '%front card%'`;
}

// The one rule for which Oracle identities card search shows as playable cards: an active paper printing that is not a front card.
function playableCatalogExists(connection: DatabaseConnection, oracleIdSql: string): string {
  return `EXISTS (
        SELECT 1 FROM ${searchTable(connection, "printings")} playable
        JOIN ${searchTable(connection, "source_snapshots")} playable_source
          ON playable_source.id = playable.source_snapshot_id AND playable_source.status = 'active'
        WHERE playable.oracle_id = ${oracleIdSql} AND instr(playable.games_json, '"paper"') > 0
          AND ${notFrontCard("playable")}
      )`;
}

function playableCatalogFilter(connection: DatabaseConnection, oracleIdSql: string): string {
  return ` AND ${playableCatalogExists(connection, oracleIdSql)}`;
}

/** Sorts a printing with a sharp picture before one without, by the face the app shows; a printing never drops out. */
export function sharpPictureFirst(printingAlias: string, imagesTable = "printing_images"): string {
  // One lookup per face: an ORDER BY here makes SQLite read the whole composed view for every printing.
  const status = (face: number) =>
    `(SELECT image_status FROM ${imagesTable} WHERE printing_id = ${printingAlias}.printing_id AND face_index = ${face})`;
  return `CASE WHEN coalesce(${status(-1)}, ${status(0)}) = 'highres_scan' THEN 0 ELSE 1 END`;
}

export function searchCatalog(
  connection: DatabaseConnection,
  query: string,
  options: { limit?: number; nameOnly?: boolean; collectionOnly?: boolean } = {},
): CatalogSearchMatch[] {
  const normalized = normalizeCatalogName(query);
  if (!normalized) return [];
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const escaped = escapeLike(normalized);
  const nameFilter = options.nameOnly ? " AND match_kind = 'primary'" : "";
  // Every active binder counts as one collection; a registered deck's hidden
  // source is not a binder, and a retired binder no longer owns its lots.
  const binderRetirementFilter = connection.sqlite
    .prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name='retired_at'")
    .get()
    ? ` AND NOT EXISTS (
        SELECT 1 FROM named_collections retired
        WHERE retired.source_namespace = head.source_namespace AND retired.retired_at IS NOT NULL
      )`
    : "";
  const identityFilter = options.collectionOnly
    ? " AND EXISTS (SELECT 1 FROM collection_identities identity WHERE identity.oracle_id = names.oracle_id)"
    : "";
  // An IN list is materialized once but probed without an index, so each
  // candidate scanned every owned identity; EXISTS probes its automatic index.
  const oracleId = options.collectionOnly ? lotCardSql("lot", connection.sqlite) : "";
  const collectionIdentityCte = options.collectionOnly
    ? `WITH collection_identities AS MATERIALIZED (
        SELECT DISTINCT ${oracleId} AS oracle_id
        FROM collection_source_heads head
        JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
        JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
        WHERE ${oracleId} IS NOT NULL
          AND head.source_namespace NOT LIKE '${internalCollectionNamespacePrefix}%'${binderRetirementFilter}
      )
      `
    : "";
  const playableFilter = playableCatalogFilter(connection, "names.oracle_id");
  // Keep each card's best alias row before LIMIT so hundreds of printed aliases of one name cannot crowd out other cards.
  const rankedMatches = (match: string) =>
    connection.sqlite.prepare(`${collectionIdentityCte}SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY oracle_id ORDER BY name_rank, kind_rank, matched_name, printing_id) AS oracle_position
        FROM (
          SELECT filtered.*,
            CASE
              WHEN normalized_name = ? THEN 0
              WHEN normalized_name LIKE ? ESCAPE '\\' THEN 1
              ELSE 2
            END AS name_rank,
            CASE match_kind WHEN 'primary' THEN 0 WHEN 'face' THEN 1 ELSE 2 END AS kind_rank
          FROM (${searchRowsSql(connection)}
            WHERE ${match}${nameFilter}${identityFilter}${playableFilter}
          ) filtered
        )
      )
      WHERE oracle_position = 1
      ORDER BY name_rank, kind_rank, canonical_name, oracle_id
      LIMIT ?
    `);
  // Exact and prefix names rank before every containment-only match, so when
  // the indexed prefix pass already fills the page the full alias scan cannot
  // change the answer. Short result sets still take the complete pass.
  const prefixPattern = `${escaped}%`;
  const globPrefix = `${normalized.replace(/[*?[]/gu, (value) => `[${value}]`)}*`;
  let rows = rankedMatches("(normalized_name = ? OR normalized_name GLOB ?)").all(
    normalized,
    prefixPattern,
    normalized,
    globPrefix,
    limit,
  ) as SearchRow[];
  if (rows.length < limit)
    rows = rankedMatches("normalized_name LIKE ? ESCAPE '\\'").all(
      normalized,
      prefixPattern,
      `%${escaped}%`,
      limit,
    ) as SearchRow[];
  return hydrateCatalogSearchMatches(connection, deduplicateOracleMatches(rows, limit));
}

function hydrateCatalogSearchMatches(
  connection: DatabaseConnection,
  matches: CatalogSearchMatch[],
): CatalogSearchMatch[] {
  if (!matches.length) return matches;
  const placeholders = matches.map(() => "?").join(",");
  const cardKinds = new Map<string, string>();
  const kindRows = connection.sqlite
    .prepare(`
    SELECT face.oracle_id, face.facts_json FROM ${searchTable(connection, "card_faces")} face
    JOIN ${searchTable(connection, "oracle_cards")} oracle ON oracle.oracle_id = face.oracle_id
    JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = oracle.source_snapshot_id AND source.status = 'active'
    WHERE face.oracle_id IN (${placeholders}) AND face.face_index = 0
  `)
    .all(...matches.map((match) => match.oracleId)) as Array<{ oracle_id: string; facts_json: string | null }>;
  for (const row of kindRows) {
    try {
      const typeLine = (JSON.parse(row.facts_json ?? "{}") as { typeLine?: { state?: string; value?: unknown } })
        .typeLine;
      if (typeLine?.state === "known" && typeof typeLine.value === "string") {
        const kind = cardKindFromTypeLine(typeLine.value);
        if (kind) cardKinds.set(row.oracle_id, kind);
      }
    } catch {
      // Unknown or broken JSON gives no label.
    }
  }
  const previews = connection.sqlite
    .prepare(`
    WITH ranked AS (
      SELECT printing.oracle_id, printing.printing_id, printing.set_code, printing.rarity,
        printing.rarity_state, image.face_index,
        CASE WHEN image.small_uri_state = 'known' AND image.small_uri IS NOT NULL THEN 1 ELSE 0 END AS small_image,
        row_number() OVER (PARTITION BY printing.oracle_id ORDER BY
          CASE WHEN image.printing_id IS NULL THEN 1 ELSE 0 END,
          ${sharpPictureFirst("printing", searchTable(connection, "printing_images"))},
          CASE WHEN image.face_index = -1 THEN 0 ELSE image.face_index + 1 END,
          printing.released_at DESC, printing.set_code COLLATE NOCASE,
          printing.collector_number COLLATE NOCASE, printing.printing_id) AS position
      FROM ${searchTable(connection, "printings")} printing
      JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = printing.source_snapshot_id AND source.status = 'active'
      LEFT JOIN ${searchTable(connection, "printing_images")} image ON image.printing_id = printing.printing_id
        AND (image.small_uri_state = 'known' OR image.normal_uri_state = 'known')
      WHERE printing.oracle_id IN (${placeholders})
        AND printing.language = 'en' AND instr(printing.games_json, '"paper"') > 0
    )
    SELECT oracle_id, printing_id, set_code, rarity, rarity_state, face_index, small_image
    FROM ranked WHERE position = 1
  `)
    .all(...matches.map((match) => match.oracleId)) as Array<{
    oracle_id: string;
    printing_id: string;
    set_code: string;
    rarity: string | null;
    rarity_state: string;
    face_index: number | null;
    small_image: number;
  }>;
  // A printing without a sourced scan still resolves an exact paper printing for
  // the row, so artwork absence never makes a playable card unselectable.
  const previewByOracle = new Map<string, NonNullable<CatalogSearchMatch["preview"]>>();
  const printingByOracle = new Map<string, string>();
  for (const preview of previews) {
    if (preview.face_index === null) {
      printingByOracle.set(preview.oracle_id, preview.printing_id);
      continue;
    }
    previewByOracle.set(preview.oracle_id, {
      printingId: preview.printing_id,
      faceIndex: preview.face_index,
      setCode: preview.set_code,
      smallImage: preview.small_image === 1,
      ...(preview.rarity_state === "known" && preview.rarity
        ? { rarity: preview.rarity as NonNullable<CatalogSearchMatch["preview"]>["rarity"] }
        : {}),
    });
  }
  const selected = matches.map((match) => ({
    ...match,
    ...(cardKinds.has(match.oracleId) ? { cardKind: cardKinds.get(match.oracleId)! } : {}),
    ...(previewByOracle.has(match.oracleId) ? { preview: previewByOracle.get(match.oracleId)! } : {}),
    ...(!match.printingId && !previewByOracle.has(match.oracleId) && printingByOracle.has(match.oracleId)
      ? { printingId: printingByOracle.get(match.oracleId)! }
      : {}),
  }));
  const printingIds = [
    ...new Set(
      selected.flatMap((match) => {
        const id = match.preview?.printingId ?? match.printingId;
        return id ? [id] : [];
      }),
    ),
  ];
  if (!printingIds.length) return selected;
  // Direct ID predicates keep compound-view child reads bounded to these results.
  const finishes = connection.sqlite
    .prepare(`
    SELECT printing_id, finish FROM ${searchTable(connection, "printing_finishes")}
    WHERE printing_id IN (${printingIds.map(() => "?").join(",")})
      AND finish IN ('nonfoil', 'foil', 'etched')
  `)
    .all(...printingIds) as Array<{ printing_id: string; finish: Finish }>;
  const priority: Finish[] = ["nonfoil", "foil", "etched"];
  const defaults = new Map<string, Finish>();
  for (const row of finishes) {
    const current = defaults.get(row.printing_id);
    if (!current || priority.indexOf(row.finish) < priority.indexOf(current)) defaults.set(row.printing_id, row.finish);
  }
  return selected.map((match) => {
    const id = match.preview?.printingId ?? match.printingId;
    const defaultFinish = id ? defaults.get(id) : undefined;
    return { ...match, ...(defaultFinish ? { defaultFinish } : {}) };
  });
}

/** One playable paper card chosen evenly from card search's eligible Oracle identities. */
export function randomCatalogCard(connection: DatabaseConnection): CatalogSearchMatch | null {
  const from = `FROM ${searchTable(connection, "oracle_cards")} oracle
    JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = oracle.source_snapshot_id
    WHERE source.status = 'active'`;
  const total = (connection.sqlite.prepare(`SELECT count(*) AS count ${from}`).get() as { count: number }).count;
  if (total === 0) return null;
  type Row = { oracle_id: string; name: string; source_snapshot_id: string };
  const hydrate = (row: Row) =>
    hydrateCatalogSearchMatches(connection, [
      {
        oracleId: row.oracle_id,
        canonicalName: row.name,
        matchedName: row.name,
        matchKind: "primary",
        sourceSnapshotId: row.source_snapshot_id,
      },
    ])[0] ?? null;
  const rowAt = connection.sqlite.prepare(
    `SELECT oracle.oracle_id, oracle.name, oracle.source_snapshot_id ${from}
    ORDER BY oracle.oracle_id
    LIMIT 1 OFFSET ?`,
  );
  const isPlayable = connection.sqlite.prepare(`SELECT ${playableCatalogExists(connection, "?")}`).pluck();
  // Sampling all active Oracle cards and rejecting the hidden ones avoids scanning an eligibility subquery for
  // every row before a random offset; the exact scan below still covers a store where eligible cards are rare.
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const row = rowAt.get(Math.floor(Math.random() * total)) as Row | undefined;
    if (row && isPlayable.get(row.oracle_id) === 1) return hydrate(row);
  }
  const eligibleFrom = `${from}${playableCatalogFilter(connection, "oracle.oracle_id")}`;
  const eligible = (connection.sqlite.prepare(`SELECT count(*) AS count ${eligibleFrom}`).get() as { count: number })
    .count;
  if (eligible === 0) return null;
  const row = connection.sqlite
    .prepare(
      `SELECT oracle.oracle_id, oracle.name, oracle.source_snapshot_id ${eligibleFrom}
      ORDER BY oracle.oracle_id
      LIMIT 1 OFFSET ?`,
    )
    .get(Math.floor(Math.random() * eligible)) as Row | undefined;
  return row ? hydrate(row) : null;
}

/** Mana cost text per Oracle id (faces joined with " // "); ids whose cost is unsourced are omitted. */
export function catalogManaCosts(connection: DatabaseConnection, oracleIds: string[]): Record<string, string> {
  if (!oracleIds.length) return {};
  const rows = connection.sqlite
    .prepare(`
    SELECT face.oracle_id, face.facts_json FROM ${searchTable(connection, "card_faces")} face
    JOIN ${searchTable(connection, "oracle_cards")} oracle ON oracle.oracle_id = face.oracle_id
    JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = oracle.source_snapshot_id AND source.status = 'active'
    WHERE face.oracle_id IN (${oracleIds.map(() => "?").join(",")}) ORDER BY face.oracle_id, face.face_index
  `)
    .all(...oracleIds) as Array<{ oracle_id: string; facts_json: string | null }>;
  const costs: Record<string, string[]> = {};
  for (const row of rows) {
    try {
      const cost = (JSON.parse(row.facts_json ?? "{}") as { manaCost?: { state?: string; value?: string } }).manaCost;
      if (cost?.state === "known" && typeof cost.value === "string") (costs[row.oracle_id] ??= []).push(cost.value);
    } catch {
      // An unreadable face leaves the cost unknown rather than guessed.
    }
  }
  return Object.fromEntries(Object.entries(costs).map(([id, faces]) => [id, joinManaCostFaces(faces)]));
}

/** Count the distinct Oracle names exposed by the active card search. */
export function countCatalogCardNames(connection: DatabaseConnection): number {
  return (
    connection.sqlite
      .prepare(`
    SELECT count(DISTINCT oracle.name) AS count
    FROM ${searchTable(connection, "oracle_cards")} oracle
    JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = oracle.source_snapshot_id
    WHERE source.status = 'active'
  `)
      .get() as { count: number }
  ).count;
}

type DirectoryDirection = "ASC" | "DESC";
const directoryNameOrder = (direction: DirectoryDirection) =>
  `oracle.name COLLATE NOCASE ${direction}, oracle.name ${direction}`;
const directoryOracleOrder = (direction: DirectoryDirection) =>
  `${directoryNameOrder(direction)}, oracle.oracle_id ASC`;
const directoryPrintingOrder = (direction: DirectoryDirection) =>
  `${directoryNameOrder(direction)}, printing.released_at DESC, printing.set_code ASC, printing.collector_number ASC, printing.printing_id ASC`;
const activeDirectorySources = "SELECT id FROM source_snapshots WHERE status = 'active'";

const directoryPrintingEligibility = (
  versionScope: DirectoryVersionScope,
  printing: string,
  languageCondition = `${printing}.language IN ('en')`,
) => `${languageCondition} AND ${versionScope(printing)} AND ${notFrontCard(printing)}`;

function groupedRepresentativeBoosterCondition(filters: CatalogExplorerFilter[], alias: string): string {
  const leafCondition = (filter: Extract<SearchFilter, { kind: "booster" }>): string =>
    filter.negated === true
      ? `booster_kind(${alias}.set_code, ${alias}.collector_number) <> 'unknown'`
      : `booster_kind(${alias}.set_code, ${alias}.collector_number) = '${filter.value.replaceAll("'", "''")}'`;
  const conditions: string[] = [];
  for (const filter of filters) {
    if (filter.kind === "booster") conditions.push(`(${leafCondition(filter)})`);
    else if (filter.kind === "any-of" && filter.branches.flat().some((leaf) => leaf.kind === "booster")) {
      const branches = filter.branches.map((branch) => {
        const boosterLeaves = branch.filter(
          (leaf): leaf is Extract<SearchFilter, { kind: "booster" }> => leaf.kind === "booster",
        );
        if (boosterLeaves.length === 0) return "1 = 1";
        return boosterLeaves.map((leaf) => `(${leafCondition(leaf)})`).join(" AND ");
      });
      conditions.push(`(${branches.map((branch) => `(${branch})`).join(" OR ")})`);
    }
  }
  return conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";
}

function selectUnfilteredDirectoryPage(
  connection: DatabaseConnection,
  activeDirectory: string,
  versionScope: DirectoryVersionScope,
  grouped: boolean,
  offset: number,
  limit: number,
  direction: DirectoryDirection,
): { totalCards: number; oracleIds: string[]; pageOffset: number } {
  // Count from a sequential printing scan before any representative or image lookup.
  const printingOracles = connection.sqlite
    .prepare(`${activeDirectory}
    SELECT printing.oracle_id FROM printings printing
    WHERE printing.oracle_id IS NOT NULL AND ${directoryPrintingEligibility(versionScope, "printing")}
      AND printing.source_snapshot_id IN (${activeDirectorySources})
  `)
    .pluck()
    .all() as string[];
  const printingCounts = new Map<string, number>();
  for (const oracleId of printingOracles) printingCounts.set(oracleId, (printingCounts.get(oracleId) ?? 0) + 1);

  const oracles = (
    connection.sqlite
      .prepare(`${activeDirectory}
    SELECT oracle.oracle_id, oracle.name FROM oracle_cards oracle
    ${grouped ? `WHERE oracle.source_snapshot_id IN (${activeDirectorySources})` : ""}
    ORDER BY ${directoryOracleOrder(direction)}
  `)
      .all() as { oracle_id: string; name: string }[]
  ).filter((row) => printingCounts.has(row.oracle_id));
  if (grouped) {
    return {
      totalCards: oracles.length,
      oracleIds: oracles.slice(offset, offset + limit).map((row) => row.oracle_id),
      pageOffset: 0,
    };
  }

  // Identical names can have different Oracle IDs, and their printing dates can interleave.
  const oracleIds: string[] = [];
  let totalCards = 0;
  let pageOffset = 0;
  for (let start = 0; start < oracles.length; ) {
    const name = oracles[start]!.name;
    let end = start;
    let printingCount = 0;
    do {
      printingCount += printingCounts.get(oracles[end++]!.oracle_id)!;
    } while (oracles[end]?.name === name);
    if (totalCards < offset + limit && totalCards + printingCount > offset) {
      if (oracleIds.length === 0) pageOffset = offset - totalCards;
      for (let index = start; index < end; index++) oracleIds.push(oracles[index]!.oracle_id);
    }
    totalCards += printingCount;
    start = end;
  }
  return { totalCards, oracleIds, pageOffset };
}

/** Return a page of the active card directory in the requested mode. */
export function listCatalogCardNames(
  connection: DatabaseConnection,
  options: CatalogCardDirectoryOptions = {},
): CatalogCardDirectoryPage {
  const nameSort = !options.sort || options.sort === "name";
  const unfilteredName =
    nameSort && !options.query?.trim() && !options.filters?.some((filter) => filter.kind !== "card-version");
  if (unfilteredName && !connection.sqlite.inTransaction) {
    return connection.sqlite.transaction(listCatalogCardNamesInSnapshot).deferred(connection, options, unfilteredName);
  }
  return listCatalogCardNamesInSnapshot(connection, options, unfilteredName);
}

function listCatalogCardNamesInSnapshot(
  connection: DatabaseConnection,
  options: CatalogCardDirectoryOptions,
  unfilteredName: boolean,
): CatalogCardDirectoryPage {
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.min(300, Math.max(1, Math.floor(options.limit ?? 60)));
  const direction = options.direction === "desc" ? "DESC" : "ASC";
  // Bind every nested directory query to the proven active component set.
  // NOT MATERIALIZED keeps correlated lookups on the attached table indexes;
  // the full compatibility/history views remain available to exact references.
  const activeDirectory = isCatalogReadView(connection)
    ? `WITH ${[
        "oracle_cards",
        "oracle_name_aliases",
        "card_faces",
        "printings",
        "printing_images",
        "printing_finishes",
        "price_observations",
        "source_snapshots",
      ]
        .map((table) => `${table} AS NOT MATERIALIZED (SELECT * FROM active_search_${table})`)
        .join(",")} `
    : "";
  const versionScope = directoryVersionScope(options.filters ?? [], options.groupPrintings !== false);
  const filter = catalogDirectoryFilterSql(
    options.filters ?? [],
    versionScope,
    options.groupPrintings !== false,
    options.commanderContext,
  );
  const nameFilter = catalogDirectoryNameFilter(options.query);
  const digitalPlatforms = () => {
    const listed = (value: "arena" | "mtgo") => {
      const scope = directoryVersionScope([{ kind: "card-version", value }], options.groupPrintings !== false);
      return `EXISTS (SELECT 1 FROM printings printing
        WHERE printing.oracle_id IS NOT NULL AND ${directoryPrintingEligibility(scope, "printing")}
          AND printing.source_snapshot_id IN (${activeDirectorySources}))`;
    };
    const found = connection.sqlite
      .prepare(`${activeDirectory} SELECT ${listed("arena")} AS arena, ${listed("mtgo")} AS mtgo`)
      .get() as { arena: number; mtgo: number };
    return (["arena", "mtgo"] as const).filter((platform) => found[platform]);
  };
  // A supplied term that normalizes to nothing can match no canonical name.
  if (options.query?.trim() && nameFilter.parameters.length === 0) {
    return { offset, limit, totalCards: 0, cards: [], digitalPlatforms: digitalPlatforms() };
  }
  const unfilteredPage = unfilteredName
    ? selectUnfilteredDirectoryPage(
        connection,
        activeDirectory,
        versionScope,
        options.groupPrintings !== false,
        offset,
        limit,
        direction,
      )
    : undefined;
  if (unfilteredPage?.oracleIds.length === 0) {
    return { offset, limit, totalCards: unfilteredPage.totalCards, cards: [], digitalPlatforms: digitalPlatforms() };
  }
  if (options.groupPrintings === false) {
    const filters = options.filters ?? [];
    const languages = listedLanguages(filters);
    const languageCondition = hasPositiveSetFilter(filters)
      ? `(printing.language IN (${languages}) OR (printing.set_code IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM printings english_printing
          JOIN source_snapshots english_source ON english_source.id = english_printing.source_snapshot_id
          WHERE english_printing.set_code = printing.set_code
            AND english_printing.language = 'en'
            AND ${versionScope("english_printing")}
            AND english_source.status = 'active'
        )))`
      : `printing.language IN (${languages})`;
    const eligibility = directoryPrintingEligibility(versionScope, "printing", languageCondition);
    const totalCards =
      unfilteredPage?.totalCards ??
      (
        connection.sqlite
          .prepare(`${activeDirectory}
      SELECT count(*) AS count
      FROM printings printing
      JOIN oracle_cards oracle ON oracle.oracle_id = printing.oracle_id
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND ${eligibility}
        ${filter.clause}
        ${nameFilter.clause}
    `)
          .get(...filter.parameters, ...nameFilter.parameters) as { count: number }
      ).count;
    const rows = connection.sqlite
      .prepare(`${activeDirectory}
      SELECT printing.printing_id, oracle.oracle_id, oracle.name, printing.set_code,
        printing.rarity, printing.rarity_state,
        CASE WHEN image.normal_uri_state = 'known' THEN image.normal_uri
             WHEN image.small_uri_state = 'known' THEN image.small_uri END AS image_uri,
        CASE WHEN image.normal_uri_state = 'known' THEN 'normal'
             WHEN image.small_uri_state = 'known' THEN 'small' END AS image_size,
        CASE WHEN image.small_uri_state = 'known' AND image.small_uri IS NOT NULL THEN 1 ELSE 0 END AS small_image,
        (SELECT CASE WHEN EXISTS (
          SELECT 1 FROM printing_images single_face
          WHERE single_face.printing_id = printing.printing_id AND single_face.face_index = -1
        ) THEN -1 ELSE 0 END) AS image_face
      FROM printings printing
      JOIN oracle_cards oracle ON oracle.oracle_id = printing.oracle_id
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id
      LEFT JOIN printing_images image
        ON image.printing_id = printing.printing_id
        AND image.face_index = (
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM printing_images single_face
            WHERE single_face.printing_id = printing.printing_id AND single_face.face_index = -1
          ) THEN -1 ELSE 0 END
        )
      WHERE source.status = 'active'
        AND ${eligibility}
        ${filter.clause}
        ${nameFilter.clause}
        ${unfilteredPage ? "AND printing.oracle_id IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY ${
        options.sort === "rarity"
          ? `CASE WHEN printing.rarity_state = 'known' AND printing.rarity IN ('common', 'uncommon', 'rare', 'mythic') THEN 0 ELSE 1 END ASC,
           CASE printing.rarity
             WHEN 'common' THEN 0 WHEN 'uncommon' THEN 1 WHEN 'rare' THEN 2
             WHEN 'mythic' THEN 3 ELSE NULL
           END ${direction}, oracle.name COLLATE NOCASE ASC, printing.set_code COLLATE NOCASE ASC, printing.collector_number COLLATE NOCASE ASC, printing.printing_id ASC`
          : options.sort === "price"
            ? `${catalogDirectoryPriceExpression(connection, "printing")} ${direction} NULLS LAST,
             oracle.name COLLATE NOCASE ASC, printing.set_code COLLATE NOCASE ASC, printing.collector_number COLLATE NOCASE ASC, printing.printing_id ASC`
            : directoryPrintingOrder(direction)
      }
      LIMIT ? OFFSET ?
    `)
      .all(
        ...(unfilteredPage
          ? [JSON.stringify(unfilteredPage.oracleIds)]
          : [...filter.parameters, ...nameFilter.parameters]),
        limit,
        unfilteredPage?.pageOffset ?? offset,
      ) as Array<{
      printing_id: string;
      oracle_id: string;
      name: string;
      set_code: string | null;
      rarity: CatalogCardDirectoryMatch["rarity"] | null;
      rarity_state: "known" | "unknown";
      image_uri: string | null;
      image_size: "small" | "normal" | null;
      small_image: number;
      image_face: number | null;
    }>;
    const version = cardVersionFacts(
      connection,
      "printing_id",
      rows.map((row) => row.printing_id),
    );
    return {
      offset,
      limit,
      totalCards,
      digitalPlatforms: digitalPlatforms(),
      cards: rows.map((row) => ({
        ...version.get(row.printing_id),
        oracleId: row.oracle_id,
        canonicalName: row.name,
        matchedName: row.name,
        matchKind: "primary" as const,
        printingId: row.printing_id,
        ...(row.set_code ? { setCode: row.set_code } : {}),
        ...(row.rarity_state === "known" && row.rarity ? { rarity: row.rarity } : {}),
        ...(row.image_uri && row.image_size && row.image_face !== null
          ? {
              imageUri: row.image_uri,
              imageSize: row.image_size,
              imageFace: row.image_face,
              smallImage: row.small_image === 1,
            }
          : {}),
      })),
    };
  }
  const priceFilters = options.includePriceMatch
    ? (options.filters ?? []).filter((filter) => filter.kind === "price")
    : [];
  const priceBounds = catalogPriceBounds(priceFilters, "CAST(amount AS REAL)");
  const qualifyingPrices = (oracleSql: string) => `SELECT printing.printing_id, finish.finish,
      ${latestDirectoryFinishAmount(connection, "printing")} AS amount
    FROM printings printing
    JOIN printing_finishes finish ON finish.printing_id = printing.printing_id
    JOIN source_snapshots printing_source ON printing_source.id = printing.source_snapshot_id
    WHERE printing.oracle_id = ${oracleSql}
      AND printing_source.status = 'active'
      AND instr(printing.games_json, '"paper"') > 0
      AND ${notFrontCard("printing")}`;
  const groupedParameters = [...filter.parameters, ...nameFilter.parameters, ...priceBounds.parameters];
  const groupedEligibility = `WHERE source.status = 'active'
      AND EXISTS (
        SELECT 1 FROM printings printing
        WHERE printing.oracle_id = oracle.oracle_id
          AND ${directoryPrintingEligibility(versionScope, "printing")}
          AND printing.source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active')
      )
      ${filter.clause}
      ${nameFilter.clause}
      ${
        priceFilters.length
          ? `AND EXISTS (
        SELECT 1 FROM (${qualifyingPrices("oracle.oracle_id")})
        WHERE amount IS NOT NULL ${priceBounds.clause}
      )`
          : ""
      }`;
  const representativeBoosterCondition = groupedRepresentativeBoosterCondition(options.filters ?? [], "candidate");
  const representativeJoin = `LEFT JOIN printings representative ON representative.printing_id = (
      SELECT candidate.printing_id
      FROM printings candidate
      JOIN source_snapshots candidate_source ON candidate_source.id = candidate.source_snapshot_id
      WHERE candidate.oracle_id = oracle.oracle_id
        AND ${directoryPrintingEligibility(versionScope, "candidate", representativeBoosterCondition ? "1" : undefined)}
        ${representativeBoosterCondition}
        AND candidate_source.status = 'active'
      ORDER BY ${representativeBoosterCondition ? "candidate.language IS NOT 'en', " : ""}${
        options.sort === "rarity"
          ? `CASE WHEN candidate.rarity_state = 'known' AND candidate.rarity IN ('common', 'uncommon', 'rare', 'mythic') THEN 0 ELSE 1 END,
           CASE candidate.rarity
             WHEN 'common' THEN 0 WHEN 'uncommon' THEN 1 WHEN 'rare' THEN 2
             WHEN 'mythic' THEN 3 ELSE NULL
           END DESC, ${sharpPictureFirst("candidate")}, candidate.released_at DESC, candidate.set_code, candidate.collector_number, candidate.printing_id`
          : `${sharpPictureFirst("candidate")}, CASE WHEN candidate.released_at_state = 'known' THEN 0 ELSE 1 END,
           candidate.released_at, candidate.set_code, candidate.collector_number, candidate.printing_id`
      }
      LIMIT 1
    )`;
  const groupedOrder =
    options.sort === "rarity"
      ? `CASE WHEN EXISTS (
           SELECT 1 FROM printings rarity_printing
           JOIN source_snapshots rarity_source ON rarity_source.id = rarity_printing.source_snapshot_id
           WHERE rarity_printing.oracle_id = oracle.oracle_id
             AND rarity_source.status = 'active'
             AND ${versionScope("rarity_printing")}
             AND rarity_printing.rarity_state = 'known'
             AND rarity_printing.rarity IN ('common', 'uncommon', 'rare', 'mythic')
         ) THEN 0 ELSE 1 END ASC,
         (SELECT MAX(CASE rarity_printing.rarity
           WHEN 'common' THEN 0 WHEN 'uncommon' THEN 1 WHEN 'rare' THEN 2
           WHEN 'mythic' THEN 3 ELSE NULL END)
          FROM printings rarity_printing
          JOIN source_snapshots rarity_source ON rarity_source.id = rarity_printing.source_snapshot_id
          WHERE rarity_printing.oracle_id = oracle.oracle_id
            AND rarity_source.status = 'active'
            AND ${versionScope("rarity_printing")}
            AND rarity_printing.rarity_state = 'known'
            AND rarity_printing.rarity IN ('common', 'uncommon', 'rare', 'mythic')) ${direction},
         oracle.name COLLATE NOCASE ASC, oracle.oracle_id ASC`
      : options.sort === "price"
        ? `${catalogDirectoryPriceExpression(connection, "representative")} ${direction} NULLS LAST,
           oracle.name COLLATE NOCASE ASC, oracle.oracle_id ASC`
        : directoryOracleOrder(direction);
  // Choose a split-store page before looking up printing/image presentation;
  // only the price order needs the representative. Otherwise the sort evaluates those joins for the whole
  // catalog. The window count gives the total in the same pass as the page.
  const countGroupedOracles = () =>
    (
      connection.sqlite
        .prepare(`${activeDirectory}
    SELECT count(DISTINCT oracle.oracle_id) AS count
    FROM oracle_cards oracle
    JOIN source_snapshots source ON source.id = oracle.source_snapshot_id
    ${groupedEligibility}`)
        .get(...groupedParameters) as { count: number }
    ).count;
  let totalCards = unfilteredPage?.totalCards ?? 0;
  let selectedOracles: string[] | undefined = unfilteredPage?.oracleIds;
  if (unfilteredPage) {
    // The unfiltered page already carries its total and chosen Oracle ids.
  } else if (isCatalogReadView(connection)) {
    const selected = connection.sqlite
      .prepare(`${activeDirectory}
      SELECT oracle.oracle_id, count(*) OVER () AS total_cards
      FROM oracle_cards oracle
      JOIN source_snapshots source ON source.id = oracle.source_snapshot_id
      ${options.sort === "price" ? representativeJoin : ""}
      ${groupedEligibility}
      ORDER BY ${groupedOrder}
      LIMIT ? OFFSET ?
    `)
      .all(...groupedParameters, limit, offset) as {
      oracle_id: string;
      total_cards: number;
    }[];
    selectedOracles = selected.map((row) => row.oracle_id);
    totalCards = selected[0]?.total_cards ?? 0;
    if (selected.length === 0 && offset > 0) totalCards = countGroupedOracles();
  } else {
    totalCards = countGroupedOracles();
  }
  if (selectedOracles?.length === 0)
    return { offset, limit, totalCards, cards: [], digitalPlatforms: digitalPlatforms() };
  const rows = connection.sqlite
    .prepare(`${activeDirectory}
    SELECT oracle.oracle_id, oracle.name, representative.printing_id, representative.set_code,
      representative.rarity, representative.rarity_state,
      (SELECT count(*) FROM printings count_printing
       JOIN source_snapshots count_source ON count_source.id = count_printing.source_snapshot_id
       WHERE count_printing.oracle_id = oracle.oracle_id
         AND ${versionScope("count_printing")}
         AND ${notFrontCard("count_printing")}
         AND count_source.status = 'active') AS printing_count,
      (SELECT count(DISTINCT count_printing.set_code || '\x1F' || count_printing.collector_number)
       FROM printings count_printing
       JOIN source_snapshots count_source ON count_source.id = count_printing.source_snapshot_id
       WHERE count_printing.oracle_id = oracle.oracle_id
         AND ${versionScope("count_printing")}
         AND count_source.status = 'active') AS print_count,
      (SELECT count(*)
       FROM printing_finishes count_finish
       JOIN printings count_printing ON count_printing.printing_id = count_finish.printing_id
       JOIN source_snapshots count_source ON count_source.id = count_printing.source_snapshot_id
       WHERE count_printing.oracle_id = oracle.oracle_id
         AND ${versionScope("count_printing")}
         AND count_source.status = 'active') AS finish_choice_count,
      CASE WHEN image.normal_uri_state = 'known' THEN image.normal_uri
           WHEN image.small_uri_state = 'known' THEN image.small_uri END AS image_uri,
      CASE WHEN image.normal_uri_state = 'known' THEN 'normal'
           WHEN image.small_uri_state = 'known' THEN 'small' END AS image_size,
      CASE WHEN image.small_uri_state = 'known' AND image.small_uri IS NOT NULL THEN 1 ELSE 0 END AS small_image,
      (SELECT CASE WHEN EXISTS (
        SELECT 1 FROM printing_images single_face
        WHERE single_face.printing_id = representative.printing_id AND single_face.face_index = -1
      ) THEN -1 ELSE 0 END) AS image_face
    FROM oracle_cards oracle
    JOIN source_snapshots source ON source.id = oracle.source_snapshot_id
    ${representativeJoin}
    LEFT JOIN printing_images image
      ON image.printing_id = representative.printing_id
      AND image.face_index = (
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM printing_images single_face
          WHERE single_face.printing_id = representative.printing_id AND single_face.face_index = -1
        ) THEN -1 ELSE 0 END
      )
    ${
      selectedOracles
        ? `WHERE source.status = 'active' AND oracle.oracle_id IN (${selectedOracles.map(() => "?").join(",")})`
        : groupedEligibility
    }
    ORDER BY ${groupedOrder}
    LIMIT ? OFFSET ?
  `)
    .all(...(selectedOracles ?? groupedParameters), limit, selectedOracles ? 0 : offset) as Array<{
    oracle_id: string;
    name: string;
    printing_id: string | null;
    set_code: string | null;
    printing_count: number;
    print_count: number;
    finish_choice_count: number;
    rarity: CatalogCardDirectoryMatch["rarity"] | null;
    rarity_state: "known" | "unknown" | null;
    image_uri: string | null;
    image_size: "small" | "normal" | null;
    small_image: number;
    image_face: number | null;
  }>;
  const version = cardVersionFacts(
    connection,
    "oracle_id",
    rows.map((row) => row.oracle_id),
  );
  const preferDefault = !priceFilters.some(({ operator }) => operator === "lt" || operator === "lte");
  const priceMatchStatement =
    priceFilters.length && rows.length
      ? connection.sqlite.prepare(`${activeDirectory}
      SELECT printing_id AS printingId, finish, amount
      FROM (${qualifyingPrices("?")})
      WHERE amount IS NOT NULL ${priceBounds.clause}
      ORDER BY ${preferDefault ? "(printing_id IS ?) DESC, " : ""}
        CAST(amount AS REAL), printing_id, CASE finish WHEN 'nonfoil' THEN 0 WHEN 'foil' THEN 1 ELSE 2 END
      LIMIT 1`)
      : undefined;
  return {
    offset,
    limit,
    totalCards,
    digitalPlatforms: digitalPlatforms(),
    cards: rows.map((row) => {
      const priceMatch = priceMatchStatement?.get(
        row.oracle_id,
        ...priceBounds.parameters,
        ...(preferDefault ? [row.printing_id] : []),
      ) as CatalogCardDirectoryMatch["priceMatch"];
      const standardRarity =
        row.rarity_state === "known" &&
        (row.rarity === "common" || row.rarity === "uncommon" || row.rarity === "rare" || row.rarity === "mythic")
          ? row.rarity
          : undefined;
      return {
        ...version.get(row.oracle_id),
        oracleId: row.oracle_id,
        canonicalName: row.name,
        matchedName: row.name,
        matchKind: "primary" as const,
        ...(row.printing_id ? { printingId: row.printing_id } : {}),
        ...(priceMatch ? { priceMatch } : {}),
        ...(row.set_code ? { setCode: row.set_code } : {}),
        printingCount: row.printing_count,
        printCount: row.print_count,
        finishChoiceCount: row.finish_choice_count,
        ...(standardRarity ? { rarity: standardRarity } : {}),
        ...(row.image_uri && row.image_size && row.image_face !== null
          ? {
              imageUri: row.image_uri,
              imageSize: row.image_size,
              imageFace: row.image_face,
              smallImage: row.small_image === 1,
            }
          : {}),
      };
    }),
  };
}

/**
 * Match the expanded printing view's current comparison price: take the
 * latest USD/Scryfall daily-estimate observation for each finish, then use
 * the lowest known finish price for the exact printing. Older known prices do
 * not survive a newer unavailable observation.
 */
function catalogDirectoryPriceExpression(
  connection: DatabaseConnection,
  printingAlias: "printing" | "representative",
): string {
  return `(
    SELECT MIN(CAST(${latestDirectoryFinishAmount(connection, printingAlias)} AS REAL))
    FROM printing_finishes finish
    WHERE finish.printing_id = ${printingAlias}.printing_id
  )`;
}

function latestDirectoryFinishAmount(connection: DatabaseConnection, printingAlias: "printing" | "representative") {
  return `(
      SELECT CASE
        WHEN observation.amount_state = 'known'
          AND (observation.source_snapshot_id IS NULL OR lower(observation_source.provider) = 'scryfall')
        THEN observation.amount_text
      END
      FROM price_observations observation ${isCatalogReadView(connection) ? "" : "INDEXED BY price_observations_lookup_idx"}
      LEFT JOIN source_snapshots observation_source ON observation_source.id = observation.source_snapshot_id
      WHERE observation.printing_id = ${printingAlias}.printing_id
        AND observation.finish = finish.finish
        AND observation.currency = 'USD'
        AND lower(observation.provider) = 'scryfall'
        AND observation.basis = 'daily-estimate'
        AND observation.condition IS NULL
        AND (observation.source_snapshot_id IS NULL OR observation_source.status = 'active')
      ORDER BY observation.observed_at DESC, observation.id DESC
      LIMIT 1
    )`;
}

/**
 * Canonical-name containment for submitted directory searches. Matches only the
 * active snapshot's `primary` Oracle-name aliases, so face names, foreign printed
 * aliases, and printings never create extra card identities.
 */
function catalogDirectoryNameFilter(query?: string): { clause: string; parameters: string[] } {
  const normalized = query?.trim() ? normalizeCatalogName(query) : "";
  if (!normalized) return { clause: "", parameters: [] };
  // Uncoupled from the outer row: SQLite evaluates the name match once and
  // probes the matched Oracle ids, instead of re-running the alias lookup for
  // every printing row (the versions view scans the whole printing table).
  return {
    clause: `
      AND oracle.oracle_id IN (
        SELECT alias.oracle_id FROM oracle_name_aliases alias
        JOIN source_snapshots alias_source ON alias_source.id = alias.source_snapshot_id
        WHERE alias.oracle_id IS NOT NULL
          AND alias.alias_kind = 'primary'
          AND alias.normalized_name LIKE ? ESCAPE '\\'
          AND alias_source.status = 'active'
      )
    `,
    parameters: [`%${escapeLike(normalized)}%`],
  };
}

const printingFilterKinds = new Set(["language", "finish", "rarity", "set", "booster"]);

/** English, plus every language the filters ask for (validated enum values, so safe as SQL literals). */
function listedLanguages(filters: CatalogExplorerFilter[]): string {
  const requested = filters
    .flatMap((filter) => (filter.kind === "any-of" ? filter.branches.flat() : [filter]))
    .flatMap((filter) => (filter.kind === "language" && !filter.negated ? [filter.value] : []));
  return [...new Set(["en", ...requested])].map((language) => `'${language}'`).join(", ");
}

/** Whether any top-level or any-of branch filter positively asks for a set. */
function hasPositiveSetFilter(filters: CatalogExplorerFilter[]): boolean {
  return filters
    .flatMap((filter) => (filter.kind === "any-of" ? filter.branches.flat() : [filter]))
    .some((filter) => filter.kind === "set" && !filter.negated);
}

/**
 * Every printing condition is written against one printing alias, so all of them hold on the same
 * printing: the listed row itself, or (grouped) some printing in the version scope.
 */
function catalogDirectoryFilterSql(
  filters: CatalogExplorerFilter[],
  versionScope: DirectoryVersionScope,
  grouped: boolean,
  commanderContext?: AvailableCommanderCatalogContext,
): {
  clause: string;
  parameters: Array<string | number>;
} {
  const clauses: string[] = [];
  const parameters: Array<string | number> = [];
  const printingClauses: string[] = [];
  const printingParameters: Array<string | number> = [];
  const printing = grouped ? "filtered_printing" : "printing";
  // A negated filter means no printing in the version scope has the fact, and the matched printing's own fact is known.
  const printingFact = (condition: (alias: string) => string, known: string, negated: boolean): string =>
    negated
      ? `${known} AND oracle.oracle_id NOT IN (
          SELECT excluded.oracle_id FROM printings excluded
          JOIN source_snapshots excluded_source ON excluded_source.id = excluded.source_snapshot_id
          WHERE excluded.oracle_id IS NOT NULL
            AND ${versionScope("excluded")}
            AND excluded_source.status = 'active'
            AND ${condition("excluded")}
        )`
      : condition(printing);
  const hasFinish = (alias: string, condition = "") =>
    `EXISTS (SELECT 1 FROM printing_finishes finish WHERE finish.printing_id = ${alias}.printing_id ${condition})`;
  const searchContext: SearchFilterContext = {
    oracleId: "oracle.oracle_id",
    oracle: "oracle",
    printingFilter(filter) {
      const negated = filter.negated === true;
      if (filter.kind === "language") {
        return {
          sql: printingFact((alias) => `${alias}.language = ?`, `${printing}.language IS NOT NULL`, negated),
          parameters: [filter.value],
        };
      }
      if (filter.kind === "finish") {
        return {
          // Correlated by card: a list of every finish of every excluded printing is far slower to build.
          sql: negated
            ? `${hasFinish(printing)} AND NOT EXISTS (
                SELECT 1 FROM printings excluded
                JOIN source_snapshots excluded_source ON excluded_source.id = excluded.source_snapshot_id
                WHERE excluded.oracle_id = oracle.oracle_id
                  AND ${versionScope("excluded")}
                  AND excluded_source.status = 'active'
                  AND ${hasFinish("excluded", "AND finish.finish = ?")}
              )`
            : hasFinish(printing, "AND finish.finish = ?"),
          parameters: [filter.value],
        };
      }
      if (filter.kind === "rarity") {
        return {
          sql: printingFact(
            (alias) => `${alias}.rarity_state = 'known' AND ${alias}.rarity = ?`,
            `${printing}.rarity_state = 'known'`,
            negated,
          ),
          parameters: [filter.value],
        };
      }
      if (filter.kind === "booster") {
        return {
          sql: printingFact(
            (alias) => `booster_kind(${alias}.set_code, ${alias}.collector_number) = ?`,
            `booster_kind(${printing}.set_code, ${printing}.collector_number) <> 'unknown'`,
            negated,
          ),
          parameters: [filter.value],
        };
      }
      return {
        sql: printingFact((alias) => `lower(${alias}.set_code) = ?`, `${printing}.set_code IS NOT NULL`, negated),
        parameters: [filter.value.toLocaleLowerCase("en-US")],
      };
    },
  };
  const searchKinds = new Set([
    "language",
    "finish",
    "rarity",
    "set",
    "booster",
    "type-line",
    "oracle-text",
    "mana-value",
    "color-identity",
    "card-color",
  ]);
  const groupedPrintingScope = `
    FROM printings filtered_printing
    WHERE filtered_printing.oracle_id = oracle.oracle_id
      AND ${versionScope("filtered_printing")}
      AND filtered_printing.source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active')
  `;
  const groupedFinishScope = `
    FROM printings filtered_printing
    JOIN printing_finishes filtered_finish ON filtered_finish.printing_id = filtered_printing.printing_id
    WHERE filtered_printing.oracle_id = oracle.oracle_id
      AND ${versionScope("filtered_printing")}
      AND filtered_printing.source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active')
  `;
  const groupedPrintingExists = (scope: string, condition = "") =>
    `EXISTS (SELECT 1 ${scope}${condition ? ` AND ${condition}` : ""})`;
  const groupedPrintingLeaf = (filter: SearchFilter): { sql: string; parameters: Array<string | number> } => {
    const negated = filter.negated === true;
    if (filter.kind === "language") {
      return {
        sql: negated
          ? `NOT ${groupedPrintingExists(groupedPrintingScope, "filtered_printing.language = ?")} AND ${groupedPrintingExists(
              groupedPrintingScope,
              "filtered_printing.language IS NOT NULL",
            )}`
          : groupedPrintingExists(groupedPrintingScope, "filtered_printing.language = ?"),
        parameters: [filter.value],
      };
    }
    if (filter.kind === "finish") {
      return {
        sql: negated
          ? `NOT ${groupedPrintingExists(groupedFinishScope, "filtered_finish.finish = ?")} AND ${groupedPrintingExists(groupedFinishScope)}`
          : groupedPrintingExists(groupedFinishScope, "filtered_finish.finish = ?"),
        parameters: [filter.value],
      };
    }
    if (filter.kind === "rarity") {
      return {
        sql: negated
          ? `NOT ${groupedPrintingExists(
              groupedPrintingScope,
              "filtered_printing.rarity_state = 'known' AND filtered_printing.rarity = ?",
            )} AND ${groupedPrintingExists(groupedPrintingScope, "filtered_printing.rarity_state = 'known'")}`
          : groupedPrintingExists(
              groupedPrintingScope,
              "filtered_printing.rarity_state = 'known' AND filtered_printing.rarity = ?",
            ),
        parameters: [filter.value],
      };
    }
    if (filter.kind === "booster") {
      return {
        sql: negated
          ? `NOT ${groupedPrintingExists(
              groupedPrintingScope,
              "booster_kind(filtered_printing.set_code, filtered_printing.collector_number) = ?",
            )} AND ${groupedPrintingExists(
              groupedPrintingScope,
              "booster_kind(filtered_printing.set_code, filtered_printing.collector_number) <> 'unknown'",
            )}`
          : groupedPrintingExists(
              groupedPrintingScope,
              "booster_kind(filtered_printing.set_code, filtered_printing.collector_number) = ?",
            ),
        parameters: [filter.value],
      };
    }
    if (filter.kind !== "set") throw new Error("Unsupported grouped printing filter");
    return {
      sql: negated
        ? `NOT ${groupedPrintingExists(
            groupedPrintingScope,
            "lower(filtered_printing.set_code) = ?",
          )} AND ${groupedPrintingExists(groupedPrintingScope, "filtered_printing.set_code IS NOT NULL")}`
        : groupedPrintingExists(groupedPrintingScope, "lower(filtered_printing.set_code) = ?"),
      parameters: [filter.value.toLocaleLowerCase("en-US")],
    };
  };
  const printingLeaves = (filter: CatalogExplorerFilter): CatalogExplorerFilter[] =>
    filter.kind === "any-of" ? filter.branches.flat() : [filter];
  const printingRelatedCount = filters.filter(
    (filter) =>
      filter.kind === "price" ||
      ((filter.kind === "any-of" || searchKinds.has(filter.kind)) &&
        printingLeaves(filter).some((leaf) => printingFilterKinds.has(leaf.kind))),
  ).length;
  const pureSinglePrintingFilter = (filter: CatalogExplorerFilter): boolean =>
    filter.kind === "any-of"
      ? filter.branches.every((branch) => branch.length === 1 && printingFilterKinds.has(branch[0]!.kind))
      : printingFilterKinds.has(filter.kind);

  for (const filter of filters) {
    if (filter.kind === "commander-color" || filter.kind === "commander-legality") continue;
    if (filter.kind === "card-version") continue; // The version scope already holds on every printing read.
    if (filter.kind === "any-of" || searchKinds.has(filter.kind)) {
      const leaves = filter.kind === "any-of" ? filter.branches.flat() : [filter];
      const onPrinting = leaves.some((leaf) => printingFilterKinds.has(leaf.kind));
      if (grouped && printingRelatedCount === 1 && onPrinting && pureSinglePrintingFilter(filter)) {
        if (filter.kind === "any-of") {
          const parts = filter.branches.map((branch) => groupedPrintingLeaf(branch[0] as SearchFilter));
          clauses.push(`AND (${parts.map((part) => `(${part.sql})`).join(" OR ")})`);
          for (const part of parts) parameters.push(...part.parameters);
        } else {
          const part = groupedPrintingLeaf(filter as SearchFilter);
          clauses.push(`AND (${part.sql})`);
          parameters.push(...part.parameters);
        }
        continue;
      }
      const part =
        filter.kind === "any-of"
          ? anyOfSql(filter, searchContext)
          : searchFilterSql(filter as SearchFilter, searchContext);
      (onPrinting ? printingClauses : clauses).push(`AND (${part.sql})`);
      (onPrinting ? printingParameters : parameters).push(...part.parameters);
    } else if (filter.kind === "color-count") {
      clauses.push("AND json_array_length(oracle.color_identity_json) <= ?");
      parameters.push(filter.value);
    } else if (filter.kind === "price") {
      const operator = catalogPriceOperatorSql[filter.operator];
      printingClauses.push(`AND +${printing}.printing_id IN (
        SELECT price.printing_id
        FROM price_observations price
        LEFT JOIN source_snapshots price_source ON price_source.id = price.source_snapshot_id
        WHERE price.currency = 'USD'
          AND lower(price.provider) = 'scryfall'
          AND price.basis = 'daily-estimate'
          AND price.condition IS NULL
          AND price.amount_state = 'known'
          AND (price.source_snapshot_id IS NULL OR price_source.status = 'active')
          AND CAST(price.amount_text AS REAL) ${operator} CAST(? AS REAL)
      )`);
      printingParameters.push(filter.value);
    } else if (filter.kind === "color") {
      const colors = filter.colors;
      if (filter.mode === "including") {
        for (const color of colors) {
          clauses.push(`AND EXISTS (
            SELECT 1 FROM json_each(oracle.color_identity_json) color
            WHERE color.value = ?
          )`);
          parameters.push(color);
        }
      } else {
        if (filter.mode === "exact") {
          clauses.push("AND json_array_length(oracle.color_identity_json) = ?");
          parameters.push(colors.length);
        }
        const placeholders = colors.map(() => "?").join(", ");
        clauses.push(`AND NOT EXISTS (
          SELECT 1 FROM json_each(oracle.color_identity_json) color
          ${colors.length > 0 ? `WHERE color.value NOT IN (${placeholders})` : ""}
        )`);
        parameters.push(...colors);
      }
      if (filter.kind === "color") {
        clauses.push("AND json_array_length(oracle.color_identity_json) <= ?");
        parameters.push(filter.maxColors);
      }
    } else if (filter.kind === "mana-cost") {
      const path = "$.manaCost.value";
      clauses.push(`AND EXISTS (
        SELECT 1 FROM card_faces filtered_face
        WHERE filtered_face.oracle_id = oracle.oracle_id
          AND lower(coalesce(json_extract(filtered_face.facts_json, '${path}'), '')) LIKE ?
      )`);
      parameters.push(`%${filter.value.toLocaleLowerCase("en-US")}%`);
    }
  }
  if (printingClauses.length > 0) {
    clauses.push(
      grouped
        ? `AND EXISTS (
            SELECT 1 FROM printings filtered_printing
            JOIN source_snapshots filtered_source ON filtered_source.id = filtered_printing.source_snapshot_id
            WHERE filtered_printing.oracle_id = oracle.oracle_id
              AND ${versionScope("filtered_printing")}
              AND filtered_source.status = 'active'
              ${printingClauses.join("\n")}
          )`
        : printingClauses.join("\n"),
    );
    parameters.push(...printingParameters);
  }
  const commander = commanderOracleSetSql("oracle.oracle_id", commanderFiltersFrom(filters), commanderContext);
  clauses.push(commander.clause);
  parameters.push(...commander.parameters);
  return { clause: clauses.join("\n"), parameters };
}

export function catalogPriceBounds(
  filters: readonly Extract<CatalogExplorerFilter, { kind: "price" }>[],
  amountSql: string,
) {
  return {
    clause: filters
      .map((filter) => `AND ${amountSql} ${catalogPriceOperatorSql[filter.operator]} CAST(? AS REAL)`)
      .join(" "),
    parameters: filters.map((filter) => filter.value),
  };
}

export type FuzzyCanonicalNameLookup = (suppliedName: string) => CatalogSearchMatch[];

/**
 * A misspelled deck-import name may resolve only to exactly one active primary
 * Oracle name one edit away. Zero or several close names stay unresolved so a
 * guess never invents an identity; callers still keep the source line visible.
 * Only the active name table is read: the retained-history fallback used by
 * exact keys unions every catalog component, which cost seconds per preview
 * miss. One read is shared by a whole preview, so distinct typos do not each
 * rescan the catalog.
 */
export function createFuzzyCanonicalNameLookup(connection: DatabaseConnection): FuzzyCanonicalNameLookup {
  const table = catalogLookupTables(connection, "oracle_name_aliases")[0]!;
  let byLength: Map<number, Array<SearchRow & { normalized_name: string }>> | undefined;
  return (suppliedName) => {
    const normalized = normalizeCatalogName(suppliedName);
    if (!/\p{L}/u.test(normalized)) return [];
    if (!byLength) {
      const rows = connection.sqlite
        .prepare(`
        SELECT
          alias.oracle_id,
          oracle.name AS canonical_name,
          alias.name AS matched_name,
          alias.alias_kind AS match_kind,
          alias.face_index,
          NULL AS printing_id,
          alias.source_snapshot_id,
          alias.normalized_name
        FROM ${table} alias
        JOIN ${table.startsWith("active_search_") ? "active_search_oracle_cards" : "oracle_cards"} oracle
          ON oracle.oracle_id = alias.oracle_id
        JOIN ${table.startsWith("active_search_") ? "active_search_source_snapshots" : "source_snapshots"} source
          ON source.id = alias.source_snapshot_id
        WHERE source.status = 'active'
          AND alias.alias_kind = 'primary'
        ORDER BY oracle.name, alias.oracle_id
      `)
        .all() as Array<SearchRow & { normalized_name: string }>;
      byLength = new Map();
      for (const row of rows) {
        const length = row.normalized_name.length;
        const bucket = byLength.get(length);
        if (bucket) bucket.push(row);
        else byLength.set(length, [row]);
      }
    }
    const candidates: Array<SearchRow & { normalized_name: string }> = [];
    for (let length = normalized.length - 1; length <= normalized.length + 1; length++) {
      const bucket = byLength.get(length);
      if (bucket) for (const row of bucket) candidates.push(row);
    }
    return deduplicateOracleMatches(
      candidates.filter((row) => oneEditApart(normalized, row.normalized_name)),
      100,
    );
  };
}

function oneEditApart(left: string, right: string): boolean {
  if (left === right || Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex++;
      rightIndex++;
      continue;
    }
    if (++edits > 1) return false;
    if (left.length === right.length) {
      leftIndex++;
      rightIndex++;
    } else if (left.length > right.length) {
      leftIndex++;
    } else {
      rightIndex++;
    }
  }
  if (leftIndex < left.length || rightIndex < right.length) edits++;
  return edits === 1;
}

export function exactNameMatches(connection: DatabaseConnection, normalizedName: string): CatalogSearchMatch[] {
  const rows = prepareOnce(
    connection,
    `${searchRowsSql(connection)} WHERE normalized_name = ?
      ORDER BY CASE match_kind WHEN 'primary' THEN 0 WHEN 'face' THEN 1 ELSE 2 END,
        canonical_name, oracle_id`,
  ).all(normalizedName) as SearchRow[];
  return deduplicateOracleMatches(rows, 100);
}

function exactCanonicalNameMatches(
  connection: DatabaseConnection,
  suppliedName: string,
  normalizedName: string,
): CatalogSearchMatch[] {
  const spelling = normalizeCanonicalSpelling(suppliedName);
  // Canonical-name checks only need the Oracle primary-name alias table.
  // Going through searchRowsSql() also reads/joins printing_name_aliases for
  // every import row, then throws those non-primary matches away in JS. That
  // table scales with printings and is much larger than the Oracle-name table.
  for (const table of catalogLookupTables(connection, "oracle_name_aliases")) {
    const rows = prepareOnce(
      connection,
      `
    SELECT
      alias.oracle_id,
      oracle.name AS canonical_name,
      alias.name AS matched_name,
      alias.alias_kind AS match_kind,
      alias.face_index,
      NULL AS printing_id,
      alias.source_snapshot_id
    FROM ${table} alias
    JOIN ${table.startsWith("active_search_") ? "active_search_oracle_cards" : "oracle_cards"} oracle
      ON oracle.oracle_id = alias.oracle_id
    JOIN ${table.startsWith("active_search_") ? "active_search_source_snapshots" : "source_snapshots"} source
      ON source.id = alias.source_snapshot_id
    WHERE source.status = 'active'
      AND alias.alias_kind = 'primary'
      AND alias.normalized_name = ?
    ORDER BY oracle.name, alias.oracle_id
  `,
    ).all(normalizedName) as SearchRow[];
    const matches = deduplicateOracleMatches(
      rows.filter((row) => normalizeCanonicalSpelling(row.matched_name) === spelling),
      100,
    );
    // Active rows can share the normalized key but fail the stricter spelling
    // check; continue to the retained view instead of returning an empty miss.
    if (matches.length) return matches;
  }
  return [];
}

function normalizeCanonicalSpelling(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US").trim();
}

export interface RelatedGamePieceMatch {
  relatedScryfallId: string;
  component: string;
  name: string;
  typeLine?: string;
  uri?: string;
  resolution: { state: "resolved"; printingId: string } | { state: "unresolved"; reason: string };
  producers: Array<{ printingId: string; oracleId?: string; name: string }>;
}

interface RelationRow {
  related_scryfall_id: string;
  component: string;
  related_name: string;
  related_type_line: string | null;
  related_uri: string | null;
  related_printing_id: string | null;
  resolution_state: "resolved" | "unresolved";
  resolution_reason: string | null;
  source_printing_id: string;
  source_oracle_id: string | null;
  source_name: string;
}

export function getRelatedGamePiecesForOracle(
  connection: DatabaseConnection,
  oracleId: string,
): RelatedGamePieceMatch[] {
  const rows = connection.sqlite
    .prepare(`${relationRowsSql()} WHERE source.oracle_id = ?
      ORDER BY relation.related_name, relation.component, relation.related_scryfall_id`)
    .all(oracleId) as RelationRow[];
  return aggregateRelations(rows);
}

/**
 * The tokens, emblems and game pieces that the given Oracle cards create, from stored `token`
 * relations only (combo and meld parts are never tokens). Unresolved relations keep their name
 * and type line but carry no printing, so no image is ever guessed. A token the cards create
 * through several printings or arts is one entry per identity (normalized name + type line).
 */
export function getDeckTokenRelations(connection: DatabaseConnection, oracleIds: string[]): DeckTokenRelation[] {
  if (!oracleIds.length) return [];
  const { sqlite } = connection;
  const marks = (values: unknown[]) => values.map(() => "?").join(",");
  // The production catalog exposes printings and card_relations as UNION views; joining them took
  // ~14 s for a deck (#1239). Find the relations by source printing, then look up the few producers.
  // On the composed read view the source printings come from the active-source projection (~0.8 s -> ~10 ms, #1587);
  // the producers below still resolve on the full view. The relations come from the same projection: only
  // active-source rows count, and the full view probes every retained refresh for each printing (~55 ms -> ~10 ms, #1769).
  const relations = sqlite
    .prepare(`SELECT related_scryfall_id, related_name, related_type_line, related_printing_id,
        resolution_state, source_printing_id, source_snapshot_id
      FROM ${catalogLookupTables(connection, "card_relations")[0]}
      WHERE component = 'token' AND source_printing_id IN
        (SELECT printing_id FROM ${catalogLookupTables(connection, "printings")[0]} WHERE oracle_id IN (${marks(oracleIds)}))`)
    .all(...oracleIds) as Array<
    Pick<
      RelationRow,
      | "related_scryfall_id"
      | "related_name"
      | "related_type_line"
      | "related_printing_id"
      | "resolution_state"
      | "source_printing_id"
    > & {
      source_snapshot_id: string;
    }
  >;
  if (!relations.length) return [];
  const active = new Set(
    (sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").all() as Array<{ id: string }>).map(
      (row) => row.id,
    ),
  );
  const sources = [...new Set(relations.map((relation) => relation.source_printing_id))];
  const producers = new Map(
    (
      sqlite
        .prepare(`SELECT printing_id, oracle_id, name FROM printings WHERE printing_id IN (${marks(sources)})`)
        .all(...sources) as Array<{ printing_id: string; oracle_id: string | null; name: string }>
    ).map((row) => [row.printing_id, row]),
  );
  const resolvedIds = [
    ...new Set(
      relations.flatMap((relation) =>
        relation.resolution_state === "resolved" && relation.related_printing_id ? [relation.related_printing_id] : [],
      ),
    ),
  ];
  // The lowest stored face is the card-level image (-1) or, for a double-faced token, its front.
  const printingsTable = catalogLookupTables(connection, "printings")[0];
  const faces = new Map(
    (resolvedIds.length
      ? (sqlite
          .prepare(`SELECT picture.printing_id, min(picture.face_index) AS face_index,
              ${sharpPictureFirst("picture")} AS soft, printing.language AS language
            FROM printing_images picture
            LEFT JOIN ${printingsTable} printing ON printing.printing_id = picture.printing_id
            WHERE picture.printing_id IN (${marks(resolvedIds)}) GROUP BY picture.printing_id`)
          .all(...resolvedIds) as Array<{
          printing_id: string;
          face_index: number;
          soft: number;
          language: string | null;
        }>)
      : []
    ).map((row) => [row.printing_id, row]),
  );
  interface Entry {
    relatedScryfallId: string;
    name: string;
    typeLine?: string;
    image?: { printingId: string; faceIndex: number };
    soft: number;
    english: boolean;
    englishRelated: boolean;
    creators: Map<string, string>;
  }
  const entries = new Map<string, Entry>();
  // Sorted so the chosen id, image and creator names never depend on row order.
  relations.sort(
    (a, b) =>
      compareText(a.related_scryfall_id, b.related_scryfall_id) ||
      compareText(a.source_printing_id, b.source_printing_id),
  );
  for (const relation of relations) {
    const producer = producers.get(relation.source_printing_id);
    if (!active.has(relation.source_snapshot_id) || !producer) continue;
    const key = `${normalizeCatalogName(relation.related_name)}\u0000${(relation.related_type_line ?? "").trim().replace(/\s+/g, " ").toLowerCase()}`;
    const printingId =
      relation.resolution_state === "resolved" && relation.related_printing_id
        ? relation.related_printing_id
        : undefined;
    const face = printingId === undefined ? undefined : faces.get(printingId);
    const image = face ? { printingId: face.printing_id, faceIndex: face.face_index } : undefined;
    const soft = face?.soft ?? 1;
    const english = face?.language === "en";
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        relatedScryfallId: relation.related_scryfall_id,
        name: relation.related_name,
        ...(relation.related_type_line ? { typeLine: relation.related_type_line } : {}),
        ...(image ? { image } : {}),
        soft,
        english: Boolean(image && english),
        englishRelated: english,
        creators: new Map(),
      };
      entries.set(key, entry);
    } else {
      entry.englishRelated ||= english;
      if (
        image &&
        (!entry.image ||
          (english !== entry.english
            ? english
            : soft < entry.soft || (soft === entry.soft && beatsFace(image, entry.image))))
      ) {
        // An English printing with an image comes first; then the sharpest picture, lowest face and printing id.
        entry.relatedScryfallId = relation.related_scryfall_id;
        entry.image = image;
        entry.soft = soft;
        entry.english = english;
      }
    }
    if (producer.oracle_id && !entry.creators.has(producer.oracle_id))
      entry.creators.set(producer.oracle_id, producer.name);
  }
  const fallback = [...entries.values()].filter((entry) => !entry.englishRelated);
  if (fallback.length) {
    const names = [
      ...new Set(
        fallback.flatMap((entry) => (normalizeCatalogName(entry.name) ? [normalizeCatalogName(entry.name)] : [])),
      ),
    ];
    if (names.length) {
      const rows = sqlite
        .prepare(`
          SELECT alias.normalized_name, printing.printing_id, printing.set_code, printing.collector_number,
            (SELECT min(relation.related_type_line) FROM card_relations relation
              WHERE relation.related_printing_id = printing.printing_id AND relation.component = 'token'
                AND relation.related_type_line IS NOT NULL) AS type_line,
            (SELECT min(image.face_index) FROM printing_images image
              WHERE image.printing_id = printing.printing_id
                AND image.small_uri_state = 'known' AND image.small_uri IS NOT NULL) AS face_index
          FROM printing_name_aliases alias
          JOIN source_snapshots alias_snapshot
            ON alias_snapshot.id = alias.source_snapshot_id AND alias_snapshot.status = 'active'
          JOIN printings printing ON printing.printing_id = alias.printing_id
          JOIN source_snapshots snapshot
            ON snapshot.id = printing.source_snapshot_id AND snapshot.status = 'active'
          WHERE alias.normalized_name IN (${marks(names)}) AND printing.oracle_id IS NULL
            AND printing.language = 'en'
          ORDER BY alias.normalized_name, printing.set_code, printing.collector_number, printing.printing_id
        `)
        .all(...names) as Array<{
        normalized_name: string;
        printing_id: string;
        type_line: string | null;
        face_index: number | null;
      }>;
      const candidates = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = candidates.get(row.normalized_name);
        if (list) list.push(row);
        else candidates.set(row.normalized_name, [row]);
      }
      for (const entry of fallback) {
        const wantedType = entry.typeLine ? normalizeTokenTypeLine(entry.typeLine) : undefined;
        const option = candidates
          .get(normalizeCatalogName(entry.name))
          ?.find(
            (row) =>
              row.face_index !== null &&
              (!wantedType || !row.type_line || normalizeTokenTypeLine(row.type_line) === wantedType),
          );
        if (!option) continue;
        entry.relatedScryfallId = option.printing_id;
        entry.image = { printingId: option.printing_id, faceIndex: option.face_index! };
      }
    }
  }
  return [...entries.values()]
    .sort((a, b) => compareText(a.name, b.name) || compareText(a.relatedScryfallId, b.relatedScryfallId))
    .map(({ creators, soft: _soft, english: _english, englishRelated: _englishRelated, ...entry }) => ({
      ...entry,
      creators: [...creators]
        .map(([oracleId, name]) => ({ oracleId, name }))
        .sort((a, b) => compareText(a.name, b.name) || compareText(a.oracleId, b.oracleId)),
    }));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function beatsFace(
  image: { printingId: string; faceIndex: number },
  current: { printingId: string; faceIndex: number },
): boolean {
  return (
    image.faceIndex < current.faceIndex ||
    (image.faceIndex === current.faceIndex && image.printingId < current.printingId)
  );
}

/**
 * The exact printings a token can be stored as. Token and extra printings have no
 * Oracle identity, so they are found by normalized printing name. A requested type
 * line narrows to printings whose stored token relation carries it; a printing with
 * no relation keeps its place because the catalog cannot prove a different type
 * line for it.
 */
export interface TokenPrintingOption {
  printingId: string;
  name: string;
  typeLine?: string;
  setCode: string;
  setName?: string;
  collectorNumber: string;
  /** The catalog printing's language code; the shared picker hides non-English ones by default. */
  lang: string;
  /** Lowest face with a small scan; absent when no small image is sourced. */
  faceIndex?: number;
}

export function listTokenPrintings(
  connection: DatabaseConnection,
  token: { name: string; typeLine?: string },
): TokenPrintingOption[] {
  const normalizedName = normalizeCatalogName(token.name);
  if (!normalizedName) return [];
  // Find the alias rows first: scanning every printing with no Oracle identity and
  // probing relations per row took seconds on the full catalog (#1436).
  const rows = connection.sqlite
    .prepare(`
      SELECT printing.printing_id, printing.name, printing.set_code, printing.set_name, printing.collector_number,
        printing.language
      FROM printing_name_aliases alias
      JOIN source_snapshots alias_snapshot
        ON alias_snapshot.id = alias.source_snapshot_id AND alias_snapshot.status = 'active'
      JOIN printings printing ON printing.printing_id = alias.printing_id
      JOIN source_snapshots snapshot
        ON snapshot.id = printing.source_snapshot_id AND snapshot.status = 'active'
      WHERE alias.normalized_name = ? AND printing.oracle_id IS NULL
      ORDER BY printing.set_code, printing.collector_number, printing.printing_id
      LIMIT 500
    `)
    .all(normalizedName) as Array<{
    printing_id: string;
    name: string;
    set_code: string;
    set_name: string | null;
    collector_number: string;
    language: string;
  }>;
  if (!rows.length) return [];
  const ids = rows.map((row) => row.printing_id);
  const marks = ids.map(() => "?").join(",");
  const typeLines = new Map(
    (
      connection.sqlite
        .prepare(`SELECT related_printing_id, min(related_type_line) AS type_line FROM card_relations
          WHERE related_printing_id IN (${marks}) AND component = 'token' AND related_type_line IS NOT NULL
          GROUP BY related_printing_id`)
        .all(...ids) as Array<{ related_printing_id: string; type_line: string }>
    ).map((row) => [row.related_printing_id, row.type_line]),
  );
  const faces = new Map(
    (
      connection.sqlite
        .prepare(`SELECT printing_id, min(face_index) AS face_index FROM printing_images
          WHERE printing_id IN (${marks}) AND small_uri_state = 'known' AND small_uri IS NOT NULL
          GROUP BY printing_id`)
        .all(...ids) as Array<{ printing_id: string; face_index: number }>
    ).map((row) => [row.printing_id, row.face_index]),
  );
  const wantedType = token.typeLine ? normalizeTokenTypeLine(token.typeLine) : undefined;
  return rows.flatMap((row) => {
    const typeLine = typeLines.get(row.printing_id);
    if (wantedType && typeLine && normalizeTokenTypeLine(typeLine) !== wantedType) return [];
    const faceIndex = faces.get(row.printing_id);
    return [
      {
        printingId: row.printing_id,
        name: row.name,
        ...(typeLine ? { typeLine } : {}),
        setCode: row.set_code,
        ...(row.set_name ? { setName: row.set_name } : {}),
        collectorNumber: row.collector_number,
        lang: row.language,
        ...(faceIndex === undefined ? {} : { faceIndex }),
      },
    ];
  });
}

function normalizeTokenTypeLine(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function searchRelatedGamePieces(
  connection: DatabaseConnection,
  query: string,
  options: { limit?: number } = {},
): RelatedGamePieceMatch[] {
  const normalized = normalizeCatalogName(query);
  if (!normalized) return [];
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const escaped = escapeLike(normalized);
  const rows = connection.sqlite
    .prepare(`${relationRowsSql()}
      WHERE relation.related_normalized_name LIKE ? ESCAPE '\\'
      ORDER BY
        CASE
          WHEN relation.related_normalized_name = ? THEN 0
          WHEN relation.related_normalized_name LIKE ? ESCAPE '\\' THEN 1
          ELSE 2
        END,
        relation.related_name, relation.related_scryfall_id
      LIMIT ?`)
    .all(`%${escaped}%`, normalized, `${escaped}%`, limit * 20) as RelationRow[];
  return aggregateRelations(rows).slice(0, limit);
}

function searchRowsSql(connection: DatabaseConnection): string {
  return `
    SELECT * FROM (
      SELECT
        alias.oracle_id,
        oracle.name AS canonical_name,
        alias.name AS matched_name,
        alias.alias_kind AS match_kind,
        alias.face_index,
        NULL AS printing_id,
        alias.source_snapshot_id,
        alias.normalized_name
      FROM ${searchTable(connection, "oracle_name_aliases")} alias
      JOIN ${searchTable(connection, "oracle_cards")} oracle ON oracle.oracle_id = alias.oracle_id
      JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = alias.source_snapshot_id
      WHERE source.status = 'active'
      UNION ALL
      SELECT
        printing.oracle_id,
        oracle.name AS canonical_name,
        alias.name AS matched_name,
        'printed' AS match_kind,
        -1 AS face_index,
        alias.printing_id,
        alias.source_snapshot_id,
        alias.normalized_name
      FROM ${searchTable(connection, "printing_name_aliases")} alias
      -- Keep the narrow alias scan before printing identity lookups. SQLite
      -- otherwise chooses a full printing scan for substring name searches.
      CROSS JOIN ${searchTable(connection, "printings")} printing ON printing.printing_id = alias.printing_id
      JOIN ${searchTable(connection, "oracle_cards")} oracle ON oracle.oracle_id = printing.oracle_id
      JOIN ${searchTable(connection, "source_snapshots")} source ON source.id = alias.source_snapshot_id
      WHERE source.status = 'active' AND printing.oracle_id IS NOT NULL
    ) names
  `;
}

function relationRowsSql(): string {
  return `
    SELECT
      relation.related_scryfall_id,
      relation.component,
      relation.related_name,
      relation.related_type_line,
      relation.related_uri,
      relation.related_printing_id,
      relation.resolution_state,
      relation.resolution_reason,
      relation.source_printing_id,
      source.oracle_id AS source_oracle_id,
      source.name AS source_name
    FROM card_relations relation
    JOIN printings source ON source.printing_id = relation.source_printing_id
    JOIN source_snapshots snapshot
      ON snapshot.id = relation.source_snapshot_id AND snapshot.status = 'active'
  `;
}

function nonPlayableNameMatches(connection: DatabaseConnection, normalizedName: string): string[] {
  return (
    prepareOnce(
      connection,
      `
        SELECT alias.printing_id
        FROM printing_name_aliases alias
        JOIN printings printing ON printing.printing_id = alias.printing_id
        JOIN source_snapshots source ON source.id = alias.source_snapshot_id
        WHERE alias.normalized_name = ?
          AND printing.oracle_id IS NULL
          AND source.status = 'active'
        ORDER BY alias.printing_id
      `,
    ).all(normalizedName) as Array<{ printing_id: string }>
  ).map((row) => row.printing_id);
}

function deduplicateOracleMatches(rows: SearchRow[], limit: number): CatalogSearchMatch[] {
  const result: CatalogSearchMatch[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.oracle_id)) continue;
    seen.add(row.oracle_id);
    result.push({
      oracleId: row.oracle_id,
      canonicalName: row.canonical_name,
      matchedName: row.matched_name,
      matchKind: row.match_kind,
      ...(row.match_kind === "face" ? { faceIndex: row.face_index } : {}),
      ...(row.printing_id ? { printingId: row.printing_id } : {}),
      sourceSnapshotId: row.source_snapshot_id,
    });
    if (result.length >= limit) break;
  }
  return result;
}

function aggregateRelations(rows: RelationRow[]): RelatedGamePieceMatch[] {
  const groups = new Map<string, RelatedGamePieceMatch>();
  for (const row of rows) {
    const key = `${row.related_scryfall_id}\u0000${row.component}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        relatedScryfallId: row.related_scryfall_id,
        component: row.component,
        name: row.related_name,
        ...(row.related_type_line ? { typeLine: row.related_type_line } : {}),
        ...(row.related_uri ? { uri: row.related_uri } : {}),
        resolution:
          row.resolution_state === "resolved" && row.related_printing_id
            ? { state: "resolved", printingId: row.related_printing_id }
            : { state: "unresolved", reason: row.resolution_reason ?? "not-in-snapshot" },
        producers: [],
      };
      groups.set(key, group);
    }
    if (!group.producers.some((producer) => producer.printingId === row.source_printing_id)) {
      group.producers.push({
        printingId: row.source_printing_id,
        ...(row.source_oracle_id ? { oracleId: row.source_oracle_id } : {}),
        name: row.source_name,
      });
    }
  }
  return [...groups.values()];
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}
