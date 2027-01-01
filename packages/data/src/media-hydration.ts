import { isCatalogReadView } from "./catalog-read-view.js";
import { getCurrentCollectionLots } from "./collection-store.js";
import type { DatabaseConnection } from "./database.js";
import type { PrintingImageCache, PrintingImageSize } from "./image-cache.js";
import {
  printingImageColumns,
  resolvePrintingImageReference,
  type PrintingImageRecord,
  type PrintingImageStatus,
} from "./printing-image-reference.js";

/**
 * One exact printing face and image size with a known provider URI, eligible for
 * the verified local cache. Targets are deduplicated and processed in a stable
 * (printingId, faceIndex, size) order; the provider URI always comes from the
 * catalog, never from a caller.
 */
export interface CollectionImageTarget {
  printingId: string;
  faceIndex: number;
  size: PrintingImageSize;
  sourceUri: string;
  providerStatus: PrintingImageStatus;
  sourceSnapshotId: string;
}

/** An exact printing/face/size reference the catalog cannot satisfy; never fetched. */
export interface MissingImageReference {
  printingId: string;
  faceIndex: number;
  size: PrintingImageSize;
  reason: string;
}

export interface CollectionImageTargets {
  targets: CollectionImageTarget[];
  missing: MissingImageReference[];
  /** Distinct active lots without an exact printing; no image can be selected for them. */
  unresolvedLots: number;
  /** Distinct exact printings covered by the cohort. */
  printings: number;
}

export interface MediaHydrationFailure {
  printingId: string;
  faceIndex: number;
  size: PrintingImageSize;
  reason: string;
}

export interface MediaHydrationSummary {
  targets: number;
  missing: number;
  unresolvedLots: number;
  printings: number;
  alreadyCached: number;
  stored: number;
  failed: number;
  /** Bytes written by this run (fresh stores only). */
  bytesStored: number;
  /** Total bytes across the cohort's verified cached images after this run. */
  cohortBytes: number;
}

export interface MediaHydrationOutcome {
  summary: MediaHydrationSummary;
  failures: MediaHydrationFailure[];
  cancelled: boolean;
}

/**
 * Builds unique exact printing/face/size targets from the current active
 * collection lots. Name-only holdings without an exact printing stay
 * unresolved and are reported, not guessed.
 */
export function buildCollectionImageTargets(
  connection: DatabaseConnection,
  sourceNamespace: string,
): CollectionImageTargets {
  const lots = getCurrentCollectionLots(connection, sourceNamespace);
  const printingIds = lots.flatMap((lot) => (typeof lot.printingId === "string" ? [lot.printingId] : []));
  const unresolvedLots = new Set(lots.filter((lot) => typeof lot.printingId !== "string").map((lot) => lot.lotId)).size;
  return buildPrintingImageTargets(connection, printingIds, unresolvedLots);
}

export function setPicturePrintings(connection: DatabaseConnection, code: string) {
  // Match the English paper rows shown in the set browser.
  const rows = connection.sqlite
    .prepare(`
    SELECT printing_id FROM printings
    WHERE set_code = ? AND language = 'en' AND instr(games_json, '"paper"') > 0
      AND source_snapshot_id IN (SELECT id FROM source_snapshots WHERE status = 'active')
  `)
    .all(code) as Array<{ printing_id: string }>;
  return rows.map((row) => row.printing_id);
}

export function buildPrintingImageTargets(
  connection: DatabaseConnection,
  ids: string[],
  unresolvedLots = 0,
): CollectionImageTargets {
  const printingIds = [...new Set(ids)].sort();
  const targets: CollectionImageTarget[] = [];
  const missing: MissingImageReference[] = [];
  const split = isCatalogReadView(connection);
  const faceRows = connection.sqlite.prepare(`
    SELECT face_index, ${printingImageColumns}
    FROM printing_images
    WHERE printing_id = ?
    ORDER BY face_index
  `);
  const originalRow = split
    ? connection.sqlite.prepare(`
        SELECT ${printingImageColumns} FROM original_art_images
        WHERE printing_id = ? AND face_index = ?
      `)
    : undefined;
  const sizes = ["small", "normal"] as const;
  for (const printingId of printingIds) {
    const rows = faceRows.all(printingId) as Array<PrintingImageRecord & { face_index: number }>;
    for (const row of rows.length ? rows : [undefined]) {
      const faceIndex = row?.face_index ?? -1;
      // An absent historical face is shared by both sizes too.
      let original: PrintingImageRecord | null | undefined;
      for (const size of sizes) {
        let reference = row && resolvePrintingImageReference(printingId, faceIndex, size, row);
        if (originalRow && reference?.state !== "known") {
          if (original === undefined) {
            original = (originalRow.get(printingId, faceIndex) as PrintingImageRecord | undefined) ?? null;
          }
          if (original) reference = resolvePrintingImageReference(printingId, faceIndex, size, original);
        }
        if (reference?.state === "known") {
          targets.push({
            printingId,
            faceIndex,
            size,
            sourceUri: reference.request.sourceUri,
            providerStatus: reference.status,
            sourceSnapshotId: reference.sourceSnapshotId,
          });
        } else {
          missing.push({
            printingId,
            faceIndex,
            size,
            reason: reference?.state === "unknown" ? reference.reason : "no-image-record",
          });
        }
      }
    }
  }
  return { targets, missing, unresolvedLots, printings: printingIds.length };
}

