import { readActiveCommanderCatalogFacts } from "./commander-catalog-store.js";
import { commanderCardFactsFromCatalogProjection } from "./commander-legality.js";
import { DeckConflictError } from "./deck-conflict-error.js";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { DeckBoard, DeckDocument, DeckEntry, DeckPreferenceSnapshot, Finish } from "@mtg-tool/shared";
import {
  deckDocumentSchema,
  deckEntrySchema,
  isDeckFileBlockingInvalidReason,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import type { z } from "zod";
import {
  type CatalogRepresentativeSelection,
  type CatalogResolution,
  type CatalogSearchMatch,
  createFuzzyCanonicalNameLookup,
  type FuzzyCanonicalNameLookup,
  normalizeCatalogName,
  resolvePaperCatalogReference,
  selectCatalogRepresentativePrinting,
} from "./catalog-search.js";
import { parseCsvRecords } from "./collection-csv.js";
import type { DatabaseConnection } from "./database.js";
import { getPrintingBrowser } from "./printing-browser.js";
import { csvField } from "./csv-text.js";

export const MAX_DECK_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DECK_FILE_ROWS = 20_000;
export type DeckFileFormat = "manabox-deck-text-v1" | "deck-csv-v1";

export interface DeckFileImportTimings {
  catalogResolutionMs: number;
  uniqueCatalogResolutions: number;
  printingLookupMs: number;
  printingDetailMs: number;
  finishValidationMs: number;
  snapshotLookupMs: number;
}

export interface DeckFileImportCandidate {
  oracleId: string;
  canonicalName: string;
  matchedName: string;
  matchKind: CatalogSearchMatch["matchKind"];
  sourceSnapshotId: string;
  printingId?: string;
  setCode?: string;
  collectorNumber?: string;
  language?: string;
}

export interface DeckFileImportValue {
  board: DeckBoard;
  quantity: number;
  name: string;
  setCode?: string;
  collectorNumber?: string;
  scryfallId?: string;
  finish?: Finish;
}

export type DeckFileImportResolution =
  | {
      state: "matched";
      oracleId: { state: "known"; value: string } | { state: "unknown"; reason: string };
      canonicalName: string;
      adaptedFrom?: string;
      printingId?: string;
      finish?: Finish;
      imagePrintingId?: string;
    }
  | { state: "ambiguous"; reason: string; candidates: DeckFileImportCandidate[] }
  | { state: "unresolved"; reason: string }
  | { state: "invalid"; reason: string; detail: string };

export interface DeckFileImportRow {
  lineNumber: number;
  raw: string;
  state: "matched" | "ambiguous" | "unresolved" | "invalid";
  value?: DeckFileImportValue;
  digitalPrintingReplaced?: boolean;
  resolution?: DeckFileImportResolution;
}

export interface DeckFileImportPreview {
  format: DeckFileFormat;
  sourceContentSha256: string;
  sourceBytes: number;
  state: "ready" | "needs-review" | "invalid";
  rows: DeckFileImportRow[];
  notes?: string[];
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
}

export interface DeckFileImportRowProgress {
  completed: number;
  total: number;
}

export type DeckFileImportRowProgressReporter = (progress: DeckFileImportRowProgress) => void;

interface DeckFileImportContext {
  resolutions: Map<string, CatalogResolution>;
  defaultPrintings: Map<string, CatalogRepresentativeSelection>;
  fuzzyLookup?: FuzzyCanonicalNameLookup;
  commanderMarker?: boolean;
}

/** Yield often enough that the loopback API can answer progress polls. */
const PREVIEW_PROGRESS_BATCH_ROWS = 50;

export type DeckFileReviewChoice =
  | { lineNumber: number; state: "known"; oracleId: string }
  | { lineNumber: number; state: "printing"; printingId: string }
  | { lineNumber: number; state: "unresolved" };

export interface PrepareDeckFileImportInput {
  content: string;
  format: DeckFileFormat;
  deckFormat?: DeckDocument["version"]["format"];
  sourceContentSha256: string;
  expectedCatalogSnapshotId: string;
  choices: DeckFileReviewChoice[];
  deckId: DeckDocument["deckId"];
  deckCreatedAt: string;
  versionId: DeckDocument["version"]["versionId"];
  versionCreatedAt: string;
  title: string;
  notes: string;
  preferences: DeckPreferenceSnapshot;
  createEntryId: () => string;
  createUnresolvedId: () => string;
}

const textBoardMarkers: Record<string, DeckBoard> = {
  commander: "commander",
  mainboard: "mainboard",
  deck: "mainboard",
  sideboard: "sideboard",
  companion: "companion",
  considering: "considering",
  maybeboard: "maybeboard",
};
const csvAliases: Record<string, string> = {
  qty: "quantity",
  count: "quantity",
  card_name: "name",
  set: "set_code",
  edition: "set_code",
  collector: "collector_number",
  collector_no: "collector_number",
  collector_num: "collector_number",
  foil: "finish",
  scryfallid: "scryfall_id",
};
const allowedCsvHeaders = new Set([
  "quantity",
  "name",
  "board",
  "set_code",
  "collector_number",
  "scryfall_id",
  "finish",
]);

export function previewDeckFileImport(
  connection: DatabaseConnection,
  content: string,
  format: DeckFileFormat,
  timings?: DeckFileImportTimings,
  deckFormat?: DeckDocument["version"]["format"],
): DeckFileImportPreview {
  const sourceBytes = Buffer.byteLength(content, "utf8");
  const sourceContentSha256 = createHash("sha256").update(content, "utf8").digest("hex");
  if (sourceBytes > MAX_DECK_FILE_BYTES)
    return summarize(format, sourceContentSha256, sourceBytes, [
      invalidRow(1, "", "source-too-large", "Deck files are limited to 2 MiB."),
    ]);
  try {
    // Memoize repeated local catalog resolution inside one preview so duplicate
    // rows (basic lands, common staples) resolve the same reference only once.
    // The memo and fuzzy lookup are private to this preview and preserve every
    // candidate/failure.
    const context: DeckFileImportContext = { resolutions: new Map(), defaultPrintings: new Map() };
    resetTimings(timings);
    return applyCommanderFallback(
      connection,
      summarize(format, sourceContentSha256, sourceBytes, [
        ...deckFileRows(connection, content, format, context, timings),
      ]),
      deckFormat,
      context.commanderMarker,
    );
  } catch (error) {
    return summarize(format, sourceContentSha256, sourceBytes, [
      invalidRow(1, "", "malformed-file", (error as Error).message),
    ]);
  }
}

/**
 * The same preview resolved in bounded batches. Between batches the request
 * yields so the loopback API can answer progress polls; the parse, resolution
 * and summary rules stay identical to `previewDeckFileImport`.
 */
export async function previewDeckFileImportProgressive(
  connection: DatabaseConnection,
  content: string,
  format: DeckFileFormat,
  timings?: DeckFileImportTimings,
  onProgress?: DeckFileImportRowProgressReporter,
  deckFormat?: DeckDocument["version"]["format"],
): Promise<DeckFileImportPreview> {
  const sourceBytes = Buffer.byteLength(content, "utf8");
  const sourceContentSha256 = createHash("sha256").update(content, "utf8").digest("hex");
  if (sourceBytes > MAX_DECK_FILE_BYTES)
    return summarize(format, sourceContentSha256, sourceBytes, [
      invalidRow(1, "", "source-too-large", "Deck files are limited to 2 MiB."),
    ]);
  try {
    const total = deckFileRowTotal(content, format);
    onProgress?.({ completed: 0, total });
    const context: DeckFileImportContext = { resolutions: new Map(), defaultPrintings: new Map() };
    resetTimings(timings);
    const rows: DeckFileImportRow[] = [];
    for (const row of deckFileRows(connection, content, format, context, timings)) {
      rows.push(row);
      const completed = rows.length;
      if (completed % PREVIEW_PROGRESS_BATCH_ROWS === 0 || completed === total) {
        onProgress?.({ completed, total: Math.max(total, completed) });
        await yieldToEventLoop();
      }
    }
    // Section markers and blank CSV rows do not become rows; finish the phase
    // only after every source line has been parsed.
    if (rows.length !== total) {
      const measured = Math.max(rows.length, total);
      onProgress?.({ completed: measured, total: measured });
    }
    return applyCommanderFallback(
      connection,
      summarize(format, sourceContentSha256, sourceBytes, rows),
      deckFormat,
      context.commanderMarker,
    );
  } catch (error) {
    return summarize(format, sourceContentSha256, sourceBytes, [
      invalidRow(1, "", "malformed-file", (error as Error).message),
    ]);
  }
}

function resetTimings(timings?: DeckFileImportTimings): void {
  if (!timings) return;
  timings.catalogResolutionMs = 0;
  timings.uniqueCatalogResolutions = 0;
  timings.printingLookupMs = 0;
  timings.printingDetailMs = 0;
  timings.finishValidationMs = 0;
  timings.snapshotLookupMs = 0;
}

function deckFileRowTotal(content: string, format: DeckFileFormat): number {
  const text = content.replace(/^\uFEFF/, "");
  if (format === "deck-csv-v1") {
    const records = parseCsvRecords(text);
    return Math.max(0, records.length - 1);
  }
  let inAbout = false;
  return text.split(/\r\n|\n|\r/).filter((raw) => {
    const trimmed = raw.trim();
    if (inAbout) {
      if (!trimmed) {
        inAbout = false;
        return false;
      }
      if (!markerBoard(trimmed) && !cardLine.test(trimmed)) return false;
      inAbout = false;
    }
    if (isArenaAboutHeader(trimmed)) return !(inAbout = true);
    return (
      trimmed &&
      !trimmed.startsWith("#") &&
      !trimmed.startsWith("//") &&
      !Object.hasOwn(textBoardMarkers, trimmed.replace(/:$/, "").trim().toLocaleLowerCase("en-US"))
    );
  }).length;
}

function* deckFileRows(
  connection: DatabaseConnection,
  content: string,
  format: DeckFileFormat,
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): Generator<DeckFileImportRow> {
  yield* format === "manabox-deck-text-v1"
    ? parseManaBoxText(connection, content, context, timings)
    : parseDeckCsv(connection, content, context, timings);
}

/** Splits a trailing "(SET) number" printing reference off a text deck line's card name. */
export function splitPrintingReference(name: string): { name: string; setCode?: string; collectorNumber?: string } {
  const printing = /^(.*)\s+\(([a-z0-9]{1,16})\)\s+(\S+)$/i.exec(name);
  return printing
    ? { name: printing[1]!.trim(), setCode: printing[2]!.toLocaleLowerCase("en-US"), collectorNumber: printing[3]! }
    : { name };
}

/** Arena's export opens with "About" and a "Name <title>" line, which are deck metadata, not cards. */
function isArenaAboutHeader(trimmed: string): boolean {
  return /^about:?$/i.test(trimmed);
}

const cardLine = /^(\d+)(?:\s*[xX])?\s+(.+)$/;

function markerBoard(trimmed: string): DeckBoard | undefined {
  const key = trimmed.startsWith("//") ? /^\/\/\s*([^/]+?)\s*$/.exec(trimmed)?.[1] : trimmed.replace(/:$/, "");
  const normalized = key?.trim().toLocaleLowerCase("en-US") ?? "";
  return Object.hasOwn(textBoardMarkers, normalized) ? textBoardMarkers[normalized] : undefined;
}

/**
 * Moxfield's MTGO and Plain Text exports list the commander last: after a blank line, with no header.
 * Returns that final block's first line only when the file has no commander header of its own and the
 * rest of the mainboard plus the block is exactly a 100-card Commander deck (99 + 1, or 98 + 2 partners).
 */
function trailingCommanderStart(lines: string[]): number | undefined {
  let end = lines.length - 1;
  while (end >= 0 && !lines[end]!.trim()) end--;
  let start = end;
  while (start > 0 && lines[start - 1]!.trim()) start--;
  if (end < 0 || start === 0 || end - start > 1) return undefined;
  for (let index = start; index <= end; index++) if (cardLine.exec(lines[index]!.trim())?.[1] !== "1") return undefined;
  let board: DeckBoard = "mainboard";
  let mainQuantity = 0;
  for (const raw of lines.slice(0, start)) {
    const trimmed = raw.trim();
    const marker = markerBoard(trimmed);
    if (marker === "commander") return undefined;
    if (marker) board = marker;
    else if (board === "mainboard") mainQuantity += Number(cardLine.exec(trimmed)?.[1] ?? 0);
  }
  return mainQuantity + (end - start + 1) === 100 ? start : undefined;
}

function* parseManaBoxText(
  connection: DatabaseConnection,
  content: string,
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): Generator<DeckFileImportRow> {
  let board: DeckBoard = "mainboard";
  let commanderRows = 0;
  let commanderGap = false;
  let rowCount = 0;
  let inAbout = false;
  const lines = content.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const commanderFrom = trailingCommanderStart(lines);
  for (const [index, raw] of lines.entries()) {
    const lineNumber = index + 1;
    const trimmed = raw.trim();
    if (inAbout) {
      if (!trimmed) {
        inAbout = false;
        continue;
      }
      if (!markerBoard(trimmed) && !cardLine.test(trimmed)) continue;
      inAbout = false;
    }
    if (isArenaAboutHeader(trimmed)) {
      inAbout = true;
      continue;
    }
    if (!trimmed) {
      if (board === "commander") commanderGap = true;
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("//")) {
      // Only a known section marker changes the board. Every other // line is a
      // comment: it is not listed, not counted, and never resets the board.
      const next = markerBoard(trimmed);
      if (next) {
        board = next;
        commanderGap = false;
        if (next === "commander") context.commanderMarker = true;
      }
      continue;
    }
    const bareBoard = markerBoard(trimmed);
    if (bareBoard) {
      board = bareBoard;
      commanderGap = false;
      if (bareBoard === "commander") context.commanderMarker = true;
      continue;
    }
    if (rowCount >= MAX_DECK_FILE_ROWS) {
      yield invalidRow(lineNumber, raw, "too-many-rows", "Deck file exceeds the 20,000-row limit.");
      break;
    }
    if (board === "commander" && commanderGap) {
      board = "mainboard";
      commanderGap = false;
    }
    const quantityName = cardLine.exec(trimmed);
    if (!quantityName) {
      rowCount++;
      yield invalidRow(lineNumber, raw, "invalid-line", "Expected a quantity followed by a card name.");
      continue;
    }
    const rowBoard = commanderFrom !== undefined && index >= commanderFrom ? "commander" : board;
    const quantity = Number(quantityName[1]);
    let name = quantityName[2]!.trim();
    let setCode: string | undefined;
    let collectorNumber: string | undefined;
    let finish: Finish | undefined;
    const finishMarker = /\s+\*([FE])\*$/i.exec(name);
    if (finishMarker) {
      finish = finishMarker[1]!.toLocaleUpperCase("en-US") === "E" ? "etched" : "foil";
      name = name.slice(0, finishMarker.index).trim();
    }
    const printing = splitPrintingReference(name);
    if (printing.setCode) {
      ({ name, setCode, collectorNumber } = printing);
      if (!finish) finish = "nonfoil";
    }
    rowCount++;
    yield resolveRow(
      connection,
      lineNumber,
      raw,
      {
        board: rowBoard,
        quantity,
        name,
        ...(setCode ? { setCode, collectorNumber } : {}),
        ...(finish ? { finish } : {}),
      },
      context,
      timings,
    );
    if (rowBoard === "commander") commanderRows++;
  }
}

function* parseDeckCsv(
  connection: DatabaseConnection,
  content: string,
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): Generator<DeckFileImportRow> {
  const records = parseCsvRecords(content.replace(/^\uFEFF/, ""));
  if (records.length < 2) {
    yield invalidRow(
      1,
      records[0]?.fields.join(",") ?? "",
      "missing-data",
      "CSV must include a header and at least one card row.",
    );
    return;
  }
  const header = records[0]!.fields.map((value) => normalizeHeader(value));
  const duplicate = header.find((value, index) => header.indexOf(value) !== index);
  if (duplicate) {
    yield invalidRow(
      records[0]!.rowNumber,
      records[0]!.fields.join(","),
      "duplicate-header",
      `Duplicate CSV column ${JSON.stringify(duplicate)}.`,
    );
    return;
  }
  const unknownHeader = header.find((value) => !allowedCsvHeaders.has(value));
  if (unknownHeader) {
    yield invalidRow(
      records[0]!.rowNumber,
      records[0]!.fields.join(","),
      "unsupported-header",
      `Unsupported CSV column ${JSON.stringify(unknownHeader)}. Remove it or map it explicitly before importing.`,
    );
    return;
  }
  if (!header.includes("quantity") || !header.includes("name")) {
    yield invalidRow(
      records[0]!.rowNumber,
      records[0]!.fields.join(","),
      "missing-header",
      "CSV needs quantity and name columns.",
    );
    return;
  }
  let rowCount = 0;
  for (const record of records.slice(1)) {
    if (record.fields.every((value) => !value.trim())) continue;
    if (rowCount >= MAX_DECK_FILE_ROWS) {
      yield invalidRow(
        record.rowNumber,
        record.fields.join(","),
        "too-many-rows",
        "Deck file exceeds the 20,000-row limit.",
      );
      break;
    }
    if (record.fields.length !== header.length) {
      rowCount++;
      yield invalidRow(
        record.rowNumber,
        record.fields.join(","),
        "column-count-mismatch",
        "CSV row has a different number of values than its header.",
      );
      continue;
    }
    const rawValues = Object.fromEntries(header.map((key, index) => [key, record.fields[index]!.trim()]));
    const raw = record.fields.join(",");
    const boardValue = rawValues.board?.toLocaleLowerCase("en-US");
    const board = boardValue ? textBoardMarkers[boardValue] : "mainboard";
    if (!board) {
      rowCount++;
      yield invalidRow(record.rowNumber, raw, "invalid-board", `Unsupported board ${JSON.stringify(rawValues.board)}.`);
      continue;
    }
    const finishText = rawValues.finish?.toLocaleLowerCase("en-US");
    const finish = finishText ? parseFinish(finishText) : undefined;
    if (finishText && !finish) {
      rowCount++;
      yield invalidRow(
        record.rowNumber,
        raw,
        "invalid-finish",
        `Unsupported finish ${JSON.stringify(rawValues.finish)}.`,
      );
      continue;
    }
    const setCode = rawValues.set_code?.toLocaleLowerCase("en-US");
    const collectorNumber = rawValues.collector_number;
    if (Boolean(setCode) !== Boolean(collectorNumber)) {
      rowCount++;
      yield invalidRow(
        record.rowNumber,
        raw,
        "incomplete-printing-reference",
        "Set code and collector number must appear together.",
      );
      continue;
    }
    rowCount++;
    yield resolveRow(
      connection,
      record.rowNumber,
      raw,
      {
        board,
        quantity: Number(rawValues.quantity),
        name: rawValues.name ?? "",
        ...(setCode && collectorNumber ? { setCode, collectorNumber } : {}),
        ...(rawValues.scryfall_id ? { scryfallId: rawValues.scryfall_id } : {}),
        ...(finish ? { finish } : {}),
      },
      context,
      timings,
    );
  }
}

function resolveReferenceMemoized(
  connection: DatabaseConnection,
  reference: { oracleId?: string; printingId?: string; name?: string },
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): CatalogResolution {
  const key = `${reference.oracleId ?? ""}\0${reference.printingId ?? ""}\0${reference.name?.trim() ?? ""}`;
  const cached = context.resolutions.get(key);
  if (cached) return cached;
  const startedAt = performance.now();
  const resolution = resolvePaperCatalogReference(connection, reference);
  if (timings) {
    timings.catalogResolutionMs += performance.now() - startedAt;
    timings.uniqueCatalogResolutions++;
  }
  context.resolutions.set(key, resolution);
  return resolution;
}

function printingSupportsFinish(connection: DatabaseConnection, printingId: string, finish: Finish): boolean {
  return Boolean(
    connection.sqlite
      .prepare("SELECT 1 FROM printing_finishes WHERE printing_id = ? AND finish = ?")
      .get(printingId, finish),
  );
}

/**
 * Prefer the least expensive priced paper nonfoil; otherwise use the Cards-tab
 * representative. An unsupported finish never selects a different printing.
 */
function defaultPrintingMemoized(
  connection: DatabaseConnection,
  oracleId: string,
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): CatalogRepresentativeSelection {
  const cached = context.defaultPrintings.get(oracleId);
  if (cached) return cached;
  const startedAt = performance.now();
  const fallback = selectCatalogRepresentativePrinting(connection, { oracleId, paperOnly: true });
  const browser = getPrintingBrowser(connection, { oracleId }, { languages: [], finishes: ["nonfoil"] });
  const priced =
    browser.state === "resolved"
      ? browser.variants.find((variant) => variant.eligible && variant.comparisonPrice.state === "known")
      : undefined;
  const selection: CatalogRepresentativeSelection = priced
    ? {
        state: "selected",
        policy: fallback.policy,
        requestedLanguage: fallback.requestedLanguage,
        languageDefaulted: fallback.languageDefaulted,
        printingId: priced.printingId,
        setCode: priced.setCode,
        collectorNumber: priced.collectorNumber,
        language: priced.language,
      }
    : fallback;
  if (timings) timings.printingLookupMs += performance.now() - startedAt;
  context.defaultPrintings.set(oracleId, selection);
  return selection;
}

function resolveFuzzyNameMemoized(
  connection: DatabaseConnection,
  name: string,
  context: DeckFileImportContext,
): CatalogResolution {
  const key = `fuzzy\0${normalizeCatalogName(name)}`;
  const cached = context.resolutions.get(key);
  if (cached) return cached;
  const lookup = (context.fuzzyLookup ??= createFuzzyCanonicalNameLookup(connection));
  const matches = lookup(name);
  const resolution: CatalogResolution =
    matches.length === 1
      ? resolvePaperCatalogReference(connection, { oracleId: matches[0]!.oracleId })
      : { state: "unresolved", reason: "name-not-found" };
  context.resolutions.set(key, resolution);
  return resolution;
}

function resolveRow(
  connection: DatabaseConnection,
  lineNumber: number,
  raw: string,
  value: DeckFileImportValue,
  context: DeckFileImportContext,
  timings?: DeckFileImportTimings,
): DeckFileImportRow {
  if (!Number.isSafeInteger(value.quantity) || value.quantity < 1 || value.quantity > 10_000)
    return invalidRow(
      lineNumber,
      raw,
      "invalid-quantity",
      "Quantity must be a positive integer no greater than 10,000.",
    );
  if (!value.name || value.name.length > 500)
    return invalidRow(lineNumber, raw, "invalid-name", "Card name must contain 1 through 500 characters.");
  if (
    value.scryfallId &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.scryfallId)
  )
    return invalidRow(lineNumber, raw, "invalid-scryfall-id", "Scryfall ID must be a UUID.");
  if (value.setCode && !/^[a-z0-9]{1,16}$/.test(value.setCode))
    return invalidRow(lineNumber, raw, "invalid-set-code", "Set code must contain 1 through 16 letters or digits.");
  if (value.collectorNumber && value.collectorNumber.length > 100)
    return invalidRow(lineNumber, raw, "invalid-collector-number", "Collector number is too long.");

  let printingIds: string[] = [];
  let digitalOnly = false;
  if (value.scryfallId) printingIds = [value.scryfallId];
  else if (value.setCode && value.collectorNumber) {
    const lookupStartedAt = performance.now();
    printingIds = (
      connection.sqlite
        .prepare(`
      SELECT DISTINCT printing.printing_id
      FROM printings printing
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND printing.set_code = ?
        AND printing.collector_number = ?
        AND printing.language = 'en'
        AND instr(printing.games_json, '"paper"') > 0
      ORDER BY printing.printing_id
    `)
        .all(value.setCode, value.collectorNumber) as Array<{ printing_id: string }>
    ).map((row) => row.printing_id);
    if (printingIds.length === 0) {
      digitalOnly = Boolean(
        connection.sqlite
          .prepare(`
        SELECT 1 FROM printings printing
        JOIN source_snapshots source ON source.id = printing.source_snapshot_id
        WHERE source.status = 'active' AND printing.set_code = ?
          AND printing.collector_number = ? AND printing.language = 'en'
          AND instr(printing.games_json, '"paper"') = 0
        LIMIT 1
      `)
          .get(value.setCode, value.collectorNumber),
      );
    }
    if (timings) timings.printingLookupMs += performance.now() - lookupStartedAt;
  }
  if (printingIds.length > 0) {
    const candidates: DeckFileImportCandidate[] = [];
    for (const printingId of printingIds) {
      const reference = resolveReferenceMemoized(connection, { printingId, name: value.name }, context, timings);
      if (reference.state === "conflict")
        return invalidRow(lineNumber, raw, "printing-name-conflict", reference.detail);
      if (reference.state !== "resolved") continue;
      const detailStartedAt = performance.now();
      const details = connection.sqlite
        .prepare("SELECT set_code, collector_number, language FROM printings WHERE printing_id = ?")
        .get(printingId) as { set_code: string; collector_number: string; language: string } | undefined;
      if (timings) timings.printingDetailMs += performance.now() - detailStartedAt;
      if (
        !details ||
        (value.setCode && details.set_code.toLocaleLowerCase("en-US") !== value.setCode) ||
        (value.collectorNumber && details.collector_number !== value.collectorNumber)
      )
        return invalidRow(
          lineNumber,
          raw,
          "printing-detail-conflict",
          "Supplied printing details do not agree with the catalog printing.",
        );
      const snapshotStartedAt = performance.now();
      const sourceSnapshotId = activeSnapshotId(connection);
      if (timings) timings.snapshotLookupMs += performance.now() - snapshotStartedAt;
      candidates.push({
        oracleId: reference.oracleId.state === "known" ? reference.oracleId.value : "",
        canonicalName: reference.canonicalName,
        matchedName: value.name,
        matchKind: "primary",
        sourceSnapshotId,
        printingId,
        setCode: details.set_code,
        collectorNumber: details.collector_number,
        language: details.language,
      });
    }
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      if (!candidate.oracleId)
        return {
          lineNumber,
          raw,
          state: "unresolved",
          value,
          resolution: { state: "unresolved", reason: "printing-has-no-oracle-identity" },
        };
      const finishStartedAt = performance.now();
      const finishAvailable = !value.finish || printingSupportsFinish(connection, candidate.printingId!, value.finish);
      if (timings) timings.finishValidationMs += performance.now() - finishStartedAt;
      if (!finishAvailable)
        return invalidRow(
          lineNumber,
          raw,
          "finish-not-available",
          "The selected finish is not listed for this exact printing.",
        );
      return {
        lineNumber,
        raw,
        state: "matched",
        value,
        resolution: {
          state: "matched",
          oracleId: { state: "known", value: candidate.oracleId },
          canonicalName: candidate.canonicalName,
          printingId: candidate.printingId,
          ...(value.finish ? { finish: value.finish } : {}),
        },
      };
    }
    if (candidates.length > 1)
      return {
        lineNumber,
        raw,
        state: "ambiguous",
        value,
        resolution: { state: "ambiguous", reason: "printing-reference-matches-multiple-printings", candidates },
      };
    if (value.scryfallId)
      return {
        lineNumber,
        raw,
        state: "unresolved",
        value,
        resolution: { state: "unresolved", reason: "printing-id-not-found" },
      };
  } else if (value.scryfallId || (value.setCode && !digitalOnly)) {
    return {
      lineNumber,
      raw,
      state: "unresolved",
      value,
      resolution: { state: "unresolved", reason: "printing-reference-not-found" },
    };
  }

  const nameMatch = resolveReferenceMemoized(connection, { name: value.name }, context, timings);
  if (
    digitalOnly &&
    (nameMatch.state !== "resolved" ||
      nameMatch.oracleId.state !== "known" ||
      defaultPrintingMemoized(connection, nameMatch.oracleId.value, context, timings).state !== "selected")
  ) {
    return {
      lineNumber,
      raw,
      state: "unresolved",
      value,
      resolution: { state: "unresolved", reason: "printing-reference-not-found" },
    };
  }
  if (nameMatch.state === "resolved") {
    const aliasPrintingId = digitalOnly ? undefined : nameMatch.printingId;
    // A printed-name alias names one printing, but a finish marker it cannot
    // offer must leave the row Oracle-only rather than lock a different finish.
    const keepsAliasPrinting =
      !aliasPrintingId || !value.finish || printingSupportsFinish(connection, aliasPrintingId, value.finish);
    const defaultPrinting =
      nameMatch.oracleId.state === "known" && !aliasPrintingId
        ? defaultPrintingMemoized(connection, nameMatch.oracleId.value, context, timings)
        : undefined;
    // The Cards default is chosen without the finish. A finish it cannot offer
    // leaves the row Oracle-only instead of locking a different printing.
    const keepsDefaultPrinting =
      defaultPrinting?.state === "selected" &&
      (!value.finish || printingSupportsFinish(connection, defaultPrinting.printingId, value.finish));
    const printingId = keepsAliasPrinting
      ? (aliasPrintingId ?? (keepsDefaultPrinting ? defaultPrinting?.printingId : undefined))
      : undefined;
    const finish =
      printingId && value.finish && (aliasPrintingId ? keepsAliasPrinting : keepsDefaultPrinting)
        ? value.finish
        : undefined;
    return {
      lineNumber,
      raw,
      state: nameMatch.oracleId.state === "known" ? "matched" : "unresolved",
      value,
      ...(digitalOnly ? { digitalPrintingReplaced: true } : {}),
      resolution: {
        state: nameMatch.oracleId.state === "known" ? "matched" : "unresolved",
        ...(nameMatch.oracleId.state === "known"
          ? {
              oracleId: nameMatch.oracleId,
              canonicalName: nameMatch.canonicalName,
              ...(printingId ? { printingId } : {}),
              ...(finish ? { finish } : {}),
              ...(aliasPrintingId ? { imagePrintingId: aliasPrintingId } : {}),
            }
          : { reason: nameMatch.oracleId.reason }),
      } as DeckFileImportResolution,
    };
  }
  if (nameMatch.state === "ambiguous")
    return {
      lineNumber,
      raw,
      state: "ambiguous",
      value,
      resolution: {
        state: "ambiguous",
        reason: nameMatch.reason,
        candidates: nameMatch.candidates.map((candidate) => ({ ...candidate })),
      },
    };
  if (nameMatch.reason === "name-not-found") {
    // One close spelling is accepted; zero or several stay an explicit error.
    const fuzzy = resolveFuzzyNameMemoized(connection, value.name, context);
    if (fuzzy.state === "resolved" && fuzzy.oracleId.state === "known") {
      const matchedValue = { ...value, name: fuzzy.canonicalName };
      const defaultPrinting = defaultPrintingMemoized(connection, fuzzy.oracleId.value, context, timings);
      const printingId =
        defaultPrinting.state === "selected" &&
        (!value.finish || printingSupportsFinish(connection, defaultPrinting.printingId, value.finish))
          ? defaultPrinting.printingId
          : undefined;
      return {
        lineNumber,
        raw,
        state: "matched",
        value: matchedValue,
        resolution: {
          state: "matched",
          oracleId: fuzzy.oracleId,
          canonicalName: fuzzy.canonicalName,
          adaptedFrom: value.name,
          ...(printingId ? { printingId } : {}),
          ...(printingId && value.finish ? { finish: value.finish } : {}),
        },
      };
    }
  }
  return {
    lineNumber,
    raw,
    state: "unresolved",
    value,
    resolution: { state: "unresolved", reason: nameMatch.state === "unresolved" ? nameMatch.reason : nameMatch.reason },
  };
}

