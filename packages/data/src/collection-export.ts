import type { Finish } from "@mtg-tool/shared";
import { normalizeCondition, parseGenericCollectionCsv } from "./collection-csv.js";
import { CSV_TEXT_ENCODING, csvField, encodeCsvText } from "./csv-text.js";
import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import { type InventoryLotMarks, lotMarksSql, lotMergedProxyStateSql, lotProxyStatus } from "./lot-proxy-status.js";
import {
  manaboxCollectionCsvModernHeaders,
  manaboxCollectionCsvRequirements,
  parseManaBoxCollectionCsv,
} from "./manabox-csv.js";
import { isRetiredPrimary } from "./retired-primary.js";

export interface CollectionCsvExport {
  format: "generic-collection-csv" | "manabox-collection-csv";
  adapterVersion: "generic-v1" | "manabox-export-v1" | "manabox-export-v2";
  sourceNamespace: string;
  snapshotId: string | null;
  rows: number;
  quantity: number;
  content: string;
}

export interface CollectionTextExport {
  format: "collection-text";
  adapterVersion: "collection-text-v1";
  sourceNamespace: string;
  snapshotId: string | null;
  rows: number;
  quantity: number;
  content: string;
}

interface ExportRow extends InventoryLotMarks {
  snapshot_id: string;
  quantity: number;
  card_name: string | null;
  printing_id: string | null;
  set_code: string | null;
  set_name: string | null;
  collector_number: string | null;
  rarity: string | null;
  finish: Finish | null;
  condition: string;
  language: string | null;
  purchase_price_amount: string | null;
  purchase_price_currency: string | null;
  acquired_at: string | null;
  raw_values_json: string | null;
  merged_proxy_state: unknown;
}

// D111: one neutral collection CSV for every binder export. Headers use the
// spellings other collection tools recognise; the ManaBox-only ID is omitted.
const neutralHeaders = [
  "Name",
  "Set code",
  "Set name",
  "Collector number",
  "Foil",
  "Rarity",
  "Quantity",
  "Scryfall ID",
  "Purchase price",
  "Condition",
  "Language",
  "Purchase price currency",
  "Added",
  "text_encoding",
] as const;
const neutralMarkHeaders = ["Misprint", "Altered", "Signed"] as const;
export const neutralHeadersWithOptional = [...neutralHeaders, ...neutralMarkHeaders, "Proxy"] as const;

/** Blank is unknown, so an unmarked lot never comes back as "no". */
function neutralMarkValues(row: ExportRow): string[] {
  return [row.misprint, row.altered, row.signed].map((mark) => (mark === null ? "" : String(mark === 1)));
}

function neutralProxyValue(rawValuesJson: string | null, mergedProxyState?: unknown): string {
  const proxy = lotProxyStatus(rawValuesJson, mergedProxyState);
  return proxy.state === "known" ? String(proxy.value) : "unknown";
}

