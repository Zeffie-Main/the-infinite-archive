import type {
  CollectionImportCorrection,
  DatabaseConnection,
  DeckFileReviewChoice,
  MediaHydrationFailure,
  MediaHydrationSummary,
  PlaintextDeckImportReviewChoice,
} from "@mtg-tool/data";
import { countCatalogCardNames, previewCollectionImport } from "@mtg-tool/data";
import {
  type CatalogRefreshProgress,
  type ManagedBackupRetirement,
  type PriceBasis,
  priceBasisSchema,
  uuidSchema,
} from "@mtg-tool/shared";
import type { FastifyRequest } from "fastify";
import type { DeckDataSourceStatus } from "../../../../packages/deck-kit/lib/fetch.mjs";

export const COLLECTION_SOURCE = "primary-collection";
export const MAX_COLLECTION_BYTES = 25 * 1024 * 1024;

/** The one full-disk answer: the write transaction rolled back, so nothing changed. */
export const STORAGE_FULL_RESPONSE = Object.freeze({
  error: "Your disk is full; nothing was changed",
  code: "disk-full",
});

export function isStorageFullError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === "SQLITE_FULL" ||
    code === "ENOSPC" ||
    (typeof message === "string" && message.includes("database or disk is full"))
  );
}

type OperationState = "idle" | "running" | "succeeded" | "failed" | "cancelled";

export interface CatalogRefreshState {
  state: OperationState;
  /** Present only when the job is the card data that came with the installer (#2286). */
  origin?: "included";
  startedAt?: string;
  completedAt?: string;
  snapshotId?: string;
  reusedActiveSnapshot?: boolean;
  error?: string;
  // Only ever present while the refresh is running: a terminal state drops the
  // progress record rather than freezing a stale measurement next to a result.
  progress?: CatalogRefreshProgress;
  // The deck builder's extra files, fetched after the card database is active; they never change the refresh result.
  deckData?: { state: "running" | "failed" } | { state: "done"; sources: DeckDataSourceStatus[] };
}

export interface BackupState {
  state: Exclude<OperationState, "cancelled">;
  // Present only for a running managed backup: fast copy, then full verification.
  phase?: "copying" | "verifying";
  startedAt?: string;
  completedAt?: string;
  error?: string;
  fileName?: string;
  destinationDirectory?: string;
  databaseSha256?: string;
  schemaVersion?: number;
  bundleFormat?: string;
  bundleId?: string;
  managed?: boolean;
  managedReplacement?: ManagedBackupRetirement;
  capacity?: import("@mtg-tool/shared").BackupCapacity;
}

// The public identity of the collection an image job is hydrating. It carries
// only the stable UUID, the human label and the pinned active snapshot; the
// internal source namespace never appears here.
export interface MediaHydrationTarget {
  collectionId?: string;
  displayName: string;
  snapshotId: string | null;
}

interface MediaHydrationState {
  state: OperationState;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  summary?: MediaHydrationSummary;
  failures?: MediaHydrationFailure[];
  progress?: { completed: number; total: number };
  target?: MediaHydrationTarget;
}

export interface CatalogRefreshControls {
  state: CatalogRefreshState;
  abort: AbortController | undefined;
  task: Promise<void> | undefined;
}

/** Persisted "back up automatically when the tool starts" choice; off by default. */
export interface AutomaticBackupSetting {
  supported: boolean;
  enabled: boolean;
  reason?: string;
}

/**
 * Process-local outcome of this launch's single 60-second automatic-backup
 * check. It reports only decisions this process actually made; completion and
 * failure stay in the ordinary backup state.
 */
export interface AutomaticBackupRuntimeState {
  state: "idle" | "waiting" | "started" | "skipped" | "failed";
  reason?: string;
}

export interface BackupControls {
  /** Read-only native folder/closure review; drain it before releasing stores. */
  reviewTask?: Promise<void>;
  /** Explicit enrollment/unenrollment; also drains before releasing stores. */
  enrollmentTask?: Promise<void>;
  state: BackupState;
  task: Promise<void> | undefined;
  /** Present only when this launch enabled the automatic start check. */
  automatic: AutomaticBackupRuntimeState;
}