export function prepareDeckFileImport(
  connection: DatabaseConnection,
  input: PrepareDeckFileImportInput,
  cachedPreview?: DeckFileImportPreview,
): DeckDocument {
  // A cached preview is a bounded process-memory reuse of the earlier
  // deterministic review (D080). It must match the submitted source hash, the
  // active snapshot, and the requested format; otherwise the caller re-runs the
  // full preview below. This is an optimization, never a substitute for the
  // validation that follows.
  const preview =
    cachedPreview ?? previewDeckFileImport(connection, input.content, input.format, undefined, input.deckFormat);
  if (preview.format !== input.format)
    throw new DeckConflictError("Deck file format changed after preview; review it again.");
  if (preview.sourceContentSha256 !== input.sourceContentSha256)
    throw new DeckConflictError("Deck file changed after preview; review it again.");
  if (preview.state === "invalid") throw new Error("Invalid deck file cannot be applied.");
  if (activeSnapshotId(connection) !== input.expectedCatalogSnapshotId)
    throw new DeckConflictError("Catalog changed after preview; review the deck file again.");
  const choices = new Map<number, DeckFileReviewChoice>();
  for (const choice of input.choices) {
    if (!Number.isSafeInteger(choice.lineNumber) || choice.lineNumber < 1 || choices.has(choice.lineNumber))
      throw new Error("Each review choice must identify one unique source row.");
    choices.set(choice.lineNumber, choice);
  }
  const entries = preview.rows.map((row) => {
    if (!row.resolution) throw new Error(`Deck row ${row.lineNumber} cannot be applied.`);
    const choice = choices.get(row.lineNumber);
    if (row.resolution.state === "invalid") {
      // Per-line failures are skipped and reported; a structural failure was
      // already refused above. A caller cannot attach a choice to a failed row.
      if (choice) throw new Error(`Deck row ${row.lineNumber} is invalid and cannot receive a review choice.`);
      return null;
    }
    if (!row.value) throw new Error(`Deck row ${row.lineNumber} cannot be applied.`);
    if (row.resolution.state === "matched") {
      if (choice || row.resolution.oracleId.state !== "known")
        throw new Error(`Deck row ${row.lineNumber} has an invalid review choice.`);
      return makeEntry(
        row,
        input.createEntryId(),
        row.resolution.oracleId.value,
        row.resolution.printingId,
        row.resolution.finish,
      );
    }
    if (row.resolution.state === "ambiguous") {
      if (!choice) throw new Error(`Deck row ${row.lineNumber} needs an explicit identity or printing choice.`);
      if (choice.state === "unresolved")
        return {
          entryId: input.createEntryId(),
          board: row.value.board,
          quantity: row.value.quantity,
          name: row.value.name,
          identity: {
            state: "unknown" as const,
            unresolvedId: unresolvedDeckIdentityIdSchema.parse(input.createUnresolvedId()),
            reason: "unresolved" as const,
            detail: row.resolution.reason,
          },
          printing: { state: "unlocked" as const },
        };
      if (choice.state === "known") {
        if (row.value.scryfallId || row.value.setCode)
          throw new Error(`Deck row ${row.lineNumber} needs an exact printing choice.`);
        const candidate = row.resolution.candidates.find((item) => item.oracleId === choice.oracleId);
        if (!candidate || !candidate.oracleId)
          throw new Error(`Deck row ${row.lineNumber} choice is not one of the candidates.`);
        return makeEntry(row, input.createEntryId(), candidate.oracleId);
      }
      if (choice.state === "printing") {
        if (!row.value.scryfallId && !row.value.setCode)
          throw new Error(`Deck row ${row.lineNumber} needs an Oracle identity choice, not a printing lock.`);
        const candidate = row.resolution.candidates.find((item) => item.printingId === choice.printingId);
        if (!candidate?.oracleId)
          throw new Error(`Deck row ${row.lineNumber} printing choice is not one of the candidates.`);
        return makeEntry(row, input.createEntryId(), candidate.oracleId, candidate.printingId, row.value.finish);
      }
      throw new Error(`Deck row ${row.lineNumber} needs a known candidate choice.`);
    }
    if (row.resolution.state === "unresolved") {
      // ManaBox-style deck import: an unmatched name is left out and reported,
      // never guessed. A caller may still ask to keep it as an explicit unknown.
      if (!choice) return null;
      if (choice.state !== "unresolved")
        throw new Error(`Deck row ${row.lineNumber} needs an explicit unresolved choice.`);
      return {
        entryId: input.createEntryId(),
        board: row.value.board,
        quantity: row.value.quantity,
        name: row.value.name,
        identity: {
          state: "unknown" as const,
          unresolvedId: unresolvedDeckIdentityIdSchema.parse(input.createUnresolvedId()),
          reason: "unresolved" as const,
          detail: row.resolution.reason,
        },
        printing: { state: "unlocked" as const },
      };
    }
    throw new Error(`Deck row ${row.lineNumber} is invalid and cannot be applied.`);
  });
  const appliedEntries = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  for (const line of choices.keys())
    if (!preview.rows.some((row) => row.lineNumber === line))
      throw new Error(`Review choice refers to missing row ${line}.`);
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: input.deckId,
    createdAt: input.deckCreatedAt,
    version: {
      versionId: input.versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: input.versionCreatedAt,
      title: input.title,
      format: input.deckFormat ?? "commander-paper-multiplayer",
      notes: input.notes,
      preferences: input.preferences,
      entries: appliedEntries,
      tokens: [],
    },
  });
}