export function exportCurrentCollectionCsv(
  connection: DatabaseConnection,
  sourceNamespace: string,
  options: { format?: CollectionCsvExport["format"]; allColumns?: boolean } = {},
): CollectionCsvExport {
  const mergedProxySql =
    options.format === "manabox-collection-csv" ? "NULL" : lotMergedProxyStateSql("lot", connection.sqlite);
  const rows = connection.sqlite
    .prepare(`
    SELECT
      head.active_snapshot_id AS snapshot_id,
      lot.quantity,
      COALESCE(printing.name, oracle.name) AS card_name,
      lot.printing_id,
      printing.set_code,
      printing.set_name,
      printing.collector_number,
      printing.rarity,
      lot.finish,
      lot.condition,
      lot.language,
      lot.purchase_price_amount,
      lot.purchase_price_currency,
      lot.acquired_at,
      imported.raw_values_json,
      ${mergedProxySql} AS merged_proxy_state,
      ${lotMarksSql("lot", connection.sqlite)}
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    LEFT JOIN printings printing ON printing.printing_id = lot.printing_id
    LEFT JOIN oracle_cards oracle ON oracle.oracle_id = ${lotCardSql("lot", connection.sqlite)}
    LEFT JOIN import_rows imported ON imported.batch_id = lot.import_batch_id
      AND imported.row_ordinal = lot.import_row_ordinal
    WHERE head.source_namespace = ?
    ORDER BY
      CASE WHEN lot.import_row_ordinal IS NULL THEN 1 ELSE 0 END,
      lot.import_row_ordinal,
      lot.created_at,
      lot.id
  `)
    .all(sourceNamespace) as ExportRow[];
  if (isRetiredPrimary(connection, sourceNamespace)) rows.length = 0;

  if (options.format === "manabox-collection-csv") return exportManaBoxRows(rows, sourceNamespace);

  const neutralRows = rows.map((row) => ({
    row,
    proxy: neutralProxyValue(row.raw_values_json, row.merged_proxy_state),
  }));
  const includeProxy = options.allColumns || neutralRows.some((row) => row.proxy !== "false");
  const includeMarks = options.allColumns || rows.some((row) => neutralMarkValues(row).some(Boolean));
  const lines = [
    [...neutralHeaders, ...(includeMarks ? neutralMarkHeaders : []), ...(includeProxy ? ["Proxy"] : [])].join(","),
  ];
  for (const { row, proxy } of neutralRows) {
    if (!row.card_name) {
      throw new Error("Collection export found a lot without a resolvable card name.");
    }
    lines.push(
      [
        encodeCsvText(row.card_name),
        encodeCsvText(row.set_code?.toLocaleUpperCase("en-US") ?? ""),
        encodeCsvText(row.set_name ?? ""),
        encodeCsvText(row.collector_number ?? ""),
        row.finish === "nonfoil" ? "normal" : (row.finish ?? ""),
        row.rarity ?? "",
        String(row.quantity),
        row.printing_id ?? "",
        row.purchase_price_amount ?? "",
        row.condition === "unknown" ? "" : encodeCsvText(row.condition),
        row.language ?? "",
        row.purchase_price_currency ?? "",
        row.acquired_at ?? "",
        CSV_TEXT_ENCODING,
        ...(includeMarks ? neutralMarkValues(row) : []),
        ...(includeProxy ? [proxy] : []),
      ]
        .map(csvField)
        .join(","),
    );
  }
  const quantity = rows.reduce((total, row) => total + row.quantity, 0);
  const content = `${lines.join("\r\n")}\r\n`;
  assertNeutralCsvRoundTrips(content, neutralRows, quantity);

  return {
    format: "generic-collection-csv",
    adapterVersion: "generic-v1",
    sourceNamespace,
    snapshotId: rows[0]?.snapshot_id ?? null,
    rows: rows.length,
    quantity,
    content,
  };
}

/**
 * D111 export self-check: our own importer must recover every stored lot fact.
 * Set name and rarity are catalog display facts, not stored lot facts, so they
 * are not compared. An empty binder has only the header and nothing to lose.
 */
function assertNeutralCsvRoundTrips(
  content: string,
  rows: { row: ExportRow; proxy: string }[],
  quantity: number,
): void {
  if (rows.length === 0) return;
  const parsed = parseGenericCollectionCsv(content, {
    headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
    acceptedMetadataColumns: ["set_name", "rarity"],
  });
  const roundTrips =
    parsed.state === "ready" &&
    parsed.rows.length === rows.length &&
    parsed.totalQuantity === quantity &&
    parsed.rows.every((row, index) => {
      const { row: expected, proxy } = rows[index]!;
      const value = row.value;
      return (
        value !== undefined &&
        value.name === expected.card_name &&
        value.scryfallId === (expected.printing_id ?? undefined) &&
        value.setCode === (expected.set_code?.toLocaleLowerCase("en-US") ?? undefined) &&
        value.collectorNumber === (expected.collector_number ?? undefined) &&
        (value.finish ?? null) === (expected.finish ?? null) &&
        (value.condition ?? null) ===
          (expected.condition === "unknown" ? null : normalizeCondition(expected.condition)) &&
        (value.language ?? null) === (expected.language?.toLocaleLowerCase("en-US") ?? null) &&
        (value.purchasePrice ?? null) === (expected.purchase_price_amount ?? null) &&
        (value.purchaseCurrency ?? null) === (expected.purchase_price_currency?.toUpperCase() ?? null) &&
        (value.addedAt ?? null) === (expected.acquired_at ?? null) &&
        [row.raw.misprint, row.raw.altered, row.raw.signed].every(
          (mark, position) => (mark ?? "") === neutralMarkValues(expected)[position],
        ) &&
        neutralProxyValue(JSON.stringify(row.raw)) === proxy
      );
    });
  if (!roundTrips) {
    throw new Error("Collection export self-check failed: the neutral CSV would not round-trip the stored lots.");
  }
}

