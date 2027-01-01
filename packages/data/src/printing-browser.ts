import {
  type CardFaceFacts,
  type CardTextFact,
  type CardVersionFacts,
  type Finish,
  type PriceBasis,
  type PrintingTextFace,
  type Rarity,
  snapshotIdSchema,
} from "@mtg-tool/shared";
import { cardVersionFacts } from "./card-version.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import { type CatalogReference, type CatalogResolution, resolveCatalogReference } from "./catalog-search.js";
import { memoizeCatalogSnapshot } from "./catalog-snapshot-memo.js";
import type { DatabaseConnection } from "./database.js";
import { lotMergedProxyStateSql, lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { readCollectionHolders } from "./named-collection-read.js";

export type SetPrintingSort = "number" | "name" | "price";
export type BoosterFilterValue = "regular" | "collector" | "not-in-boosters" | "unknown";

export interface PrintingBrowserOptions {
  game?: string;
  languages?: string[];
  finishes?: Finish[];
  /** Restrict a detail view to one exact printing while retaining its finishes and faces. */
  exactPrintingOnly?: boolean;
  /** Set-page order; the default keeps collector-number order. */
  sort?: SetPrintingSort;
  direction?: "asc" | "desc";
  /** Set-page booster pills; empty means every printing is shown. */
  boosters?: BoosterFilterValue[];
  comparison?: {
    currency?: string;
    provider?: string;
    basis?: PriceBasis;
    condition?: string | null;
  };
  staleAfterHours?: number;
  now?: string;
}

export interface CatalogSetMatch {
  setCode: string;
  setName: string;
  printingCount: number;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: "not-in-source" };
}

export interface CatalogSetDirectoryPage {
  offset: number;
  limit: number;
  totalSets: number;
  sets: CatalogSetMatch[];
}

export type CatalogSetDirectoryOptions = {
  offset?: number;
  limit?: number;
  query?: string;
  sort?: "name" | "code" | "release" | "count";
  direction?: "asc" | "desc";
  releasedFrom?: string;
  releasedTo?: string;
  minimumPrintingCount?: number;
  maximumPrintingCount?: number;
};

export interface SetPrintingBrowserResult {
  state: "resolved";
  set: {
    setCode: string;
    setName: string;
  };
  scope: {
    game: "paper";
    languages: "english-default";
    alternateLanguages: "expanded-view";
    exactSetCode: true;
    order: "collector-number";
  };
  filters: {
    comparison: {
      currency: string;
      provider: string;
      basis: PriceBasis;
      condition: string | null;
    };
    staleAfterHours: number;
    asOf: string;
  };
  page: {
    offset: number;
    limit: number;
    totalPrintings: number;
    totalVariants: number;
    totalLanguages: number;
  };
  ownership: { state: "known"; owned: number; total: number } | { state: "no-collection" };
  leftOut: { total: number; unknown: number };
  variants: PrintingVariantView[];
}

export interface PrintingPriceObservationView {
  id: number;
  provider: string;
  basis: string;
  currency: string;
  condition: string | null;
  amount: { state: "known"; value: string } | { state: "unknown"; reason: string };
  availability: { state: "known"; available: boolean } | { state: "unknown"; reason: string };
  observedAt: string;
  ageSeconds: number | null;
  freshness: "fresh" | "stale" | "future" | "invalid";
  providerItemId?: string;
  purchaseUri?: string;
  sourceSnapshot:
    | {
        state: "known";
        id: string;
        provider: string;
        feed: string;
        providerUpdatedAt?: string;
        retrievedAt: string;
      }
    | { state: "unknown"; reason: "not-provided" };
  provenance: "verified" | "conflict" | "unverified";
}

export interface PrintingImageView {
  faceIndex: number;
  status: "missing" | "placeholder" | "lowres" | "highres_scan";
  smallUri: { state: "known"; value: string } | { state: "unknown"; reason: string };
  normalUri: { state: "known"; value: string } | { state: "unknown"; reason: string };
  provider: string;
  sourceSnapshotId: string;
}

export interface PrintingVariantView extends Partial<CardVersionFacts> {
  printingId: string;
  oracleId?: string;
  canonicalName: string;
  printedName: string;
  /** Printed flavor name when this exact card renames its Oracle identity. */
  flavorName?: string;
  setCode: string;
  setName: string | null;
  collectorNumber: string;
  language: string;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: string };
  rarity: { state: "known"; value: Rarity } | { state: "unknown"; reason: string };
  games: string[];
  finish: Finish | null;
  eligible: boolean;
  exclusionReasons: Array<"not-requested-game" | "language-filter" | "finish-filter" | "no-listed-finish">;
  observations: PrintingPriceObservationView[];
  images: PrintingImageView[];
  textFaces: PrintingTextFace[];
  comparisonPrice:
    | { state: "known"; amount: string; observationId: number }
    | { state: "unknown"; reason: string; observationId: number }
    | { state: "missing" };
  isResolvedPrinting: boolean;
  sourceSnapshotId: string;
}

export type PrintingBrowserResult =
  | {
      state: "resolved";
      card: {
        oracleId?: string;
        canonicalName: string;
        resolvedPrintingId?: string;
        faces: CardFaceFacts[];
      } & CardVersionFacts;
      filters: {
        game: string;
        languages: string[];
        finishes: Finish[];
        comparison: {
          currency: string;
          provider: string;
          basis: PriceBasis;
          condition: string | null;
        };
        staleAfterHours: number;
        asOf: string;
      };
      variants: PrintingVariantView[];
      coverage: {
        totalPrintings: number;
        totalVariants: number;
        eligibleVariants: number;
        knownComparisonPrices: number;
        unknownComparisonPrices: number;
        missingComparisonPrices: number;
        conflictingObservations: number;
        providers: Array<{
          provider: string;
          observations: number;
          knownAmounts: number;
          unknownAmounts: number;
          stale: number;
          bases: string[];
        }>;
      };
    }
  | { state: "unresolved" | "ambiguous" | "conflict"; resolution: CatalogResolution };

interface PrintingFinishRow {
  printing_id: string;
  oracle_id: string | null;
  canonical_name: string;
  printed_name: string | null;
  flavor_name: string | null;
  set_code: string;
  set_name: string | null;
  collector_number: string;
  language: string;
  released_at: string | null;
  released_at_state: "known" | "unknown";
  released_at_reason: string | null;
  rarity: Rarity | null;
  rarity_state: "known" | "unknown";
  rarity_reason: string | null;
  games_json: string;
  finish: Finish | null;
  source_snapshot_id: string;
}

interface ObservationRow {
  id: number;
  printing_id: string;
  finish: Finish;
  condition: string | null;
  currency: string | null;
  amount_text: string | null;
  amount_state: "known" | "unknown";
  amount_reason: string | null;
  provider: string;
  basis: string;
  provider_item_id: string | null;
  purchase_uri: string | null;
  availability_state: "known" | "unknown";
  available: number | null;
  availability_reason: string | null;
  observed_at: string;
  source_snapshot_id: string | null;
  source_provider: string | null;
  source_feed: string | null;
  provider_updated_at: string | null;
  source_retrieved_at: string | null;
}

interface ImageRow {
  printing_id: string;
  face_index: number;
  image_status: PrintingImageView["status"];
  small_uri: string | null;
  small_uri_state: "known" | "unknown";
  small_uri_reason: string | null;
  normal_uri: string | null;
  normal_uri_state: "known" | "unknown";
  normal_uri_reason: string | null;
  source_snapshot_id: string;
  source_provider: string;
}

interface CatalogSetRow {
  set_code: string;
  set_name: string | null;
  printing_count: number;
  released_at: string | null;
}

const defaultComparison = {
  currency: "USD",
  provider: "scryfall",
  basis: "daily-estimate" as const,
  condition: null,
};

function mapCatalogSetRow(row: CatalogSetRow): CatalogSetMatch {
  return {
    setCode: row.set_code,
    setName: row.set_name ?? row.set_code.toUpperCase(),
    printingCount: row.printing_count,
    releasedAt: row.released_at
      ? { state: "known", value: row.released_at }
      : { state: "unknown", reason: "not-in-source" },
  };
}

