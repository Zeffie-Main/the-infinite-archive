import { DeckConflictError } from "./deck-conflict-error.js";
import { createHash } from "node:crypto";
import { type DeckBoard, deckBoardSchema } from "@mtg-tool/shared";
import {
  deckDocumentSchema,
  unresolvedDeckIdentityIdSchema,
  type DeckDocument,
  type DeckPreferenceSnapshot,
} from "@mtg-tool/shared";
import {
  type CatalogResolution,
  type CatalogSearchMatch,
  resolveCatalogReference,
  resolvePaperCatalogReference,
} from "./catalog-search.js";
import type { DatabaseConnection } from "./database.js";
import { splitPrintingReference } from "./deck-file-import.js";

export const MAX_PLAINTEXT_DECK_BYTES = 2 * 1024 * 1024;
export const MAX_PLAINTEXT_DECK_LINES = 20_000;

export interface PlaintextDeckImportCandidate {
  oracleId: string;
  canonicalName: string;
  matchedName: string;
  matchKind: CatalogSearchMatch["matchKind"];
  sourceSnapshotId: string;
}

export type PlaintextDeckImportResolution =
  | {
      state: "matched";
      oracleId: { state: "known"; value: string } | { state: "unknown"; reason: string };
      canonicalName: string;
      printingId?: string;
    }
  | {
      state: "ambiguous";
      reason: string;
      candidates: PlaintextDeckImportCandidate[];
    }
  | {
      state: "unresolved";
      reason: string;
    }
  | {
      state: "invalid";
      reason: string;
      detail: string;
    };

export interface PlaintextDeckImportValue {
  board: DeckBoard;
  quantity: number;
  name: string;
}

export interface PlaintextDeckImportRow {
  lineNumber: number;
  raw: string;
  state: "matched" | "ambiguous" | "unresolved" | "invalid";
  value?: PlaintextDeckImportValue;
  resolution?: PlaintextDeckImportResolution;
}

export interface PlaintextDeckImportPreview {
  format: "plaintext-deck-v1";
  sourceContentSha256: string;
  sourceBytes: number;
  state: "ready" | "needs-review" | "invalid";
  rows: PlaintextDeckImportRow[];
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

export type PlaintextDeckImportReviewChoice =
  | { lineNumber: number; state: "known"; oracleId: string }
  | { lineNumber: number; state: "unresolved" };

export interface PreparePlaintextDeckDocumentInput {
  text: string;
  sourceContentSha256: string;
  expectedCatalogSnapshotId: string;
  choices: PlaintextDeckImportReviewChoice[];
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

const boardHeaders: Record<string, DeckBoard> = {
  commander: "commander",
  mainboard: "mainboard",
  companion: "companion",
  considering: "considering",
  maybeboard: "maybeboard",
};

export function previewPlaintextDeckImport(connection: DatabaseConnection, input: string): PlaintextDeckImportPreview {
  const sourceBytes = Buffer.byteLength(input, "utf8");
  const sourceContentSha256 = createHash("sha256").update(input, "utf8").digest("hex");
  if (sourceBytes > MAX_PLAINTEXT_DECK_BYTES) {
    return invalidPreview(sourceContentSha256, sourceBytes, "Deck text exceeds the 2 MiB import limit.");
  }

  let board: DeckBoard = "mainboard";
  const rows: PlaintextDeckImportRow[] = [];
  const lines = input.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  for (const [index, raw] of lines.entries()) {
    const lineNumber = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // "// COMMANDER" (as in plain-text exports) works like "[commander]"; other "//" lines are comments.
    const slashSection = /^\/\/\s*(.*)$/.exec(trimmed);
    const boardNames: readonly string[] = deckBoardSchema.options;
    if (slashSection && !boardNames.includes(slashSection[1]!.trim().toLocaleLowerCase("en-US"))) continue;
    if (rows.length >= MAX_PLAINTEXT_DECK_LINES) {
      rows.push({
        lineNumber,
        raw,
        state: "invalid",
        resolution: {
          state: "invalid",
          reason: "too-many-lines",
          detail: `Deck text exceeds the ${MAX_PLAINTEXT_DECK_LINES.toLocaleString("en-US")} non-comment line limit.`,
        },
      });
      break;
    }

    const header = slashSection ?? /^\[([^\]]+)]$/.exec(trimmed);
    if (header) {
      const nextBoard = boardHeaders[header[1]!.trim().toLocaleLowerCase("en-US")];
      if (nextBoard) {
        board = nextBoard;
      } else {
        rows.push({
          lineNumber,
          raw,
          state: "invalid",
          resolution: {
            state: "invalid",
            reason: "unsupported-section",
            detail: `Unsupported deck section ${JSON.stringify(header[1]!.trim())}.`,
          },
        });
      }
      continue;
    }

    const parsed = /^(\d+)(?:\s*[xX])?\s+(.+)$/.exec(trimmed);
    if (!parsed) {
      rows.push(
        invalidRow(
          lineNumber,
          raw,
          "invalid-line",
          "Expected a positive quantity, optional x, whitespace, and a card name.",
        ),
      );
      continue;
    }
    const quantity = Number(parsed[1]);
    const name = parsed[2]!.trim();
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
      rows.push(
        invalidRow(lineNumber, raw, "invalid-quantity", "Quantity must be a positive integer no greater than 10,000."),
      );
      continue;
    }
    if (!name || name.length > 500) {
      rows.push(invalidRow(lineNumber, raw, "invalid-name", "Card name must contain 1 through 500 characters."));
      continue;
    }