type DeckLine = z.input<typeof deckEntrySchema>;

/** Add imported lines to the existing deck: matching lines gain quantity, others append. */
export function mergeDeckFileImportEntries(existing: DeckEntry[], imported: DeckLine[]): DeckLine[] {
  const entries: DeckLine[] = existing.map((entry) => ({ ...entry }));
  for (const entry of imported) {
    const matching = entries.find(
      (candidate) =>
        candidate.board === entry.board &&
        sameIdentity(candidate, entry) &&
        printingKey(candidate.printing) === printingKey(entry.printing),
    );
    if (!matching) {
      entries.push(entry);
      continue;
    }
    const quantity = matching.quantity + entry.quantity;
    if (quantity > 10_000) throw new Error("Adding these cards would exceed the 10,000-copy limit for one deck line.");
    matching.quantity = quantity;
  }
  return entries;
}

function sameIdentity(left: DeckLine, right: DeckLine): boolean {
  if (left.identity.state !== right.identity.state) return false;
  if (left.identity.state === "known" && right.identity.state === "known")
    return left.identity.oracleId === right.identity.oracleId;
  if (left.identity.state === "unknown" && right.identity.state === "unknown")
    return left.name.toLocaleLowerCase("en-US") === right.name.toLocaleLowerCase("en-US");
  return false;
}

