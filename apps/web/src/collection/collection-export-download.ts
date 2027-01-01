import { exportFileBase } from "@mtg-tool/shared";
import { ApiError, readApiCsv } from "../api/client.js";

const ALL_COLLECTIONS_EXPORT_PATH = "/api/collection/named/collections/export.csv";
const SAFE_CSV_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.csv$/u;

/** How long a successful export toast stays before it times out. */
export const EXPORT_TOAST_TIMEOUT_MS = 6000;

type ExportCounts = {
  rows: number | null;
  quantity: number | null;
  collections: number | null;
  omittedEmpty: number | null;
};

function attachmentFilename(header: string | null): string | null {
  if (!header) return null;
  const [disposition, ...parameters] = header.split(";");
  if (disposition?.trim().toLowerCase() !== "attachment") return null;
  const filenameParameter = parameters
    .map((parameter) => parameter.trim())
    .find((parameter) => /^filename\s*=/iu.test(parameter));
  if (!filenameParameter) return null;
  let value = filenameParameter.replace(/^filename\s*=\s*/iu, "").trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  if (!SAFE_CSV_FILENAME.test(value) || value.includes("..") || value.length > 160) return null;
  return value;
}

function headerCount(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (!raw || !/^(?:0|[1-9][0-9]*)$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function exportCounts(response: Response): ExportCounts {
  return {
    rows: headerCount(response, "x-mtg-tool-export-rows"),
    quantity: headerCount(response, "x-mtg-tool-export-quantity"),
    collections: headerCount(response, "x-mtg-tool-export-collections"),
    omittedEmpty: headerCount(response, "x-mtg-tool-export-empty-collections-omitted"),
  };
}

export function allCollectionsNotice(counts: ExportCounts): string {
  const rows =
    counts.rows === null
      ? "All collections CSV downloaded."
      : `Downloaded ${counts.rows.toLocaleString()} ${counts.rows === 1 ? "row" : "rows"}${
          counts.collections === null
            ? ""
            : ` from ${counts.collections.toLocaleString()} ${counts.collections === 1 ? "binder" : "binders"}`
        }.`;
  const omitted =
    counts.omittedEmpty && counts.omittedEmpty > 0
      ? ` ${counts.omittedEmpty.toLocaleString()} empty ${counts.omittedEmpty === 1 ? "binder was" : "binders were"} left out.`
      : "";
  return `${rows}${omitted}`;
}

export function saveCsvDownload(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

/** Fetch, validate and preserve the exact all-collections CSV bytes. */
export async function requestAllCollectionsCsv(
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string; counts: ExportCounts }> {
  const response = await readApiCsv(ALL_COLLECTIONS_EXPORT_PATH, { signal }).catch((error: unknown) => {
    if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "collection-export-unavailable") {
      throw error;
    }
    return readApiCsv(ALL_COLLECTIONS_EXPORT_PATH + "?format=generic-all-collections-csv", { signal });
  });
  const filename = attachmentFilename(response.headers.get("content-disposition"));
  if (!filename) throw new Error("The local service did not return a safe CSV download.");
  const counts = exportCounts(response);
  const blob = await response.blob();
  return { blob, filename, counts };
}

/** One binder's neutral collection CSV, the exact bytes the scoped endpoint holds now. */
export async function downloadBinderCsv(
  collectionId: string,
  displayName: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await readApiCsv(
    `/api/collection/named/collections/${encodeURIComponent(collectionId)}/export.csv?format=generic-collection-csv`,
    { signal },
  );
  const content = await response.text();
  saveCsvDownload(
    new Blob([content], { type: "text/csv;charset=utf-8" }),
    `${exportFileBase(displayName, "Binder")}.csv`,
  );
}

/** The Decks empty-space action reuses the all-collections three-dots download. */
export async function downloadAllCollectionsCsv(signal?: AbortSignal): Promise<string> {
  const { blob, filename, counts } = await requestAllCollectionsCsv(signal);
  saveCsvDownload(blob, filename);
  return allCollectionsNotice(counts);
}
