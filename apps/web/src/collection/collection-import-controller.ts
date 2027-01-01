import type { CatalogReviewBinding } from "@mtg-tool/shared";
import type { ImportCorrection, ImportPreview, NamedImportPreview } from "../shared/types.js";

export type CollectionImportDestination = { kind: "new"; name: string } | { kind: "existing"; collectionId: string };

export type CollectionImportDestinationOption = {
  collectionId: string;
  displayName: string;
  /** The binder's stored accent; absent/undefined keeps the derived tile colour. */
  accentColor?: string | null;
  kind: "import" | "manual";
  /** Current copies in the overview snapshot; absent is unknown, never zero. */
  totalQuantity?: number;
};

export type NamedImportApplyBody = {
  csv: string;
  format: "auto";
  contentSha256: string;
  sourceContentSha256: string;
  destinationReviewFingerprint: string;
  expectedActiveSnapshotId: string | null;
  expectedCatalogReview: CatalogReviewBinding;
  destination: NamedImportPreview["destination"];
  acknowledgeWarnings: boolean;
  corrections: ImportCorrection[];
};

export type LegacyImportApplyBody = {
  csv: string;
  format: "auto";
  contentSha256: string;
  expectedActiveSnapshotId: string | null;
  expectedCatalogReview?: CatalogReviewBinding;
  acknowledgeWarnings: boolean;
  corrections: ImportCorrection[];
};

type AppliedImportResult = {
  state: "applied" | "no-op";
  collectionId?: string;
  destinationKind?: "new" | "existing";
  rows: number;
  quantity: number;
  error?: never;
};

type RejectedImportResult = {
  state?: undefined;
  collectionId?: never;
  destinationKind?: never;
  rows?: never;
  quantity?: never;
  error: string;
};

export type ImportApplyResult = AppliedImportResult | RejectedImportResult;

const UNCONFIRMED_RESULT =
  "The local service did not confirm the import result. Check the collection before trying again.";
const INVALID_COUNTS = "The local service returned invalid import totals. Check the collection before trying again.";
const MISMATCHED_COLLECTION =
  "The import result named a different collection than the reviewed destination. Check the collection before trying again.";
const MISMATCHED_KIND =
  "The import result named a different destination kind than the reviewed import. Check the collection before trying again.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function rejected(error: string): RejectedImportResult {
  return { error };
}

/**
 * Validate the named apply receipt before any success UI. The service must name
 * the exact reviewed destination and report usable integer totals; an unknown or
 * malformed receipt is rejected rather than formatted as a zero-count success.
 */
export function parseNamedImportApplyResult(raw: unknown, review: NamedImportPreview): ImportApplyResult {
  if (!isRecord(raw)) return rejected(UNCONFIRMED_RESULT);
  if (raw.state !== "applied" && raw.state !== "no-op") return rejected(UNCONFIRMED_RESULT);
  if (!isCount(raw.rows) || !isCount(raw.quantity)) return rejected(INVALID_COUNTS);

  const destinationKind = review.destination.kind;
  if (raw.destinationKind !== destinationKind) return rejected(MISMATCHED_KIND);
  const collectionId =
    review.destination.kind === "existing" ? review.destination.collectionId : review.destination.proposedCollectionId;
  if (raw.collectionId !== collectionId) return rejected(MISMATCHED_COLLECTION);

  return {
    state: raw.state,
    collectionId,
    destinationKind,
    rows: raw.rows,
    quantity: raw.quantity,
  };
}

/**
 * Validate the legacy apply receipt. It shares the state/total contract but has
 * no named identity; any extra collection object is deliberately ignored.
 */
export function parseLegacyImportApplyResult(raw: unknown): ImportApplyResult {
  if (!isRecord(raw)) return rejected(UNCONFIRMED_RESULT);
  if (raw.state !== "applied" && raw.state !== "no-op") return rejected(UNCONFIRMED_RESULT);
  if (!isCount(raw.rows) || !isCount(raw.quantity)) return rejected(INVALID_COUNTS);
  return { state: raw.state, rows: raw.rows, quantity: raw.quantity };
}

function normalizedImportName(value: string): string {
  return value.trim().normalize("NFC");
}

/**
 * A preview still gates the apply, but the user never sees it. Errors and
 * unmatched rows refuse the import; warnings are informational only.
 */
export function hasBlockingImportRows(preview: ImportPreview): boolean {
  return preview.hasErrors || preview.reviewRowCount > 0 || preview.summary.matchedRows !== preview.summary.sourceRows;
}

const importReasonSentences: Readonly<Record<string, string>> = {
  "name-not-found": "No card has this name.",
  "printing-details-not-found": "This set and number do not exist.",
  "printing-details-match-multiple-printings": "Several printings match. Add the language.",
  "catalog-conflict": "The name, set or number do not agree.",
  "printing-detail-conflict": "The name, set or number do not agree.",
};