function printingKey(printing: DeckLine["printing"]): string {
  if (printing.state === "unlocked") return "unlocked";
  return `${printing.printingId}|${printing.finish.state}|${printing.finish.state === "exact" ? printing.finish.value : ""}`;
}

export function exportManaBoxDeckText(
  connection: DatabaseConnection,
  document: DeckDocument,
  options: { includePrintings?: boolean } = {},
): string {
  const entries = document.version.entries;
  const unsupported = entries.find((entry) => !["commander", "mainboard", "sideboard"].includes(entry.board));
  if (unsupported)
    throw new Error(
      `This text format cannot preserve the ${unsupported.board} board; export is unavailable for this deck.`,
    );
  const unknown = entries.find((entry) => entry.identity.state !== "known");
  if (unknown) throw new Error("Resolve every unknown card identity before exporting this deck as a text decklist.");

  if (options.includePrintings !== false) assertKnownExportFinishes(connection, entries);

  const render = (entry: DeckDocument["version"]["entries"][number]): string => {
    if (entry.name.includes("\n") || entry.name.includes("\r"))
      throw new Error("A card name cannot be represented on one text export row.");
    let printingText = "";
    let finishText = "";
    if (options.includePrintings !== false && entry.printing.state === "printing") {
      if (entry.identity.state !== "known") throw new Error("An unknown identity cannot have an exact printing lock.");
      const reference = activePaperPrintingReference(connection, entry.printing.printingId, entry.identity.oracleId);
      if (!reference) throw new Error("An exact deck printing is no longer available in the active paper catalog.");
      printingText = ` (${reference.set_code.toLocaleUpperCase("en-US")}) ${reference.collector_number}`;
      const finish = exportFinish(connection, entry.printing);
      if (finish === "foil") finishText = " *F*";
      else if (finish === "etched") finishText = " *E*";
    }
    return `${entry.quantity} ${entry.name}${printingText}${finishText}`;
  };

  const byBoard = (board: DeckBoard) => entries.filter((entry) => entry.board === board).map(render);
  const commander = byBoard("commander");
  const mainboard = byBoard("mainboard");
  const sideboard = byBoard("sideboard");
  const lines = ["// COMMANDER", ...commander];
  if (mainboard.length) lines.push("", ...mainboard);
  if (sideboard.length) lines.push("", "// SIDEBOARD", ...sideboard);
  return `${lines.join("\n")}\n`;
}

