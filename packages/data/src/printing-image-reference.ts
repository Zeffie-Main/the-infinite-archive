import type { DatabaseConnection } from "./database.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import type { PrintingImageCacheRequest, PrintingImageSize } from "./image-cache.js";

export type PrintingImageStatus = "missing" | "placeholder" | "lowres" | "highres_scan";

/**
 * The catalog-backed source reference for one exact printing face and requested
 * image size. Only rows already ingested from a permitted provider snapshot are
 * eligible; the cache request always carries the provider's own exact URI, so
 * callers can never supply an arbitrary source path or URL.
 */
export type PrintingImageReference =
  | { state: "missing"; reason: "no-image-record" }
  | { state: "unknown"; reason: string; status: PrintingImageStatus }
  | {
      state: "known";
      status: PrintingImageStatus;
      request: PrintingImageCacheRequest;
      sourceSnapshotId: string;
    };

export interface PrintingImageRecord {
  image_status: PrintingImageStatus;
  source_snapshot_id: string;
  small_uri: string | null;
  small_uri_state: "known" | "unknown";
  small_uri_reason: string | null;
  normal_uri: string | null;
  normal_uri_state: "known" | "unknown";
  normal_uri_reason: string | null;
}

export const printingImageColumns = `image_status, source_snapshot_id,
           small_uri, small_uri_state, small_uri_reason,
           normal_uri, normal_uri_state, normal_uri_reason`;

export function resolvePrintingImageReference(
  printingId: string,
  faceIndex: number,
  size: PrintingImageSize,
  row: PrintingImageRecord,
): PrintingImageReference {
  const uri = size === "small" ? row.small_uri : row.normal_uri;
  const uriState = size === "small" ? row.small_uri_state : row.normal_uri_state;
  const uriReason = size === "small" ? row.small_uri_reason : row.normal_uri_reason;
  if (uriState !== "known" || typeof uri !== "string" || uri.length === 0) {
    return { state: "unknown", status: row.image_status, reason: uriReason ?? "provider-unavailable" };
  }
  return {
    state: "known",
    status: row.image_status,
    request: { printingId, faceIndex, size, sourceUri: uri },
    sourceSnapshotId: row.source_snapshot_id,
  };
}

export function getPrintingImageReference(
  connection: DatabaseConnection,
  printingId: string,
  faceIndex: number,
  size: PrintingImageSize,
): PrintingImageReference {
  const columns = printingImageColumns;
  let row = connection.sqlite
    .prepare(`
    SELECT ${columns}
    FROM printing_images
    WHERE printing_id = ? AND face_index = ?
  `)
    .get(printingId, faceIndex) as PrintingImageRecord | undefined;
  // Saved presentation faces have a verified historical art dependency.
  // Split reads consult that mapping only when the current URI is unavailable.
  const currentUri = size === "small" ? row?.small_uri : row?.normal_uri;
  const currentState = size === "small" ? row?.small_uri_state : row?.normal_uri_state;
  if (isCatalogReadView(connection) && (currentState !== "known" || !currentUri)) {
    const original = connection.sqlite
      .prepare(`SELECT ${columns} FROM original_art_images
      WHERE printing_id=? AND face_index=?`)
      .get(printingId, faceIndex) as PrintingImageRecord | undefined;
    if (original) row = original;
  }
  if (!row) return { state: "missing", reason: "no-image-record" };
  return resolvePrintingImageReference(printingId, faceIndex, size, row);
}