interface TextExportRow {
  snapshot_id: string;
  quantity: number;
  card_name: string | null;
}

const TEXT_UNAVAILABLE = "Collection text export found a lot that cannot be written as one quantity and name line.";

/**
 * Narrow, read-only text export: exactly one line per physical lot, in the same
 * deterministic order as the collection reader. It never merges lots, guesses a
 * printing, or publishes set/printing/purchase metadata. Missing names and
 * invalid quantities fail closed instead of producing a partial file.
 */
export function exportCurrentCollectionText(
  connection: DatabaseConnection,
  sourceNamespace: string,
): CollectionTextExport {
  const rows = connection.sqlite
    .prepare(`
    SELECT
      head.active_snapshot_id AS snapshot_id,
      lot.quantity,
      COALESCE(printing.name, oracle.name) AS card_name
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    LEFT JOIN printings printing ON printing.printing_id = lot.printing_id
    LEFT JOIN oracle_cards oracle ON oracle.oracle_id = ${lotCardSql("lot", connection.sqlite)}
    WHERE head.source_namespace = ?
    ORDER BY
      CASE WHEN lot.import_row_ordinal IS NULL THEN 1 ELSE 0 END,
      lot.import_row_ordinal,
      lot.created_at,
      lot.id
  `)
    .all(sourceNamespace) as TextExportRow[];
  if (isRetiredPrimary(connection, sourceNamespace)) rows.length = 0;

  const lines: string[] = [];
  let quantity = 0;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0) throw new Error(TEXT_UNAVAILABLE);
    if (typeof row.card_name !== "string" || !row.card_name.trim() || /[\r\n\u0000]/u.test(row.card_name))
      throw new Error(TEXT_UNAVAILABLE);
    quantity += row.quantity;
    if (!Number.isSafeInteger(quantity)) throw new Error(TEXT_UNAVAILABLE);
    lines.push(`${row.quantity} ${row.card_name}`);
  }

  return {
    format: "collection-text",
    adapterVersion: "collection-text-v1",
    sourceNamespace,
    snapshotId: rows[0]?.snapshot_id ?? null,
    rows: rows.length,
    quantity,
    content: lines.length ? `${lines.join("\r\n")}\r\n` : "",
  };
}

interface PreparedManaBoxExportRow {
  row: ExportRow;
  setName: string;
  rarity: string;
  manaBoxId: string;
  misprint: string;
  altered: string;
  signed?: boolean;
  proxy?: boolean;
  purchaseCurrency: string;
}

