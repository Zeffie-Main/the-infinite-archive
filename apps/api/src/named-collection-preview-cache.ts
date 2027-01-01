import type {
  CatalogReviewBinding,
  CollectionImportPreview,
  CollectionImportCorrection,
  CollectionImportFormat,
  CollectionImportResolution,
} from "@mtg-tool/data";
import type { CollectionDestination, DestinationReviewFingerprint } from "@mtg-tool/shared";
import { PreviewCache, type PreviewCacheOptions } from "./preview-cache.js";

export type PublicNamedCollectionDestination =
  | { readonly kind: "new"; readonly proposedCollectionId: string; readonly name: string }
  | { readonly kind: "existing"; readonly collectionId: string };

export interface NamedCollectionPreviewCacheEntry {
  readonly destination: CollectionDestination;
  readonly publicDestination: PublicNamedCollectionDestination;
  readonly fingerprint: DestinationReviewFingerprint;
  readonly contentSha256: string;
  readonly sourceContentSha256: string;
  readonly expectedActiveSnapshotId: string | null;
  readonly format: "auto" | CollectionImportFormat;
  readonly corrections: readonly CollectionImportCorrection[];
  readonly catalogReview: CatalogReviewBinding;
  /** Per-row catalog resolutions; reused only under the same catalog review. */
  readonly resolutions: ReadonlyMap<string, CollectionImportResolution>;
  /** The reviewed preview; apply reuses it only under the same file hash and catalog review. */
  readonly preview: CollectionImportPreview;
}

function pickEntry(entry: NamedCollectionPreviewCacheEntry): NamedCollectionPreviewCacheEntry {
  return {
    destination: entry.destination,
    publicDestination: entry.publicDestination,
    fingerprint: entry.fingerprint,
    contentSha256: entry.contentSha256,
    sourceContentSha256: entry.sourceContentSha256,
    expectedActiveSnapshotId: entry.expectedActiveSnapshotId,
    format: entry.format,
    corrections: entry.corrections,
    catalogReview: entry.catalogReview,
    resolutions: entry.resolutions,
    preview: entry.preview,
  };
}

/** Keyed by destination review fingerprint. Retains the reviewed preview and per-row resolutions, never the CSV text. */
export class NamedCollectionPreviewCache extends PreviewCache<NamedCollectionPreviewCacheEntry> {
  constructor(options?: PreviewCacheOptions) {
    // Only the named-import review uses this cache. Eight entries cover retries
    // and several binders within the ten-minute TTL while bounding the retained
    // per-row resolution maps (a few MiB each); an evicted review is refused
    // with 409 and a fresh preview, never applied stale. An explicit option wins.
    super(pickEntry, { maxEntries: 8, ...options });
  }
}