function importReasonSentence(reason: string): string {
  return importReasonSentences[reason] ?? reason;
}

export function importPreviewProblem(preview: ImportPreview, textLines?: readonly number[]): string {
  const where = (rowNumber: number) => {
    const line = textLines?.[rowNumber - 2];
    return line !== undefined ? `Line ${line.toLocaleString()}` : `Row ${rowNumber.toLocaleString()}`;
  };
  const rows = preview.reviewRows.slice(0, 20);
  if (rows.length > 0) {
    const count = preview.reviewRowCount.toLocaleString();
    const lines = rows.map((row) => {
      const issue = row.issues.find((item) => item.severity === "error") ?? row.issues[0];
      const reason =
        (issue?.code ? importReasonSentences[issue.code] : undefined) ??
        issue?.message ??
        (row.resolution?.reason ? importReasonSentence(row.resolution.reason) : "Review required");
      return `${where(row.rowNumber)}: ${row.name || "Unknown card"} - ${reason}`;
    });
    const remaining = preview.reviewRowCount - rows.length;
    return [
      `Nothing has been imported. ${count} ${preview.reviewRowCount === 1 ? "row needs" : "rows need"} attention:`,
      ...lines,
      ...(remaining > 0 ? [`+${remaining.toLocaleString()} more.`] : []),
    ].join("\n");
  }
  const error = preview.issues.find((issue) => issue.severity === "error");
  if (error) {
    const row = error.rowNumber ? ` ${where(error.rowNumber)}:` : "";
    return `Nothing has been imported.${row} ${error.message}`;
  }
  return `Nothing has been imported. ${preview.reviewRowCount.toLocaleString()} ${
    preview.reviewRowCount === 1 ? "row needs" : "rows need"
  } attention; correct the CSV and try again.`;
}

export function destinationProblem(
  selection: CollectionImportDestination,
  options: readonly CollectionImportDestinationOption[],
): string | null {
  if (selection.kind === "new") {
    return normalizedImportName(selection.name) ? null : "Enter a name for the new collection.";
  }
  const match = options.find((option) => option.collectionId === selection.collectionId);
  if (!match) return "Choose a binder to add this file to.";
  return null;
}

/**
 * Reject a response that describes a different destination than the one the
 * user chose, before any write is submitted.
 */
export function reviewMatchesDestination(selection: CollectionImportDestination, review: NamedImportPreview): boolean {
  if (selection.kind === "existing") {
    return review.destination.kind === "existing" && review.destination.collectionId === selection.collectionId;
  }
  return (
    review.destination.kind === "new" &&
    normalizedImportName(review.destination.name) === normalizedImportName(selection.name)
  );
}

export function namedImportApplyBody(
  review: NamedImportPreview,
  csv: string,
  corrections: readonly ImportCorrection[],
  acknowledgeWarnings: boolean,
): NamedImportApplyBody {
  return {
    csv,
    // Echo the requested format, not the resolved concrete format. The guarded
    // Apply route compares this exact reviewed value.
    format: "auto",
    contentSha256: review.preview.contentSha256,
    sourceContentSha256: review.preview.sourceContentSha256,
    destinationReviewFingerprint: review.destinationReviewFingerprint,
    expectedActiveSnapshotId: review.expectedActiveSnapshotId,
    expectedCatalogReview: review.expectedCatalogReview,
    destination: review.destination,
    acknowledgeWarnings,
    corrections: [...corrections],
  };
}

export function legacyImportApplyBody(
  preview: ImportPreview,
  csv: string,
  corrections: readonly ImportCorrection[],
  acknowledgeWarnings: boolean,
): LegacyImportApplyBody {
  return {
    csv,
    format: "auto",
    contentSha256: preview.contentSha256,
    expectedActiveSnapshotId: preview.expectedActiveSnapshotId,
    ...(preview.expectedCatalogReview ? { expectedCatalogReview: preview.expectedCatalogReview } : {}),
    acknowledgeWarnings,
    corrections: [...corrections],
  };
}

export function importSuccessMessage(result: ImportApplyResult, destinationName: string | null): string {
  if (!result.state) throw new Error(result.error);
  const quantity = result.quantity.toLocaleString();
  const rows = result.rows.toLocaleString();
  const rowLabel = result.rows === 1 ? "row" : "rows";
  if (result.state === "no-op") {
    return `${quantity} copies from ${rows} ${rowLabel} are already active${destinationName ? ` in ${destinationName}` : ""}.`;
  }
  return destinationName
    ? `${quantity} copies from ${rows} ${rowLabel} are now active in ${destinationName}.`
    : `${quantity} copies from ${rows} ${rowLabel} are now active.`;
}