    const { name: cardName, setCode, collectorNumber } = splitPrintingReference(name);
    const value = { board, quantity, name: cardName };
    const resolution = setCode
      ? resolvePrintingLine(connection, cardName, setCode, collectorNumber!)
      : mapCatalogResolution(resolvePaperCatalogReference(connection, { name }));
    rows.push({ lineNumber, raw, state: resolution.state, value, resolution });
  }

  return summarizePreview(sourceContentSha256, sourceBytes, rows);
}

export function preparePlaintextDeckDocument(
  connection: DatabaseConnection,
  input: PreparePlaintextDeckDocumentInput,
): DeckDocument {
  const preview = previewPlaintextDeckImport(connection, input.text);
  if (preview.sourceContentSha256 !== input.sourceContentSha256) {
    throw new DeckConflictError("Deck text changed after preview; review it again.");
  }
  if (preview.state === "invalid") {
    throw new Error("Invalid deck text cannot be applied.");
  }
  const activeSnapshot = connection.sqlite
    .prepare(`
    SELECT id FROM source_snapshots WHERE status = 'active'
  `)
    .get() as { id: string } | undefined;
  if (!activeSnapshot || activeSnapshot.id !== input.expectedCatalogSnapshotId) {
    throw new DeckConflictError("Catalog changed after preview; review the deck text again.");
  }

  const choices = new Map<number, PlaintextDeckImportReviewChoice>();
  for (const choice of input.choices) {
    if (!Number.isSafeInteger(choice.lineNumber) || choice.lineNumber < 1 || choices.has(choice.lineNumber)) {
      throw new Error("Each deck review choice must identify one unique source line.");
    }
    choices.set(choice.lineNumber, choice);
  }

  const entries = preview.rows.map((row) => {
    if (!row.value || !row.resolution) {
      throw new Error(`Deck line ${row.lineNumber} cannot be applied.`);
    }
    const choice = choices.get(row.lineNumber);
    const entryId = input.createEntryId();
    if (row.resolution.state === "matched") {
      if (choice)
        throw new Error(`Deck line ${row.lineNumber} is already resolved and cannot receive a review choice.`);
      if (row.resolution.oracleId.state !== "known") {
        throw new Error(`Deck line ${row.lineNumber} has no known Oracle identity and needs review.`);
      }
      return {
        entryId,
        board: row.value.board,
        quantity: row.value.quantity,
        name: row.value.name,
        identity: { state: "known" as const, oracleId: row.resolution.oracleId.value },
        printing: row.resolution.printingId
          ? { state: "printing" as const, printingId: row.resolution.printingId, finish: { state: "any" as const } }
          : { state: "unlocked" as const },
      };
    }
    if (row.resolution.state === "ambiguous") {
      if (!choice || choice.state !== "known") {
        throw new Error(`Deck line ${row.lineNumber} needs an explicit Oracle identity choice.`);
      }
      if (!row.resolution.candidates.some((candidate) => candidate.oracleId === choice.oracleId)) {
        throw new Error(`Deck line ${row.lineNumber} choice is not one of the preview candidates.`);
      }
      return {
        entryId,
        board: row.value.board,
        quantity: row.value.quantity,
        name: row.value.name,
        identity: { state: "known" as const, oracleId: choice.oracleId },
        printing: { state: "unlocked" as const },
      };
    }
    if (row.resolution.state === "unresolved") {
      if (!choice || choice.state !== "unresolved") {
        throw new Error(`Deck line ${row.lineNumber} needs an explicit unresolved choice.`);
      }
      return {
        entryId,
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
    throw new Error(`Deck line ${row.lineNumber} is invalid and cannot be applied.`);
  });

  for (const lineNumber of choices.keys()) {
    if (!preview.rows.some((row) => row.lineNumber === lineNumber)) {
      throw new Error(`Deck review choice refers to missing line ${lineNumber}.`);
    }
  }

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
      format: "commander-paper-multiplayer",
      notes: input.notes,
      preferences: input.preferences,
      entries,
      tokens: [],
    },
  });
}