// RFC 4180 records separated by CRLF (the collection text export also uses
// CRLF). `previewDeckFileImport` accepts CRLF and LF alike, so this stays a
// readable file in spreadsheet tools without breaking the round trip.
export function exportDeckCsv(
  connection: DatabaseConnection,
  document: DeckDocument,
  options: { includePrintings?: boolean } = {},
): string {
  const includePrintings = options.includePrintings !== false;
  if (includePrintings) assertKnownExportFinishes(connection, document.version.entries);
  const header = includePrintings
    ? ["quantity", "name", "board", "set_code", "collector_number", "scryfall_id", "finish"]
    : ["quantity", "name", "board"];
  const rows = [header.join(",")];
  for (const entry of document.version.entries) {
    if (entry.name.includes("\n") || entry.name.includes("\r"))
      throw new Error("A card name cannot be represented on one CSV export row.");
    const fields = [String(entry.quantity), entry.name, entry.board];
    if (includePrintings) {
      let setCode = "";
      let collectorNumber = "";
      let scryfallId = "";
      let finish = "";
      if (entry.printing.state === "printing") {
        if (entry.identity.state !== "known")
          throw new Error("An unknown identity cannot have an exact printing lock.");
        const reference = activePaperPrintingReference(connection, entry.printing.printingId, entry.identity.oracleId);
        if (!reference) throw new Error("An exact deck printing is no longer available in the active paper catalog.");
        // The importer lowercases set codes, and the TXT export uppercases only
        // for display; canonical CSV keeps the catalog's lowercase form.
        setCode = reference.set_code.toLocaleLowerCase("en-US");
        collectorNumber = reference.collector_number;
        scryfallId = entry.printing.printingId;
        if (entry.printing.finish.state === "exact") finish = entry.printing.finish.value;
      }
      fields.push(setCode, collectorNumber, scryfallId, finish);
    }
    rows.push(fields.map(csvField).join(","));
  }
  return `${rows.join("\r\n")}\r\n`;
}

