import type { AnyOfFilter, SearchFilter } from "@mtg-tool/shared";

export type SqlPart = { sql: string; parameters: Array<string | number> };

/**
 * What differs between the Collection and Cards reads: how a printing-level
 * fact (rarity, set, language, finish) is matched. Everything about Oracle-level
 * facts is shared here so both reads agree on what a filter means.
 */
export interface SearchFilterContext {
  /** SQL expression for the row's Oracle id. */
  oracleId: string;
  /** SQL alias of the joined oracle_cards row. */
  oracle: string;
  printingFilter(
    filter: Extract<SearchFilter, { kind: "rarity" | "set" | "language" | "finish" | "booster" }>,
  ): SqlPart;
}

const MANA_VALUE_OPERATORS = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;

/** How colors compare, over a JSON array expression of color letters. */
function colorMatchSql(
  colorsJson: string,
  mode: "exact" | "at-most" | "including",
  colors: readonly string[],
): SqlPart {
  const parts: string[] = [];
  const parameters: string[] = [];
  if (mode === "including") {
    for (const color of colors) {
      parts.push(`EXISTS (SELECT 1 FROM json_each(${colorsJson}) color WHERE color.value = ?)`);
      parameters.push(color);
    }
  } else {
    if (mode === "exact") parts.push(`json_array_length(${colorsJson}) = ${colors.length}`);
    parts.push(
      `NOT EXISTS (SELECT 1 FROM json_each(${colorsJson}) color${
        colors.length > 0 ? ` WHERE color.value NOT IN (${colors.map(() => "?").join(", ")})` : ""
      })`,
    );
    parameters.push(...colors);
  }
  return { sql: parts.length > 0 ? parts.join(" AND ") : "1 = 1", parameters };
}

function faceTextSql(
  context: SearchFilterContext,
  path: "$.typeLine" | "$.oracleText",
  value: string,
  negated: boolean | undefined,
): SqlPart {
  const known = `json_extract(face.facts_json, '${path}.state') = 'known'`;
  const match = `lower(coalesce(json_extract(face.facts_json, '${path}.value'), '')) LIKE ? ESCAPE '\\'`;
  const exists = (condition: string) =>
    `EXISTS (SELECT 1 FROM card_faces face WHERE face.oracle_id = ${context.oracleId} AND ${condition})`;
  // A negated filter still needs a known fact, so "-t:land" never matches a card with an unknown type line.
  return {
    sql: negated ? `${exists(known)} AND NOT ${exists(`${known} AND ${match}`)}` : exists(`${known} AND ${match}`),
    parameters: [`%${value.toLocaleLowerCase("en-US").replace(/[\\%_]/g, "\\$&")}%`],
  };
}

export function searchFilterSql(filter: SearchFilter, context: SearchFilterContext): SqlPart {
  switch (filter.kind) {
    case "type-line":
      return faceTextSql(context, "$.typeLine", filter.value, filter.negated);
    case "oracle-text":
      return faceTextSql(context, "$.oracleText", filter.value, filter.negated);
    case "mana-value":
      // Unknown mana values never match, positive or negated.
      return {
        sql: `${context.oracle}.mana_value_state = 'known' AND ${filter.negated ? "NOT " : ""}(${context.oracle}.mana_value ${MANA_VALUE_OPERATORS[filter.operator]} CAST(? AS REAL))`,
        parameters: [String(filter.value)],
      };
    case "color-identity": {
      const match = colorMatchSql(`${context.oracle}.color_identity_json`, filter.mode, filter.colors);
      return {
        sql: `${context.oracle}.color_identity_json IS NOT NULL AND ${filter.negated ? `NOT (${match.sql})` : match.sql}`,
        parameters: match.parameters,
      };
    }
    case "card-color": {
      // Card color is known only for single-faced cards; multi-faced layouts differ on which face
      // counts, so they stay unknown (never match) instead of guessing.
      const match = colorMatchSql("json_extract(face.facts_json, '$.colors.value')", filter.mode, filter.colors);
      return {
        sql: `EXISTS (SELECT 1 FROM card_faces face WHERE face.oracle_id = ${context.oracleId}
          AND (SELECT count(*) FROM card_faces other WHERE other.oracle_id = face.oracle_id) = 1
          AND json_extract(face.facts_json, '$.colors.state') = 'known'
          AND ${filter.negated ? `NOT (${match.sql})` : match.sql})`,
        parameters: match.parameters,
      };
    }
    default:
      return context.printingFilter(filter);
  }
}

/** OR from the search bar: any one branch whose filters all match. */
export function anyOfSql(filter: AnyOfFilter, context: SearchFilterContext): SqlPart {
  const parameters: Array<string | number> = [];
  const branches = filter.branches.map((branch) => {
    const parts = branch.map((leaf) => searchFilterSql(leaf, context));
    for (const part of parts) parameters.push(...part.parameters);
    return `(${parts.map((part) => `(${part.sql})`).join(" AND ")})`;
  });
  return { sql: branches.join(" OR "), parameters };
}
