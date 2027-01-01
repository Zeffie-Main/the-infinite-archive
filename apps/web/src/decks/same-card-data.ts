import type { CatalogReviewBinding } from "@mtg-tool/shared";

/** Two review bindings pin the same card data when they differ only in the user-state epoch. */
export function sameCardData(a?: CatalogReviewBinding, b?: CatalogReviewBinding): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.version === b.version &&
    a.storeId === b.storeId &&
    a.generationId === b.generationId &&
    a.dependencySetId === b.dependencySetId &&
    a.activationSequence === b.activationSequence &&
    a.gateRevision === b.gateRevision &&
    a.sourceSnapshotId === b.sourceSnapshotId
  );
}