export function searchCatalogSets(
  connection: DatabaseConnection,
  term: string,
  options: { limit?: number } = {},
): CatalogSetMatch[] {
  const normalized = term.trim().toLocaleLowerCase("en-US");
  if (!normalized) return [];
  const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 12)));
  const printingsTable = isCatalogReadView(connection) ? "active_search_printings" : "printings";
  const sourcesTable = isCatalogReadView(connection) ? "active_search_source_snapshots" : "source_snapshots";
  return connection.sqlite
    .prepare(`
    WITH active_sets AS (
      SELECT lower(printing.set_code) AS set_code,
        max(printing.set_name) AS set_name,
        count(*) AS printing_count,
        min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
      FROM ${printingsTable} printing
      JOIN ${sourcesTable} source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND instr(printing.games_json, '"paper"') > 0
        AND printing.language = 'en'
      GROUP BY lower(printing.set_code)
    )
    SELECT set_code, set_name, printing_count, released_at
    FROM active_sets
    WHERE (instr(set_code, ?) > 0 OR instr(lower(set_name), ?) > 0)
      AND (? = 1 OR lower(coalesce(set_name, '')) NOT LIKE '%token%')
    ORDER BY CASE
      WHEN set_code = ? THEN 0
      WHEN lower(set_name) = ? THEN 1
      WHEN substr(set_code, 1, length(?)) = ? THEN 2
      WHEN substr(lower(set_name), 1, length(?)) = ? THEN 3
      ELSE 4
    END,
    lower(set_name), set_code
    LIMIT ?
  `)
    .all(
      normalized,
      normalized,
      normalized.includes("token") ? 1 : 0,
      normalized,
      normalized,
      normalized,
      normalized,
      normalized,
      normalized,
      limit,
    )
    .map((row) => {
      return mapCatalogSetRow(row as CatalogSetRow);
    });
}

/** One set's earliest known release date, or undefined when absent or unknown. */
export function getCatalogSetReleaseDate(connection: DatabaseConnection, setCode: string): string | undefined {
  const row = connection.sqlite
    .prepare(`
    SELECT min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    WHERE source.status = 'active' AND printing.set_code = ?
  `)
    .get(setCode.toLocaleLowerCase("en-US")) as { released_at: string | null } | undefined;
  return row?.released_at ?? undefined;
}

const catalogSetTotals = memoizeCatalogSnapshot((connection) => {
  // Scryfall set codes are stored lowercase, so grouping the raw indexed column
  // keeps the existing result while avoiding a lower() temp B-tree. On the split
  // view, the non-indexed expression keeps the scan sequential instead of an
  // index walk that fetches every row's wide columns again.
  const printingsTable = isCatalogReadView(connection) ? "active_search_printings" : "printings";
  const sourcesTable = isCatalogReadView(connection) ? "active_search_source_snapshots" : "source_snapshots";
  const setGroup = isCatalogReadView(connection) ? "printing.set_code || ''" : "printing.set_code";
  const rows = connection.sqlite
    .prepare(`
      SELECT printing.set_code AS set_code,
        max(printing.set_name) AS set_name,
        count(*) AS printing_count,
        min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
      FROM ${printingsTable} printing
      JOIN ${sourcesTable} source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND instr(printing.games_json, '"paper"') > 0
        AND printing.language = 'en'
      GROUP BY ${setGroup}
    `)
    .all() as CatalogSetRow[];
  return JSON.stringify(rows);
});

export function listCatalogSets(
  connection: DatabaseConnection,
  options: CatalogSetDirectoryOptions = {},
): CatalogSetDirectoryPage {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(120, Math.max(1, Math.trunc(options.limit ?? 60)));
  const query = options.query?.trim().toLocaleLowerCase("en-US") ?? "";
  const includeTokenSets = query.includes("token");
  const releasedFrom = options.releasedFrom?.trim() ?? "";
  const releasedTo = options.releasedTo?.trim() ?? "";
  const minimumPrintingCount = Number.isSafeInteger(options.minimumPrintingCount)
    ? Math.max(0, options.minimumPrintingCount!)
    : null;
  const maximumPrintingCount = Number.isSafeInteger(options.maximumPrintingCount)
    ? Math.max(0, options.maximumPrintingCount!)
    : null;
  const sort = options.sort ?? "release";
  const direction = options.direction === "asc" ? "ASC" : "DESC";
  const sortExpression =
    sort === "name"
      ? "lower(set_name)"
      : sort === "code"
        ? "set_code"
        : sort === "count"
          ? "printing_count"
          : "released_at";
  const unknownPlacement = sort === "release" ? "released_at IS NULL ASC, " : "";
  // Keep SQLite's case folding, NULL order, and pagination over the cached rows.
  const activeSets = `
    WITH active_sets AS (
      SELECT value->>'set_code' AS set_code, value->>'set_name' AS set_name,
        value->>'printing_count' AS printing_count, value->>'released_at' AS released_at
      FROM json_each(?)
    )`;
  const totals = catalogSetTotals(connection);
  const filters = `
    (? = '' OR instr(set_code, ?) > 0 OR instr(lower(coalesce(set_name, '')), ?) > 0)
    AND (? = 1 OR lower(coalesce(set_name, '')) NOT LIKE '%token%')
    AND (? = '' OR released_at >= ?)
    AND (? = '' OR released_at <= ?)
    AND (? IS NULL OR printing_count >= ?)
    AND (? IS NULL OR printing_count <= ?)`;
  const filterParameters = [
    totals,
    query,
    query,
    query,
    includeTokenSets ? 1 : 0,
    releasedFrom,
    releasedFrom,
    releasedTo,
    releasedTo,
    minimumPrintingCount,
    minimumPrintingCount,
    maximumPrintingCount,
    maximumPrintingCount,
  ];
  const rows = connection.sqlite
    .prepare(`
    ${activeSets}
    SELECT set_code, set_name, printing_count, released_at, count(*) OVER () AS total_sets
    FROM active_sets
    WHERE ${filters}
    ORDER BY ${unknownPlacement}${sortExpression} ${direction}, lower(set_name) ASC, set_code ASC
    LIMIT ? OFFSET ?
  `)
    .all(...filterParameters, limit, offset) as Array<CatalogSetRow & { total_sets: number }>;
  // A window count disappears with an empty page, so only an out-of-range
  // offset needs another count over the cached rows.
  let totalSets = rows[0]?.total_sets ?? 0;
  if (rows.length === 0 && offset > 0) {
    totalSets = (
      connection.sqlite
        .prepare(`
    ${activeSets}
    SELECT count(*) AS count FROM active_sets WHERE ${filters}
  `)
        .get(...filterParameters) as { count: number }
    ).count;
  }
  const sets = rows.map((row) => mapCatalogSetRow(row));
  return { offset, limit, totalSets, sets };
}

