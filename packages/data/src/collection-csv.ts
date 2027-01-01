import { decimalStringSchema, type Finish, printingIdSchema, timestampSchema } from "@mtg-tool/shared";
import { CSV_TEXT_ENCODING, decodeCsvText } from "./csv-text.js";

export const genericCollectionCsvRequirements = {
  format: "generic-collection-csv",
  version: 1,
  maximumBytes: 25 * 1024 * 1024,
  maximumRows: 100_000,
  maximumQuantityPerRow: 1_000_000,
  requiredForEveryRow: ["quantity"],
  requiredIdentityAlternatives: [["name"], ["scryfall_id"]],
  optionalColumns: [
    "set_code",
    "collector_number",
    "finish",
    "condition",
    "language",
    "purchase_price",
    "purchase_currency",
    "added_at",
    "location",
    "text_encoding",
    "misprint",
    "altered",
    "signed",
    "proxy",
  ],
} as const;

export type GenericCollectionCsvColumn =
  | "quantity"
  | "name"
  | "scryfall_id"
  | (typeof genericCollectionCsvRequirements.optionalColumns)[number];

export type CollectionCsvIssueCode =
  | "empty-file"
  | "file-too-large"
  | "malformed-csv"
  | "empty-header"
  | "duplicate-header"
  | "missing-quantity-header"
  | "missing-identity-header"
  | "unknown-column"
  | "no-data-rows"
  | "too-many-rows"
  | "column-count-mismatch"
  | "invalid-quantity"
  | "missing-identity"
  | "invalid-scryfall-id"
  | "incomplete-printing-reference"
  | "invalid-finish"
  | "invalid-language"
  | "invalid-purchase-price"
  | "missing-purchase-currency"
  | "invalid-purchase-currency"
  | "invalid-added-at"
  | "unrecognized-proxy-value"
  | "unrecognized-mark-value"
  | "missing-manabox-column"
  | "missing-manabox-value"
  | "invalid-manabox-boolean"
  | "catalog-conflict"
  | "printing-detail-conflict"
  | "explicit-printing-correction"
  | "invalid-text-encoding";

export interface CollectionCsvIssue {
  severity: "error" | "warning";
  code: CollectionCsvIssueCode;
  message: string;
  rowNumber?: number;
  column?: string;
}

export interface GenericCollectionCsvValue {
  quantity: number;
  name?: string;
  scryfallId?: string;
  setCode?: string;
  collectorNumber?: string;
  finish?: Finish;
  condition?: string;
  language?: string;
  purchasePrice?: string;
  purchaseCurrency?: string;
  addedAt?: string;
  location?: string;
}

export interface GenericCollectionCsvRowPreview {
  rowNumber: number;
  state: "ready" | "invalid";
  raw: Record<string, string>;
  value?: GenericCollectionCsvValue;
  issues: CollectionCsvIssue[];
}

export interface GenericCollectionCsvPreview {
  format: "generic-collection-csv";
  version: 1;
  state: "ready" | "needs-review" | "invalid";
  headers: string[];
  normalizedHeaders: string[];
  rows: GenericCollectionCsvRowPreview[];
  totalQuantity: number;
  issues: CollectionCsvIssue[];
}

export interface CsvRecord {
  rowNumber: number;
  fields: string[];
}

export interface GenericCollectionCsvParseOptions {
  headerAliases?: Readonly<Record<string, string>>;
  acceptedMetadataColumns?: readonly string[];
}

const knownColumns = new Set<string>([
  ...genericCollectionCsvRequirements.requiredForEveryRow,
  ...genericCollectionCsvRequirements.requiredIdentityAlternatives.flat(),
  ...genericCollectionCsvRequirements.optionalColumns,
]);

