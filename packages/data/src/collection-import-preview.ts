import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Finish } from "@mtg-tool/shared";
import { catalogLookupTables, printingLotDefaults, type PrintingLotDefaults } from "./catalog-active-lookup.js";
import {
  type CatalogRepresentativeSelection,
  type CatalogResolution,
  catalogRepresentativePolicy,
  resolveCatalogReference,
  selectCatalogRepresentativePrinting,
} from "./catalog-search.js";
import {
  type CollectionCsvIssue,
  type GenericCollectionCsvValue,
  parseGenericCollectionCsv,
} from "./collection-csv.js";
import type { DatabaseConnection } from "./database.js";
import { isManaBoxCollectionCsv, type ManaBoxCollectionCsvValue, parseManaBoxCollectionCsv } from "./manabox-csv.js";

export type CollectionImportFormat = "generic-collection-csv" | "manabox-collection-csv";

export interface CollectionImportCandidate {
  oracleId?: string;
  printingId?: string;
  canonicalName: string;
  matchedName: string;
  sourceSnapshotId: string;
  setCode?: string;
  collectorNumber?: string;
  language?: string;
}

export interface CollectionImportCorrection {
  rowNumber: number;
  printingId: string;
}

export type CollectionImportResolution =
  | {
      state: "matched";
      oracleId: { state: "known"; value: string } | { state: "unknown"; reason: string };
      printingId?: string;
      canonicalName: string;
      defaultPrinting?: CatalogRepresentativeSelection;
      /** Catalog defaults carried from review so apply never queries the catalog. */
      lotDefaults?: PrintingLotDefaults;
    }
  | {
      state: "ambiguous";
      reason: string;
      candidates: CollectionImportCandidate[];
    }
  | {
      state: "unresolved";
      reason: string;
    }
  | {
      state: "invalid";
      reason: string;
      detail: string;
      candidates?: CollectionImportCandidate[];
    };

export interface CollectionImportPreviewRow {
  rowNumber: number;
  state: "matched" | "ambiguous" | "unresolved" | "invalid";
  raw: Record<string, string>;
  value?: GenericCollectionCsvValue | ManaBoxCollectionCsvValue;
  resolution?: CollectionImportResolution;
  correction?: CollectionImportCorrection;
  issues: CollectionCsvIssue[];
}

export interface CollectionImportPreview {
  format: CollectionImportFormat;
  adapterVersion: string;
  sourceContentSha256: string;
  contentSha256: string;
  sourceBytes: number;
  state: "ready" | "needs-review" | "invalid";
  headers: string[];
  normalizedHeaders: string[];
  rows: CollectionImportPreviewRow[];
  summary: {
    sourceRows: number;
    parsedQuantity: number;
    matchedRows: number;
    matchedQuantity: number;
    ambiguousRows: number;
    unresolvedRows: number;
    invalidRows: number;
    reviewQuantity: number;
  };
  issues: CollectionCsvIssue[];
}

interface PrintingDetailRow {
  printing_id: string;
  oracle_id: string | null;
  name: string;
  set_code: string;
  collector_number: string;
  language: string;
  source_snapshot_id: string;
}

export interface PreviewCollectionImportOptions {
  format?: "auto" | CollectionImportFormat;
  corrections?: CollectionImportCorrection[];
  /**
   * Caller-owned per-row resolution cache keyed by the exact row fields. Preview
   * fills it; a guarded apply may pass a clone of the reviewed map so the same
   * catalog work is not repeated for an unchanged file and catalog.
   */
  resolutions?: Map<string, CollectionImportResolution>;
}

export interface CollectionImportRowProgress {
  completed: number;
  total: number;
}

export type CollectionImportRowProgressReporter = (progress: CollectionImportRowProgress) => void;

/** Yield to the event loop often enough to keep the loopback API responsive. */
const PREVIEW_PROGRESS_BATCH_ROWS = 200;

