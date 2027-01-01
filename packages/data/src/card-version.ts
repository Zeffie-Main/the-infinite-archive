import type { CardPlatform, CardVersionFacts, CatalogExplorerFilter } from "@mtg-tool/shared";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import type { DatabaseConnection } from "./database.js";

/** The one rule for where a printing exists: the source's own `games` list. */
const onPlatform = (printingAlias: string, platform: CardPlatform): string =>
  `instr(${printingAlias}.games_json, '"${platform}"') > 0`;

const hasPaperPrinting = (oracleId: string): string => `EXISTS (
    SELECT 1 FROM printings paper_sibling
    WHERE paper_sibling.oracle_id = ${oracleId} AND ${onPlatform("paper_sibling", "paper")}
      AND paper_sibling.source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active'))`;

/** Which printings the card directory reads, as a condition on one printing alias. */
export type DirectoryVersionScope = (printingAlias: string) => string;

/**
 * No `card-version` filter means paper. One tile per card keeps a paper card's tile on its paper
 * printings and adds only cards without one; one tile per printing lists each printing as it is.
 */
export function directoryVersionScope(filters: CatalogExplorerFilter[], grouped: boolean): DirectoryVersionScope {
  const version = filters.find((filter) => filter.kind === "card-version")?.value;
  if (!version) return (alias) => onPlatform(alias, "paper");
  if (version === "all") {
    return (alias) =>
      grouped ? `(${onPlatform(alias, "paper")} OR NOT ${hasPaperPrinting(`${alias}.oracle_id`)})` : "1";
  }
  return (alias) =>
    `${onPlatform(alias, version)} AND NOT ${onPlatform(alias, "paper")}${
      grouped ? ` AND NOT ${hasPaperPrinting(`${alias}.oracle_id`)}` : ""
    }`;
}

/**
 * Platforms and version kind of cards (all their active printings together) or of single printings.
 * Printings with no recognized platform read unknown; an ID without any printing has no facts.
 * A rebalance counts only when the source's `promo_types` marks it; its name is never evidence.
 */
export function cardVersionFacts(
  connection: DatabaseConnection,
  by: "oracle_id" | "printing_id",
  ids: readonly string[],
): Map<string, CardVersionFacts> {
  const facts = new Map<string, CardVersionFacts>();
  const tables = catalogLookupTables(connection, "printings");
  // Retired sources answer only for IDs the active one does not have.
  for (const activeOnly of [true, false]) {
    const table = activeOnly ? tables[0]! : tables.at(-1)!;
    const sources = table.startsWith("active_search_") ? "active_search_source_snapshots" : "source_snapshots";
    const active = activeOnly
      ? `AND printing.source_snapshot_id IN (SELECT id FROM ${sources} WHERE status = 'active')`
      : "";
    const missing = [...new Set(ids)].filter((id) => !facts.has(id));
    if (missing.length === 0) break;
    const marksRebalance = connection.sqlite
      .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'promo_types_json'")
      .get(table);
    const rows = connection.sqlite
      .prepare(`
      WITH facts AS (
        SELECT printing.${by} AS id, max(${onPlatform("printing", "paper")}) AS paper,
          max(${onPlatform("printing", "arena")}) AS arena, max(${onPlatform("printing", "mtgo")}) AS mtgo,
          ${marksRebalance ? `max(coalesce(instr(printing.promo_types_json, '"rebalanced"') > 0, 0))` : "0"} AS rebalanced
        FROM ${table} printing
        WHERE printing.${by} IN (SELECT value FROM json_each(?)) ${active}
        GROUP BY printing.${by}
      )
      SELECT id,
        trim(iif(paper, 'paper ', '') || iif(arena, 'arena ', '') || iif(mtgo, 'mtgo', '')) AS platforms,
        CASE WHEN paper THEN 'paper' WHEN rebalanced THEN 'rebalanced'
          WHEN arena OR mtgo THEN 'digital-only' ELSE 'unknown' END AS versionKind
      FROM facts
    `)
      .all(JSON.stringify(missing)) as {
      id: string;
      platforms: string;
      versionKind: CardVersionFacts["versionKind"];
    }[];
    for (const { id, platforms, versionKind } of rows)
      facts.set(id, { platforms: platforms.split(" ").filter(Boolean) as CardPlatform[], versionKind });
  }
  return facts;
}