export interface MediaControls {
  state: MediaHydrationState;
  abort: AbortController | undefined;
  task: Promise<void> | undefined;
}

export const PRICE_BASES = new Set<PriceBasis>(priceBasisSchema.options);

/** null: no progress requested; undefined: malformed id (reject the request). */
export function requestImportId(request: FastifyRequest): string | null | undefined {
  const raw = request.headers["x-mtg-tool-import-id"];
  if (raw === undefined) return null;
  if (typeof raw !== "string") return undefined;
  const parsed = uuidSchema.safeParse(raw);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
}

export function activeCatalogSummary(connection: DatabaseConnection) {
  const row = connection.sqlite
    .prepare(`
    SELECT id, provider, feed, provider_updated_at, retrieved_at, content_sha256
    FROM source_snapshots
    WHERE status = 'active' AND provider = 'scryfall' AND feed = 'all_cards'
    ORDER BY retrieved_at DESC, id
    LIMIT 1
  `)
    .get() as
    | {
        id: string;
        provider: string;
        feed: string;
        provider_updated_at: string | null;
        retrieved_at: string;
        content_sha256: string;
      }
    | undefined;
  return row
    ? {
        snapshotId: row.id,
        provider: row.provider,
        feed: row.feed,
        providerUpdatedAt: row.provider_updated_at,
        retrievedAt: row.retrieved_at,
        contentSha256: row.content_sha256,
        distinctCardNames: countCatalogCardNames(connection),
      }
    : null;
}

export function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "Unknown failure";
  return message.slice(0, 500) || "Unknown failure";
}

export function boundedInteger(input: string | undefined, minimum: number, maximum: number, fallback: number): number {
  const value = Number.parseInt(input ?? "", 10);
  return Number.isSafeInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

export function commaValues(input: string | undefined): string[] {
  return (
    input
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean) ?? []
  );
}

export function optionalNonNegativeInteger(input: string | undefined): number | null | "invalid" {
  if (input === undefined || input === "") return null;
  if (!/^\d+$/.test(input)) return "invalid";
  const parsed = Number.parseInt(input, 10);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

export function parseCorrections(input: unknown): CollectionImportCorrection[] | null {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 100_000) return null;
  const corrections: CollectionImportCorrection[] = [];
  const seen = new Set<number>();
  for (const value of input) {
    if (!value || typeof value !== "object") return null;
    const rowNumber = (value as { rowNumber?: unknown }).rowNumber;
    const printingId = (value as { printingId?: unknown }).printingId;
    if (
      !Number.isSafeInteger(rowNumber) ||
      Number(rowNumber) < 2 ||
      typeof printingId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(printingId) ||
      seen.has(Number(rowNumber))
    )
      return null;
    seen.add(Number(rowNumber));
    corrections.push({ rowNumber: Number(rowNumber), printingId });
  }
  return corrections;
}

export function parseDeckImportChoices(input: unknown): PlaintextDeckImportReviewChoice[] | null {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 20_000) return null;
  const choices: PlaintextDeckImportReviewChoice[] = [];
  const lineNumbers = new Set<number>();
  for (const value of input) {
    if (!value || typeof value !== "object") return null;
    const lineNumber = (value as { lineNumber?: unknown }).lineNumber;
    const state = (value as { state?: unknown }).state;
    if (!Number.isSafeInteger(lineNumber) || Number(lineNumber) < 1 || lineNumbers.has(Number(lineNumber))) {
      return null;
    }
    if (state === "known") {
      const oracleId = (value as { oracleId?: unknown }).oracleId;
      if (typeof oracleId !== "string") return null;
      choices.push({ lineNumber: Number(lineNumber), state, oracleId });
    } else if (state === "unresolved") {
      choices.push({ lineNumber: Number(lineNumber), state });
    } else {
      return null;
    }
    lineNumbers.add(Number(lineNumber));
  }
  return choices;
}