type ParsedCollectionCsv = ReturnType<typeof parseGenericCollectionCsv> | ReturnType<typeof parseManaBoxCollectionCsv>;
type ParsedCollectionCsvRow = ParsedCollectionCsv["rows"][number];

interface ParsedPreviewInput {
  parsed: ParsedCollectionCsv;
  format: CollectionImportFormat;
  corrections: CollectionImportCorrection[];
  correctionByRow: Map<number, CollectionImportCorrection>;
  resolveOnce(
    value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
    allowManaBoxLanguage: boolean,
  ): CollectionImportResolution;
}

function parsePreviewInput(
  connection: DatabaseConnection,
  input: string,
  options: PreviewCollectionImportOptions,
): ParsedPreviewInput {
  const requestedFormat = options.format ?? "auto";
  // The neutral binder export uses other tools' header spellings and the
  // catalog-only set name/rarity columns; accept them on the generic path.
  const genericInspection = parseGenericCollectionCsv(input, {
    headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
    acceptedMetadataColumns: ["set_name", "rarity"],
  });
  const format: CollectionImportFormat =
    requestedFormat === "auto"
      ? isManaBoxCollectionCsv(genericInspection.headers)
        ? "manabox-collection-csv"
        : "generic-collection-csv"
      : requestedFormat;
  const parsed: ParsedCollectionCsv =
    format === "manabox-collection-csv" ? parseManaBoxCollectionCsv(input) : genericInspection;

  const corrections = normalizeCorrections(options.corrections ?? []);
  const correctionByRow = new Map(corrections.map((correction) => [correction.rowNumber, correction]));
  // Resolution depends only on these fields; identical rows in a large file resolve once.
  const resolved = options.resolutions ?? new Map<string, CollectionImportResolution>();
  const resolveOnce = (
    value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
    allowManaBoxLanguage: boolean,
  ): CollectionImportResolution => {
    const key = JSON.stringify([
      value.scryfallId,
      value.name,
      value.setCode,
      value.collectorNumber,
      value.language,
      value.finish,
      allowManaBoxLanguage,
    ]);
    let resolution = resolved.get(key);
    if (!resolution) {
      resolution = resolveImportValue(connection, value, allowManaBoxLanguage);
      resolved.set(key, resolution);
    }
    return structuredClone(resolution);
  };
  return { parsed, format, corrections, correctionByRow, resolveOnce };
}

function previewRow(parts: ParsedPreviewInput, row: ParsedCollectionCsvRow): CollectionImportPreviewRow {
  if (row.state === "invalid" || !row.value) {
    return {
      rowNumber: row.rowNumber,
      state: "invalid",
      raw: row.raw,
      issues: row.issues,
    };
  }
  const correction = parts.correctionByRow.get(row.rowNumber);
  const resolution = parts.resolveOnce(
    correction ? { ...row.value, scryfallId: correction.printingId } : row.value,
    parts.format === "manabox-collection-csv" && !correction,
  );
  const resolutionIssues =
    resolution.state === "invalid"
      ? [
          {
            severity: "error" as const,
            code:
              resolution.reason === "printing-detail-conflict"
                ? ("printing-detail-conflict" as const)
                : ("catalog-conflict" as const),
            message: resolution.detail,
            rowNumber: row.rowNumber,
          },
        ]
      : [];
  const correctionIssues: CollectionCsvIssue[] =
    correction && resolution.state === "matched"
      ? [
          {
            severity: "warning",
            code: "explicit-printing-correction",
            message: "This row uses the printing you explicitly selected; the original CSV values remain preserved.",
            rowNumber: row.rowNumber,
          },
        ]
      : [];
  return {
    rowNumber: row.rowNumber,
    state: resolution.state,
    raw: row.raw,
    value: row.value,
    resolution,
    ...(correction ? { correction } : {}),
    issues: [...row.issues, ...resolutionIssues, ...correctionIssues],
  };
}