export function getSetPrintingBrowserPage(
  connection: DatabaseConnection,
  setCode: string,
  options: PrintingBrowserOptions & { offset?: number; limit?: number } = {},
): SetPrintingBrowserResult | { state: "unresolved"; reason: "set-not-found" } {
  const normalizedSetCode = setCode.trim().toLocaleLowerCase("en-US");
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(120, Math.max(1, Math.trunc(options.limit ?? 60)));
  const comparison = {
    currency: (options.comparison?.currency ?? defaultComparison.currency).toUpperCase(),
    provider: options.comparison?.provider?.trim().toLocaleLowerCase("en-US") || defaultComparison.provider,
    basis: options.comparison?.basis ?? defaultComparison.basis,
    condition: options.comparison?.condition === undefined ? defaultComparison.condition : options.comparison.condition,
  };
  const staleAfterHours = finiteRange(options.staleAfterHours ?? 48, 1, 24 * 365);
  const asOf = options.now ?? new Date().toISOString();
  const asOfMilliseconds = Date.parse(asOf);
  if (!Number.isFinite(asOfMilliseconds)) throw new Error("Printing browser now must be an ISO timestamp.");

  const sort = options.sort ?? "number";
  const direction = options.direction ?? (sort === "price" ? "desc" : "asc");
  const boosters = [...new Set(options.boosters ?? [])];
  const boostersJson = JSON.stringify(boosters);
  const boosterFilter = boosters.length > 0;
  const boosterPredicate = (alias = "") =>
    `booster_kind(${alias}${alias ? "." : ""}set_code, ${alias}${alias ? "." : ""}collector_number) IN (SELECT value FROM json_each(@boosters))`;

  const holders = readCollectionHolders(connection);
  const hasCollection = [...holders.values()].some((holder) => holder !== "retired");
  // Joining the split store's UNION ALL views makes SQLite materialize them whole.
  // Select the set first, then look children up by ID, so each attached index is used.
  const printingsTable = isCatalogReadView(connection) ? "active_search_printings" : "printings";
  const sourcesTable = isCatalogReadView(connection) ? "active_search_source_snapshots" : "source_snapshots";
  const selectedRows = connection.sqlite
    .prepare(`
    SELECT printing_id, collector_number, set_name, language,
      ${boosterFilter ? "booster_kind(set_code, collector_number)" : "'unknown'"} AS booster_kind
    FROM ${printingsTable}
    WHERE set_code = @setCode
      AND instr(games_json, '"paper"') > 0
      AND source_snapshot_id IN (SELECT id FROM ${sourcesTable} WHERE status = 'active')
  `)
    .all({ setCode: normalizedSetCode }) as Array<{
    printing_id: string;
    collector_number: string;
    set_name: string | null;
    language: string;
    booster_kind: string;
  }>;
  const englishRows = selectedRows.filter((row) => row.language === "en");
  if (englishRows.length === 0) return { state: "unresolved", reason: "set-not-found" };
  const filteredEnglish = boosterFilter
    ? englishRows.filter((row) => boosters.includes(row.booster_kind as (typeof boosters)[number]))
    : englishRows;
  const totalPrintings = filteredEnglish.length;
  const filteredKeys = new Set(filteredEnglish.map((row) => row.collector_number));
  const totalLanguages = new Set(
    selectedRows.filter((row) => filteredKeys.has(row.collector_number)).map((row) => row.language),
  ).size;
  const leftOutTotal = boosterFilter ? englishRows.length - totalPrintings : 0;
  const leftOutUnknown =
    boosterFilter && !boosters.includes("unknown")
      ? englishRows.filter((row) => row.booster_kind === "unknown").length
      : 0;
  const setName = selectedRows.reduce<string | null>(
    (max, row) => (row.set_name === null ? max : max === null || row.set_name > max ? row.set_name : max),
    null,
  );

  let ownedCards = 0;
  if (hasCollection) {
    const retiredNamespaces = [...holders].filter(([, holder]) => holder === "retired").map(([namespace]) => namespace);
    const lotRows = connection.sqlite
      .prepare(`
      SELECT lot.printing_id AS printing_id,
        ${lotMergedProxyStateSql("lot", connection.sqlite)} AS merged_proxy_state,
        ${lotSourceRowJsonSql("lot")} AS source_row_json
      FROM collection_source_heads head
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE lot.printing_id IS NOT NULL
        AND lot.printing_id IN (SELECT value FROM json_each(@setPrintingIds))
        AND lot.source_namespace NOT IN (SELECT value FROM json_each(@retiredNamespaces))
    `)
      .all({
        setPrintingIds: JSON.stringify(selectedRows.map((row) => row.printing_id)),
        retiredNamespaces: JSON.stringify(retiredNamespaces),
      }) as Array<{
      printing_id: string;
      merged_proxy_state: unknown;
      source_row_json: string | null;
    }>;
    const printingCollectors = new Map(selectedRows.map((row) => [row.printing_id, row.collector_number]));
    const collectors = new Set<string>();
    for (const row of lotRows) {
      const collector = printingCollectors.get(row.printing_id);
      if (collector === undefined || !filteredKeys.has(collector)) continue;
      const proxy = lotProxyStatus(row.source_row_json, row.merged_proxy_state);
      if (proxy.state === "known" && !proxy.value) collectors.add(collector);
    }
    ownedCards = collectors.size;
  }

  const candidateIds = filteredEnglish.map((row) => row.printing_id);
  const finishesByPrinting = new Map<string, Set<string>>();
  let totalVariants = 0;
  if (candidateIds.length > 0) {
    const candidates = candidateIds.map(() => "?").join(", ");
    if (sort === "price") {
      const finishRows = connection.sqlite
        .prepare(`SELECT printing_id, finish FROM printing_finishes WHERE printing_id IN (${candidates})`)
        .all(...candidateIds) as Array<{ printing_id: string; finish: string }>;
      totalVariants = finishRows.length;
      for (const row of finishRows) {
        const finishes = finishesByPrinting.get(row.printing_id) ?? new Set<string>();
        finishes.add(row.finish);
        finishesByPrinting.set(row.printing_id, finishes);
      }
    } else {
      totalVariants = connection.sqlite
        .prepare(`SELECT count(*) FROM printing_finishes WHERE printing_id IN (${candidates})`)
        .pluck()
        .get(...candidateIds) as number;
    }
  }

  const numberOrder = (order: "ASC" | "DESC") => `CASE WHEN p.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END ${order},
    CAST(p.collector_number AS INTEGER) ${order},
    p.collector_number COLLATE NOCASE ${order},
    p.name COLLATE NOCASE,
    p.printing_id`;
  const order =
    sort === "price"
      ? `CASE WHEN prices.price IS NULL THEN 1 ELSE 0 END ASC, prices.price ${
          direction === "asc" ? "ASC" : "DESC"
        }, ${numberOrder("ASC")}`
      : sort === "name"
        ? `p.name COLLATE NOCASE ${direction === "asc" ? "ASC" : "DESC"}, ${numberOrder("ASC")}`
        : numberOrder(direction === "asc" ? "ASC" : "DESC");
  const filteredParams = {
    setCode: normalizedSetCode,
    boosters: boostersJson,
  };
  const filteredPrintingsCte = `filtered_printings AS MATERIALIZED (
    SELECT * FROM selected_printings${boosterFilter ? ` WHERE ${boosterPredicate()}` : ""}
  )`;
  let pricesJson = "{}";
  if (sort === "price") {
    // Price the tile's preferred finish for every filtered printing from the
    // same observations the tile reads; the page SQL then orders before LIMIT.
    const latestObservation = new Map<
      string,
      { amountState: string; amountText: string | null; provenanceOk: number }
    >();
    if (candidateIds.length > 0) {
      const observationRows = connection.sqlite
        .prepare(`
        SELECT observation.printing_id AS printing_id, observation.finish AS finish,
          observation.amount_state AS amount_state, observation.amount_text AS amount_text,
          (observation.source_snapshot_id IS NULL
            OR lower(observation_source.provider) = lower(observation.provider)) AS provenance_ok
        FROM price_observations observation
        LEFT JOIN source_snapshots observation_source ON observation_source.id = observation.source_snapshot_id
        WHERE observation.printing_id IN (${candidateIds.map(() => "?").join(", ")})
          AND observation.currency = ?
          AND lower(observation.provider) = ?
          AND observation.basis = ?
          AND observation.condition IS ?
          AND (observation.source_snapshot_id IS NULL OR observation_source.status = 'active')
        ORDER BY observation.observed_at DESC, observation.id DESC
      `)
        .all(
          ...candidateIds,
          comparison.currency,
          comparison.provider,
          comparison.basis,
          comparison.condition,
        ) as Array<{
        printing_id: string;
        finish: string;
        amount_state: string;
        amount_text: string | null;
        provenance_ok: number;
      }>;
      for (const row of observationRows) {
        const key = variantKey(row.printing_id, row.finish as Finish);
        if (latestObservation.has(key)) continue;
        latestObservation.set(key, {
          amountState: row.amount_state,
          amountText: row.amount_text,
          provenanceOk: row.provenance_ok,
        });
      }
    }
    const prices: Record<string, string> = {};
    for (const printingId of candidateIds) {
      const finishes = finishesByPrinting.get(printingId);
      const finish = (["nonfoil", "foil", "etched"] as const).find((value) => finishes?.has(value));
      if (!finish) continue;
      const latest = latestObservation.get(variantKey(printingId, finish));
      if (latest?.provenanceOk && latest.amountState === "known" && latest.amountText) {
        prices[printingId] = latest.amountText;
      }
    }
    pricesJson = JSON.stringify(prices);
  }
  const pageRows = connection.sqlite
    .prepare(`
    WITH selected_printings AS MATERIALIZED (
      SELECT printing_id, set_code, collector_number, name, language FROM ${printingsTable}
      WHERE set_code = @setCode
        AND instr(games_json, '"paper"') > 0
        AND source_snapshot_id IN (SELECT id FROM ${sourcesTable} WHERE status = 'active')
        AND language = 'en'
    ), ${filteredPrintingsCte}${
      sort === "price"
        ? `, prices AS MATERIALIZED (
      SELECT key AS printing_id, CAST(value AS REAL) AS price FROM json_each(@prices)
    )`
        : ""
    }
    SELECT p.printing_id, p.set_code, p.collector_number, p.name
    FROM filtered_printings p${sort === "price" ? " LEFT JOIN prices ON prices.printing_id = p.printing_id" : ""}
    ORDER BY ${order}
    LIMIT @limit OFFSET @offset
  `)
    .all({
      ...filteredParams,
      prices: pricesJson,
      limit,
      offset,
    }) as Array<{ printing_id: string; set_code: string; collector_number: string; name: string }>;
  const printingIds = pageRows.map((row) => row.printing_id);
  const pageOrder = new Map(
    pageRows.map((row, index) => [
      `${row.set_code.toLocaleLowerCase("en-US")}\u0000${row.collector_number}\u0000${row.name}`,
      index,
    ]),
  );

  const languagePrintingIds = queryLanguageSiblingIds(connection, printingIds);
  const printingRows = queryPrintingFinishesByIds(connection, languagePrintingIds);
  const observationsByVariant = groupLatestObservations(
    queryObservationsByIds(connection, languagePrintingIds, comparison.currency),
    asOfMilliseconds,
    staleAfterHours,
  );
  const imagesByPrinting = groupImages(queryImagesByIds(connection, languagePrintingIds));
  const textFacesByPrinting = groupTextFaces(connection, printingRows);
  const variants = printingRows.map((row) =>
    buildSetVariant(row, observationsByVariant, imagesByPrinting, comparison, textFacesByPrinting),
  );
  const sheetOrder = (variant: (typeof variants)[number]) =>
    pageOrder.get(
      `${variant.setCode.toLocaleLowerCase("en-US")}\u0000${variant.collectorNumber}\u0000${variant.canonicalName}`,
    ) ?? Number.MAX_SAFE_INTEGER;
  variants.sort((left, right) => sheetOrder(left) - sheetOrder(right));

  return {
    state: "resolved",
    set: {
      setCode: normalizedSetCode,
      setName: setName ?? normalizedSetCode.toUpperCase(),
    },
    scope: {
      game: "paper",
      languages: "english-default",
      alternateLanguages: "expanded-view",
      exactSetCode: true,
      order: "collector-number",
    },
    filters: { comparison, staleAfterHours, asOf },
    page: {
      offset,
      limit,
      totalPrintings,
      totalVariants,
      totalLanguages,
    },
    ownership: hasCollection
      ? { state: "known", owned: ownedCards, total: totalPrintings }
      : { state: "no-collection" },
    leftOut: { total: leftOutTotal, unknown: leftOutUnknown },
    variants,
  };
}

