import type { Finish } from "@mtg-tool/shared";
import {
  normalizeCollectionCsvHeader,
  parseGenericCollectionCsv,
  type CollectionCsvIssue,
  type GenericCollectionCsvValue,
} from "./collection-csv.js";

/** Legacy 16-column header profile. Signed/Proxy are optional metadata here. */
export const manaboxCollectionCsvRequirements = {
  format: "manabox-collection-csv",
  version: 1,
  headers: [
    "Name",
    "Set code",
    "Set name",
    "Collector number",
    "Foil",
    "Rarity",
    "Quantity",
    "ManaBox ID",
    "Scryfall ID",
    "Purchase price",
    "Misprint",
    "Altered",
    "Condition",
    "Language",
    "Purchase price currency",
    "Added",
  ],
} as const;

/** Exact observed ManaBox 4.2.1 individual export header order. */
export const manaboxCollectionCsvModernHeaders = [
  "Name",
  "Set code",
  "Set name",
  "Collector number",
  "Foil",
  "Rarity",
  "Quantity",
  "ManaBox ID",
  "Scryfall ID",
  "Purchase price",
  "Misprint",
  "Altered",
  "Signed",
  "Condition",
  "Language",
  "Proxy",
  "Purchase price currency",
  "Added",
] as const;

const headerAliases = {
  foil: "finish",
  added: "added_at",
  purchase_price_currency: "purchase_currency",
} as const;

const metadataColumns = ["set_name", "rarity", "manabox_id", "misprint", "altered", "signed", "proxy"];
const expectedNormalizedHeaders = manaboxCollectionCsvRequirements.headers.map(
  (header) =>
    headerAliases[normalizeCollectionCsvHeader(header) as keyof typeof headerAliases] ??
    normalizeCollectionCsvHeader(header),
);

export interface ManaBoxCollectionCsvValue extends GenericCollectionCsvValue {
  name: string;
  scryfallId: string;
  setCode: string;
  setName: string;
  collectorNumber: string;
  finish: Finish;
  condition: string;
  language: string;
  manaBoxId: string;
  rarity: string;
  misprint: boolean;
  altered: boolean;
  /** Absent when the optional source value is absent, blank, or whitespace. */
  signed?: boolean;
  /** Absent when the optional source value is absent, blank, or whitespace. */
  proxy?: boolean;
  purchaseCurrency: string;
  addedAt: string;
}

export interface ManaBoxCollectionCsvRowPreview {
  rowNumber: number;
  state: "ready" | "invalid";
  raw: Record<string, string>;
  value?: ManaBoxCollectionCsvValue;
  issues: CollectionCsvIssue[];
}

export interface ManaBoxCollectionCsvPreview {
  format: "manabox-collection-csv";
  version: 1;
  state: "ready" | "needs-review" | "invalid";
  headers: string[];
  normalizedHeaders: string[];
  rows: ManaBoxCollectionCsvRowPreview[];
  totalQuantity: number;
  issues: CollectionCsvIssue[];
}

export function isManaBoxCollectionCsv(headers: readonly string[]): boolean {
  const normalized = new Set(headers.map(normalizeCollectionCsvHeader));
  return (
    normalized.has("manabox_id") &&
    normalized.has("scryfall_id") &&
    normalized.has("foil") &&
    normalized.has("quantity")
  );
}

export function parseManaBoxCollectionCsv(input: string): ManaBoxCollectionCsvPreview {
  const base = parseGenericCollectionCsv(input, {
    headerAliases,
    acceptedMetadataColumns: metadataColumns,
  });
  const issues: CollectionCsvIssue[] = [...base.issues];
  for (const expectedHeader of expectedNormalizedHeaders) {
    if (!base.normalizedHeaders.includes(expectedHeader)) {
      issues.push({
        severity: "error",
        code: "missing-manabox-column",
        message: `Collection CSV requires the ${JSON.stringify(expectedHeader)} column.`,
        column: expectedHeader,
      });
    }
  }

  const rows = base.rows.map((row) => {
    const rowIssues = [...row.issues];
    const requiredValues = [
      "name",
      "scryfall_id",
      "set_code",
      "set_name",
      "collector_number",
      "finish",
      "rarity",
      "manabox_id",
      "condition",
      "language",
      "purchase_currency",
      "added_at",
    ] as const;
    for (const column of requiredValues) {
      if (!row.raw[column]?.trim()) {
        rowIssues.push({
          severity: "error",
          code: "missing-manabox-value",
          message: `Collection CSV row requires a value for ${JSON.stringify(column)}.`,
          rowNumber: row.rowNumber,
          column,
        });
      }
    }
    const misprint = parseBoolean(row.raw.misprint, "misprint", row.rowNumber, rowIssues);
    const altered = parseBoolean(row.raw.altered, "altered", row.rowNumber, rowIssues);
    const signed = parseOptionalBoolean(row.raw.signed, "signed", row.rowNumber, rowIssues);
    const proxy = parseOptionalBoolean(row.raw.proxy, "proxy", row.rowNumber, rowIssues);
    const state =
      rowIssues.some((issue) => issue.severity === "error") || !row.value ? ("invalid" as const) : ("ready" as const);
    return {
      rowNumber: row.rowNumber,
      state,
      raw: row.raw,
      ...(state === "ready"
        ? {
            value: {
              ...row.value!,
              name: row.value!.name!,
              scryfallId: row.value!.scryfallId!,
              setCode: row.value!.setCode!,
              setName: row.raw.set_name!.trim(),
              collectorNumber: row.value!.collectorNumber!,
              finish: row.value!.finish!,
              condition: row.value!.condition!,
              language: row.value!.language!,
              manaBoxId: row.raw.manabox_id!.trim(),
              rarity: row.raw.rarity!.trim(),
              misprint: misprint!,
              altered: altered!,
              ...(signed === undefined ? {} : { signed }),
              ...(proxy === undefined ? {} : { proxy }),
              purchaseCurrency: row.value!.purchaseCurrency!,
              addedAt: row.value!.addedAt!,
            },
          }
        : {}),
      issues: rowIssues,
    };
  });
  const allIssues = [
    ...issues.filter((issue) => issue.rowNumber === undefined || issue.rowNumber === 1),
    ...rows.flatMap((row) => row.issues),
  ];
  return {
    format: "manabox-collection-csv",
    version: 1,
    state: allIssues.some((issue) => issue.severity === "error")
      ? "invalid"
      : allIssues.length > 0
        ? "needs-review"
        : "ready",
    headers: base.headers,
    normalizedHeaders: base.normalizedHeaders,
    rows,
    totalQuantity: rows.reduce((total, row) => total + (row.state === "ready" ? row.value!.quantity : 0), 0),
    issues: allIssues,
  };
}

function parseBoolean(
  input: string | undefined,
  column: "misprint" | "altered",
  rowNumber: number,
  issues: CollectionCsvIssue[],
): boolean | undefined {
  const normalized = input?.trim().toLocaleLowerCase("en-US");
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  issues.push({
    severity: "error",
    code: "invalid-manabox-boolean",
    message: `${column} must be true or false.`,
    rowNumber,
    column,
  });
  return undefined;
}

function parseOptionalBoolean(
  input: string | undefined,
  column: "signed" | "proxy",
  rowNumber: number,
  issues: CollectionCsvIssue[],
): boolean | undefined {
  if (input === undefined || !input.trim()) return undefined;
  const normalized = input.trim().toLocaleLowerCase("en-US");
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  issues.push({
    severity: "error",
    code: "invalid-manabox-boolean",
    message: `${column} must be true or false.`,
    rowNumber,
    column,
  });
  return undefined;
}
