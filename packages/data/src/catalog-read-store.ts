import type { DatabaseConnection } from "./database.js";

/** One verified head and user snapshot, held until the complete response finishes. */
export interface CatalogReadLease {
  /** First access may open the composed view and throw. Release is required even if access fails. */
  readonly connection: DatabaseConnection;
  storeId: string;
  generationId: string;
  dependencySetId: string;
  activationSequence: string;
  referenceEpoch: string;
  gateRevision: string;
  sourceSnapshotId: string;
  retainedGenerationIds: readonly string[];
  /** Idempotent; closes the read transaction and releases native retention. */
  release(): void;
}

/** Review provenance, not permission to write. Apply must recheck it in its transaction. */
export interface CatalogReviewBinding {
  version: 1;
  storeId: string;
  generationId: string;
  dependencySetId: string;
  activationSequence: string;
  referenceEpoch: string;
  gateRevision: string;
  sourceSnapshotId: string;
}

/** Copy only wire-safe provenance from the request's verified lease. */
export function catalogReviewBinding(lease: CatalogReadLease): CatalogReviewBinding {
  return {
    version: 1,
    storeId: lease.storeId,
    generationId: lease.generationId,
    dependencySetId: lease.dependencySetId,
    activationSequence: lease.activationSequence,
    referenceEpoch: lease.referenceEpoch,
    gateRevision: lease.gateRevision,
    sourceSnapshotId: lease.sourceSnapshotId,
  };
}

/** Injected verified opener; a database pathname alone is not a split-store selector. */
export interface CatalogReadStore {
  acquire(): Promise<CatalogReadLease>;
  verificationStatus?(): { state: "verified" | "running" | "failed"; completedAt: string | null };
  verifyNow?(): Promise<void>;
  startVerification?(): void;
  stopVerification?(): void;
  /** Proof keys of component files this process fully checked and still guards. */
  verifiedCatalogKeys?(): string[];
  /**
   * Pre-pays one acquire and releases it without serving a request. The call
   * re-runs exactly the same checks as acquire; callers own failure reporting.
   */
  warm?(): Promise<void>;
}