export function getPrintingBrowser(
  connection: DatabaseConnection,
  reference: CatalogReference,
  options: PrintingBrowserOptions = {},
): PrintingBrowserResult {
  const resolution = resolveCatalogReference(connection, reference);
  if (resolution.state !== "resolved") return { state: resolution.state, resolution };

  const game = options.game?.trim() || "paper";
  const languages = uniqueLowercase(options.languages ?? ["en"]);
  const finishes = [...new Set(options.finishes ?? [])];
  const comparison = {
    currency: (options.comparison?.currency ?? defaultComparison.currency).toUpperCase(),
    provider: options.comparison?.provider?.trim().toLocaleLowerCase("en-US") || defaultComparison.provider,
    basis: options.comparison?.basis ?? defaultComparison.basis,
    condition: options.comparison?.condition === undefined ? defaultComparison.condition : options.comparison.condition,
  };
  const staleAfterHours = finiteRange(options.staleAfterHours ?? 48, 1, 24 * 365);
  const asOf = options.now ?? new Date().toISOString();
  const asOfMilliseconds = Date.parse(asOf);
  if (!Number.isFinite(asOfMilliseconds)) throw new Error("Printing browser now must be an ISO timestamp.");

  const oracleId = resolution.oracleId.state === "known" ? resolution.oracleId.value : undefined;
  if (options.exactPrintingOnly && !resolution.printingId) {
    throw new Error("Exact-printing browser requires an exact printing ID.");
  }
  const queryOracleId = options.exactPrintingOnly ? undefined : oracleId;
  const printingIds = options.exactPrintingOnly ? [resolution.printingId!] : undefined;
  const printingRows = queryPrintingFinishes(connection, queryOracleId, resolution.printingId, printingIds);
  const variantPrintingIds = [...new Set(printingRows.map((row) => row.printing_id))];
  const observationRows = queryObservationsByIds(connection, variantPrintingIds, comparison.currency);
  const imagesByPrinting = groupImages(queryImagesByIds(connection, variantPrintingIds));
  const textFacesByPrinting = groupTextFaces(connection, printingRows);
  const observationsByVariant = groupLatestObservations(observationRows, asOfMilliseconds, staleAfterHours);

  const cardVersion = cardVersionFacts(connection, "oracle_id", oracleId ? [oracleId] : []).get(oracleId ?? "") ?? {
    platforms: [],
    versionKind: "unknown" as const,
  };
  const printingVersion = cardVersionFacts(connection, "printing_id", variantPrintingIds);
  // A card with no paper printing lists its own printings instead of none.
  const anyGame = game === "paper" && oracleId !== undefined && cardVersion.versionKind !== "paper";
  const variants = printingRows.map((row) => {
    const games = JSON.parse(row.games_json) as string[];
    const exclusionReasons: PrintingVariantView["exclusionReasons"] = [];
    if (!anyGame && !games.includes(game)) exclusionReasons.push("not-requested-game");
    if (languages.length > 0 && !languages.includes(row.language)) exclusionReasons.push("language-filter");
    if (row.finish === null) exclusionReasons.push("no-listed-finish");
    if (row.finish !== null && finishes.length > 0 && !finishes.includes(row.finish)) {
      exclusionReasons.push("finish-filter");
    }
    const observations =
      row.finish === null ? [] : (observationsByVariant.get(variantKey(row.printing_id, row.finish)) ?? []);
    return {
      printingId: row.printing_id,
      ...(row.oracle_id ? { oracleId: row.oracle_id } : {}),
      canonicalName: row.canonical_name,
      printedName: row.printed_name ?? row.canonical_name,
      ...(row.flavor_name ? { flavorName: row.flavor_name } : {}),
      setCode: row.set_code,
      setName: row.set_name,
      collectorNumber: row.collector_number,
      language: row.language,
      releasedAt: printingReleaseDate(row),
      rarity:
        row.rarity_state === "known" && row.rarity
          ? { state: "known" as const, value: row.rarity }
          : { state: "unknown" as const, reason: row.rarity_reason ?? "not-in-source" },
      games,
      ...printingVersion.get(row.printing_id),
      finish: row.finish,
      eligible: exclusionReasons.length === 0,
      exclusionReasons,
      observations,
      images: imagesByPrinting.get(row.printing_id) ?? [],
      textFaces: textFacesByPrinting.get(row.printing_id) ?? [],
      comparisonPrice: comparisonPriceFor(observations, comparison),
      isResolvedPrinting: row.printing_id === resolution.printingId,
      sourceSnapshotId: row.source_snapshot_id,
    } satisfies PrintingVariantView;
  });
  variants.sort(compareVariants);

  const eligibleVariants = variants.filter((variant) => variant.eligible);
  const eligiblePrices = eligibleVariants.map((variant) => variant.comparisonPrice);
  const allObservations = variants.flatMap((variant) => variant.observations);
  return {
    state: "resolved",
    card: {
      ...(oracleId ? { oracleId } : {}),
      canonicalName: resolution.canonicalName,
      ...cardVersion,
      ...(resolution.printingId ? { resolvedPrintingId: resolution.printingId } : {}),
      faces: oracleId ? readCardFaceFacts(connection, oracleId) : [],
    },
    filters: { game, languages, finishes, comparison, staleAfterHours, asOf },
    variants,
    coverage: {
      totalPrintings: new Set(variants.map((variant) => variant.printingId)).size,
      totalVariants: variants.length,
      eligibleVariants: eligibleVariants.length,
      knownComparisonPrices: eligiblePrices.filter((price) => price.state === "known").length,
      unknownComparisonPrices: eligiblePrices.filter((price) => price.state === "unknown").length,
      missingComparisonPrices: eligiblePrices.filter((price) => price.state === "missing").length,
      conflictingObservations: allObservations.filter((observation) => observation.provenance === "conflict").length,
      providers: providerCoverage(allObservations),
    },
  };
}

type ReleaseDateRow = Pick<PrintingFinishRow, "released_at" | "released_at_state" | "released_at_reason">;

function printingReleaseDate(row: ReleaseDateRow): PrintingVariantView["releasedAt"] {
  return row.released_at_state === "known" && row.released_at
    ? { state: "known", value: row.released_at }
    : { state: "unknown", reason: row.released_at_reason ?? "not-in-source" };
}

interface DeckPrintingPickerRow extends ReleaseDateRow {
  printing_id: string;
  name: string;
  flavor_name: string | null;
  set_code: string;
  set_name: string | null;
  collector_number: string;
  language: string;
  rarity: string | null;
  finish: Finish;
}

