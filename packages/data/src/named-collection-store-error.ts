import type { CollectionImportPreview } from "./collection-import-preview.js";

/**
 * Typed collection failure. Declared outside `collection-store.ts` so the
 * named-collection schema can throw it without a runtime import cycle; the
 * store re-exports it for existing callers.
 */
export class CollectionStoreError extends Error {
  constructor(
    message: string,
    readonly code:
      | "primary-collection-retired"
      | "primary-import-needs-binder"
      | "schema-incompatible"
      | "preview-not-applicable"
      | "source-kind-conflict"
      | "stale-source-head"
      | "source-not-found"
      | "nothing-to-undo"
      | "invalid-manual-holding"
      | "invalid-snapshot-successor"
      | "manual-lot-not-found"
      | "destination-absent"
      | "destination-kind-invalid"
      | "destination-name-collision"
      | "destination-id-collision"
      | "destination-source-collision"
      | "destination-review-stale"
      | "named-collection-not-found"
      | "named-collection-name-stale"
      | "named-collection-name-collision"
      | "binder-presentation-stale"
      | "binder-cover-image-unavailable"
      | "named-collection-metadata-unsupported"
      | "named-collection-upgrade-required"
      | "named-collection-lot-merge-catalog-required"
      | "named-collection-lot-merge-stale"
      | "named-collection-lot-merge-invalid"
      | "named-collection-internal-protected"
      | "named-collection-registered-deck"
      | "named-collection-merge-counts-stale"
      | "named-collection-merge-empty-source"
      | "named-collection-merge-same-binder"
      | "named-collection-stale-head"
      | "named-collection-relocation-stale"
      | "named-collection-already-retired"
      | "named-collection-not-retired"
      | "named-collection-stale-retirement",
    readonly preview?: CollectionImportPreview,
  ) {
    super(message);
    this.name = "CollectionStoreError";
  }
}