export function parseGenericCollectionCsv(
  input: string,
  options: GenericCollectionCsvParseOptions = {},
): GenericCollectionCsvPreview {
  const issues: CollectionCsvIssue[] = [];
  if (Buffer.byteLength(input, "utf8") > genericCollectionCsvRequirements.maximumBytes) {
    return emptyPreview({
      severity: "error",
      code: "file-too-large",
      message: "CSV exceeds the 25 MiB import limit.",
    });
  }

  let records: CsvRecord[];
  try {
    records = parseCsvRecords(input.replace(/^\uFEFF/, ""));
  } catch (error) {
    return emptyPreview({
      severity: "error",
      code: "malformed-csv",
      message: error instanceof Error ? error.message : "CSV syntax is invalid.",
    });
  }
  const nonblankRecords = records.filter((record) => record.fields.some((field) => field.trim()));
  const headerRecord = nonblankRecords[0];
  if (!headerRecord) {
    return emptyPreview({
      severity: "error",
      code: "empty-file",
      message: "CSV must contain a header row.",
    });
  }

  const headers = headerRecord.fields;
  const acceptedColumns = new Set([...knownColumns, ...(options.acceptedMetadataColumns ?? [])]);
  const normalizedHeaders = headers.map((header) => {
    const normalized = normalizeCollectionCsvHeader(header);
    return options.headerAliases?.[normalized] ?? normalized;
  });
  normalizedHeaders.forEach((header, index) => {
    if (!header) {
      issues.push({
        severity: "error",
        code: "empty-header",
        message: "Column headers cannot be empty.",
        rowNumber: headerRecord.rowNumber,
        column: headers[index],
      });
    } else if (normalizedHeaders.indexOf(header) !== index) {
      issues.push({
        severity: "error",
        code: "duplicate-header",
        message: `Column ${JSON.stringify(header)} appears more than once.`,
        rowNumber: headerRecord.rowNumber,
        column: header,
      });
    } else if (!acceptedColumns.has(header)) {
      issues.push({
        severity: "warning",
        code: "unknown-column",
        message: `Unknown column ${JSON.stringify(headers[index])} will be preserved as source metadata.`,
        rowNumber: headerRecord.rowNumber,
        column: header,
      });
    }
  });
  if (!normalizedHeaders.includes("quantity")) {
    issues.push({
      severity: "error",
      code: "missing-quantity-header",
      message: "CSV requires a quantity column.",
    });
  }
  if (!normalizedHeaders.includes("name") && !normalizedHeaders.includes("scryfall_id")) {
    issues.push({
      severity: "error",
      code: "missing-identity-header",
      message: "CSV requires either a name column or a scryfall_id column.",
    });
  }

  const dataRecords = nonblankRecords.slice(1);
  if (dataRecords.length === 0) {
    issues.push({
      severity: "error",
      code: "no-data-rows",
      message: "CSV contains no collection rows.",
    });
  }
  if (dataRecords.length > genericCollectionCsvRequirements.maximumRows) {
    issues.push({
      severity: "error",
      code: "too-many-rows",
      message: "CSV exceeds the 100,000-row import limit.",
    });
  }

  // The strict ManaBox adapter declares its flags as metadata and validates them itself.
  const reviewFlags = !options.acceptedMetadataColumns?.includes("proxy");
  const rows = dataRecords
    .slice(0, genericCollectionCsvRequirements.maximumRows)
    .map((record) => parseRow(record, headers, normalizedHeaders, reviewFlags));
  const allIssues = [...issues, ...rows.flatMap((row) => row.issues)];
  return {
    format: "generic-collection-csv",
    version: 1,
    state: allIssues.some((issue) => issue.severity === "error")
      ? "invalid"
      : allIssues.length > 0
        ? "needs-review"
        : "ready",
    headers,
    normalizedHeaders,
    rows,
    totalQuantity: rows.reduce((total, row) => total + (row.state === "ready" ? row.value!.quantity : 0), 0),
    issues: allIssues,
  };
}