function assemblePreview(
  input: string,
  parts: ParsedPreviewInput,
  rows: CollectionImportPreviewRow[],
): CollectionImportPreview {
  const { parsed, format, corrections } = parts;
  const headerIssues = parsed.issues.filter((issue) => issue.rowNumber === undefined || issue.rowNumber === 1);
  const allIssues = [...headerIssues, ...rows.flatMap((row) => row.issues)];
  const parsedRows = rows.filter((row) => row.value);
  const parsedQuantity = parsedRows.reduce((total, row) => total + row.value!.quantity, 0);
  const matchedRows = rows.filter((row) => row.state === "matched");
  const reviewRows = rows.filter((row) => row.state !== "matched" && row.value);
  const structurallyInvalid =
    parsed.headers.length === 0 || parsed.rows.length === 0 || headerIssues.some((issue) => issue.severity === "error");
  const unknownCorrectionIssues: CollectionCsvIssue[] = corrections
    .filter((correction) => !parsed.rows.some((row) => row.rowNumber === correction.rowNumber))
    .map((correction) => ({
      severity: "error",
      code: "catalog-conflict",
      message: `Printing correction refers to missing row ${correction.rowNumber}.`,
      rowNumber: correction.rowNumber,
    }));
  allIssues.push(...unknownCorrectionIssues);
  const sourceContentSha256 = createHash("sha256").update(input, "utf8").digest("hex");
  const contentSha256 =
    corrections.length === 0
      ? sourceContentSha256
      : createHash("sha256")
          .update(`${sourceContentSha256}\n${JSON.stringify(corrections)}`, "utf8")
          .digest("hex");
  return {
    format,
    adapterVersion: format === "manabox-collection-csv" ? "manabox-v3" : "generic-v1",
    sourceContentSha256,
    contentSha256,
    sourceBytes: Buffer.byteLength(input, "utf8"),
    state: structurallyInvalid
      ? "invalid"
      : rows.every((row) => row.state === "matched") && allIssues.length === 0
        ? "ready"
        : "needs-review",
    headers: parsed.headers,
    normalizedHeaders: parsed.normalizedHeaders,
    rows,
    summary: {
      sourceRows: rows.length,
      parsedQuantity,
      matchedRows: matchedRows.length,
      matchedQuantity: matchedRows.reduce((total, row) => total + row.value!.quantity, 0),
      ambiguousRows: rows.filter((row) => row.state === "ambiguous").length,
      unresolvedRows: rows.filter((row) => row.state === "unresolved").length,
      invalidRows: rows.filter((row) => row.state === "invalid").length,
      reviewQuantity: reviewRows.reduce((total, row) => total + row.value!.quantity, 0),
    },
    issues: allIssues,
  };
}

export function previewCollectionImport(
  connection: DatabaseConnection,
  input: string,
  options: PreviewCollectionImportOptions = {},
): CollectionImportPreview {
  const parts = parsePreviewInput(connection, input, options);
  return assemblePreview(
    input,
    parts,
    parts.parsed.rows.map((row) => previewRow(parts, row)),
  );
}

/**
 * The same preview, resolved in bounded batches. Between batches the request
 * yields so the loopback API can answer progress polls; the total work and every
 * resolution rule stay identical to `previewCollectionImport`.
 */
export async function previewCollectionImportProgressive(
  connection: DatabaseConnection,
  input: string,
  options: PreviewCollectionImportOptions = {},
  onProgress?: CollectionImportRowProgressReporter,
): Promise<CollectionImportPreview> {
  const parts = parsePreviewInput(connection, input, options);
  const total = parts.parsed.rows.length;
  onProgress?.({ completed: 0, total });
  const rows: CollectionImportPreviewRow[] = [];
  for (let index = 0; index < total; index += 1) {
    rows.push(previewRow(parts, parts.parsed.rows[index]!));
    const completed = index + 1;
    if (completed % PREVIEW_PROGRESS_BATCH_ROWS === 0 || completed === total) {
      onProgress?.({ completed, total });
      await yieldToEventLoop();
    }
  }
  return assemblePreview(input, parts, rows);
}