function exportManaBoxRows(rows: ExportRow[], sourceNamespace: string): CollectionCsvExport {
  const unavailable = () =>
    new Error(
      "Some lots lack the fields this CSV format requires or need protected text encoding, so this collection cannot be exported as CSV.",
    );
  const flagsUnavailable = () =>
    new Error(
      "CSV cannot preserve these incomplete or invalid Signed/Proxy values. Text exports names and quantities only.",
    );
  const prepared: PreparedManaBoxExportRow[] = rows.map((row) => {
    let metadata: unknown;
    try {
      metadata = JSON.parse(row.raw_values_json ?? "null");
    } catch {
      throw unavailable();
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw unavailable();
    const raw = metadata as Record<string, unknown>;
    const sourceText = (key: string) => {
      const value = raw[key];
      if (typeof value !== "string" || !value.trim()) throw unavailable();
      return value;
    };
    const sourceBoolean = (key: string) => {
      const value = sourceText(key).trim().toLocaleLowerCase("en-US");
      if (value !== "true" && value !== "false") throw unavailable();
      return value;
    };
    const sourceOptionalBoolean = (key: "signed" | "proxy"): boolean | undefined => {
      const value = raw[key];
      if (value === undefined) return undefined;
      if (typeof value !== "string") throw flagsUnavailable();
      const normalized = value.trim().toLocaleLowerCase("en-US");
      if (!normalized) return undefined;
      if (normalized === "true") return true;
      if (normalized === "false") return false;
      throw flagsUnavailable();
    };
    const lotFlag = (value: number | null): boolean | undefined => (value === null ? undefined : value === 1);
    // An edited mark wins; a NULL column keeps the raw-row behaviour below,
    // including its refusal of unreadable values.
    const signed = lotFlag(row.signed) ?? sourceOptionalBoolean("signed");
    const proxy = sourceOptionalBoolean("proxy");
    return {
      row,
      setName: sourceText("set_name"),
      rarity: sourceText("rarity"),
      manaBoxId: sourceText("manabox_id"),
      misprint: String(lotFlag(row.misprint) ?? sourceBoolean("misprint")),
      altered: String(lotFlag(row.altered) ?? sourceBoolean("altered")),
      ...(signed === undefined ? {} : { signed }),
      ...(proxy === undefined ? {} : { proxy }),
      purchaseCurrency: row.purchase_price_currency ?? sourceText("purchase_currency"),
    };
  });

  const allFlagsKnown =
    prepared.length > 0 && prepared.every((row) => row.signed !== undefined && row.proxy !== undefined);
  const allFlagsUnknown =
    prepared.length === 0 || prepared.every((row) => row.signed === undefined && row.proxy === undefined);
  if (!allFlagsKnown && !allFlagsUnknown) throw flagsUnavailable();
  const modern = allFlagsKnown;
  const lines = [(modern ? manaboxCollectionCsvModernHeaders : manaboxCollectionCsvRequirements.headers).join(",")];
  for (const entry of prepared) {
    const common = [
      entry.row.card_name ?? "",
      entry.row.set_code?.toLocaleUpperCase("en-US") ?? "",
      entry.setName,
      entry.row.collector_number ?? "",
      entry.row.finish === "nonfoil" ? "normal" : (entry.row.finish ?? ""),
      entry.rarity,
      String(entry.row.quantity),
      entry.manaBoxId,
      entry.row.printing_id ?? "",
      entry.row.purchase_price_amount ?? "",
      entry.misprint,
      entry.altered,
    ];
    const fields = modern
      ? [
          ...common,
          String(entry.signed),
          entry.row.condition,
          entry.row.language ?? "",
          String(entry.proxy),
          entry.purchaseCurrency,
          entry.row.acquired_at ?? "",
        ]
      : [...common, entry.row.condition, entry.row.language ?? "", entry.purchaseCurrency, entry.row.acquired_at ?? ""];
    // Catalog name, set code and collector number are written raw, as ManaBox does:
    // real names such as "+2 Mace" start with a formula character.
    if (fields.some((value, index) => index !== 0 && index !== 1 && index !== 3 && encodeCsvText(value) !== value))
      throw unavailable();
    lines.push(fields.map(csvField).join(","));
  }
  const content = `${lines.join("\r\n")}\r\n`;
  const quantity = rows.reduce((total, row) => total + row.quantity, 0);
  const parsed = parseManaBoxCollectionCsv(content);
  if (
    rows.length &&
    (parsed.state !== "ready" || parsed.rows.length !== rows.length || parsed.totalQuantity !== quantity)
  )
    throw unavailable();
  return {
    format: "manabox-collection-csv",
    adapterVersion: "manabox-export-v2",
    sourceNamespace,
    snapshotId: rows[0]?.snapshot_id ?? null,
    rows: rows.length,
    quantity,
    content,
  };
}
