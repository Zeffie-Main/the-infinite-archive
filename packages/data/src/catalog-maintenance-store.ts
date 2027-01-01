import type {
  CatalogRefreshProgress,
  CatalogUpdateCheck,
  CommanderFactsStatusResponse,
  ManagedBackupRetirement,
} from "@mtg-tool/shared";
import type { ConversionCapacityDetails } from "./conversion-capacity.js";

/** A store-issued, one-time review of an existing backup directory. */
export interface BackupDestinationReview {
  readonly directory: string;
  readonly capacity: ConversionCapacityDetails;
  readonly expiresAt: string;
}

/**
 * Trusted server-side context for an explicitly enrolled folder. The shape is
 * validated again by the managed coordinator; HTTP never supplies any field.
 */
export interface ManagedBackupRunContext {
  enrollment: "managed-selection";
  selection: {
    format: "mtg-tool-application-selection-v1";
    path: string;
    sha256: string;
  };
  stateDirectory: string;
  destinationDirectory: string;
  quarantineRoot: string;
  protectedFiles: { path: string; sha256: string; role: "source" | "config" }[];
}

/** The store owns paths/coordinator. HTTP may select a backup folder only through its store-issued review. */
export interface CatalogMaintenanceStore {
  /** Trusted directory holding retained rules-data archives; never supplied by HTTP. */
  readonly rulesDataWorkingDirectory?: string;
  rulesStatus?(): Promise<CommanderFactsStatusResponse>;
  refreshRulesData?(options: {
    signal?: AbortSignal;
    onProgress?: (progress: CatalogRefreshProgress) => void;
  }): Promise<{ snapshotId: string; reusedActiveSnapshot: boolean }>;
  /** Resolve a persisted pending switch before accepting ordinary application work. */
  recover?(): Promise<void>;
  status(): Promise<{
    active: {
      snapshotId: string;
      provider: string;
      feed: string;
      providerUpdatedAt: string | null;
      retrievedAt: string;
      contentSha256: string;
      distinctCardNames: number;
    } | null;
    availability: "healthy" | "pending-smoke" | "blocked" | "unavailable";
    /** The last persisted metadata-only check, or null when none applies. */
    check?: CatalogUpdateCheck | null;
  }>;
  /** One metadata-only source request; never downloads, stages or activates. */
  check?(): Promise<CatalogUpdateCheck>;
  needsNormalizationRestage?(): Promise<boolean>;
  refresh(options: {
    cachedOnly?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: CatalogRefreshProgress) => void;
  }): Promise<{ snapshotId: string; reusedActiveSnapshot: boolean }>;
  /**
   * Measure an existing caller-selected directory without changing any setting.
   * An aborted review produces no review and creates no output.
   */
  reviewBackupDestination?(directory: string, options?: { signal?: AbortSignal }): Promise<BackupDestinationReview>;
  backup(
    destination: string,
    review?: BackupDestinationReview,
    options?: {
      signal?: AbortSignal;
      managedContext?: ManagedBackupRunContext;
      /** Managed backups only: called once when the copy is finished and full verification begins. */
      onVerifying?: () => void;
    },
  ): Promise<{
    backupPath: string;
    databaseSha256: string;
    /** Legacy backups have a numeric schema; a coordinated bundle has its own format. */
    schemaVersion?: number;
    bundleFormat?: string;
    bundleId?: string;
    /** Present only when this run replaced a predecessor through the managed coordinator. */
    managedReplacement?: ManagedBackupRetirement;
  }>;
}