function resolveImportValue(
  connection: DatabaseConnection,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
  allowManaBoxLanguage = false,
): CollectionImportResolution {
  const resolution = resolveImportValueWithoutDefaults(connection, value, allowManaBoxLanguage);
  return resolution.state === "matched" && resolution.printingId
    ? { ...resolution, lotDefaults: printingLotDefaults(connection, resolution.printingId) }
    : resolution;
}

function resolveImportValueWithoutDefaults(
  connection: DatabaseConnection,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
  allowManaBoxLanguage = false,
): CollectionImportResolution {
  if (value.scryfallId) {
    const catalogResolution = resolveCatalogReference(connection, {
      printingId: value.scryfallId,
      ...(value.name ? { name: value.name } : {}),
    });
    const mapped = mapCatalogResolution(catalogResolution);
    if (mapped.state !== "matched" || !mapped.printingId) return mapped;
    const validated = validatePrintingDetails(connection, mapped, value);
    if (allowManaBoxLanguage && validated.state === "invalid" && validated.reason === "printing-detail-conflict") {
      return resolveManaBoxLanguage(connection, mapped.printingId, value) ?? validated;
    }
    return validated;
  }

  if (value.setCode && value.collectorNumber) {
    const candidates = findPrintingCandidates(connection, value.setCode, value.collectorNumber, value.language);
    const nameMatches = value.name
      ? candidates.filter(
          (candidate) =>
            resolveCatalogReference(connection, {
              printingId: candidate.printing_id,
              name: value.name,
            }).state === "resolved",
        )
      : candidates;
    if (nameMatches.length === 0) {
      return candidates.length > 0
        ? {
            state: "invalid",
            reason: "catalog-conflict",
            detail: "The supplied card name does not match the set and collector number.",
          }
        : { state: "unresolved", reason: "printing-details-not-found" };
    }
    let selected = nameMatches;
    if (!value.language && nameMatches.length > 1) {
      const english = nameMatches.filter((candidate) => candidate.language === "en");
      if (english.length === 1) selected = english;
    }
    if (selected.length > 1) {
      return {
        state: "ambiguous",
        reason: "printing-details-match-multiple-printings",
        candidates: nameMatches.map((candidate) => printingCandidate(connection, candidate)),
      };
    }
    const candidate = selected[0]!;
    const mapped = mapCatalogResolution(
      resolveCatalogReference(connection, {
        printingId: candidate.printing_id,
        ...(value.name ? { name: value.name } : {}),
      }),
    );
    return mapped.state === "matched" ? validatePrintingDetails(connection, mapped, value) : mapped;
  }

  return selectRepresentativeForName(connection, value);
}

function selectRepresentativeForName(
  connection: DatabaseConnection,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
): CollectionImportResolution {
  const mapped = mapCatalogResolution(resolveCatalogReference(connection, { name: value.name }));
  if (mapped.state !== "matched") return mapped;
  if (mapped.printingId) {
    return value.language || value.finish || value.setCode || value.collectorNumber
      ? validatePrintingDetails(connection, mapped, value)
      : mapped;
  }
  // A lone set code or collector number is an incomplete printing reference,
  // not a pure name+quantity request. Keep the parser warning and the matched
  // Oracle row without inventing another set/collector through a default.
  if (value.setCode || value.collectorNumber) return mapped;
  const request = {
    policy: catalogRepresentativePolicy,
    requestedLanguage: value.language?.trim().toLocaleLowerCase("en-US") || "en",
    languageDefaulted: !value.language?.trim(),
    ...(value.finish ? { requestedFinish: value.finish } : {}),
  };
  if (mapped.oracleId.state !== "known") {
    return {
      ...mapped,
      defaultPrinting: {
        state: "unavailable",
        ...request,
        reason: "oracle-identity-unknown",
      },
    };
  }
  const defaultPrinting = selectCatalogRepresentativePrinting(connection, {
    oracleId: mapped.oracleId.value,
    ...(value.language ? { language: value.language } : {}),
    ...(value.finish ? { finish: value.finish } : {}),
  });
  return {
    ...mapped,
    ...(defaultPrinting.state === "selected" ? { printingId: defaultPrinting.printingId } : {}),
    defaultPrinting,
  };
}