export function parseDeckFileReviewChoices(input: unknown): DeckFileReviewChoice[] | null {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 20_000) return null;
  const choices: DeckFileReviewChoice[] = [];
  const rowNumbers = new Set<number>();
  for (const value of input) {
    if (!value || typeof value !== "object") return null;
    const rowNumber = (value as { lineNumber?: unknown }).lineNumber;
    const state = (value as { state?: unknown }).state;
    if (!Number.isSafeInteger(rowNumber) || Number(rowNumber) < 1 || rowNumbers.has(Number(rowNumber))) return null;
    if (state === "known" || state === "printing") {
      const id = (value as { oracleId?: unknown; printingId?: unknown })[state === "known" ? "oracleId" : "printingId"];
      if (
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      )
        return null;
      choices.push(
        state === "known"
          ? { lineNumber: Number(rowNumber), state, oracleId: id }
          : { lineNumber: Number(rowNumber), state, printingId: id },
      );
    } else if (state === "unresolved") {
      choices.push({ lineNumber: Number(rowNumber), state });
    } else return null;
    rowNumbers.add(Number(rowNumber));
  }
  return choices;
}

export function compactPreview(
  preview: ReturnType<typeof previewCollectionImport>,
  expectedActiveSnapshotId: string | null,
) {
  const allReviewRows = preview.rows.filter((row) => row.state !== "matched");
  const reviewRows = allReviewRows.slice(0, 500).map((row) => ({
    rowNumber: row.rowNumber,
    state: row.state,
    name: row.value?.name ?? row.raw.name ?? row.raw.Name ?? "Unknown card",
    quantity: row.value?.quantity,
    scryfallId: row.value?.scryfallId,
    setCode: row.value?.setCode,
    collectorNumber: row.value?.collectorNumber,
    language: row.value?.language,
    finish: row.value?.finish,
    issues: row.issues,
    resolution: row.resolution,
  }));
  const selectedPrintingCandidates = preview.rows.flatMap((row) => {
    if (row.state !== "matched" || row.resolution?.state !== "matched") return [];
    if (!row.resolution.defaultPrinting && !row.correction) return [];
    return [{ row, resolution: row.resolution }];
  });
  const selectedPrintingRows = selectedPrintingCandidates.slice(0, 500).map(({ row, resolution }) => ({
    rowNumber: row.rowNumber,
    name: row.value?.name ?? row.raw.name ?? row.raw.Name ?? "Unknown card",
    quantity: row.value?.quantity,
    ...(resolution.oracleId.state === "known" ? { oracleId: resolution.oracleId.value } : {}),
    ...(resolution.printingId ? { printingId: resolution.printingId } : {}),
    selection: row.correction ? ("explicit-correction" as const) : ("default" as const),
    ...(resolution.defaultPrinting ? { defaultPrinting: resolution.defaultPrinting } : {}),
    ...(row.value?.language ? { language: row.value.language } : {}),
    ...(row.value?.finish ? { finish: row.value.finish } : {}),
    ...(row.correction
      ? { correction: { rowNumber: row.correction.rowNumber, printingId: row.correction.printingId } }
      : {}),
  }));
  return {
    format: preview.format,
    adapterVersion: preview.adapterVersion,
    sourceContentSha256: preview.sourceContentSha256,
    contentSha256: preview.contentSha256,
    sourceBytes: preview.sourceBytes,
    state: preview.state,
    headers: preview.headers,
    summary: preview.summary,
    issues: preview.issues.slice(0, 200),
    issueCount: preview.issues.length,
    hasErrors: preview.issues.some((issue) => issue.severity === "error"),
    hasWarnings: preview.issues.some((issue) => issue.severity === "warning"),
    reviewRows,
    reviewRowCount: allReviewRows.length,
    selectedPrintingRows,
    selectedPrintingRowCount: selectedPrintingCandidates.length,
    expectedActiveSnapshotId,
  };
}