function exportFinish(
  connection: DatabaseConnection,
  printing: Extract<DeckLine["printing"], { state: "printing" }>,
): Finish | undefined {
  if (printing.finish.state === "exact") return printing.finish.value;
  const rows = connection.sqlite
    .prepare("SELECT finish FROM printing_finishes WHERE printing_id = ?")
    .all(printing.printingId) as { finish: Finish }[];
  return (["nonfoil", "foil", "etched"] as const).find((finish) => rows.some((row) => row.finish === finish));
}

function assertKnownExportFinishes(connection: DatabaseConnection, entries: DeckDocument["version"]["entries"]): void {
  const names = [
    ...new Set(
      entries
        .filter((entry) => entry.printing.state === "printing" && !exportFinish(connection, entry.printing))
        .map((entry) => entry.name),
    ),
  ];
  if (names.length)
    throw new Error(`Cannot determine a finish for: ${names.join(", ")}. Export without printings instead.`);
}

function activePaperPrintingReference(
  connection: DatabaseConnection,
  printingId: string,
  oracleId: string,
): { set_code: string; collector_number: string } | undefined {
  return connection.sqlite
    .prepare(`
    SELECT printing.set_code, printing.collector_number
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    WHERE printing.printing_id = ? AND printing.oracle_id = ? AND source.status = 'active'
      AND printing.language = 'en' AND instr(printing.games_json, '"paper"') > 0
  `)
    .get(printingId, oracleId) as { set_code: string; collector_number: string } | undefined;
}