/** The deck picker and the card view need only assignable variants, their price and art, and the card's own text. */
export function getDeckPrintingPicker(
  connection: DatabaseConnection,
  oracleId: string,
  current?: { printingId: string; finish: Finish },
  otherLanguages = false,
) {
  const resolution = resolveCatalogReference(connection, { oracleId });
  if (resolution.state !== "resolved") return { state: resolution.state, resolution };

  // Paper variants are the choices; a card with no paper printing offers its
  // digital ones. English comes first within that set, and a card with no
  // English printing keeps all of them. `otherLanguages` adds the set numbers
  // that were never printed in English. The current printing always stays
  // listed, so the picker never loses the user's selection.
  const rows = connection.sqlite
    .prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT printing.printing_id, printing.name, ${flavorNameColumn(connection)} AS flavor_name, printing.set_code, printing.set_name,
        printing.collector_number, printing.language, printing.rarity, finish.finish,
        printing.released_at, printing.released_at_state, printing.released_at_reason,
        EXISTS (SELECT 1 FROM json_each(printing.games_json) WHERE value = 'paper') AS paper
      FROM printings printing
      JOIN printing_finishes finish ON finish.printing_id = printing.printing_id
      WHERE printing.oracle_id = @oracleId
    ), eligible AS MATERIALIZED (
      SELECT * FROM candidates WHERE paper = (SELECT max(paper) FROM candidates)
    )
    SELECT * FROM eligible
    WHERE language = 'en' OR NOT EXISTS (SELECT 1 FROM eligible WHERE language = 'en')
      OR (@otherLanguages AND (set_code, collector_number) NOT IN (
        SELECT set_code, collector_number FROM eligible WHERE language = 'en'
      ))
    UNION
    SELECT * FROM candidates
    WHERE printing_id IN (
      SELECT printing_id FROM candidates WHERE printing_id = @currentId AND finish = @currentFinish
    )
  `)
    .all({
      oracleId,
      currentId: current?.printingId ?? null,
      currentFinish: current?.finish ?? null,
      otherLanguages: otherLanguages ? 1 : 0,
    }) as DeckPrintingPickerRow[];

  const ids = [...new Set(rows.map(({ printing_id }) => printing_id))];
  const imagesByPrinting = new Map<string, PrintingImageView[]>();
  const observationsByVariant = new Map<string, PrintingPriceObservationView[]>();
  const now = Date.now();
  for (let start = 0; start < ids.length; start += 500) {
    const batch = ids.slice(start, start + 500);
    for (const [id, images] of groupImages(queryImagesByIds(connection, batch))) imagesByPrinting.set(id, images);
    const observations = queryObservationsByIds(connection, batch, defaultComparison.currency);
    for (const [key, values] of groupLatestObservations(observations, now, 48)) observationsByVariant.set(key, values);
  }
  const flavorTexts = readFlavorTexts(connection, ids);
  const languagesByPrinting = readPrintingLanguages(connection, oracleId);
  const versions = cardVersionFacts(connection, "printing_id", ids);
  const variants = rows.map((row) => ({
    printingId: row.printing_id,
    canonicalName: row.name,
    flavorName: row.flavor_name,
    setCode: row.set_code,
    setName: row.set_name ?? row.set_code.toUpperCase(),
    collectorNumber: row.collector_number,
    language: row.language,
    languages: languagesByPrinting.get(row.printing_id),
    releasedAt: printingReleaseDate(row),
    rarity: row.rarity,
    ...versions.get(row.printing_id),
    flavorTexts: flavorTexts.get(row.printing_id),
    finish: row.finish,
    eligible: true,
    images: (imagesByPrinting.get(row.printing_id) ?? []).map(({ faceIndex, status, smallUri, normalUri }) => ({
      faceIndex,
      status,
      smallUri,
      normalUri,
    })),
    comparisonPrice: comparisonPriceFor(
      observationsByVariant.get(variantKey(row.printing_id, row.finish)) ?? [],
      defaultComparison,
    ),
  }));
  // Keep the selected non-English printing after English choices, as the old
  // dialog helper did, then apply the shared price/set order.
  variants.sort(
    (left, right) => Number(right.language === "en") - Number(left.language === "en") || compareVariants(left, right),
  );
  return {
    state: "resolved" as const,
    faces: readCardFaceFacts(connection, oracleId),
    printingCount: countPaperPrintings(connection, oracleId),
    ...(cardVersionFacts(connection, "oracle_id", [oracleId]).get(oracleId) ?? {
      platforms: [],
      versionKind: "unknown" as const,
    }),
    variants,
  };
}

/** The count on a Cards tile (`print_count` in the catalog directory): one per set and number, whatever the language. */
function countPaperPrintings(connection: DatabaseConnection, oracleId: string): number {
  return connection.sqlite
    .prepare(`
    SELECT count(DISTINCT printing.set_code || '\x1F' || printing.collector_number)
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    WHERE printing.oracle_id = ? AND instr(printing.games_json, '"paper"') > 0 AND source.status = 'active'
  `)
    .pluck()
    .get(oracleId) as number;
}

function readFlavorTexts(connection: DatabaseConnection, printingIds: string[]) {
  const rows = connection.sqlite
    .prepare(`
    SELECT printing_id, face_index, flavor_text FROM printing_face_facts
    WHERE printing_id IN (SELECT value FROM json_each(?)) AND flavor_text_state = 'known' AND flavor_text <> ''
    ORDER BY printing_id, face_index
  `)
    .all(JSON.stringify(printingIds)) as Array<{ printing_id: string; face_index: number; flavor_text: string }>;
  const texts = new Map<string, Array<{ faceIndex: number; text: string }>>();
  for (const row of rows) {
    const faces = texts.get(row.printing_id) ?? [];
    faces.push({ faceIndex: row.face_index, text: row.flavor_text });
    texts.set(row.printing_id, faces);
  }
  return texts;
}

/** The same set and number in every language, for each printing that has more than one. */
function readPrintingLanguages(connection: DatabaseConnection, oracleId: string) {
  const rows = connection.sqlite
    .prepare(`
    SELECT printing_id, language, lower(set_code) || ':' || collector_number || ':' || name AS sheet_key
    FROM printings printing
    WHERE oracle_id = ? AND EXISTS (SELECT 1 FROM printing_finishes WHERE printing_id = printing.printing_id)
    ORDER BY language, printing_id
  `)
    .all(oracleId) as Array<{ printing_id: string; language: string; sheet_key: string }>;
  const groups = new Map<string, Map<string, string>>();
  for (const row of rows) {
    const group = groups.get(row.sheet_key) ?? new Map<string, string>();
    if (!group.has(row.language)) group.set(row.language, row.printing_id);
    groups.set(row.sheet_key, group);
  }
  const languages = new Map<string, Array<{ language: string; printingId: string }>>();
  for (const row of rows) {
    const group = groups.get(row.sheet_key)!;
    if (group.size > 1)
      languages.set(
        row.printing_id,
        [...group].map(([language, printingId]) => ({ language, printingId })),
      );
  }
  return languages;
}

/** Printed characteristics per face. Unknown or unreadable facts are null; a known empty mana cost stays "". */
function readCardFaceFacts(connection: DatabaseConnection, oracleId: string): CardFaceFacts[] {
  const rows = connection.sqlite
    .prepare("SELECT face_index, facts_json FROM card_faces WHERE oracle_id = ? ORDER BY face_index")
    .all(oracleId) as Array<{ face_index: number; facts_json: string }>;
  return rows.map(({ face_index, facts_json }) => {
    let facts: Record<string, unknown> = {};
    try {
      facts = (JSON.parse(facts_json) as Record<string, unknown> | null) ?? {};
    } catch {
      // Unreadable facts leave every value null.
    }
    const known = (key: string) => {
      const fact = facts[key] as { state?: unknown; value?: unknown } | null | undefined;
      return fact?.state === "known" && typeof fact.value === "string" ? fact.value : null;
    };
    return {
      faceIndex: face_index,
      name: typeof facts.name === "string" ? facts.name : null,
      manaCost: known("manaCost"),
      typeLine: known("typeLine"),
      power: known("power"),
      toughness: known("toughness"),
      loyalty: known("loyalty"),
      defense: known("defense"),
      oracleText: known("oracleText"),
    };
  });
}

function groupImages(rows: ImageRow[]): Map<string, PrintingImageView[]> {
  const groups = new Map<string, PrintingImageView[]>();
  for (const row of rows) {
    const image: PrintingImageView = {
      faceIndex: row.face_index,
      status: row.image_status,
      smallUri:
        row.small_uri_state === "known" && row.small_uri
          ? { state: "known", value: row.small_uri }
          : { state: "unknown", reason: row.small_uri_reason ?? "not-in-source" },
      normalUri:
        row.normal_uri_state === "known" && row.normal_uri
          ? { state: "known", value: row.normal_uri }
          : { state: "unknown", reason: row.normal_uri_reason ?? "not-in-source" },
      provider: row.source_provider,
      sourceSnapshotId: row.source_snapshot_id,
    };
    const group = groups.get(row.printing_id) ?? [];
    group.push(image);
    groups.set(row.printing_id, group);
  }
  return groups;
}

interface OracleTextFaceRow {
  oracle_id: string;
  face_index: number;
  facts_json: string;
  source_snapshot_id: string;
}

interface PrintingFaceFactRow {
  printing_id: string;
  face_index: number;
  printed_text: string | null;
  printed_text_state: "known" | "unknown";
  printed_text_reason: string | null;
  flavor_text: string | null;
  flavor_text_state: "known" | "unknown";
  flavor_text_reason: string | null;
  source_snapshot_id: string;
}

function queryOracleTextFaces(connection: DatabaseConnection, oracleIds: string[]): Map<string, OracleTextFaceRow[]> {
  if (oracleIds.length === 0) return new Map();
  const placeholders = oracleIds.map(() => "?").join(", ");
  const rows = connection.sqlite
    .prepare(`
    SELECT face.oracle_id, face.face_index, face.facts_json, oracle.source_snapshot_id
    FROM card_faces face
    JOIN oracle_cards oracle ON oracle.oracle_id = face.oracle_id
    WHERE face.oracle_id IN (${placeholders})
    ORDER BY face.oracle_id, face.face_index
  `)
    .all(...oracleIds) as OracleTextFaceRow[];
  return groupByOracleTextFace(rows);
}

function queryPrintingFaceFacts(
  connection: DatabaseConnection,
  printingIds: string[],
): Map<string, PrintingFaceFactRow[]> {
  if (printingIds.length === 0) return new Map();
  const rows = connection.sqlite
    .prepare(`
    SELECT printing_id, face_index, printed_text, printed_text_state, printed_text_reason,
      flavor_text, flavor_text_state, flavor_text_reason, source_snapshot_id
    FROM printing_face_facts
    WHERE printing_id IN (SELECT value FROM json_each(?))
    ORDER BY printing_id, face_index
  `)
    .all(JSON.stringify(printingIds)) as PrintingFaceFactRow[];
  const groups = new Map<string, PrintingFaceFactRow[]>();
  for (const row of rows) {
    const group = groups.get(row.printing_id) ?? [];
    group.push(row);
    groups.set(row.printing_id, group);
  }
  return groups;
}

function groupByOracleTextFace(rows: OracleTextFaceRow[]): Map<string, OracleTextFaceRow[]> {
  const groups = new Map<string, OracleTextFaceRow[]>();
  for (const row of rows) {
    const group = groups.get(row.oracle_id) ?? [];
    group.push(row);
    groups.set(row.oracle_id, group);
  }
  return groups;
}

function textFact(value: string | null, state: "known" | "unknown", reason: string | null): CardTextFact {
  if (state === "known" && value !== null) return { state: "known", value };
  if (state === "unknown" && (reason === "not-in-source" || reason === "not-applicable" || reason === "unresolved")) {
    return { state: "unknown", reason };
  }
  return { state: "unknown", reason: "unresolved" };
}

function oracleTextFact(factsJson: string): CardTextFact {
  let parsed: unknown;
  try {
    parsed = JSON.parse(factsJson);
  } catch {
    return { state: "unknown", reason: "unresolved" };
  }
  const oracleText = (parsed as { oracleText?: unknown }).oracleText;
  if (oracleText && typeof oracleText === "object") {
    const { state, value, reason } = oracleText as { state?: unknown; value?: unknown; reason?: unknown };
    if (state === "known" && typeof value === "string") return { state: "known", value };
    if (state === "unknown" && (reason === "not-in-source" || reason === "not-applicable" || reason === "unresolved")) {
      return { state: "unknown", reason };
    }
  }
  return { state: "unknown", reason: "unresolved" };
}

function groupTextFaces(
  connection: DatabaseConnection,
  printingRows: PrintingFinishRow[],
): Map<string, PrintingTextFace[]> {
  const oracleIds = [...new Set(printingRows.map((row) => row.oracle_id).filter((id): id is string => id !== null))];
  const printingIds = [...new Set(printingRows.map((row) => row.printing_id))];
  const oracleFaces = queryOracleTextFaces(connection, oracleIds);
  const factsByPrinting = queryPrintingFaceFacts(connection, printingIds);
  const result = new Map<string, PrintingTextFace[]>();
  const oracleTextByFacts = new Map<string, CardTextFact>();
  const parsedSnapshotIds = new Map<string, ReturnType<typeof snapshotIdSchema.parse>>();
  const oracleText = (factsJson: string) => {
    let fact = oracleTextByFacts.get(factsJson);
    if (!fact) {
      fact = oracleTextFact(factsJson);
      oracleTextByFacts.set(factsJson, fact);
    }
    return fact;
  };
  const parsedSnapshotId = (value: string) => {
    let parsed = parsedSnapshotIds.get(value);
    if (!parsed) {
      parsed = snapshotIdSchema.parse(value);
      parsedSnapshotIds.set(value, parsed);
    }
    return parsed;
  };
  for (const row of printingRows) {
    if (result.has(row.printing_id)) continue;
    const oracleFacesForPrinting = row.oracle_id ? (oracleFaces.get(row.oracle_id) ?? []) : [];
    const facts = factsByPrinting.get(row.printing_id) ?? [];
    const oracleByFace = new Map(oracleFacesForPrinting.map((face) => [face.face_index, face]));
    const factByFace = new Map(facts.map((face) => [face.face_index, face]));
    const faceIndexes = new Set<number>([...oracleByFace.keys(), ...factByFace.keys()]);
    // A legacy pre-v7 extra can have neither an Oracle face nor persisted
    // printing facts. Preserve an explicit root logical face instead of
    // hiding all three unavailable facts from its expanded view.
    if (faceIndexes.size === 0) faceIndexes.add(0);
    const textFaces = [...faceIndexes]
      .sort((left, right) => left - right)
      .map((faceIndex) => {
        const oracle = oracleByFace.get(faceIndex);
        const fact = factByFace.get(faceIndex);
        return {
          faceIndex,
          oracleText: oracle
            ? oracleText(oracle.facts_json)
            : ({ state: "unknown", reason: row.oracle_id ? "unresolved" : "not-in-source" } as CardTextFact),
          // A legacy pre-v7 snapshot has no printing_face_facts rows at all. That
          // missing row means the facts were never populated, not that the source
          // omitted the field, so surface printed/flavor/printing provenance as
          // unresolved rather than not-in-source. A fresh v7 row's own known/unknown
          // state (including known-empty flavor) still wins whenever a fact row exists.
          printedText: fact
            ? textFact(fact.printed_text, fact.printed_text_state, fact.printed_text_reason)
            : ({ state: "unknown", reason: "unresolved" } as CardTextFact),
          flavorText: fact
            ? textFact(fact.flavor_text, fact.flavor_text_state, fact.flavor_text_reason)
            : ({ state: "unknown", reason: "unresolved" } as CardTextFact),
          oracleSource: oracle
            ? { state: "known" as const, value: parsedSnapshotId(oracle.source_snapshot_id) }
            : { state: "unknown" as const, reason: "not-in-source" as const },
          printingSource: fact
            ? { state: "known" as const, value: parsedSnapshotId(fact.source_snapshot_id) }
            : { state: "unknown" as const, reason: "unresolved" as const },
        } satisfies PrintingTextFace;
      });
    result.set(row.printing_id, textFaces);
  }
  return result;
}

// Verified legacy catalog components predate the flavor printing fact and the
// alias kind column. Both reads keep their original shape when either is absent.
function flavorNameColumn(connection: DatabaseConnection): string {
  return connection.sqlite.prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'flavor_name'").get()
    ? "printing.flavor_name"
    : "NULL";
}

function printedAliasFilter(connection: DatabaseConnection): string {
  return connection.sqlite
    .prepare("SELECT 1 FROM pragma_table_info('printing_name_aliases') WHERE name = 'alias_kind'")
    .get()
    ? "AND alias.alias_kind = 'printed'"
    : "";
}

function queryPrintingFinishes(
  connection: DatabaseConnection,
  oracleId: string | undefined,
  printingId: string | undefined,
  printingIds?: string[],
): PrintingFinishRow[] {
  const scopePredicate = printingIds
    ? `printing.printing_id IN (${printingIds.map(() => "?").join(", ")})`
    : oracleId
      ? "printing.oracle_id = ?"
      : "printing.printing_id = ?";
  const parameters = printingIds ?? [oracleId ?? printingId ?? null];
  return connection.sqlite
    .prepare(`
    WITH selected_printings AS MATERIALIZED (
      SELECT * FROM printings printing WHERE ${scopePredicate}
    ), selected_finishes AS MATERIALIZED (
      SELECT * FROM printing_finishes WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    ), selected_aliases AS MATERIALIZED (
      SELECT * FROM printing_name_aliases WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    )
    SELECT printing.printing_id, printing.oracle_id, printing.name AS canonical_name,
      alias.name AS printed_name, ${flavorNameColumn(connection)} AS flavor_name, printing.set_code, printing.set_name, printing.collector_number,
      printing.language, printing.released_at, printing.released_at_state,
      printing.released_at_reason, printing.rarity, printing.rarity_state,
      printing.rarity_reason, printing.games_json, finish.finish,
      printing.source_snapshot_id
    FROM selected_printings printing
    LEFT JOIN selected_finishes finish ON finish.printing_id = printing.printing_id
    LEFT JOIN selected_aliases alias ON alias.printing_id = printing.printing_id
      ${printedAliasFilter(connection)}
    ORDER BY printing.set_code, printing.collector_number, printing.language, finish.finish
  `)
    .all(...parameters) as PrintingFinishRow[];
}

function queryPrintingFinishesByIds(connection: DatabaseConnection, printingIds: string[]): PrintingFinishRow[] {
  if (printingIds.length === 0) return [];
  const placeholders = printingIds.map(() => "?").join(", ");
  return connection.sqlite
    .prepare(`
    WITH selected_printings AS MATERIALIZED (
      SELECT * FROM printings WHERE printing_id IN (${placeholders})
    ), selected_finishes AS MATERIALIZED (
      SELECT * FROM printing_finishes WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    ), selected_aliases AS MATERIALIZED (
      SELECT * FROM printing_name_aliases WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    )
    SELECT printing.printing_id, printing.oracle_id, printing.name AS canonical_name,
      alias.name AS printed_name, ${flavorNameColumn(connection)} AS flavor_name, printing.set_code, printing.set_name, printing.collector_number,
      printing.language, printing.released_at, printing.released_at_state,
      printing.released_at_reason, printing.rarity, printing.rarity_state,
      printing.rarity_reason, printing.games_json, finish.finish,
      printing.source_snapshot_id
    FROM selected_printings printing
    LEFT JOIN selected_finishes finish ON finish.printing_id = printing.printing_id
    LEFT JOIN selected_aliases alias ON alias.printing_id = printing.printing_id
      ${printedAliasFilter(connection)}
    ORDER BY
      CASE WHEN printing.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END,
      CAST(printing.collector_number AS INTEGER),
      printing.collector_number COLLATE NOCASE,
      CASE WHEN printing.language = 'en' THEN 0 ELSE 1 END,
      printing.language,
      printing.name COLLATE NOCASE,
      printing.printing_id,
      CASE finish.finish WHEN 'nonfoil' THEN 0 WHEN 'foil' THEN 1 WHEN 'etched' THEN 2 ELSE 3 END
  `)
    .all(...printingIds) as PrintingFinishRow[];
}

function queryLanguageSiblingIds(connection: DatabaseConnection, englishPrintingIds: string[]): string[] {
  if (englishPrintingIds.length === 0) return [];
  const placeholders = englishPrintingIds.map(() => "?").join(", ");
  const split = isCatalogReadView(connection);
  const printings = split ? "active_search_printings" : "printings";
  const sources = split ? "active_search_source_snapshots" : "source_snapshots";
  return (
    connection.sqlite
      .prepare(`
    WITH selected_printings AS MATERIALIZED (
      SELECT set_code, collector_number, oracle_id, name, source_snapshot_id
      FROM ${printings} WHERE printing_id IN (${placeholders})
    ), sibling_printings AS MATERIALIZED (
      SELECT printing_id, language, set_code, collector_number, oracle_id, name, games_json, source_snapshot_id
      FROM ${printings}
      WHERE (set_code, collector_number) IN (SELECT set_code, collector_number FROM selected_printings)
    )
    SELECT DISTINCT sibling.printing_id, sibling.language
    FROM selected_printings selected
    JOIN ${sources} selected_source ON selected_source.id = selected.source_snapshot_id
    JOIN sibling_printings sibling
      ON sibling.set_code = selected.set_code
      AND sibling.collector_number = selected.collector_number
      AND (
        (selected.oracle_id IS NOT NULL AND sibling.oracle_id = selected.oracle_id)
        OR (selected.oracle_id IS NULL AND sibling.oracle_id IS NULL AND sibling.name = selected.name)
      )
    JOIN ${sources} sibling_source ON sibling_source.id = sibling.source_snapshot_id
    WHERE selected_source.status = 'active'
      AND sibling_source.status = 'active'
      AND instr(sibling.games_json, '"paper"') > 0
    ORDER BY CASE WHEN sibling.language = 'en' THEN 0 ELSE 1 END,
      sibling.language, sibling.printing_id
  `)
      .all(...englishPrintingIds) as Array<{ printing_id: string; language: string }>
  ).map((row) => row.printing_id);
}

function queryImagesByIds(connection: DatabaseConnection, printingIds: string[]): ImageRow[] {
  if (printingIds.length === 0) return [];
  return connection.sqlite
    .prepare(`
    SELECT image.printing_id, image.face_index, image.image_status,
      image.small_uri, image.small_uri_state, image.small_uri_reason,
      image.normal_uri, image.normal_uri_state, image.normal_uri_reason,
      image.source_snapshot_id, source.provider AS source_provider
    FROM printing_images image
    JOIN source_snapshots source ON source.id = image.source_snapshot_id
    WHERE image.printing_id IN (SELECT value FROM json_each(?))
    ORDER BY image.printing_id, image.face_index
  `)
    .all(JSON.stringify(printingIds)) as ImageRow[];
}

function queryObservationsByIds(
  connection: DatabaseConnection,
  printingIds: string[],
  currency: string,
): ObservationRow[] {
  if (printingIds.length === 0) return [];
  const placeholders = printingIds.map(() => "?").join(", ");
  return connection.sqlite
    .prepare(`
    SELECT observation.id, observation.printing_id, observation.finish, observation.condition,
      observation.currency, observation.amount_text, observation.amount_state,
      observation.amount_reason, observation.provider, observation.basis,
      observation.provider_item_id, observation.purchase_uri,
      observation.availability_state, observation.available,
      observation.availability_reason, observation.observed_at,
      observation.source_snapshot_id, source.provider AS source_provider,
      source.feed AS source_feed, source.provider_updated_at,
      source.retrieved_at AS source_retrieved_at
    FROM price_observations observation
    LEFT JOIN source_snapshots source ON source.id = observation.source_snapshot_id
    WHERE observation.printing_id IN (${placeholders})
      AND observation.currency = ?
      AND (observation.source_snapshot_id IS NULL OR source.status = 'active')
    ORDER BY observation.observed_at DESC, observation.id DESC
  `)
    .all(...printingIds, currency) as ObservationRow[];
}

function buildSetVariant(
  row: PrintingFinishRow,
  observationsByVariant: Map<string, PrintingPriceObservationView[]>,
  imagesByPrinting: Map<string, PrintingImageView[]>,
  comparison: {
    currency: string;
    provider: string;
    basis: PriceBasis;
    condition: string | null;
  },
  textFacesByPrinting: Map<string, PrintingTextFace[]>,
): PrintingVariantView {
  const observations =
    row.finish === null ? [] : (observationsByVariant.get(variantKey(row.printing_id, row.finish)) ?? []);
  return {
    printingId: row.printing_id,
    ...(row.oracle_id ? { oracleId: row.oracle_id } : {}),
    canonicalName: row.canonical_name,
    printedName: row.printed_name ?? row.canonical_name,
    ...(row.flavor_name ? { flavorName: row.flavor_name } : {}),
    setCode: row.set_code,
    setName: row.set_name,
    collectorNumber: row.collector_number,
    language: row.language,
    releasedAt: printingReleaseDate(row),
    rarity:
      row.rarity_state === "known" && row.rarity
        ? { state: "known", value: row.rarity }
        : { state: "unknown", reason: row.rarity_reason ?? "not-in-source" },
    games: JSON.parse(row.games_json) as string[],
    finish: row.finish,
    eligible: row.finish !== null,
    exclusionReasons: row.finish === null ? ["no-listed-finish"] : [],
    observations,
    images: imagesByPrinting.get(row.printing_id) ?? [],
    textFaces: textFacesByPrinting.get(row.printing_id) ?? [],
    comparisonPrice: comparisonPriceFor(observations, comparison),
    isResolvedPrinting: false,
    sourceSnapshotId: row.source_snapshot_id,
  };
}

/**
 * Batch price lookup: per printing, the lowest known comparison price over its finishes,
 * the same pick the deck price summary makes. Printings with no known price are absent.
 */
export function getComparisonPrices(
  connection: DatabaseConnection,
  printingIds: readonly string[],
): Map<string, string> {
  const prices = new Map<string, string>();
  for (const { printingId, amount } of knownComparisonPrices(connection, printingIds)) {
    const known = prices.get(printingId);
    if (known === undefined || compareDecimalStrings(amount, known) < 0) prices.set(printingId, amount);
  }
  return prices;
}

/** The known default comparison price of every finish of these printings. */
function* knownComparisonPrices(
  connection: DatabaseConnection,
  printingIds: readonly string[],
): Generator<{ printingId: string; finish: string; amount: string; observedAt: string }> {
  const asOf = Date.now();
  const ids = [...new Set(printingIds)];
  for (let start = 0; start < ids.length; start += 500) {
    const rows = queryObservationsByIds(connection, ids.slice(start, start + 500), defaultComparison.currency);
    for (const [key, observations] of groupLatestObservations(rows, asOf, 48)) {
      const price = comparisonPriceFor(observations, defaultComparison);
      if (price.state !== "known") continue;
      const [printingId, finish] = key.split("\u0000") as [string, string];
      const observedAt = observations.find((observation) => observation.id === price.observationId)?.observedAt;
      if (observedAt === undefined) continue;
      yield { printingId, finish, amount: price.amount, observedAt };
    }
  }
}

/**
 * The price and observation time of each wanted card, in order: its printing, or the cheapest English paper printing
 * when any will do, in its finish, or the cheapest finish when any will do. Undefined means no known price.
 * shortcut: reads every printing of an any-printing card, precompute per card if a long list of basic lands gets slow.
 */
export function getWantedPricesWithDates(
  connection: DatabaseConnection,
  wants: readonly { oracleId: string; printingId: string | null; finish: string | null }[],
): ({ amount: string; observedAt: string } | undefined)[] {
  const printingsByOracle = new Map<string, string[]>();
  const oracleIds = [...new Set(wants.filter((want) => want.printingId === null).map((want) => want.oracleId))];
  for (let start = 0; start < oracleIds.length; start += 500) {
    const batch = oracleIds.slice(start, start + 500);
    for (const row of connection.sqlite
      .prepare(`
        SELECT oracle_id, printing_id FROM printings
        WHERE oracle_id IN (${batch.map(() => "?").join(", ")})
          AND language = 'en' AND instr(games_json, '"paper"') > 0
      `)
      .all(...batch) as { oracle_id: string; printing_id: string }[]) {
      const printings = printingsByOracle.get(row.oracle_id) ?? [];
      printings.push(row.printing_id);
      printingsByOracle.set(row.oracle_id, printings);
    }
  }
  const printingsOf = (want: (typeof wants)[number]) =>
    want.printingId === null ? (printingsByOracle.get(want.oracleId) ?? []) : [want.printingId];
  const prices = new Map<string, { finish: string; amount: string; observedAt: string }[]>();
  for (const { printingId, ...price } of knownComparisonPrices(connection, wants.flatMap(printingsOf)))
    prices.set(printingId, [...(prices.get(printingId) ?? []), price]);
  return wants.map((want) =>
    printingsOf(want)
      .flatMap((printingId) => prices.get(printingId) ?? [])
      .filter((price) => want.finish === null || price.finish === want.finish)
      .map((price) => ({ amount: price.amount, observedAt: price.observedAt }))
      .reduce<{ amount: string; observedAt: string } | undefined>(
        (lowest, price) =>
          lowest === undefined || compareDecimalStrings(price.amount, lowest.amount) < 0 ? price : lowest,
        undefined,
      ),
  );
}

/** The price of each wanted card, in order; see getWantedPricesWithDates for the selection rules. */
export function getWantedPrices(
  connection: DatabaseConnection,
  wants: readonly { oracleId: string; printingId: string | null; finish: string | null }[],
): (string | undefined)[] {
  return getWantedPricesWithDates(connection, wants).map((price) => price?.amount);
}

function groupLatestObservations(
  rows: ObservationRow[],
  asOfMilliseconds: number,
  staleAfterHours: number,
): Map<string, PrintingPriceObservationView[]> {
  const groups = new Map<string, PrintingPriceObservationView[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.currency) continue;
    const dimensionKey = [
      row.printing_id,
      row.finish,
      row.provider.toLocaleLowerCase("en-US"),
      row.basis,
      row.condition ?? "<unspecified>",
      row.currency,
    ].join("\u0000");
    if (seen.has(dimensionKey)) continue;
    seen.add(dimensionKey);
    const observedMilliseconds = Date.parse(row.observed_at);
    const ageSeconds = Number.isFinite(observedMilliseconds)
      ? Math.max(0, Math.floor((asOfMilliseconds - observedMilliseconds) / 1000))
      : null;
    const freshness = !Number.isFinite(observedMilliseconds)
      ? ("invalid" as const)
      : observedMilliseconds > asOfMilliseconds
        ? ("future" as const)
        : ageSeconds! > staleAfterHours * 3600
          ? ("stale" as const)
          : ("fresh" as const);
    const provenance =
      row.source_snapshot_id === null
        ? ("unverified" as const)
        : row.source_provider?.toLocaleLowerCase("en-US") === row.provider.toLocaleLowerCase("en-US")
          ? ("verified" as const)
          : ("conflict" as const);
    const view: PrintingPriceObservationView = {
      id: row.id,
      provider: row.provider,
      basis: row.basis,
      currency: row.currency,
      condition: row.condition,
      amount:
        row.amount_state === "known" && row.amount_text
          ? { state: "known", value: row.amount_text }
          : { state: "unknown", reason: row.amount_reason ?? "not-in-source" },
      availability:
        row.availability_state === "known" && row.available !== null
          ? { state: "known", available: Boolean(row.available) }
          : { state: "unknown", reason: row.availability_reason ?? "not-provided" },
      observedAt: row.observed_at,
      ageSeconds,
      freshness,
      ...(row.provider_item_id ? { providerItemId: row.provider_item_id } : {}),
      ...(row.purchase_uri ? { purchaseUri: row.purchase_uri } : {}),
      sourceSnapshot:
        row.source_snapshot_id && row.source_provider && row.source_feed && row.source_retrieved_at
          ? {
              state: "known",
              id: row.source_snapshot_id,
              provider: row.source_provider,
              feed: row.source_feed,
              ...(row.provider_updated_at ? { providerUpdatedAt: row.provider_updated_at } : {}),
              retrievedAt: row.source_retrieved_at,
            }
          : { state: "unknown", reason: "not-provided" },
      provenance,
    };
    const key = variantKey(row.printing_id, row.finish);
    const group = groups.get(key) ?? [];
    group.push(view);
    group.sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        left.basis.localeCompare(right.basis) ||
        (left.condition ?? "").localeCompare(right.condition ?? ""),
    );
    groups.set(key, group);
  }
  return groups;
}

function comparisonPriceFor(
  observations: PrintingPriceObservationView[],
  comparison: Pick<NonNullable<PrintingBrowserOptions["comparison"]>, "provider" | "basis" | "condition">,
): PrintingVariantView["comparisonPrice"] {
  const observation = observations.find(
    (candidate) =>
      candidate.provenance !== "conflict" &&
      candidate.provider.toLocaleLowerCase("en-US") === comparison.provider &&
      candidate.basis === comparison.basis &&
      candidate.condition === comparison.condition,
  );
  if (!observation) return { state: "missing" };
  return observation.amount.state === "known"
    ? { state: "known", amount: observation.amount.value, observationId: observation.id }
    : { state: "unknown", reason: observation.amount.reason, observationId: observation.id };
}

type ComparableVariant = Pick<
  PrintingVariantView,
  "eligible" | "comparisonPrice" | "setCode" | "collectorNumber" | "language" | "finish" | "printingId"
>;

function compareVariants(left: ComparableVariant, right: ComparableVariant): number {
  if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
  const leftKnown = left.comparisonPrice.state === "known";
  const rightKnown = right.comparisonPrice.state === "known";
  if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
  if (leftKnown && rightKnown) {
    const amountOrder = compareDecimalStrings(
      left.comparisonPrice.state === "known" ? left.comparisonPrice.amount : "0",
      right.comparisonPrice.state === "known" ? right.comparisonPrice.amount : "0",
    );
    if (amountOrder !== 0) return amountOrder;
  }
  const leftUnknown = left.comparisonPrice.state === "unknown";
  const rightUnknown = right.comparisonPrice.state === "unknown";
  if (leftUnknown !== rightUnknown) return leftUnknown ? -1 : 1;
  return (
    left.setCode.localeCompare(right.setCode) ||
    left.collectorNumber.localeCompare(right.collectorNumber, "en", { numeric: true }) ||
    left.language.localeCompare(right.language) ||
    (left.finish ?? "").localeCompare(right.finish ?? "") ||
    left.printingId.localeCompare(right.printingId)
  );
}

export function compareDecimalStrings(left: string, right: string): number {
  const [leftInteger, leftFraction = ""] = left.split(".");
  const [rightInteger, rightFraction = ""] = right.split(".");
  if (leftInteger!.length !== rightInteger!.length) return leftInteger!.length - rightInteger!.length;
  const integerOrder = leftInteger!.localeCompare(rightInteger!);
  if (integerOrder !== 0) return integerOrder;
  return leftFraction.padEnd(8, "0").localeCompare(rightFraction.padEnd(8, "0"));
}

function providerCoverage(observations: PrintingPriceObservationView[]) {
  const providers = new Map<string, ReturnType<typeof createProviderCoverage>>();
  for (const observation of observations) {
    const coverage = providers.get(observation.provider) ?? createProviderCoverage(observation.provider);
    coverage.observations += 1;
    if (observation.amount.state === "known") coverage.knownAmounts += 1;
    else coverage.unknownAmounts += 1;
    if (observation.freshness === "stale") coverage.stale += 1;
    if (!coverage.bases.includes(observation.basis)) coverage.bases.push(observation.basis);
    providers.set(observation.provider, coverage);
  }
  return [...providers.values()]
    .map((coverage) => ({ ...coverage, bases: coverage.bases.sort() }))
    .sort((left, right) => left.provider.localeCompare(right.provider));
}

function createProviderCoverage(provider: string) {
  return { provider, observations: 0, knownAmounts: 0, unknownAmounts: 0, stale: 0, bases: [] as string[] };
}

function variantKey(printingId: string, finish: Finish): string {
  return `${printingId}\u0000${finish}`;
}

function uniqueLowercase(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toLocaleLowerCase("en-US")).filter(Boolean))];
}

function finiteRange(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`Expected a number from ${minimum} through ${maximum}.`);
  }
  return value;
}