function invalidRow(lineNumber: number, raw: string, reason: string, detail: string): PlaintextDeckImportRow {
  return { lineNumber, raw, state: "invalid", resolution: { state: "invalid", reason, detail } };
}

function invalidPreview(sourceContentSha256: string, sourceBytes: number, detail: string): PlaintextDeckImportPreview {
  return summarizePreview(sourceContentSha256, sourceBytes, [
    {
      lineNumber: 1,
      raw: "",
      state: "invalid",
      resolution: { state: "invalid", reason: "source-too-large", detail },
    },
  ]);
}

function summarizePreview(
  sourceContentSha256: string,
  sourceBytes: number,
  rows: PlaintextDeckImportRow[],
): PlaintextDeckImportPreview {
  const parsedRows = rows.filter(
    (row): row is PlaintextDeckImportRow & { value: PlaintextDeckImportValue } => row.value !== undefined,
  );
  const matchedRows = rows.filter((row) => row.state === "matched");
  const reviewRows = rows.filter((row) => row.state === "ambiguous" || row.state === "unresolved");
  const invalidRows = rows.filter((row) => row.state === "invalid");
  return {
    format: "plaintext-deck-v1",
    sourceContentSha256,
    sourceBytes,
    state: invalidRows.length > 0 ? "invalid" : reviewRows.length > 0 ? "needs-review" : "ready",
    rows,
    summary: {
      sourceRows: rows.length,
      parsedQuantity: parsedRows.reduce((total, row) => total + row.value.quantity, 0),
      matchedRows: matchedRows.length,
      matchedQuantity: matchedRows.reduce((total, row) => total + (row.value?.quantity ?? 0), 0),
      ambiguousRows: rows.filter((row) => row.state === "ambiguous").length,
      unresolvedRows: rows.filter((row) => row.state === "unresolved").length,
      invalidRows: invalidRows.length,
      reviewQuantity: reviewRows.reduce((total, row) => total + (row.value?.quantity ?? 0), 0),
    },
  };
}

// A "(SET) number" line must name one exact active English paper printing of the
// named card; anything else is reviewed, never folded into the card name.
function resolvePrintingLine(
  connection: DatabaseConnection,
  name: string,
  setCode: string,
  collectorNumber: string,
): PlaintextDeckImportResolution {
  const printingIds = (
    connection.sqlite
      .prepare(`
        SELECT DISTINCT printing.printing_id
        FROM printings printing
        JOIN source_snapshots source ON source.id = printing.source_snapshot_id
        WHERE source.status = 'active' AND printing.set_code = ? AND printing.collector_number = ?
          AND printing.language = 'en' AND instr(printing.games_json, '"paper"') > 0
      `)
      .all(setCode, collectorNumber) as Array<{ printing_id: string }>
  ).map((row) => row.printing_id);
  const resolved = printingIds.flatMap((printingId) => {
    const resolution = resolveCatalogReference(connection, { printingId, name });
    return resolution.state === "resolved" ? [{ printingId, resolution }] : [];
  });
  const only = resolved.length === 1 ? resolved[0]! : undefined;
  if (only && only.resolution.oracleId.state === "known")
    return {
      state: "matched",
      oracleId: only.resolution.oracleId,
      canonicalName: only.resolution.canonicalName,
      printingId: only.printingId,
    };
  return { state: "unresolved", reason: "printing-reference-not-found" };
}

function mapCatalogResolution(resolution: CatalogResolution): PlaintextDeckImportResolution {
  if (resolution.state === "resolved") {
    return {
      state: "matched",
      oracleId: resolution.oracleId,
      canonicalName: resolution.canonicalName,
    };
  }
  if (resolution.state === "ambiguous") {
    return {
      state: "ambiguous",
      reason: resolution.reason,
      candidates: resolution.candidates.map((candidate) => ({
        oracleId: candidate.oracleId,
        canonicalName: candidate.canonicalName,
        matchedName: candidate.matchedName,
        matchKind: candidate.matchKind,
        sourceSnapshotId: candidate.sourceSnapshotId,
      })),
    };
  }
  if (resolution.state === "unresolved") {
    return { state: "unresolved", reason: resolution.reason };
  }
  return { state: "invalid", reason: resolution.reason, detail: resolution.detail };
}