export async function estimatePictures(cache: PrintingImageCache, built: CollectionImageTargets, signal?: AbortSignal) {
  let missing = 0;
  let bytes = 0;
  let hits = 0;
  let next = 0;
  async function check() {
    while (next < built.targets.length) {
      signal?.throwIfAborted();
      const hit = await cache.read(built.targets[next++]!);
      if (!hit) missing++;
      else {
        bytes += hit.byteLength;
        hits++;
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, check));
  // Average actual verified image bytes here, sampling the wider cache for a new selection.
  const average = hits ? bytes / hits : missing ? await cache.samplePictureBytes() : undefined;
  return { missing, ...(average ? { estimatedBytes: Math.round(average * missing) } : {}) };
}

export async function removePictures(
  cache: PrintingImageCache,
  built: CollectionImageTargets,
  keep: ReadonlySet<string>,
  signal?: AbortSignal,
) {
  let removed = 0;
  let bytes = 0;
  let kept = 0;
  let next = 0;
  async function remove() {
    while (next < built.targets.length) {
      signal?.throwIfAborted();
      const target = built.targets[next++]!;
      const request = {
        printingId: target.printingId,
        faceIndex: target.faceIndex,
        size: target.size,
        sourceUri: target.sourceUri,
      };
      if (keep.has(target.printingId)) {
        if (await cache.has(request)) kept++;
        continue;
      }
      const size = await cache.removePicture(request);
      if (size > 0) {
        removed++;
        bytes += size;
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, remove));
  return { removed, bytes, kept };
}

/**
 * Stores the built cohort through the verified cache with bounded concurrency.
 * Already-verified hits are reused; fresh stores count their bytes; per-target
 * failures are recorded and remain retryable on a later run. Cancellation stops
 * further targets and preserves the partial, truthful counts.
 */
export async function hydrateImageTargets(
  cache: PrintingImageCache,
  built: CollectionImageTargets,
  options: {
    signal?: AbortSignal;
    concurrency?: number;
    onProgress?: (progress: { completed: number; total: number }) => void;
  } = {},
): Promise<MediaHydrationOutcome> {
  const summary: MediaHydrationSummary = {
    targets: built.targets.length,
    missing: built.missing.length,
    unresolvedLots: built.unresolvedLots,
    printings: built.printings,
    alreadyCached: 0,
    stored: 0,
    failed: 0,
    bytesStored: 0,
    cohortBytes: 0,
  };
  const failures: MediaHydrationFailure[] = [];
  const report = () =>
    options.onProgress?.({
      completed: summary.alreadyCached + summary.stored + summary.failed,
      total: built.targets.length,
    });
  report();
  let diskFull = false;
  let index = 0;
  const worker = async () => {
    while (!diskFull && index < built.targets.length) {
      if (options.signal?.aborted) return;
      const current = index++;
      const target = built.targets[current];
      if (!target) return;
      const request = {
        printingId: target.printingId,
        faceIndex: target.faceIndex,
        size: target.size,
        sourceUri: target.sourceUri,
      };
      try {
        const cached = await cache.read(request);
        if (cached) {
          summary.alreadyCached++;
          summary.cohortBytes += cached.byteLength;
        } else {
          const stored = await cache.fetchAndStore(request, { signal: options.signal });
          summary.stored++;
          summary.bytesStored += stored.byteLength;
          summary.cohortBytes += stored.byteLength;
        }
      } catch (error) {
        if (options.signal?.aborted) return;
        if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") {
          diskFull = true;
          return;
        }
        summary.failed++;
        failures.push({
          printingId: target.printingId,
          faceIndex: target.faceIndex,
          size: target.size,
          reason: error instanceof Error ? error.message.trim() || "Unknown failure" : "Unknown failure",
        });
      }
      report();
    }
  };
  const workers = Array.from({ length: Math.max(0, Math.min(options.concurrency ?? 4, built.targets.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  if (diskFull) throw new Error("There is not enough disk space. Free some space and save pictures again.");
  return { summary, failures, cancelled: options.signal?.aborted === true };
}

/**
 * Builds the active-collection cohort and hydrates it in one explicit,
 * cancellable operation. Nothing runs unless this function is called; it never
 * touches the live provider without an explicit caller.
 */
export async function hydrateCollectionImages(
  connection: DatabaseConnection,
  sourceNamespace: string,
  cache: PrintingImageCache,
  options: Parameters<typeof hydrateImageTargets>[2] = {},
): Promise<MediaHydrationOutcome> {
  return hydrateImageTargets(cache, buildCollectionImageTargets(connection, sourceNamespace), options);
}