function makeEntry(row: DeckFileImportRow, entryId: string, oracleId: string, printingId?: string, finish?: Finish) {
  return {
    entryId,
    board: row.value!.board,
    quantity: row.value!.quantity,
    name: row.value!.name,
    identity: { state: "known" as const, oracleId },
    printing: printingId
      ? {
          state: "printing" as const,
          printingId,
          finish: finish ? { state: "exact" as const, value: finish } : { state: "any" as const },
        }
      : { state: "unlocked" as const },
  };
}

function activeSnapshotId(connection: DatabaseConnection): string {
  const active = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as
    | { id: string }
    | undefined;
  return active?.id ?? "";
}

function normalizeHeader(value: string): string {
  const normalized = value
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[\s-]+/g, "_");
  return csvAliases[normalized] ?? normalized;
}

function parseFinish(value: string): Finish | undefined {
  if (["normal", "nonfoil", "false", "no"].includes(value)) return "nonfoil";
  if (["foil", "true", "yes", "*f*"].includes(value)) return "foil";
  if (value === "etched") return "etched";
  return undefined;
}

function invalidRow(lineNumber: number, raw: string, reason: string, detail: string): DeckFileImportRow {
  return { lineNumber, raw, state: "invalid", resolution: { state: "invalid", reason, detail } };
}

