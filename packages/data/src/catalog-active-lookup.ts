import type { Finish } from "@mtg-tool/shared";
import { isCatalogReadView } from "./catalog-read-view.js";
import type { DatabaseConnection } from "./database.js";

const activeTableCache = new WeakMap<object, Map<string, boolean>>();
const lotDefaultsStatementCache = new WeakMap<
  object,
  Map<string, ReturnType<DatabaseConnection["sqlite"]["prepare"]>>
>();

function lotDefaultsStatement(
  connection: DatabaseConnection,
  key: string,
  sql: string,
): ReturnType<DatabaseConnection["sqlite"]["prepare"]> {
  let cache = lotDefaultsStatementCache.get(connection);
  if (!cache) {
    cache = new Map();
    lotDefaultsStatementCache.set(connection, cache);
  }
  let statement = cache.get(key);
  if (!statement) {
    statement = connection.sqlite.prepare(sql);
    cache.set(key, statement);
  }
  return statement;
}

/**
 * Exact reads start on the active-source projection, which contains only the
 * components that carry the active catalog source. The full retained view is a
 * fallback for historical keys only: it unions every retained component, so
 * using it for current rows makes each lookup cost grow with refresh history.
 * Fixtures that carry only the read-view marker (without the TEMP views) keep
 * the base table.
 */
export function catalogLookupTables(connection: DatabaseConnection, table: string): readonly string[] {
  if (!isCatalogReadView(connection)) return [table];
  let cached = activeTableCache.get(connection);
  if (!cached) {
    cached = new Map();
    activeTableCache.set(connection, cached);
  }
  let active = cached.get(table);
  if (active === undefined) {
    const name = `active_search_${table}`;
    active = Boolean(
      connection.sqlite
        .prepare(
          `SELECT 1 FROM temp.sqlite_master WHERE type='view' AND name=?
          UNION ALL SELECT 1 FROM sqlite_master WHERE type='view' AND name=? LIMIT 1`,
        )
        .get(name, name),
    );
    cached.set(table, active);
  }
  return active ? [`active_search_${table}`, table] : [table];
}

const defaultLotCondition = "near_mint";

export interface PrintingLotDefaults {
  finish: Finish | null;
  language: string | null;
}

/** Supplied lot attributes win; only the missing ones take the catalog defaults. */
export function resolveLotAttributes(
  defaults: PrintingLotDefaults | undefined,
  supplied: { finish?: Finish; condition?: string; language?: string },
): PrintingLotDefaults & { condition: string } {
  return {
    finish: supplied.finish ?? defaults?.finish ?? null,
    condition: supplied.condition?.trim() || defaultLotCondition,
    language: supplied.language?.trim() || defaults?.language || null,
  };
}

/**
 * The catalog facts a lot inherits when the source leaves them out: the
 * printing's language and its supported default finish (Normal, then Foil,
 * then Etched), like the Cards tab. D113 records this defaulting.
 */
export function printingLotDefaults(connection: DatabaseConnection, printingId: string): PrintingLotDefaults {
  let language: string | null = null;
  for (const table of catalogLookupTables(connection, "printings")) {
    const row = lotDefaultsStatement(
      connection,
      `language:${table}`,
      `SELECT language FROM ${table} WHERE printing_id = ?`,
    ).get(printingId) as { language: string } | undefined;
    if (row) {
      language = row.language;
      break;
    }
  }
  let finish: Finish | null = null;
  for (const table of catalogLookupTables(connection, "printing_finishes")) {
    finish =
      (
        lotDefaultsStatement(
          connection,
          `finish:${table}`,
          `
        SELECT finish FROM ${table}
        WHERE printing_id = ? AND finish IN ('nonfoil', 'foil', 'etched')
        ORDER BY CASE finish WHEN 'nonfoil' THEN 0 WHEN 'foil' THEN 1 ELSE 2 END
        LIMIT 1
      `,
        ).get(printingId) as { finish: Finish } | undefined
      )?.finish ?? null;
    if (finish) break;
  }
  return { finish, language };
}