function parseRow(
  record: CsvRecord,
  headers: string[],
  normalizedHeaders: string[],
  reviewFlags: boolean,
): GenericCollectionCsvRowPreview {
  const issues: CollectionCsvIssue[] = [];
  const raw: Record<string, string> = {};
  if (record.fields.length !== headers.length) {
    issues.push({
      severity: "error",
      code: "column-count-mismatch",
      message: `Row has ${record.fields.length} fields; expected ${headers.length}.`,
      rowNumber: record.rowNumber,
    });
  }
  normalizedHeaders.forEach((header, index) => {
    if (header) raw[header] = record.fields[index] ?? "";
  });
  const sourceRaw = { ...raw };
  if (raw.text_encoding === CSV_TEXT_ENCODING) {
    for (const column of ["name", "set_code", "set_name", "collector_number", "condition", "location"]) {
      if (raw[column] !== undefined) raw[column] = decodeCsvText(raw[column]);
    }
  } else if (raw.text_encoding?.trim()) {
    issues.push({
      severity: "error",
      code: "invalid-text-encoding",
      message: "Unknown CSV text encoding.",
      rowNumber: record.rowNumber,
    });
  }

  const quantityText = raw.quantity?.trim() ?? "";
  const quantity = Number(quantityText);
  if (
    !/^\d+$/.test(quantityText) ||
    !Number.isSafeInteger(quantity) ||
    quantity < 1 ||
    quantity > genericCollectionCsvRequirements.maximumQuantityPerRow
  ) {
    issues.push({
      severity: "error",
      code: "invalid-quantity",
      message: "Quantity must be a whole number from 1 through 1,000,000.",
      rowNumber: record.rowNumber,
      column: "quantity",
    });
  }

  const name = optionalTrimmed(raw.name);
  const scryfallId = optionalTrimmed(raw.scryfall_id);
  if (!name && !scryfallId) {
    issues.push({
      severity: "error",
      code: "missing-identity",
      message: "Row requires a card name or Scryfall printing ID.",
      rowNumber: record.rowNumber,
    });
  }
  if (scryfallId && !printingIdSchema.safeParse(scryfallId).success) {
    issues.push({
      severity: "error",
      code: "invalid-scryfall-id",
      message: "Scryfall ID must be a UUID.",
      rowNumber: record.rowNumber,
      column: "scryfall_id",
    });
  }

  const setCode = optionalTrimmed(raw.set_code)?.toLocaleLowerCase("en-US");
  const collectorNumber = optionalTrimmed(raw.collector_number);
  if (Boolean(setCode) !== Boolean(collectorNumber)) {
    issues.push({
      severity: "warning",
      code: "incomplete-printing-reference",
      message: "Set code and collector number should be supplied together.",
      rowNumber: record.rowNumber,
    });
  }

  const finish = normalizeFinish(raw.finish, record.rowNumber, issues);
  const language = optionalTrimmed(raw.language)?.toLocaleLowerCase("en-US");
  if (language && !/^[a-z]{2,3}$/.test(language)) {
    issues.push({
      severity: "error",
      code: "invalid-language",
      message: "Language must be a two- or three-letter code.",
      rowNumber: record.rowNumber,
      column: "language",
    });
  }

  const purchasePrice = optionalTrimmed(raw.purchase_price);
  const purchaseCurrency = optionalTrimmed(raw.purchase_currency)?.toUpperCase();
  if (purchasePrice && !decimalStringSchema.safeParse(purchasePrice).success) {
    issues.push({
      severity: "error",
      code: "invalid-purchase-price",
      message: "Purchase price must be a nonnegative decimal amount.",
      rowNumber: record.rowNumber,
      column: "purchase_price",
    });
  }
  if (purchasePrice && !purchaseCurrency) {
    issues.push({
      severity: "error",
      code: "missing-purchase-currency",
      message: "Purchase currency is required when purchase price is supplied.",
      rowNumber: record.rowNumber,
      column: "purchase_currency",
    });
  }
  if (purchaseCurrency && !/^[A-Z]{3}$/.test(purchaseCurrency)) {
    issues.push({
      severity: "error",
      code: "invalid-purchase-currency",
      message: "Purchase currency must be a three-letter code such as USD.",
      rowNumber: record.rowNumber,
      column: "purchase_currency",
    });
  }

  const addedAt = optionalTrimmed(raw.added_at);
  if (addedAt && !timestampSchema.safeParse(addedAt).success) {
    issues.push({
      severity: "error",
      code: "invalid-added-at",
      message: "Added date must be an ISO 8601 timestamp with an offset.",
      rowNumber: record.rowNumber,
      column: "added_at",
    });
  }

  const proxy = optionalTrimmed(raw.proxy);
  if (reviewFlags && proxy && !/^(true|false|unknown)$/iu.test(proxy)) {
    issues.push({
      severity: "warning",
      code: "unrecognized-proxy-value",
      message: "Proxy should be true, false, or unknown. This value will be preserved and treated as unknown.",
      rowNumber: record.rowNumber,
      column: "proxy",
    });
  }
  // The stored source row carries these marks; `lotMarksSql` reads them from it.
  for (const column of ["misprint", "altered", "signed"]) {
    const mark = optionalTrimmed(raw[column]);
    if (reviewFlags && mark && !/^(true|false|unknown)$/iu.test(mark)) {
      issues.push({
        severity: "warning",
        code: "unrecognized-mark-value",
        message: `${column[0]!.toUpperCase()}${column.slice(1)} should be true, false, or unknown. This value will be preserved and treated as unknown.`,
        rowNumber: record.rowNumber,
        column,
      });
    }
  }

  const conditionText = optionalTrimmed(raw.condition);
  const condition = conditionText ? normalizeCondition(conditionText) : undefined;
  const state = issues.some((issue) => issue.severity === "error") ? "invalid" : "ready";
  return {
    rowNumber: record.rowNumber,
    state,
    raw: sourceRaw,
    ...(state === "ready"
      ? {
          value: {
            quantity,
            ...(name ? { name } : {}),
            ...(scryfallId ? { scryfallId } : {}),
            ...(setCode ? { setCode } : {}),
            ...(collectorNumber ? { collectorNumber } : {}),
            ...(finish ? { finish } : {}),
            ...optionalValue("condition", condition),
            ...(language ? { language } : {}),
            ...(purchasePrice ? { purchasePrice } : {}),
            ...(purchaseCurrency ? { purchaseCurrency } : {}),
            ...(addedAt ? { addedAt } : {}),
            ...optionalValue("location", optionalTrimmed(raw.location)),
          },
        }
      : {}),
    issues,
  };
}