function resolveManaBoxLanguage(
  connection: DatabaseConnection,
  referencePrintingId: string,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
): CollectionImportResolution | undefined {
  if (!value.name || !value.language || !value.setCode || !value.collectorNumber) return undefined;
  const reference = connection.sqlite
    .prepare(`
    SELECT printing_id, oracle_id, name, set_code, collector_number, language, source_snapshot_id
    FROM printings WHERE printing_id = ?
  `)
    .get(referencePrintingId) as PrintingDetailRow | undefined;
  // ManaBox stores language separately from its reference printing. Translate
  // only a language-only difference to one exact, catalog-proven physical print.
  if (
    !reference?.oracle_id ||
    reference.language === value.language.toLocaleLowerCase("en-US") ||
    reference.set_code !== value.setCode.toLocaleLowerCase("en-US") ||
    reference.collector_number !== value.collectorNumber ||
    (value.finish && !printingHasFinish(connection, reference.printing_id, value.finish))
  )
    return undefined;
  const candidates = findCompatiblePrintingCandidates(connection, value).filter(
    (candidate) => candidate.oracle_id === reference.oracle_id,
  );
  if (candidates.length !== 1) return undefined;
  const mapped = mapCatalogResolution(
    resolveCatalogReference(connection, {
      printingId: candidates[0]!.printing_id,
      name: value.name,
    }),
  );
  return mapped.state === "matched" ? validatePrintingDetails(connection, mapped, value) : undefined;
}

function mapCatalogResolution(resolution: CatalogResolution): CollectionImportResolution {
  if (resolution.state === "resolved") {
    return {
      state: "matched",
      oracleId: resolution.oracleId,
      ...(resolution.printingId ? { printingId: resolution.printingId } : {}),
      canonicalName: resolution.canonicalName,
    };
  }
  if (resolution.state === "ambiguous") {
    return {
      state: "ambiguous",
      reason: resolution.reason,
      candidates: resolution.candidates.map((candidate) => ({
        oracleId: candidate.oracleId,
        ...(candidate.printingId ? { printingId: candidate.printingId } : {}),
        canonicalName: candidate.canonicalName,
        matchedName: candidate.matchedName,
        sourceSnapshotId: candidate.sourceSnapshotId,
      })),
    };
  }
  if (resolution.state === "unresolved") {
    return { state: "unresolved", reason: resolution.reason };
  }
  return {
    state: "invalid",
    reason: "catalog-conflict",
    detail: resolution.detail,
  };
}

function validatePrintingDetails(
  connection: DatabaseConnection,
  matched: Extract<CollectionImportResolution, { state: "matched" }>,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
): CollectionImportResolution {
  let printing: PrintingDetailRow | undefined;
  for (const table of catalogLookupTables(connection, "printings")) {
    printing = connection.sqlite
      .prepare(`
    SELECT printing_id, oracle_id, name, set_code, collector_number, language, source_snapshot_id
    FROM ${table} WHERE printing_id = ?
  `)
      .get(matched.printingId) as PrintingDetailRow | undefined;
    if (printing) break;
  }
  if (!printing) return { state: "unresolved", reason: "printing-id-not-found" };

  const conflicts: string[] = [];
  if (value.setCode && value.setCode.toLocaleLowerCase("en-US") !== printing.set_code) {
    conflicts.push(`set code ${JSON.stringify(value.setCode)}`);
  }
  if (value.collectorNumber && value.collectorNumber !== printing.collector_number) {
    conflicts.push(`collector number ${JSON.stringify(value.collectorNumber)}`);
  }
  if (value.language && value.language.toLocaleLowerCase("en-US") !== printing.language) {
    conflicts.push(`language ${JSON.stringify(value.language)}`);
  }
  if (value.finish && !printingHasFinish(connection, printing.printing_id, value.finish)) {
    conflicts.push(`finish ${JSON.stringify(value.finish)}`);
  }
  return conflicts.length > 0
    ? {
        state: "invalid",
        reason: "printing-detail-conflict",
        detail: `Printing ID conflicts with supplied ${conflicts.join(", ")}.`,
        candidates: findCompatiblePrintingCandidates(connection, value).map((candidate) =>
          printingCandidate(connection, candidate),
        ),
      }
    : matched;
}