function applyCommanderFallback(
  connection: DatabaseConnection,
  preview: DeckFileImportPreview,
  deckFormat?: DeckDocument["version"]["format"],
  explicitCommanderSection?: boolean,
): DeckFileImportPreview {
  preview.notes = [];
  if (explicitCommanderSection) return preview;
  const first = preview.rows[0];
  if (
    deckFormat !== "commander-paper-multiplayer" ||
    preview.rows.some((row) => row.value?.board === "commander") ||
    !preview.rows.some((row) => row.value?.board === "mainboard")
  )
    return preview;
  if (
    first?.value?.board === "mainboard" &&
    first.value.quantity === 1 &&
    first.resolution?.state === "matched" &&
    first.resolution.oracleId.state === "known"
  ) {
    const facts = readActiveCommanderCatalogFacts(connection, [first.resolution.oracleId.value]);
    if (facts.state === "available" && facts.projections[0]) {
      const eligibility = commanderCardFactsFromCatalogProjection(facts.projections[0]).commanderEligibility;
      if (eligibility.state === "known" && eligibility.value) {
        first.value.board = "commander";
        preview.notes.push(
          `No commander was marked; the first line (${first.resolution.canonicalName}) was set as the commander.`,
        );
        return preview;
      }
    }
  }
  preview.notes.push(
    "No commander was marked and the first line is not a legal commander. Everything was imported to the mainboard; set the commander in the deck.",
  );
  return preview;
}

function summarize(
  format: DeckFileFormat,
  sourceContentSha256: string,
  sourceBytes: number,
  rows: DeckFileImportRow[],
): DeckFileImportPreview {
  const parsed = rows.filter((row) => row.value);
  const matched = rows.filter((row) => row.state === "matched");
  const needsReview = rows.filter((row) => row.state === "ambiguous" || row.state === "unresolved");
  const invalid = rows.filter((row) => row.state === "invalid");
  // Only a structural source failure blocks the file. Every other invalid row
  // is a per-line failure the user sees in the result and the deck skips.
  const blocking = invalid.some(
    (row) => row.resolution?.state === "invalid" && isDeckFileBlockingInvalidReason(row.resolution.reason),
  );
  const failed = rows.filter((row) => row.state === "invalid" || row.state === "unresolved");
  return {
    format,
    sourceContentSha256,
    sourceBytes,
    state: blocking ? "invalid" : needsReview.length || failed.length ? "needs-review" : "ready",
    rows,
    summary: {
      sourceRows: rows.length,
      parsedQuantity: parsed.reduce((sum, row) => sum + (row.value?.quantity ?? 0), 0),
      matchedRows: matched.length,
      matchedQuantity: matched.reduce((sum, row) => sum + (row.value?.quantity ?? 0), 0),
      ambiguousRows: rows.filter((row) => row.state === "ambiguous").length,
      unresolvedRows: rows.filter((row) => row.state === "unresolved").length,
      invalidRows: invalid.length,
      reviewQuantity: needsReview.reduce((sum, row) => sum + (row.value?.quantity ?? 0), 0),
    },
  };
}
