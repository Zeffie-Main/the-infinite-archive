import type Database from "better-sqlite3";

// Historical proxy status falls back to the lot's import row.
// Product decision D102 (user): imported holdings are assumed NOT
// to be proxies; only an explicit Proxy value of true marks a proxy, and marking
// one is the user's conscious choice at upload or edit time. A value that is
// present but unreadable (corrupt JSON, a word other than true/false) stays
// explicitly unknown and can never satisfy a proxy-disallowed match.
export type LotProxyStatus = { state: "known"; value: boolean } | { state: "unknown"; reason: "not-in-source" };

const unknownProxy: LotProxyStatus = { state: "unknown", reason: "not-in-source" };
const assumedNotProxy: LotProxyStatus = { state: "known", value: false };

export const addMergedProxyStateSql = "ALTER TABLE inventory_lots ADD COLUMN merged_proxy_state TEXT";
export const addInventoryLotFlagsSql = `ALTER TABLE inventory_lots ADD COLUMN signed INTEGER;
ALTER TABLE inventory_lots ADD COLUMN altered INTEGER;
ALTER TABLE inventory_lots ADD COLUMN misprint INTEGER;`;

export function hasMergedProxyState(db: Database.Database): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('inventory_lots') WHERE name = 'merged_proxy_state'").get(),
  );
}

/** Older split stores predate the editable Signed/Altered/Misprint lot columns. */
export function hasInventoryLotFlags(db: Database.Database): boolean {
  return (
    db
      .prepare(
        "SELECT count(*) FROM pragma_table_info('inventory_lots') WHERE name IN ('signed', 'altered', 'misprint')",
      )
      .pluck()
      .get() === 3
  );
}

function assertLotAlias(lotAlias: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(lotAlias)) throw new Error("Invalid inventory lot alias");
}

export function lotMergedProxyStateSql(lotAlias: string, db: Database.Database): string {
  assertLotAlias(lotAlias);
  return hasMergedProxyState(db) ? `${lotAlias}.merged_proxy_state` : "NULL";
}

/**
 * SQL for a lot's stored source-row JSON. `lotAlias` is the alias (or table name)
 * of an `inventory_lots` row in the surrounding query; the subquery is correlated
 * to it and yields NULL for a lot that has no import row (manual lots).
 */
export function lotSourceRowJsonSql(lotAlias: string): string {
  assertLotAlias(lotAlias);
  return `(SELECT src.raw_values_json FROM import_rows src WHERE src.batch_id = ${lotAlias}.import_batch_id AND src.row_ordinal = ${lotAlias}.import_row_ordinal)`;
}

export const inventoryLotMarks = ["signed", "altered", "misprint"] as const;
/** 1 = yes, 0 = no, null = unknown. */
export type InventoryLotMarks = Record<(typeof inventoryLotMarks)[number], number | null>;

/**
 * Select list `signed, altered, misprint` for a lot. A mark stored on the lot wins. An upgraded
 * store adds those columns empty, so a lot without one reads true/false from its import row.
 * Anything else stays NULL (unknown), never "no".
 */
export function lotMarksSql(lotAlias: string, db: Database.Database): string {
  const source = lotSourceRowJsonSql(lotAlias);
  const stored = hasInventoryLotFlags(db);
  return inventoryLotMarks
    .map((mark) => {
      const imported = `(SELECT CASE WHEN json_valid(raw) THEN CASE lower(trim(json_extract(raw, '$.${mark}'), char(9, 10, 13, 32)))
        WHEN 'true' THEN 1 WHEN 'false' THEN 0 END END FROM (SELECT ${source} AS raw))`;
      return `${stored ? `COALESCE(${lotAlias}.${mark}, ${imported})` : imported} AS ${mark}`;
    })
    .join(", ");
}

/**
 * The normalized fact wins when present, including explicitly unknown or malformed values.
 * Missing key, null, blank, or no import row at all -> assumed not a proxy (known false).
 * "true" / "false" (any case) -> as written. Anything else that is present -> unknown.
 */
export function lotProxyStatus(rawValuesJson: string | null | undefined, mergedProxyState?: unknown): LotProxyStatus {
  if (mergedProxyState === "true") return { state: "known", value: true };
  if (mergedProxyState === "false") return assumedNotProxy;
  if (mergedProxyState !== null && mergedProxyState !== undefined) return unknownProxy;

  // A lot with no import row (for example a manual holding) has no proxy mark: assumed not a proxy.
  if (rawValuesJson === null || rawValuesJson === undefined) return assumedNotProxy;
  if (typeof rawValuesJson !== "string") return unknownProxy;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValuesJson);
  } catch {
    return unknownProxy;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return unknownProxy;
  const value = (parsed as Record<string, unknown>).proxy;
  if (value === undefined || value === null) return assumedNotProxy;
  if (typeof value !== "string") return unknownProxy;
  const normalized = value.trim().toLocaleLowerCase("en-US");
  if (normalized === "" || normalized === "false") return assumedNotProxy;
  if (normalized === "true") return { state: "known", value: true };
  return unknownProxy;
}