function normalizeFinish(
  rawFinish: string | undefined,
  rowNumber: number,
  issues: CollectionCsvIssue[],
): Finish | undefined {
  const value = optionalTrimmed(rawFinish)?.toLocaleLowerCase("en-US");
  if (!value) return undefined;
  if (value === "normal" || value === "nonfoil") return "nonfoil";
  if (value === "foil" || value === "etched") return value;
  issues.push({
    severity: "error",
    code: "invalid-finish",
    message: "Finish must be normal, nonfoil, foil, or etched.",
    rowNumber,
    column: "finish",
  });
  return undefined;
}

const collectionConditionLabels: Readonly<Record<string, string>> = {
  mint: "mint",
  m: "mint",
  mt: "mint",
  nearmint: "near_mint",
  nm: "near_mint",
  excellent: "excellent",
  ex: "excellent",
  good: "good",
  gd: "good",
  lightlyplayed: "lightly_played",
  lp: "lightly_played",
  played: "played",
  pl: "played",
  poor: "poor",
  po: "poor",
};

export function normalizeCondition(value: string): string {
  const key = value.toLocaleLowerCase("en-US").replace(/[\s_-]+/gu, "");
  return collectionConditionLabels[key] ?? value;
}

export function normalizeCollectionCsvHeader(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[\s-]+/g, "_");
}

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalValue<Key extends "condition" | "location">(
  key: Key,
  value: string | undefined,
): Partial<Record<Key, string>> {
  return value ? ({ [key]: value } as Record<Key, string>) : {};
}

function emptyPreview(issue: CollectionCsvIssue): GenericCollectionCsvPreview {
  return {
    format: "generic-collection-csv",
    version: 1,
    state: "invalid",
    headers: [],
    normalizedHeaders: [],
    rows: [],
    totalQuantity: 0,
    issues: [issue],
  };
}

export function parseCsvRecords(input: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let quoteClosed = false;
  let line = 1;
  let recordLine = 1;

  const finishRecord = () => {
    fields.push(field);
    records.push({ rowNumber: recordLine, fields });
    fields = [];
    field = "";
    quoteClosed = false;
    recordLine = line + 1;
  };

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (quoted) {
      if (character === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          quoteClosed = true;
        }
      } else {
        field += character;
        if (character === "\n") line += 1;
      }
      continue;
    }

    if (quoteClosed && character !== "," && character !== "\r" && character !== "\n") {
      throw new Error(`Unexpected text after a closing quote on line ${line}.`);
    }
    if (character === '"') {
      if (field.length > 0) throw new Error(`Unexpected quote on line ${line}.`);
      quoted = true;
      continue;
    }
    if (character === ",") {
      fields.push(field);
      field = "";
      quoteClosed = false;
      continue;
    }
    if (character === "\r" || character === "\n") {
      finishRecord();
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      line += 1;
      recordLine = line;
      continue;
    }
    field += character;
  }
  if (quoted) throw new Error(`Quoted field starting on line ${recordLine} is not closed.`);
  if (field.length > 0 || fields.length > 0 || quoteClosed) finishRecord();
  return records;
}