function findPrintingCandidates(
  connection: DatabaseConnection,
  setCode: string,
  collectorNumber: string,
  language: string | undefined,
): PrintingDetailRow[] {
  return connection.sqlite
    .prepare(`
    SELECT
      printing.printing_id, printing.oracle_id, printing.name, printing.set_code,
      printing.collector_number, printing.language, printing.source_snapshot_id
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    WHERE source.status = 'active'
      AND printing.set_code = ?
      AND printing.collector_number = ?
      AND (? IS NULL OR printing.language = ?)
    ORDER BY printing.language, printing.printing_id
  `)
    .all(
      setCode.toLocaleLowerCase("en-US"),
      collectorNumber,
      language?.toLocaleLowerCase("en-US") ?? null,
      language?.toLocaleLowerCase("en-US") ?? null,
    ) as PrintingDetailRow[];
}

function printingHasFinish(connection: DatabaseConnection, printingId: string, finish: Finish): boolean {
  for (const table of catalogLookupTables(connection, "printing_finishes"))
    if (
      connection.sqlite.prepare(`SELECT 1 FROM ${table} WHERE printing_id = ? AND finish = ?`).get(printingId, finish)
    )
      return true;
  return false;
}

function printingCandidate(connection: DatabaseConnection, printing: PrintingDetailRow): CollectionImportCandidate {
  const oracle = printing.oracle_id
    ? (connection.sqlite.prepare("SELECT name FROM oracle_cards WHERE oracle_id = ?").get(printing.oracle_id) as
        | { name: string }
        | undefined)
    : undefined;
  return {
    ...(printing.oracle_id ? { oracleId: printing.oracle_id } : {}),
    canonicalName: oracle?.name ?? printing.name,
    matchedName: printing.name,
    printingId: printing.printing_id,
    sourceSnapshotId: printing.source_snapshot_id,
    setCode: printing.set_code,
    collectorNumber: printing.collector_number,
    language: printing.language,
  };
}

function findCompatiblePrintingCandidates(
  connection: DatabaseConnection,
  value: GenericCollectionCsvValue | ManaBoxCollectionCsvValue,
): PrintingDetailRow[] {
  if (!value.setCode || !value.collectorNumber) return [];
  return findPrintingCandidates(connection, value.setCode, value.collectorNumber, value.language).filter(
    (candidate) => {
      if (value.finish && !printingHasFinish(connection, candidate.printing_id, value.finish)) return false;
      if (!value.name) return true;
      return (
        resolveCatalogReference(connection, {
          printingId: candidate.printing_id,
          name: value.name,
        }).state === "resolved"
      );
    },
  );
}

function normalizeCorrections(corrections: CollectionImportCorrection[]): CollectionImportCorrection[] {
  const byRow = new Map<number, string>();
  for (const correction of corrections) {
    if (!Number.isSafeInteger(correction.rowNumber) || correction.rowNumber < 2) {
      throw new Error("Collection correction row numbers must identify a CSV data row.");
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(correction.printingId)) {
      throw new Error("Collection correction printing IDs must be UUIDs.");
    }
    if (byRow.has(correction.rowNumber)) {
      throw new Error(`Collection row ${correction.rowNumber} has more than one correction.`);
    }
    byRow.set(correction.rowNumber, correction.printingId.toLocaleLowerCase("en-US"));
  }
  return [...byRow.entries()]
    .map(([rowNumber, printingId]) => ({ rowNumber, printingId }))
    .sort((left, right) => left.rowNumber - right.rowNumber || left.printingId.localeCompare(right.printingId));
}
