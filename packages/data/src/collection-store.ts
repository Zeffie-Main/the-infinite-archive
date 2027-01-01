import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  binderAccentColorSchema,
  binderCoverImageSchema,
  type CollectionDestination,
  type CollectionExplorerFilter,
  type CatalogExplorerFilter,
  canonicalNamedCollectionNameKey,
  collectionConditionSchema,
  collectionDestinationSchema,
  collectionLanguageSchema,
  currencyCodeSchema,
  type DestinationReviewFingerprint,
  decimalStringSchema,
  destinationReviewFingerprintSchema,
  type Finish,
  finishSchema,
  isInternalCollectionNamespace,
  namedCollectionDisplayNameSchema,
  namedCollectionIdSchema,
  normalizeCatalogName,
  parseBinderCoverImage,
  printingIdSchema,
  timestampSchema,
  uuidSchema,
} from "@mtg-tool/shared";
import type Database from "better-sqlite3";
import { z } from "zod";
import { catalogLookupTables, printingLotDefaults, resolveLotAttributes } from "./catalog-active-lookup.js";
import { isCatalogReadView } from "./catalog-read-view.js";
import { catalogPriceBounds, resolveCatalogReference } from "./catalog-search.js";
import { activeCatalogSources, memoizeCatalogSnapshot } from "./catalog-snapshot-memo.js";
import { catalogForUserWrite, isCatalogUserWrite } from "./catalog-user-write-context.js";
import {
  type CollectionImportCorrection,
  type CollectionImportFormat,
  type CollectionImportPreview,
  type CollectionImportResolution,
  type CollectionImportRowProgressReporter,
  previewCollectionImport,
  previewCollectionImportProgressive,
} from "./collection-import-preview.js";
import {
  type AvailableCommanderCatalogContext,
  commanderFilterSql,
  commanderFiltersFrom,
} from "./commander-catalog-filter.js";
import type { DatabaseConnection } from "./database.js";
import { lotCardSql } from "./lot-card-identity.js";
import {
  hasInventoryLotFlags,
  hasMergedProxyState,
  lotMarksSql,
  lotMergedProxyStateSql,
  lotProxyStatus,
  lotSourceRowJsonSql,
} from "./lot-proxy-status.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from "./migrations.js";
import { destinationReviewFingerprint } from "./named-collection-identity.js";
import {
  createEmptyNamedCollection,
  createNamedImportedCollection,
  findActiveNamedCollectionNameCollision,
  getBinderPresentation,
  getNamedCollectionIdentity,
  hasBinderPresentationFacet,
  namedCollectionRetirementFacetState,
  renameNamedCollectionIdentity,
  restoreNamedCollectionIdentity,
  retireNamedCollectionIdentity,
} from "./named-collection-schema.js";
import { CollectionStoreError } from "./named-collection-store-error.js";
import { hasRegisteredDeckFacet } from "./registered-decks-schema.js";
import { isRetiredPrimary } from "./retired-primary.js";
import { anyOfSql, type SearchFilterContext, searchFilterSql } from "./search-filter-sql.js";

export { CollectionStoreError } from "./named-collection-store-error.js";

export interface ApplyCollectionImportOptions {
  sourceNamespace: string;
  format?: "auto" | CollectionImportFormat;
  corrections?: CollectionImportCorrection[];
  acknowledgeWarnings?: boolean;
  expectedActiveSnapshotId?: string | null;
  appliedAt?: string;
}

export interface ApplyCollectionImportReport {
  state: "applied" | "no-op";
  sourceNamespace: string;
  snapshotId: string;
  previousSnapshotId?: string;
  importBatchId: string;
  contentSha256: string;
  sourceContentSha256: string;
  rows: number;
  quantity: number;
  preview: CollectionImportPreview;
}

export interface NamedCollectionImportReview {
  destination: CollectionDestination;
  collectionId: string;
  sourceNamespace: string;
  expectedActiveSnapshotId: string | null;
  mode: "import-replace";
  effectiveContentSha256: string;
  sourceContentSha256: string;
  nameKey: string | null;
  fingerprint: DestinationReviewFingerprint;
  preview: CollectionImportPreview;
}

export interface ApplyNamedCollectionImportOptions {
  destination: CollectionDestination;
  destinationReviewFingerprint: DestinationReviewFingerprint;
  format?: "auto" | CollectionImportFormat;
  corrections?: CollectionImportCorrection[];
  acknowledgeWarnings?: boolean;
  appliedAt?: string;
}

export interface ApplyNamedCollectionImportReport extends ApplyCollectionImportReport {
  destinationKind: "new" | "existing";
  collectionId: string;
}

export interface ResolvedNamedCollectionDestination {
  kind: "new" | "existing";
  collectionId: string;
  sourceNamespace: string;
  expectedActiveSnapshotId: string | null;
  nameKey: string | null;
}

const namedCollectionReviewOptionsSchema = z.strictObject({
  destination: collectionDestinationSchema,
  format: z.enum(["auto", "generic-collection-csv", "manabox-collection-csv"]).optional(),
  corrections: z
    .array(z.strictObject({ rowNumber: z.number().int().positive(), printingId: printingIdSchema }))
    .optional(),
});
const namedCollectionApplyOptionsSchema = namedCollectionReviewOptionsSchema.extend({
  destinationReviewFingerprint: destinationReviewFingerprintSchema,
  acknowledgeWarnings: z.boolean().optional(),
  appliedAt: timestampSchema.optional(),
});

export interface ApplyNamedCollectionRenameOptions {
  collectionId: string;
  displayName: string;
  expectedDisplayName: string;
  accentColor?: string | null;
  coverImage?: string | null;
  expectedAccentColor?: string | null;
  expectedCoverImage?: string | null;
  renamedAt?: string;
}

export interface ApplyNamedCollectionRenameReport {
  state: "renamed" | "no-op";
  collectionId: string;
  displayName: string;
  accentColor: string | null;
  coverImage: string | null;
}

const namedCollectionRenameOptionsSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  expectedDisplayName: namedCollectionDisplayNameSchema,
  accentColor: binderAccentColorSchema.nullable().optional(),
  coverImage: binderCoverImageSchema.nullable().optional(),
  expectedAccentColor: binderAccentColorSchema.nullable().optional(),
  expectedCoverImage: binderCoverImageSchema.nullable().optional(),
  renamedAt: timestampSchema.optional(),
});

export interface ApplyNamedCollectionRetirementOptions {
  collectionId: string;
  expectedDisplayName: string;
  expectedActiveSnapshotId: string | null;
  /** Moved copies the reviewer saw; apply refuses when the live release set differs. */
  expectedRelocatedCopies?: number;
  retiredAt?: string;
}

export interface ApplyNamedCollectionRetirementReport {
  state: "retired";
  collectionId: string;
  displayName: string;
  retiredAt: string;
}

export interface ApplyEmptyNamedCollectionOptions {
  displayName: string;
  accentColor?: string | null;
  coverImage?: string | null;
  createdAt?: string;
}

export interface ApplyEmptyNamedCollectionReport {
  state: "created";
  collectionId: string;
  displayName: string;
  accentColor: string | null;
  coverImage: string | null;
}

const namedCollectionCreateOptionsSchema = z.strictObject({
  displayName: namedCollectionDisplayNameSchema,
  accentColor: binderAccentColorSchema.nullable().optional(),
  coverImage: binderCoverImageSchema.nullable().optional(),
  createdAt: timestampSchema.optional(),
});

export interface ApplyNamedCollectionRestoreOptions {
  collectionId: string;
  expectedDisplayName: string;
  expectedActiveSnapshotId: string | null;
  expectedRetiredAt: string;
  displayName?: string;
  restoredAt?: string;
}

export interface ApplyNamedCollectionRestoreReport {
  state: "restored";
  collectionId: string;
  displayName: string;
}

const expectedActiveSnapshotIdSchema = z.union([z.string().min(1).max(200), z.null()]);
const namedCollectionRetirementOptionsSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  expectedDisplayName: namedCollectionDisplayNameSchema,
  expectedActiveSnapshotId: expectedActiveSnapshotIdSchema,
  expectedRelocatedCopies: z.number().int().nonnegative().optional(),
  retiredAt: timestampSchema.optional(),
});
const namedCollectionRestoreOptionsSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  expectedDisplayName: namedCollectionDisplayNameSchema,
  expectedActiveSnapshotId: expectedActiveSnapshotIdSchema,
  expectedRetiredAt: timestampSchema,
  displayName: namedCollectionDisplayNameSchema.optional(),
  restoredAt: timestampSchema.optional(),
});

export interface CurrentCollectionLot {
  snapshotId: string;
  lotId: string;
  oracleId?: string;
  printingId?: string;
  finish?: Finish;
  condition: string;
  language?: string;
  quantity: number;
  sourceKind: "import" | "manual";
  sourceNamespace: string;
  importBatchId?: string;
  importRowOrdinal?: number;
  purchasePriceAmount?: string;
  purchasePriceCurrency?: string;
  acquiredAt?: string;
  createdAt: string;
}

export interface CollectionReviewItem extends CurrentCollectionLot {
  cardName: string;
  /** Flavor name printed on this exact card; cardName stays the Oracle identity. */
  displayName?: string;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  imageUri?: string;
  imageFace?: number;
  imageSize?: "small" | "normal";
  rarity?: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
  /** Current mark; null when the store predates the editable lot columns. */
  signed: boolean | null;
  proxy: boolean | null;
  altered: boolean | null;
  misprint: boolean | null;
  comparisonPrice:
    | { state: "known"; amount: string; currency: string; observedAt: string }
    | { state: "unknown"; reason: string; observedAt: string }
    | { state: "missing" };
  /** Present only when grouped by card: facts over every matching lot behind the entry. */
  group?: { lots: number; versions: number; quantity: number; pricedQuantity: number; value: string | null };
}

export interface CollectionReviewPage {
  sourceNamespace: string;
  activeSnapshotId: string | null;
  previousSnapshotId: string | null;
  sourceKind: "import" | "manual" | null;
  totalLots: number;
  totalQuantity: number;
  matchingLots: number;
  matchingQuantity: number;
  currentValue: CollectionCurrentValue;
  offset: number;
  limit: number;
  /** Present only when grouped by card: number of grouped card entries matching. */
  matchingCards?: number;
  items: CollectionReviewItem[];
}

export type CollectionCurrentValue =
  | { state: "known"; amount: string; currency: "USD"; pricedLots: number; pricedQuantity: number }
  | { state: "unknown"; reason: "no-known-prices"; pricedLots: number; pricedQuantity: number };

export interface CollectionReviewOptions {
  ownedOnly?: boolean;
  catalogPriceFilters?: Extract<CatalogExplorerFilter, { kind: "price" }>[];
  offset?: number;
  limit?: number;
  query?: string;
  queryMode?: "card" | "set";
  setCode?: string;
  sort?: "name" | "set" | "collector-number" | "rarity" | "quantity" | "price";
  direction?: "asc" | "desc";
  filters?: CollectionExplorerFilter[];
  commanderContext?: AvailableCommanderCatalogContext;
  /** Restrict review output to one exact physical inventory lot. */
  lotId?: string;
  /** Group matching lots into one entry per card (or per lot when the card is unknown). */
  groupBy?: "card";
  /** Restrict matching lots to one Oracle card identity. */
  oracleId?: string;
  /** Selection read: return up to 20,001 matching lots in sort order instead of one page. */
  allMatching?: boolean;
}

export interface CollectionSetProgress {
  setCode: string;
  setName: string;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: "not-in-source" };
  totalCards: number;
  ownedCards: number;
  completionPercent: number;
}

export interface CollectionSetProgressPage {
  offset: number;
  limit: number;
  totalSets: number;
  sets: CollectionSetProgress[];
}

export interface CollectionSetProgressOptions {
  offset?: number;
  limit?: number;
  query?: string;
  sort?: "release" | "name" | "code" | "count" | "completion" | "owned";
  direction?: "asc" | "desc";
  hideUnowned?: boolean;
}

interface CollectionSetBase {
  setCode: string;
  setName: string;
  releasedAt: string | null;
  totalCards: number;
  eligiblePositionKeys: Set<string>;
}

export interface ManualHoldingInput {
  oracleId?: string;
  printingId?: string;
  finish?: Finish;
  condition?: string;
  language?: string;
  quantity: number;
  purchasePriceAmount?: string;
  purchasePriceCurrency?: string;
  acquiredAt?: string;
}

export type ManualHoldingChange =
  | { type: "add"; holding: ManualHoldingInput }
  | { type: "update"; lotId: string; holding: ManualHoldingInput }
  | { type: "remove"; lotId: string };

export interface ManualHoldingChangeOptions {
  sourceNamespace: string;
  change: ManualHoldingChange;
  expectedActiveSnapshotId?: string | null;
  changedAt?: string;
}

export interface ManualHoldingChangeReport {
  sourceNamespace: string;
  snapshotId: string;
  previousSnapshotId?: string;
  addedLotId?: string;
  lots: CurrentCollectionLot[];
}

export interface ReviewedSnapshotRemoval {
  lotId: string;
  quantity: number;
}

/**
 * A new manual lot supplied by a reviewed caller. Callers that already hold the
 * normalized form of `validateManualHolding` may pass it directly; the successor
 * still revalidates the catalog-backed identity before inserting anything.
 */
export interface ManualLotInput extends ManualHoldingInput {
  id: string;
  createdAt: string;
}

export interface ApplyReviewedSnapshotSuccessorInput {
  sourceNamespace: string;
  expectedActiveSnapshotId: string;
  removals: ReviewedSnapshotRemoval[];
  additions: ManualLotInput[];
}

export interface ApplyReviewedSnapshotSuccessorReport {
  snapshotId: string;
  removed: ReviewedSnapshotRemoval[];
  replacementLots: Array<{ oldLotId: string; newLotId: string }>;
  addedLotIds: string[];
}

interface SourceHeadRow {
  source_kind: "import" | "manual";
  active_snapshot_id: string;
  import_batch_id: string | null;
  content_sha256: string | null;
  previous_snapshot_id: string | null;
}

interface LotRow {
  snapshot_id: string;
  id: string;
  oracle_id: string | null;
  printing_id: string | null;
  finish: Finish | null;
  condition: string;
  language: string | null;
  quantity: number;
  source_kind: "import" | "manual";
  source_namespace: string;
  import_batch_id: string | null;
  import_row_ordinal: number | null;
  purchase_price_amount: string | null;
  purchase_price_currency: string | null;
  acquired_at: string | null;
  created_at: string;
}

export function applyCollectionImport(
  connection: DatabaseConnection,
  input: string,
  options: ApplyCollectionImportOptions,
): ApplyCollectionImportReport {
  assertCurrentSchema(connection);
  validateNamespace(options.sourceNamespace);
  assertPrimaryImportAllowed(connection, options.sourceNamespace);
  const preview = previewCollectionImport(catalogForUserWrite(connection), input, {
    format: options.format,
    corrections: options.corrections,
  });
  return applyResolvedCollectionImport(connection, preview, options);
}

/**
 * Read-only destination resolution. Metadata helpers take raw Database.Database,
 * so all callers pass `connection.sqlite`.
 */
export function resolveNamedCollectionDestination(
  db: Database.Database,
  destinationInput: unknown,
): ResolvedNamedCollectionDestination {
  const destination = collectionDestinationSchema.parse(destinationInput);
  if (destination.kind === "new") {
    z.string()
      .regex(/^collection-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
      .parse(destination.proposedSourceNamespace);
    const nameKey = canonicalNamedCollectionNameKey(destination.name);
    if (db.prepare("SELECT 1 FROM named_collections WHERE id=?").get(destination.proposedCollectionId)) {
      throw new CollectionStoreError("The proposed collection ID is already in use.", "destination-id-collision");
    }
    if (findActiveNamedCollectionNameCollision(db, nameKey)) {
      throw new CollectionStoreError(
        "A collection with that name already exists; choose another name.",
        "destination-name-collision",
      );
    }
    if (db.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(destination.proposedSourceNamespace)) {
      throw new CollectionStoreError(
        "The proposed collection source namespace is already in use.",
        "destination-source-collision",
      );
    }
    return {
      kind: "new",
      collectionId: destination.proposedCollectionId,
      sourceNamespace: destination.proposedSourceNamespace,
      expectedActiveSnapshotId: null,
      nameKey,
    };
  }
  const identity = getNamedCollectionIdentity(db, destination.collectionId);
  if (!identity || isInternalCollectionNamespace(identity.sourceNamespace)) {
    // Deck-owned "new cards" sources are never CSV destinations.
    throw new CollectionStoreError(`Collection ${destination.collectionId} does not exist.`, "destination-absent");
  }
  const source = db
    .prepare("SELECT source_kind FROM collection_sources WHERE namespace=?")
    .get(identity.sourceNamespace) as { source_kind: "import" | "manual" } | undefined;
  if (!source) {
    throw new CollectionStoreError("Destination collection source is not present.", "destination-absent");
  }
  if (source.source_kind !== "import" && identity.sourceNamespace === "primary-collection") {
    throw new CollectionStoreError(
      "CSV import into the manual Main collection is invalid.",
      "destination-kind-invalid",
    );
  }
  const head = db
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
    .get(identity.sourceNamespace) as { active_snapshot_id: string } | undefined;
  return {
    kind: "existing",
    collectionId: identity.id,
    sourceNamespace: identity.sourceNamespace,
    expectedActiveSnapshotId: head?.active_snapshot_id ?? null,
    nameKey: null,
  };
}

/**
 * Resolve and preview without writing. Known content in another source warns
 * that this destination records separate physical holdings.
 */
export function reviewNamedCollectionImport(
  connection: DatabaseConnection,
  input: string,
  options: {
    destination: CollectionDestination;
    format?: "auto" | CollectionImportFormat;
    corrections?: CollectionImportCorrection[];
  },
  resolutions?: Map<string, CollectionImportResolution>,
): NamedCollectionImportReview {
  options = namedCollectionReviewOptionsSchema.parse(options);
  input = z.string().parse(input);
  const destination = collectionDestinationSchema.parse(options.destination);
  const resolved = resolveNamedCollectionDestination(connection.sqlite, destination);
  const preview = previewCollectionImport(connection, input, {
    format: options.format,
    corrections: options.corrections,
    ...(resolutions ? { resolutions } : {}),
  });
  return buildNamedCollectionImportReview(connection, destination, resolved, preview);
}

/**
 * The same review with a bounded, yielding row pass so the loopback API can
 * answer progress polls. Resolution and fingerprints are unchanged.
 */
export async function reviewNamedCollectionImportProgressive(
  connection: DatabaseConnection,
  input: string,
  options: {
    destination: CollectionDestination;
    format?: "auto" | CollectionImportFormat;
    corrections?: CollectionImportCorrection[];
  },
  resolutions?: Map<string, CollectionImportResolution>,
  onProgress?: CollectionImportRowProgressReporter,
): Promise<NamedCollectionImportReview> {
  options = namedCollectionReviewOptionsSchema.parse(options);
  input = z.string().parse(input);
  const destination = collectionDestinationSchema.parse(options.destination);
  const resolved = resolveNamedCollectionDestination(connection.sqlite, destination);
  const preview = await previewCollectionImportProgressive(
    connection,
    input,
    {
      format: options.format,
      corrections: options.corrections,
      ...(resolutions ? { resolutions } : {}),
    },
    onProgress,
  );
  return buildNamedCollectionImportReview(connection, destination, resolved, preview);
}

function buildNamedCollectionImportReview(
  connection: DatabaseConnection,
  destination: CollectionDestination,
  resolved: ReturnType<typeof resolveNamedCollectionDestination>,
  preview: CollectionImportPreview,
): NamedCollectionImportReview {
  const fingerprint = destinationReviewFingerprint({
    destination,
    sourceNamespace: resolved.sourceNamespace,
    expectedActiveSnapshotId: resolved.expectedActiveSnapshotId,
    mode: "import-replace",
    effectiveContentSha256: preview.contentSha256,
    sourceContentSha256: preview.sourceContentSha256,
  });
  return freezeImportData({
    destination,
    collectionId: resolved.collectionId,
    sourceNamespace: resolved.sourceNamespace,
    expectedActiveSnapshotId: resolved.expectedActiveSnapshotId,
    mode: "import-replace",
    effectiveContentSha256: preview.contentSha256,
    sourceContentSha256: preview.sourceContentSha256,
    nameKey: resolved.nameKey,
    fingerprint,
    preview: freezeImportData(preview),
  });
}

export function applyNamedCollectionImport(
  connection: DatabaseConnection,
  input: string,
  options: ApplyNamedCollectionImportOptions,
): ApplyNamedCollectionImportReport {
  options = freezeImportData(namedCollectionApplyOptionsSchema.parse(options));
  assertCurrentSchema(connection);
  if (connection.sqlite.inTransaction) {
    throw new CollectionStoreError(
      "applyNamedCollectionImport owns its own transaction; call from outside any active transaction.",
      "schema-incompatible",
    );
  }
  const review = reviewNamedCollectionImport(connection, input, {
    destination: options.destination,
    format: options.format,
    corrections: options.corrections,
  });
  if (review.fingerprint !== options.destinationReviewFingerprint) {
    throw new CollectionStoreError(
      "Destination review is stale or belongs to another collection; review again.",
      "destination-review-stale",
    );
  }
  assertApplicablePreview(review.preview, options.acknowledgeWarnings ?? false);
  const appliedAt = validateTimestamp(options.appliedAt ?? new Date().toISOString(), "appliedAt");
  const apply = connection.sqlite.transaction(() =>
    applyNamedCollectionImportInTransaction(connection, review, options, appliedAt),
  );
  return apply.immediate();
}

function applyNamedCollectionImportInTransaction(
  connection: DatabaseConnection,
  review: NamedCollectionImportReview,
  options: ApplyNamedCollectionImportOptions,
  appliedAt: string,
): ApplyNamedCollectionImportReport {
  if (!connection.sqlite.inTransaction) throw new Error("Named import requires a controlled transaction");
  assertApplicablePreview(review.preview, options.acknowledgeWarnings ?? false);
  const destination = collectionDestinationSchema.parse(review.destination);
  const resolved = resolveNamedCollectionDestination(connection.sqlite, destination);
  const currentFingerprint = destinationReviewFingerprint({
    destination,
    sourceNamespace: resolved.sourceNamespace,
    expectedActiveSnapshotId: resolved.expectedActiveSnapshotId,
    mode: "import-replace",
    effectiveContentSha256: review.preview.contentSha256,
    sourceContentSha256: review.preview.sourceContentSha256,
  });
  if (currentFingerprint !== review.fingerprint || currentFingerprint !== options.destinationReviewFingerprint) {
    throw new CollectionStoreError("Destination changed after review; review again.", "destination-review-stale");
  }
  if (resolved.kind === "new") {
    if (!resolved.nameKey || destination.kind !== "new") {
      throw new CollectionStoreError(
        "New destination review did not bind a valid name key.",
        "destination-review-stale",
      );
    }
    createNamedImportedCollection(connection.sqlite, {
      id: resolved.collectionId,
      sourceNamespace: resolved.sourceNamespace,
      displayName: destination.name,
      nameKey: resolved.nameKey,
      createdAt: appliedAt,
      updatedAt: appliedAt,
    });
  }
  const report = applyResolvedCollectionImportInTransaction(
    connection,
    review.preview,
    { sourceNamespace: resolved.sourceNamespace, expectedActiveSnapshotId: resolved.expectedActiveSnapshotId },
    appliedAt,
    true,
  );
  return {
    ...report,
    destinationKind: resolved.kind,
    collectionId: resolved.collectionId,
  };
}

/** Core-generated resolution, usable only within its exact guarded catalog write. */
export function prepareCollectionImportForCatalogWrite(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyCollectionImportOptions,
): { readonly preview: CollectionImportPreview; apply(user: DatabaseConnection): ApplyCollectionImportReport } {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  const privateOptions = freezeImportData(structuredClone(options));
  const preview = freezeImportData(previewCollectionImport(catalog, input, privateOptions));
  return Object.freeze({
    preview,
    apply(user: DatabaseConnection) {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared collection import requires its exact catalog user-write context");
      }
      return applyResolvedCollectionImport(user, preview, privateOptions);
    },
  });
}

export function prepareNamedCollectionImportForCatalogWrite(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyNamedCollectionImportOptions,
  resolutions?: Map<string, CollectionImportResolution>,
): {
  readonly preview: CollectionImportPreview;
  readonly review: NamedCollectionImportReview;
  apply(user: DatabaseConnection): ApplyNamedCollectionImportReport;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  const privateOptions = freezeImportData(namedCollectionApplyOptionsSchema.parse(options));
  const review = reviewNamedCollectionImport(
    catalog,
    input,
    {
      destination: privateOptions.destination,
      format: privateOptions.format,
      corrections: privateOptions.corrections,
    },
    resolutions,
  );
  return sealPreparedNamedCollectionImport(catalog, review, privateOptions);
}

/** Yielding counterpart used by the apply route so progress polls stay answerable. */
export async function prepareNamedCollectionImportForCatalogWriteProgressive(
  catalog: DatabaseConnection,
  input: string,
  options: ApplyNamedCollectionImportOptions,
  resolutions?: Map<string, CollectionImportResolution>,
  onProgress?: CollectionImportRowProgressReporter,
  reviewedPreview?: CollectionImportPreview,
): Promise<{
  readonly preview: CollectionImportPreview;
  readonly review: NamedCollectionImportReview;
  apply(user: DatabaseConnection): ApplyNamedCollectionImportReport;
}> {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  const privateOptions = freezeImportData(namedCollectionApplyOptionsSchema.parse(options));
  // The caller proves the same catalog, format and corrections; this proves the same file. Only parse and
  // row resolution are skipped: destination and fingerprint are rebuilt from current state.
  if (
    reviewedPreview &&
    reviewedPreview.sourceContentSha256 === createHash("sha256").update(input, "utf8").digest("hex")
  ) {
    const destination = collectionDestinationSchema.parse(privateOptions.destination);
    const resolved = resolveNamedCollectionDestination(catalog.sqlite, destination);
    return sealPreparedNamedCollectionImport(
      catalog,
      buildNamedCollectionImportReview(catalog, destination, resolved, reviewedPreview),
      privateOptions,
    );
  }
  const review = await reviewNamedCollectionImportProgressive(
    catalog,
    input,
    {
      destination: privateOptions.destination,
      format: privateOptions.format,
      corrections: privateOptions.corrections,
    },
    resolutions,
    onProgress,
  );
  return sealPreparedNamedCollectionImport(catalog, review, privateOptions);
}

function sealPreparedNamedCollectionImport(
  catalog: DatabaseConnection,
  review: NamedCollectionImportReview,
  privateOptions: ApplyNamedCollectionImportOptions,
): {
  readonly preview: CollectionImportPreview;
  readonly review: NamedCollectionImportReview;
  apply(user: DatabaseConnection): ApplyNamedCollectionImportReport;
} {
  if (privateOptions.destinationReviewFingerprint !== review.fingerprint) {
    throw new CollectionStoreError(
      "Destination review is stale or belongs to another collection; review again.",
      "destination-review-stale",
    );
  }
  return Object.freeze({
    preview: review.preview,
    review,
    apply(user: DatabaseConnection) {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared named collection import requires its exact catalog user-write context");
      }
      assertApplicablePreview(review.preview, privateOptions.acknowledgeWarnings ?? false);
      const appliedAt = validateTimestamp(privateOptions.appliedAt ?? new Date().toISOString(), "appliedAt");
      return applyNamedCollectionImportInTransaction(user, review, privateOptions, appliedAt);
    },
  });
}

/**
 * Seal one rename against its exact verified catalog lease. The expected label
 * is compared inside the guarded transaction, so a concurrent rename can never
 * be overwritten between validation and the metadata-only update.
 */
function sameBinderCover(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  const a = parseBinderCoverImage(left),
    b = parseBinderCoverImage(right);
  return !!a && !!b && a.printingId === b.printingId && a.faceIndex === b.faceIndex && a.size === b.size;
}

export function prepareNamedCollectionRenameForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRenameOptions,
): {
  readonly options: ApplyNamedCollectionRenameOptions;
  readonly coverState: { coverChanged: boolean };
  apply(user: DatabaseConnection): ApplyNamedCollectionRenameReport;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  const privateOptions = freezeImportData(namedCollectionRenameOptionsSchema.parse(options));
  const coverState = { coverChanged: false };
  return Object.freeze({
    options: privateOptions,
    coverState,
    apply(user: DatabaseConnection) {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared named collection rename requires its exact catalog user-write context");
      }
      coverState.coverChanged =
        privateOptions.coverImage !== undefined &&
        hasBinderPresentationFacet(user.sqlite) &&
        !sameBinderCover(
          privateOptions.coverImage,
          getBinderPresentation(user.sqlite, privateOptions.collectionId).coverImage,
        );
      const renamedAt = validateTimestamp(privateOptions.renamedAt ?? new Date().toISOString(), "renamedAt");
      const outcome = renameNamedCollectionIdentity(user.sqlite, {
        id: privateOptions.collectionId,
        displayName: privateOptions.displayName,
        expectedDisplayName: privateOptions.expectedDisplayName,
        presentation: {
          ...(privateOptions.accentColor === undefined ? {} : { accentColor: privateOptions.accentColor }),
          ...(privateOptions.coverImage === undefined ? {} : { coverImage: privateOptions.coverImage }),
        },
        expectedPresentation: {
          ...(privateOptions.expectedAccentColor === undefined
            ? {}
            : { accentColor: privateOptions.expectedAccentColor }),
          ...(privateOptions.expectedCoverImage === undefined ? {} : { coverImage: privateOptions.expectedCoverImage }),
        },
        updatedAt: renamedAt,
      });
      if (outcome.state === "not-found")
        throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
      if (outcome.state === "stale-name")
        throw new CollectionStoreError(
          "Named collection name changed after it was reviewed; reload and rename again.",
          "named-collection-name-stale",
        );
      if (outcome.state === "name-collision")
        throw new CollectionStoreError("Another collection already uses that name.", "named-collection-name-collision");
      if (outcome.state === "stale-presentation")
        throw new CollectionStoreError(
          "Binder accent or cover changed after it was read; reload and try again.",
          "binder-presentation-stale",
        );
      return {
        state: outcome.state,
        collectionId: outcome.id,
        displayName: outcome.displayName,
        accentColor: outcome.accentColor,
        coverImage: outcome.coverImage,
      };
    },
  });
}

/** Seal one empty-binder creation against the verified catalog lease. */
export function prepareEmptyNamedCollectionForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyEmptyNamedCollectionOptions,
): {
  readonly options: Readonly<
    ApplyEmptyNamedCollectionOptions & {
      collectionId: string;
      sourceNamespace: string;
      snapshotId: string;
      createdAt: string;
    }
  >;
  readonly coverState: { coverChanged: boolean };
  apply(user: DatabaseConnection): ApplyEmptyNamedCollectionReport;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  if (namedCollectionRetirementFacetState(catalog.sqlite) !== "exact" && !hasRegisteredDeckFacet(catalog.sqlite))
    throw new CollectionStoreError(
      "Named collection retirement metadata is unsupported on this store.",
      "named-collection-metadata-unsupported",
    );
  const parsed = namedCollectionCreateOptionsSchema.parse(options);
  const displayName = parsed.displayName;
  const { accentColor, coverImage } = parsed;
  const createdAt = validateTimestamp(parsed.createdAt ?? new Date().toISOString(), "createdAt");
  if (findActiveNamedCollectionNameCollision(catalog.sqlite, canonicalNamedCollectionNameKey(displayName)))
    throw new CollectionStoreError("Another collection already uses that name.", "named-collection-name-collision");
  const collectionId = randomUUID(),
    sourceNamespace = `collection-${randomUUID()}`,
    snapshotId = randomUUID();
  const privateOptions = Object.freeze({
    displayName,
    ...(accentColor === undefined ? {} : { accentColor }),
    coverImage: coverImage ?? null,
    createdAt,
    collectionId,
    sourceNamespace,
    snapshotId,
  });
  const coverState = { coverChanged: privateOptions.coverImage !== null };
  return Object.freeze({
    options: privateOptions,
    coverState,
    apply(user: DatabaseConnection): ApplyEmptyNamedCollectionReport {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared named collection creation requires its exact catalog user-write context");
      }
      try {
        const created = createEmptyNamedCollection(user.sqlite, privateOptions);
        return {
          state: "created",
          collectionId: created.id,
          displayName: created.displayName,
          accentColor: privateOptions.accentColor ?? null,
          coverImage: privateOptions.coverImage,
        };
      } catch (error) {
        if (/already uses that name/iu.test((error as Error).message))
          throw new CollectionStoreError(
            "Another collection already uses that name.",
            "named-collection-name-collision",
          );
        throw error;
      }
    },
  });
}

function assertNamedCollectionRetirementSupported(catalog: DatabaseConnection): void {
  if (namedCollectionRetirementFacetState(catalog.sqlite) !== "exact") {
    throw new CollectionStoreError(
      "Named collection retirement metadata is unsupported on this store.",
      "named-collection-metadata-unsupported",
    );
  }
}

/**
 * A registered-deck store is a V1 named-collection store with no `retired_at`
 * column (the facets cannot be combined). Deleting a binder removes its current
 * ownership: the active head and the collection identity go in the guarded
 * transaction, so no active snapshot counts it any more and it no longer lists.
 * Snapshots, lots and the source row stay hidden as retained history, exactly
 * like a retirement keeps its rows. A registered deck owns its own collection,
 * so no deck row, head, lot or quantity is touched.
 */
export function deleteRegisteredDeckFacetBinder(
  user: DatabaseConnection,
  options: Readonly<ApplyNamedCollectionRetirementOptions & { retiredAt: string }>,
): ApplyNamedCollectionRetirementReport {
  const db = user.sqlite;
  assert(db.inTransaction, "Binder deletion requires the guarded caller transaction");
  const identity = getNamedCollectionIdentity(db, options.collectionId);
  if (!identity) throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
  if (db.prepare("SELECT 1 FROM registered_decks WHERE collection_id = ?").get(options.collectionId))
    throw new CollectionStoreError(
      "This collection belongs to a registered deck; use its disassemble options.",
      "named-collection-registered-deck",
    );
  if (isInternalCollectionNamespace(identity.sourceNamespace))
    throw new CollectionStoreError(
      "Reserved internal collections cannot be retired.",
      "named-collection-internal-protected",
    );
  if (identity.displayName !== options.expectedDisplayName)
    throw new CollectionStoreError(
      "Named collection name changed after it was reviewed; reload and try again.",
      "named-collection-name-stale",
    );
  const activeSnapshotId =
    (db
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(identity.sourceNamespace) as string | undefined) ?? null;
  if (activeSnapshotId !== options.expectedActiveSnapshotId)
    throw new CollectionStoreError(
      "Named collection contents changed after they were reviewed; reload and try again.",
      "named-collection-stale-head",
    );
  if (options.expectedRelocatedCopies)
    throw new CollectionStoreError(
      "Moved copies changed after they were reviewed; reload and try again.",
      "named-collection-relocation-stale",
    );
  if (activeSnapshotId !== null) {
    const head = db
      .prepare("DELETE FROM collection_source_heads WHERE source_namespace = ? AND active_snapshot_id = ?")
      .run(identity.sourceNamespace, activeSnapshotId);
    assert.equal(head.changes, 1, "Binder deletion head changed");
  }
  const collection = db
    .prepare("DELETE FROM named_collections WHERE id = ? AND display_name = ?")
    .run(identity.id, identity.displayName);
  assert.equal(collection.changes, 1, "Binder deletion collection changed");
  return {
    state: "retired",
    collectionId: identity.id,
    displayName: identity.displayName,
    retiredAt: options.retiredAt,
  };
}

/**
 * Seal one retirement against its exact verified catalog lease. The caller
 * supplies the reviewed label and active head; both are compared inside the
 * guarded transaction. The retirement timestamp is computed exactly once here,
 * never inside the retriable writer callback.
 */
export function prepareNamedCollectionRetirementForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRetirementOptions,
  intent: "retire" | "delete" = "retire",
): {
  readonly options: Readonly<ApplyNamedCollectionRetirementOptions & { retiredAt: string }>;
  apply(user: DatabaseConnection): ApplyNamedCollectionRetirementReport;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  const registeredDeckFacet = hasRegisteredDeckFacet(catalog.sqlite);
  if (!registeredDeckFacet || intent !== "delete") assertNamedCollectionRetirementSupported(catalog);
  const parsed = namedCollectionRetirementOptionsSchema.parse(options);
  const privateOptions = Object.freeze({
    ...parsed,
    retiredAt: validateTimestamp(parsed.retiredAt ?? new Date().toISOString(), "retiredAt"),
  });
  return Object.freeze({
    options: privateOptions,
    apply(user: DatabaseConnection): ApplyNamedCollectionRetirementReport {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared named collection retirement requires its exact catalog user-write context");
      }
      if (registeredDeckFacet) return deleteRegisteredDeckFacetBinder(user, privateOptions);
      const outcome = retireNamedCollectionIdentity(user.sqlite, {
        id: privateOptions.collectionId,
        expectedDisplayName: privateOptions.expectedDisplayName,
        expectedActiveSnapshotId: privateOptions.expectedActiveSnapshotId,
        retiredAt: privateOptions.retiredAt,
      });
      if (outcome.state === "retired")
        return {
          state: "retired",
          collectionId: outcome.id,
          displayName: outcome.displayName,
          retiredAt: outcome.retiredAt,
        };
      if (outcome.state === "metadata-unsupported")
        throw new CollectionStoreError(
          "Named collection retirement metadata is unsupported on this store.",
          "named-collection-metadata-unsupported",
        );
      if (outcome.state === "not-found")
        throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
      if (outcome.state === "internal-protected")
        throw new CollectionStoreError(
          "Reserved internal collections cannot be retired.",
          "named-collection-internal-protected",
        );
      if (outcome.state === "stale-name")
        throw new CollectionStoreError(
          "Named collection name changed after it was reviewed; reload and try again.",
          "named-collection-name-stale",
        );
      if (outcome.state === "stale-head")
        throw new CollectionStoreError(
          "Named collection contents changed after they were reviewed; reload and try again.",
          "named-collection-stale-head",
        );
      if (outcome.state === "already-retired")
        throw new CollectionStoreError("Named collection is already retired.", "named-collection-already-retired");
      throw new CollectionStoreError(
        "This collection cannot be retired on this store.",
        "named-collection-metadata-unsupported",
      );
    },
  });
}

/**
 * Seal one restore against its exact verified catalog lease. The expected
 * retirement timestamp is the idempotency receipt; the optional explicit label
 * is the only identity-visible field the restore may change.
 */
export function prepareNamedCollectionRestoreForCatalogWrite(
  catalog: DatabaseConnection,
  options: ApplyNamedCollectionRestoreOptions,
): {
  readonly options: Readonly<ApplyNamedCollectionRestoreOptions & { restoredAt: string }>;
  apply(user: DatabaseConnection): ApplyNamedCollectionRestoreReport;
} {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly) {
    throw new Error("Expected a verified readonly catalog lease");
  }
  assertNamedCollectionRetirementSupported(catalog);
  const parsed = namedCollectionRestoreOptionsSchema.parse(options);
  const privateOptions = Object.freeze({
    ...parsed,
    restoredAt: validateTimestamp(parsed.restoredAt ?? new Date().toISOString(), "restoredAt"),
  });
  return Object.freeze({
    options: privateOptions,
    apply(user: DatabaseConnection): ApplyNamedCollectionRestoreReport {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog) {
        throw new Error("Prepared named collection restore requires its exact catalog user-write context");
      }
      const outcome = restoreNamedCollectionIdentity(user.sqlite, {
        id: privateOptions.collectionId,
        expectedDisplayName: privateOptions.expectedDisplayName,
        expectedActiveSnapshotId: privateOptions.expectedActiveSnapshotId,
        expectedRetiredAt: privateOptions.expectedRetiredAt,
        restoredAt: privateOptions.restoredAt,
        ...(privateOptions.displayName === undefined ? {} : { displayName: privateOptions.displayName }),
      });
      if (outcome.state === "restored")
        return { state: "restored", collectionId: outcome.id, displayName: outcome.displayName };
      if (outcome.state === "metadata-unsupported")
        throw new CollectionStoreError(
          "Named collection retirement metadata is unsupported on this store.",
          "named-collection-metadata-unsupported",
        );
      if (outcome.state === "not-found")
        throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
      if (outcome.state === "stale-name")
        throw new CollectionStoreError(
          "Named collection name changed after it was reviewed; reload and try again.",
          "named-collection-name-stale",
        );
      if (outcome.state === "stale-head")
        throw new CollectionStoreError(
          "Named collection contents changed after they were reviewed; reload and try again.",
          "named-collection-stale-head",
        );
      if (outcome.state === "not-retired")
        throw new CollectionStoreError("Named collection is not retired.", "named-collection-not-retired");
      if (outcome.state === "stale-retirement")
        throw new CollectionStoreError(
          "Named collection retirement state changed after it was reviewed; reload and try again.",
          "named-collection-stale-retirement",
        );
      throw new CollectionStoreError(
        "Another active collection already uses that name; choose a new label or free the name.",
        "named-collection-name-collision",
      );
    },
  });
}

// Preview and options contain only plain records, arrays and scalar CSV values.
function freezeImportData<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeImportData(child);
    Object.freeze(value);
  }
  return value;
}

// No caller-supplied preview can reach persistence through a public API.
function applyResolvedCollectionImport(
  connection: DatabaseConnection,
  preview: CollectionImportPreview,
  options: ApplyCollectionImportOptions,
): ApplyCollectionImportReport {
  assertCurrentSchema(connection);
  const sourceNamespace = validateNamespace(options.sourceNamespace);
  assertPrimaryImportAllowed(connection, sourceNamespace);
  assertApplicablePreview(preview, options.acknowledgeWarnings ?? false);
  const appliedAt = validateTimestamp(options.appliedAt ?? new Date().toISOString(), "appliedAt");
  return connection.sqlite
    .transaction(() => applyResolvedCollectionImportInTransaction(connection, preview, options, appliedAt))
    .immediate();
}

function applyResolvedCollectionImportInTransaction(
  connection: DatabaseConnection,
  preview: CollectionImportPreview,
  options: ApplyCollectionImportOptions,
  appliedAt: string,
  namedBinder = false,
): ApplyCollectionImportReport {
  const sourceNamespace = validateNamespace(options.sourceNamespace);
  // Foreign keys are enforced per statement, so this write needs no whole-database
  // scan afterwards; that scan grew with retained import history (seconds to
  // minutes on a live-sized store) and proved nothing an aborted statement had not.
  assertForeignKeyEnforcement(connection);
  assertPrimaryImportAllowed(connection, sourceNamespace);
  const current = getSourceHead(connection, sourceNamespace);
  assertExpectedHead(options, current?.active_snapshot_id ?? null);
  const storedSource = connection.sqlite
    .prepare("SELECT source_kind FROM collection_sources WHERE namespace = ?")
    .get(sourceNamespace) as { source_kind: "import" | "manual" } | undefined;
  if (!namedBinder && storedSource && storedSource.source_kind !== "import") {
    throw new CollectionStoreError(
      `Collection source ${JSON.stringify(sourceNamespace)} is manual, not imported.`,
      "source-kind-conflict",
    );
  }

  ensureSource(connection, sourceNamespace, storedSource?.source_kind ?? "import", appliedAt);
  // Every apply is its own batch and its own fresh lots, even for an identical
  // file; no current lot is adopted into this batch.
  const batchId = ensureImportBatch(connection, sourceNamespace, preview, appliedAt);
  const snapshotId = randomUUID();
  connection.sqlite
    .prepare(`
    INSERT INTO collection_snapshots (
      id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
    ) VALUES (?, ?, ?, ?, 'import-replace', ?)
  `)
    .run(snapshotId, sourceNamespace, current?.active_snapshot_id ?? null, batchId, appliedAt);
  // Add to the binder: carry every active lot into the successor, then append this
  // batch's lots. The historical operation name is retained for stored history.
  if (current) {
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
      SELECT ?, inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?
    `)
      .run(snapshotId, current.active_snapshot_id);
  }
  connection.sqlite
    .prepare(`
    INSERT OR IGNORE INTO collection_snapshot_lots(snapshot_id, inventory_lot_id)
    SELECT ?, id FROM inventory_lots WHERE import_batch_id = ?
  `)
    .run(snapshotId, batchId);
  setSourceHead(connection, sourceNamespace, snapshotId, appliedAt);
  connection.sqlite
    .prepare(`
    UPDATE import_batches SET status = 'applied', applied_at = ? WHERE id = ?
  `)
    .run(appliedAt, batchId);
  return importReport("applied", sourceNamespace, snapshotId, current?.active_snapshot_id ?? null, batchId, preview);
}

export function applyManualHoldingChange(
  connection: DatabaseConnection,
  options: ManualHoldingChangeOptions,
): ManualHoldingChangeReport {
  assertCurrentSchema(connection);
  const sourceNamespace = validateNamespace(options.sourceNamespace);
  const changedAt = validateTimestamp(options.changedAt ?? new Date().toISOString(), "changedAt");
  const normalizedHolding =
    options.change.type === "remove"
      ? undefined
      : validateManualHolding(catalogForUserWrite(connection), options.change.holding);

  const apply = connection.sqlite.transaction(() => {
    const current = getSourceHead(connection, sourceNamespace);
    assertExpectedHead(options, current?.active_snapshot_id ?? null);
    if (current && current.source_kind !== "manual") {
      throw new CollectionStoreError(
        `Collection source ${JSON.stringify(sourceNamespace)} is imported, not manual.`,
        "source-kind-conflict",
      );
    }
    if (!current && options.change.type !== "add") {
      throw new CollectionStoreError("Manual collection source does not exist.", "source-not-found");
    }
    if (
      options.change.type !== "add" &&
      !currentSnapshotContainsLot(connection, current!.active_snapshot_id, options.change.lotId)
    ) {
      throw new CollectionStoreError(
        `Manual lot ${options.change.lotId} is not in the active source snapshot.`,
        "manual-lot-not-found",
      );
    }

    ensureSource(connection, sourceNamespace, "manual", changedAt);
    const snapshotId = randomUUID();
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshots (
        id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
      ) VALUES (?, ?, ?, NULL, 'manual-edit', ?)
    `)
      .run(snapshotId, sourceNamespace, current?.active_snapshot_id ?? null, changedAt);

    if (current) {
      const excludedLotId = options.change.type === "add" ? null : options.change.lotId;
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots
        WHERE snapshot_id = ? AND (? IS NULL OR inventory_lot_id <> ?)
      `)
        .run(snapshotId, current.active_snapshot_id, excludedLotId, excludedLotId);
    }

    let addedLotId: string | undefined;
    if (normalizedHolding) {
      addedLotId = randomUUID();
      insertManualLot(connection, addedLotId, sourceNamespace, normalizedHolding, changedAt);
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)
      `)
        .run(snapshotId, addedLotId);
    }
    setSourceHead(connection, sourceNamespace, snapshotId, changedAt);
    assertNoForeignKeyFailures(connection);
    return {
      sourceNamespace,
      snapshotId,
      ...(current ? { previousSnapshotId: current.active_snapshot_id } : {}),
      ...(addedLotId ? { addedLotId } : {}),
      lots: getCurrentCollectionLots(connection, sourceNamespace),
    };
  });
  return apply.immediate();
}

/**
 * Applies one reviewed successor snapshot to any collection source kind.
 *
 * Unlike `applyManualHoldingChange`, this is intentionally not limited to manual
 * sources: the reviewed physical flows write successors into import-kind binders.
 * Lots are never mutated in place. A fully removed lot drops out of the successor
 * membership; a partly removed lot is replaced by a new lot that copies every
 * column (including import provenance) except its id and quantity.
 */
export interface ApplyReviewedSnapshotSuccessorOptions {
  /**
   * Internal release flows (Delete cards) must write a successor into their
   * hidden per-registration source after the released copies no longer
   * reference it. User-facing entry points never pass this option.
   */
  allowInternalNamespace?: boolean;
}

export function applyReviewedSnapshotSuccessor(
  connection: DatabaseConnection,
  input: ApplyReviewedSnapshotSuccessorInput,
  options: ApplyReviewedSnapshotSuccessorOptions = {},
): ApplyReviewedSnapshotSuccessorReport {
  assertCurrentSchema(connection);
  const sourceNamespace = options.allowInternalNamespace
    ? validateInternalNamespace(input.sourceNamespace)
    : validateNamespace(input.sourceNamespace);
  const removals = input.removals ?? [];
  const additions = input.additions ?? [];
  const fail = (detail: string): never => {
    throw new CollectionStoreError(detail, "invalid-snapshot-successor");
  };
  if (removals.length === 0 && additions.length === 0) {
    fail("A reviewed snapshot successor requires at least one removal or addition.");
  }
  const removalLotIds = new Set<string>();
  for (const removal of removals) {
    if (!uuidSchema.safeParse(removal.lotId).success) fail("Removed lot ID must be a UUID.");
    if (!Number.isSafeInteger(removal.quantity) || removal.quantity < 1 || removal.quantity > 1_000_000) {
      fail("Removed quantity must be a whole number from 1 through 1,000,000.");
    }
    if (removalLotIds.has(removal.lotId)) fail(`Lot ${removal.lotId} appears more than once in the removals.`);
    removalLotIds.add(removal.lotId);
  }
  const additionIds = new Set<string>();
  const normalizedAdditions = additions.map((addition) => {
    if (!uuidSchema.safeParse(addition.id).success) fail("Added lot ID must be a UUID.");
    if (!timestampSchema.safeParse(addition.createdAt).success) {
      fail("Added lot created timestamp must be an ISO timestamp with an offset.");
    }
    if (additionIds.has(addition.id)) fail(`Lot ${addition.id} appears more than once in the additions.`);
    additionIds.add(addition.id);
    return {
      id: addition.id,
      createdAt: addition.createdAt,
      holding: validateManualHolding(catalogForUserWrite(connection), addition),
    };
  });
  const changedAt = new Date().toISOString();

  const apply = connection.sqlite.transaction(() => {
    const current = getSourceHead(connection, sourceNamespace);
    if (!current) throw new CollectionStoreError("Collection source does not exist.", "source-not-found");
    assertExpectedHead({ expectedActiveSnapshotId: input.expectedActiveSnapshotId }, current.active_snapshot_id);

    // One set-based existence/quantity read for the whole removal set.
    const removalQuantities = new Map<string, number>(
      removals.length === 0
        ? []
        : (
            connection.sqlite
              .prepare(`
              SELECT member.inventory_lot_id AS lotId, lot.quantity FROM json_each(?) wanted
              JOIN collection_snapshot_lots member ON member.snapshot_id = ? AND member.inventory_lot_id = wanted.value
              JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
            `)
              .all(JSON.stringify(removals.map((removal) => removal.lotId)), current.active_snapshot_id) as {
              lotId: string;
              quantity: number;
            }[]
          ).map((row) => [row.lotId, row.quantity]),
    );
    for (const removal of removals) {
      const quantity = removalQuantities.get(removal.lotId);
      if (quantity === undefined) {
        throw new CollectionStoreError(
          `Lot ${removal.lotId} is not in the active source snapshot.`,
          "manual-lot-not-found",
        );
      }
      if (removal.quantity > quantity) {
        fail(`Removed quantity for lot ${removal.lotId} exceeds its current quantity.`);
      }
    }

    const snapshotId = randomUUID();
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshots (
        id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
      ) VALUES (?, ?, ?, NULL, 'manual-edit', ?)
    `)
      .run(snapshotId, sourceNamespace, current.active_snapshot_id, changedAt);

    if (removals.length === 0) {
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?
      `)
        .run(snapshotId, current.active_snapshot_id);
    } else {
      const excluded = removals.map(() => "?").join(", ");
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
        SELECT ?, inventory_lot_id FROM collection_snapshot_lots
        WHERE snapshot_id = ? AND inventory_lot_id NOT IN (${excluded})
      `)
        .run(snapshotId, current.active_snapshot_id, ...removals.map((removal) => removal.lotId));
    }

    const replacementLots: Array<{ oldLotId: string; newLotId: string }> = [];
    const copyProxyColumn = hasMergedProxyState(connection.sqlite) ? ", merged_proxy_state" : "";
    const copyFlagColumns = hasInventoryLotFlags(connection.sqlite) ? ", signed, altered, misprint" : "";
    for (const removal of removals) {
      const remaining = removalQuantities.get(removal.lotId)! - removal.quantity;
      if (remaining === 0) continue;
      const newLotId = randomUUID();
      connection.sqlite
        .prepare(`
        INSERT INTO inventory_lots (
          id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, import_batch_id, import_row_ordinal,
          purchase_price_amount, purchase_price_currency, acquired_at, created_at${copyFlagColumns}${copyProxyColumn}
        )
        SELECT ?, oracle_id, printing_id, finish, condition, language, ?,
          source_kind, source_namespace, import_batch_id, import_row_ordinal,
          purchase_price_amount, purchase_price_currency, acquired_at, created_at${copyFlagColumns}${copyProxyColumn}
        FROM inventory_lots WHERE id = ?
      `)
        .run(newLotId, remaining, removal.lotId);
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)
      `)
        .run(snapshotId, newLotId);
      replacementLots.push({ oldLotId: removal.lotId, newLotId });
    }

    const addedLotIds: string[] = [];
    for (const addition of normalizedAdditions) {
      insertManualLot(connection, addition.id, sourceNamespace, addition.holding, addition.createdAt);
      connection.sqlite
        .prepare(`
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)
      `)
        .run(snapshotId, addition.id);
      addedLotIds.push(addition.id);
    }

    setSourceHead(connection, sourceNamespace, snapshotId, changedAt);
    assertNoForeignKeyFailures(connection);
    return {
      snapshotId,
      removed: removals.map(({ lotId, quantity }) => ({ lotId, quantity })),
      replacementLots,
      addedLotIds,
    };
  });
  return apply.immediate();
}

export interface LotCorrectionOptions {
  collectionId: string;
  lotId: string;
  printingId: string;
  finish: Finish;
  expectedActiveSnapshotId: string;
  correctedAt?: string;
  /** Whole-lot edits; omitted keeps the lot's value. `purchasePrice: null` clears the price. */
  quantity?: number;
  condition?: string;
  language?: string;
  purchasePrice?: { amount: string; currency: string } | null;
  proxy?: boolean;
  signed?: boolean;
  altered?: boolean;
  misprint?: boolean;
}

/**
 * One lot's whole-lot correction (printing, finish and the edited attributes). The successor snapshot carries every
 * other lot forward and replaces only this lot; the previous snapshot keeps the
 * original lot, so undo restores it through the ordinary snapshot chain.
 */
export interface LotCorrectionReport {
  collectionId: string;
  sourceNamespace: string;
  previousSnapshotId: string;
  snapshotId: string;
  replacedLotId: string;
  lotId: string;
  printingId: string;
  finish: Finish;
}

export interface NormalizedLotCorrection extends LotCorrectionOptions {
  collectionId: string;
  correctedAt: string;
  printingId: string;
  finish: Finish;
}

function normalizeLotCorrection(
  connection: DatabaseConnection,
  options: LotCorrectionOptions,
): NormalizedLotCorrection {
  function fail(detail: string): never {
    throw new CollectionStoreError(detail, "invalid-manual-holding");
  }
  if (!uuidSchema.safeParse(options.lotId).success) fail("Collection lot ID must be a UUID.");
  if (typeof options.expectedActiveSnapshotId !== "string" || !options.expectedActiveSnapshotId) {
    fail("The reviewed binder head is required.");
  }
  if (!finishSchema.safeParse(options.finish).success) fail("Lot finish must be nonfoil, foil or etched.");
  if (options.quantity !== undefined && (!Number.isSafeInteger(options.quantity) || options.quantity < 1))
    fail("Lot quantity must be a positive whole number.");
  if (options.condition !== undefined && !collectionConditionSchema.safeParse(options.condition).success)
    fail("Lot condition is not a known condition.");
  if (options.language !== undefined && !collectionLanguageSchema.safeParse(options.language).success)
    fail("Lot language is not a known language.");
  for (const flag of ["signed", "altered", "misprint"] as const) {
    if (options[flag] !== undefined && typeof options[flag] !== "boolean") fail(`Lot ${flag} must be true or false.`);
  }
  if (options.purchasePrice) {
    validateManualHolding(connection, {
      printingId: options.printingId,
      finish: options.finish,
      quantity: 1,
      purchasePriceAmount: options.purchasePrice.amount,
      purchasePriceCurrency: options.purchasePrice.currency,
    });
  }
  // Same catalog proof as a manual holding update: the printing resolves and the
  // finish is one it supports. The lot's Oracle is compared inside the write.
  const holding = validateManualHolding(connection, {
    printingId: options.printingId,
    finish: options.finish,
    quantity: 1,
  });
  const printingId = holding.printingId;
  const finish = holding.finish;
  if (!printingId || !finish) fail("Selected printing and finish do not resolve together.");
  const expectedActiveSnapshotId = options.expectedActiveSnapshotId;
  if (!expectedActiveSnapshotId) fail("The reviewed binder head is required.");
  return {
    collectionId: namedCollectionIdSchema.parse(options.collectionId),
    lotId: options.lotId,
    printingId,
    finish,
    expectedActiveSnapshotId,
    correctedAt: validateTimestamp(options.correctedAt ?? new Date().toISOString(), "correctedAt"),
    ...(options.quantity === undefined ? {} : { quantity: options.quantity }),
    ...(options.condition === undefined ? {} : { condition: options.condition }),
    ...(options.language === undefined ? {} : { language: options.language }),
    ...(options.purchasePrice === undefined ? {} : { purchasePrice: options.purchasePrice }),
    ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
    ...(options.signed === undefined ? {} : { signed: options.signed }),
    ...(options.altered === undefined ? {} : { altered: options.altered }),
    ...(options.misprint === undefined ? {} : { misprint: options.misprint }),
  };
}

export function prepareCorrectedLotCopy(
  connection: DatabaseConnection,
  normalized: Partial<
    Pick<
      LotCorrectionOptions,
      "printingId" | "finish" | "condition" | "language" | "purchasePrice" | "proxy" | "signed" | "altered" | "misprint"
    >
  >,
) {
  const hasProxyColumn = hasMergedProxyState(connection.sqlite);
  if (normalized.proxy !== undefined && !hasProxyColumn)
    throw new CollectionStoreError("This store cannot record a proxy mark.", "invalid-manual-holding");
  const hasFlags = hasInventoryLotFlags(connection.sqlite);
  if (
    !hasFlags &&
    (normalized.signed !== undefined || normalized.altered !== undefined || normalized.misprint !== undefined)
  )
    throw new CollectionStoreError(
      "This store cannot record Signed, Altered or Misprint marks.",
      "invalid-manual-holding",
    );
  const copyProxyColumn = hasProxyColumn ? ", merged_proxy_state" : "";
  const copyFlagColumns = hasFlags ? ", signed, altered, misprint" : "";
  const overrideFlags = hasFlags ? ", COALESCE(?, signed), COALESCE(?, altered), COALESCE(?, misprint)" : "";
  const insert = connection.sqlite.prepare(`
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal,
      purchase_price_amount, purchase_price_currency, acquired_at, created_at${copyFlagColumns}${copyProxyColumn}
    )
    SELECT ?, oracle_id, COALESCE(?, printing_id), COALESCE(?, finish), COALESCE(?, condition), COALESCE(?, language), COALESCE(?, quantity),
      source_kind, source_namespace, import_batch_id, import_row_ordinal,
      CASE WHEN ? THEN ? ELSE purchase_price_amount END,
      CASE WHEN ? THEN ? ELSE purchase_price_currency END,
      acquired_at, COALESCE(?, created_at)${overrideFlags}${hasProxyColumn ? ", COALESCE(?, merged_proxy_state)" : ""}
    FROM inventory_lots WHERE id = ?
  `);
  return (sourceLotId: string, lotId: string, quantity: number | undefined, correctedAt: string) => {
    const price = normalized.purchasePrice;
    const proxyOverride = normalized.proxy === undefined ? null : String(normalized.proxy);
    const flag = (value: boolean | undefined) => (value === undefined ? null : Number(value));
    insert.run(
      lotId,
      normalized.printingId ?? null,
      normalized.finish ?? null,
      normalized.condition ?? null,
      normalized.language ?? null,
      quantity ?? null,
      price === undefined ? 0 : 1,
      price?.amount ?? null,
      price === undefined ? 0 : 1,
      price?.currency ?? null,
      correctedAt,
      ...(hasFlags ? [flag(normalized.signed), flag(normalized.altered), flag(normalized.misprint)] : []),
      ...(hasProxyColumn ? [proxyOverride] : []),
      sourceLotId,
    );
  };
}

export function applyNamedCollectionLotCorrection(
  connection: DatabaseConnection,
  options: LotCorrectionOptions,
): LotCorrectionReport {
  assertCurrentSchema(connection);
  const normalized = normalizeLotCorrection(catalogForUserWrite(connection), options);
  const apply = connection.sqlite.transaction(() => {
    if (!connection.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collections'").get())
      throw new CollectionStoreError(
        "Named collection metadata is unavailable.",
        "named-collection-metadata-unsupported",
      );
    const identity = getNamedCollectionIdentity(connection.sqlite, normalized.collectionId);
    if (!identity) throw new CollectionStoreError("Named collection not found.", "named-collection-not-found");
    const sourceNamespace = identity.sourceNamespace;
    if (isInternalCollectionNamespace(sourceNamespace))
      throw new CollectionStoreError(
        "Reserved internal collections cannot be corrected.",
        "named-collection-internal-protected",
      );
    // A registered deck's binder is owned by its deck flow; this route never
    // corrects one even when its lot is otherwise ordinary.
    if (
      hasRegisteredDeckFacet(connection.sqlite) &&
      connection.sqlite.prepare("SELECT 1 FROM registered_decks WHERE collection_id = ?").get(normalized.collectionId)
    )
      throw new CollectionStoreError(
        "Registered deck cards are changed in the deck, not in a binder.",
        "named-collection-registered-deck",
      );

    const current = getSourceHead(connection, sourceNamespace);
    if (!current || !currentSnapshotContainsLot(connection, current.active_snapshot_id, normalized.lotId)) {
      throw new CollectionStoreError(
        `Lot ${normalized.lotId} is not in the active source snapshot.`,
        "manual-lot-not-found",
      );
    }
    assertExpectedHead({ expectedActiveSnapshotId: normalized.expectedActiveSnapshotId }, current.active_snapshot_id);

    const lot = connection.sqlite
      .prepare(`
      SELECT
        lot.quantity, lot.source_namespace,
        ${lotCardSql("lot", connection.sqlite)} AS card_oracle_id
      FROM inventory_lots lot WHERE lot.id = ?
    `)
      .get(normalized.lotId) as
      | {
          quantity: number;
          source_namespace: string;
          card_oracle_id: string | null;
        }
      | undefined;
    if (!lot || lot.source_namespace !== sourceNamespace) {
      throw new CollectionStoreError(
        `Lot ${normalized.lotId} is not in the active source snapshot.`,
        "manual-lot-not-found",
      );
    }
    // The replacement must be another printing of this same Oracle card, proved
    // against the current catalog rather than the selected lot's stored claim.
    const resolved = validateManualHolding(catalogForUserWrite(connection), {
      ...(lot.card_oracle_id ? { oracleId: lot.card_oracle_id } : {}),
      printingId: normalized.printingId,
      finish: normalized.finish,
      quantity: normalized.quantity ?? lot.quantity,
    });
    if (!lot.card_oracle_id || resolved.oracleId !== lot.card_oracle_id) {
      throw new CollectionStoreError(
        "The selected printing is not a printing of this lot's Oracle card.",
        "invalid-manual-holding",
      );
    }
    if (resolved.finish !== normalized.finish || resolved.printingId !== normalized.printingId) {
      throw new CollectionStoreError("Selected printing and finish do not resolve together.", "invalid-manual-holding");
    }

    const snapshotId = randomUUID();
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshots (
        id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at
      ) VALUES (?, ?, ?, NULL, 'manual-edit', ?)
    `)
      .run(snapshotId, sourceNamespace, current.active_snapshot_id, normalized.correctedAt);
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
      SELECT ?, inventory_lot_id FROM collection_snapshot_lots
      WHERE snapshot_id = ? AND inventory_lot_id <> ?
    `)
      .run(snapshotId, current.active_snapshot_id, normalized.lotId);

    const lotId = randomUUID();
    prepareCorrectedLotCopy(connection, normalized)(
      normalized.lotId,
      lotId,
      normalized.quantity,
      normalized.correctedAt,
    );
    connection.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(snapshotId, lotId);
    setSourceHead(connection, sourceNamespace, snapshotId, normalized.correctedAt);
    assertNoForeignKeyFailures(connection);
    return {
      collectionId: normalized.collectionId,
      sourceNamespace,
      previousSnapshotId: current.active_snapshot_id,
      snapshotId,
      replacedLotId: normalized.lotId,
      lotId,
      printingId: normalized.printingId,
      finish: normalized.finish,
    };
  });
  return apply.immediate();
}

/**
 * The guarded writer proves the selected printing and finish on its verified
 * catalog, then the same closure re-proves them against the user store's lot.
 */
export function prepareNamedCollectionLotCorrectionForCatalogWrite(
  catalog: DatabaseConnection,
  options: LotCorrectionOptions,
): { readonly options: NormalizedLotCorrection; apply(user: DatabaseConnection): LotCorrectionReport } {
  if (!isCatalogReadView(catalog) || !catalog.sqlite.readonly)
    throw new Error("Expected a verified readonly catalog lease");
  const normalized = normalizeLotCorrection(catalog, options);
  return Object.freeze({
    options: normalized,
    apply(user: DatabaseConnection): LotCorrectionReport {
      if (!isCatalogUserWrite(user) || catalogForUserWrite(user) !== catalog)
        throw new Error("Prepared lot correction requires its exact catalog user-write context");
      return applyNamedCollectionLotCorrection(user, normalized);
    },
  });
}

export function undoCollectionSource(
  connection: DatabaseConnection,
  sourceNamespaceInput: string,
  options: { expectedActiveSnapshotId?: string; undoneAt?: string } = {},
): { sourceNamespace: string; fromSnapshotId: string; toSnapshotId: string; lots: CurrentCollectionLot[] } {
  assertCurrentSchema(connection);
  const sourceNamespace = validateNamespace(sourceNamespaceInput);
  const undoneAt = validateTimestamp(options.undoneAt ?? new Date().toISOString(), "undoneAt");
  return connection.sqlite
    .transaction(() => undoCollectionSourceInTransaction(connection, sourceNamespace, { ...options, undoneAt }))
    .immediate();
}

export function undoCollectionSourceInTransaction(
  connection: DatabaseConnection,
  sourceNamespace: string,
  options: { expectedActiveSnapshotId?: string; undoneAt: string },
): ReturnType<typeof undoCollectionSource> {
  const { undoneAt } = options;
  const current = getSourceHead(connection, sourceNamespace);
  if (!current) {
    throw new CollectionStoreError("Collection source does not exist.", "source-not-found");
  }
  if (
    options.expectedActiveSnapshotId !== undefined &&
    options.expectedActiveSnapshotId !== current.active_snapshot_id
  ) {
    throw staleHead(options.expectedActiveSnapshotId, current.active_snapshot_id);
  }
  if (!current.previous_snapshot_id) {
    throw new CollectionStoreError("Collection source has no earlier snapshot.", "nothing-to-undo");
  }
  const previous = connection.sqlite
    .prepare(`
    SELECT import_batch_id FROM collection_snapshots
    WHERE id = ? AND source_namespace = ?
  `)
    .get(current.previous_snapshot_id, sourceNamespace) as { import_batch_id: string | null } | undefined;
  if (!previous) {
    throw new CollectionStoreError("Earlier collection snapshot is unavailable.", "nothing-to-undo");
  }
  connection.sqlite
    .prepare(`
    UPDATE collection_source_heads SET active_snapshot_id = ? WHERE source_namespace = ?
  `)
    .run(current.previous_snapshot_id, sourceNamespace);
  connection.sqlite
    .prepare(`
    UPDATE collection_sources SET updated_at = ? WHERE namespace = ?
  `)
    .run(undoneAt, sourceNamespace);
  if (current.import_batch_id) {
    connection.sqlite
      .prepare("UPDATE import_batches SET status = 'reversed' WHERE id = ?")
      .run(current.import_batch_id);
  }
  if (previous.import_batch_id) {
    connection.sqlite
      .prepare("UPDATE import_batches SET status = 'applied', applied_at = ? WHERE id = ?")
      .run(undoneAt, previous.import_batch_id);
  }
  assertNoForeignKeyFailures(connection);
  return {
    sourceNamespace,
    fromSnapshotId: current.active_snapshot_id,
    toSnapshotId: current.previous_snapshot_id,
    lots: getCurrentCollectionLots(connection, sourceNamespace),
  };
}

// Provider-neutral, single-row status for one collection source head. It exists
// so an app-wide surface can decide whether a collection export is available
// without loading the collection page (which joins every lot, printing, catalog
// name, and price observation). It exposes only the source namespace and the
// active snapshot identity: no lots, no counts, no filesystem paths.
export interface CollectionHeadStatus {
  sourceNamespace: string;
  activeSnapshotId: string | null;
}

export function assertPrimaryImportAllowed(connection: DatabaseConnection, sourceNamespace: string): void {
  if (isRetiredPrimary(connection, sourceNamespace)) {
    throw new CollectionStoreError("The primary collection has been deleted.", "primary-collection-retired");
  }
  if (
    sourceNamespace === "primary-collection" &&
    hasRegisteredDeckFacet(connection.sqlite) &&
    !connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?").get(sourceNamespace)
  ) {
    throw new CollectionStoreError(
      "Import into a binder: this collection keeps every card in a binder or deck.",
      "primary-import-needs-binder",
    );
  }
}

export function getCollectionHeadStatus(connection: DatabaseConnection, sourceNamespace: string): CollectionHeadStatus {
  assertCollectionReadSchema(connection);
  const row = connection.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .get(sourceNamespace) as { active_snapshot_id: string } | undefined;
  return {
    sourceNamespace,
    activeSnapshotId: isRetiredPrimary(connection, sourceNamespace) ? null : (row?.active_snapshot_id ?? null),
  };
}

export function getCurrentCollectionLots(
  connection: DatabaseConnection,
  sourceNamespace?: string,
): CurrentCollectionLot[] {
  assertCollectionReadSchema(connection);
  const rows = connection.sqlite
    .prepare(`
    SELECT
      snapshot.id AS snapshot_id, lot.id, lot.oracle_id, lot.printing_id, lot.finish,
      lot.condition, lot.language, lot.quantity, lot.source_kind, lot.source_namespace,
      lot.import_batch_id, lot.import_row_ordinal, lot.purchase_price_amount,
      lot.purchase_price_currency, lot.acquired_at, lot.created_at
    FROM collection_source_heads head
    JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
    JOIN collection_snapshot_lots member ON member.snapshot_id = snapshot.id
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    WHERE (? IS NULL OR head.source_namespace = ?)
    ORDER BY lot.source_namespace, coalesce(lot.import_row_ordinal, 0), lot.id
  `)
    .all(sourceNamespace ?? null, sourceNamespace ?? null) as LotRow[];
  const primaryRetired = isRetiredPrimary(connection, "primary-collection");
  return rows
    .filter((row) => !primaryRetired || row.source_namespace !== "primary-collection")
    .map((row) => ({
      snapshotId: row.snapshot_id,
      lotId: row.id,
      ...(row.oracle_id ? { oracleId: row.oracle_id } : {}),
      ...(row.printing_id ? { printingId: row.printing_id } : {}),
      ...(row.finish ? { finish: row.finish } : {}),
      condition: row.condition,
      ...(row.language ? { language: row.language } : {}),
      quantity: row.quantity,
      sourceKind: row.source_kind,
      sourceNamespace: row.source_namespace,
      ...(row.import_batch_id ? { importBatchId: row.import_batch_id } : {}),
      ...(row.import_row_ordinal ? { importRowOrdinal: row.import_row_ordinal } : {}),
      ...(row.purchase_price_amount ? { purchasePriceAmount: row.purchase_price_amount } : {}),
      ...(row.purchase_price_currency ? { purchasePriceCurrency: row.purchase_price_currency } : {}),
      ...(row.acquired_at ? { acquiredAt: row.acquired_at } : {}),
      createdAt: row.created_at,
    }));
}

// The page needs its held printings for joins. Prices use the indexed exact-pair
// lookup below instead of ranking every historical observation for every held
// printing; that ranking grew with retained price history and took ~15 s on the
// live split store.
function heldPrintingsCte(heldPrintingIds: string): string {
  return `held_printings AS MATERIALIZED (
    SELECT * FROM printings WHERE printing_id IN (${heldPrintingIds})
  )`;
}

interface LatestComparisonRow {
  amount_state: string;
  amount_text: string | null;
  amount_reason: string | null;
  currency: string | null;
  observed_at: string | null;
}
const comparisonColumns =
  "observation.amount_state,observation.amount_text,observation.amount_reason,observation.currency,observation.observed_at";
/** Both overview and page must treat a non-numeric known amount as unpriced. */
function comparisonAmount(comparison: LatestComparisonRow | null): number | null {
  if (!comparison || comparison.amount_state !== "known" || comparison.amount_text === null) return null;
  const amount = Number(comparison.amount_text);
  return Number.isFinite(amount) ? amount : null;
}
const comparisonPredicate = `observation.printing_id=? AND observation.finish=?
  AND observation.currency='USD' AND lower(observation.provider)='scryfall'
  AND observation.basis='daily-estimate' AND observation.condition IS NULL`;
/**
 * Latest eligible Scryfall daily estimate per printing/finish. The split read
 * view's price union is too large to rank in bulk for one binder, so look each
 * held pair up through the active component's index and fall back to the full
 * retained view only for historical pairs. The overview and the page share this
 * path: a correlated probe inside the grouped read cannot push its pair
 * predicate into the union and rescans every branch for each unpriced group.
 */
function latestComparisonLookup(connection: DatabaseConnection) {
  const priceTables = catalogLookupTables(connection, "price_observations");
  const activePriceTable = priceTables[0] !== "price_observations" ? priceTables[0] : undefined;
  const activeSourceTable = catalogLookupTables(connection, "source_snapshots")[0];
  const active = activePriceTable
    ? connection.sqlite.prepare(`SELECT ${comparisonColumns}
      FROM ${activePriceTable} observation
      WHERE ${comparisonPredicate}
        AND (observation.source_snapshot_id IS NULL OR EXISTS(
          SELECT 1 FROM ${activeSourceTable} source
          WHERE source.id=observation.source_snapshot_id AND source.status='active'))
      ORDER BY observation.observed_at DESC, observation.id DESC LIMIT 1`)
    : undefined;
  const full = connection.sqlite.prepare(`SELECT ${comparisonColumns}
    FROM price_observations observation
    LEFT JOIN source_snapshots observation_source ON observation_source.id=observation.source_snapshot_id
    WHERE ${comparisonPredicate}
      AND (observation.source_snapshot_id IS NULL OR observation_source.status='active')
    ORDER BY observation.observed_at DESC, observation.id DESC LIMIT 1`);
  const cache = new Map<string, LatestComparisonRow | null>();
  return (printingId: string | null, finish: string | null): LatestComparisonRow | null => {
    if (!printingId || !finish) return null;
    const key = JSON.stringify([printingId, finish]);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const row =
      (active?.get(printingId, finish) as LatestComparisonRow | undefined) ??
      (full.get(printingId, finish) as LatestComparisonRow | undefined) ??
      null;
    cache.set(key, row);
    return row;
  };
}

/**
 * Latest eligible Scryfall daily estimate for one exact printing and finish,
 * as its stored decimal text; null when no finite known price exists. Reuses
 * the binder overview's cached per-pair lookup.
 */
export function latestComparisonPriceLookup(
  connection: DatabaseConnection,
): (printingId: string | null, finish: string | null) => string | null {
  const lookup = latestComparisonLookup(connection);
  return (printingId, finish) => {
    const row = lookup(printingId, finish);
    return row !== null && comparisonAmount(row) !== null ? row.amount_text : null;
  };
}

function collectionCurrentValue(totals: {
  priced_lots: number;
  priced_quantity: number;
  current_value: number | null;
}): CollectionCurrentValue {
  return totals.priced_lots > 0 && totals.current_value !== null && Number.isFinite(totals.current_value)
    ? {
        state: "known" as const,
        amount: totals.current_value.toFixed(2),
        currency: "USD" as const,
        pricedLots: totals.priced_lots,
        pricedQuantity: totals.priced_quantity,
      }
    : {
        state: "unknown" as const,
        reason: "no-known-prices" as const,
        pricedLots: totals.priced_lots,
        pricedQuantity: totals.priced_quantity,
      };
}

export interface CollectionOverviewTotals {
  activeSnapshotId: string | null;
  totalLots: number;
  totalQuantity: number;
  currentValue: CollectionCurrentValue;
}

export interface CollectionCardGroup {
  sourceNamespace: string;
  printingId: string | null;
  finish: string | null;
  oracleId: string | null;
  quantity: number;
  /** Latest USD price of one copy in cents, the same price the overview totals use; null when unknown. */
  cents: number | null;
}

export interface CollectionOwnedCopy {
  printingId: string | null;
  finish: string | null;
}

/** Current distinct owned printings and finishes per source, without price facts. */
export function getCollectionOwnedCopies(
  connection: DatabaseConnection,
  sourceNamespaces: readonly string[],
): CollectionOwnedCopy[] {
  assertCollectionReadSchema(connection);
  const namespaces = sourceNamespaces.filter((namespace) => !isRetiredPrimary(connection, namespace));
  return connection.sqlite
    .prepare(`
    SELECT DISTINCT lot.printing_id AS printingId, lot.finish AS finish
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
    WHERE head.source_namespace IN (SELECT value FROM json_each(?))
    ORDER BY 1, 2
  `)
    .all(JSON.stringify(namespaces)) as CollectionOwnedCopy[];
}

/** Current copies per source, printing and finish. Internal registered-deck sources are allowed. */
export function getCollectionCardGroups(
  connection: DatabaseConnection,
  sourceNamespaces: readonly string[],
): CollectionCardGroup[] {
  assertCollectionReadSchema(connection);
  const namespaces = sourceNamespaces.filter((namespace) => !isRetiredPrimary(connection, namespace));
  const latestPrice = latestComparisonLookup(connection);
  const rows = connection.sqlite
    .prepare(`
    SELECT head.source_namespace AS sourceNamespace, lot.printing_id AS printingId, lot.finish AS finish,
      ${lotCardSql("lot", connection.sqlite)} AS oracleId, sum(lot.quantity) AS quantity
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
    WHERE head.source_namespace IN (SELECT value FROM json_each(?))
    GROUP BY 1, 2, 3, 4
  `)
    .all(JSON.stringify(namespaces)) as Array<Omit<CollectionCardGroup, "cents">>;
  return rows.map((row) => {
    const amount = comparisonAmount(latestPrice(row.printingId, row.finish));
    return { ...row, cents: amount === null ? null : Math.round(amount * 100) };
  });
}

/**
 * Overview totals for several collections in one pass. The overview previously
 * ran a full page+catalog read per binder, so its cost multiplied by binder
 * count and every binder re-materialized the same catalog projections.
 */
export function getCollectionOverviewTotals(
  connection: DatabaseConnection,
  sourceNamespaces: readonly string[],
  ownedOnly = false,
): Map<string, CollectionOverviewTotals> {
  assertCollectionReadSchema(connection);
  // A retired primary keeps its retained head and lots, but no longer represents owned cards.
  const namespaces = [
    ...new Set(
      sourceNamespaces.map((namespace) =>
        ownedOnly && isInternalCollectionNamespace(namespace)
          ? validateInternalNamespace(namespace)
          : validateNamespace(namespace),
      ),
    ),
  ].filter((namespace) => namespace !== "primary-collection" || !isRetiredPrimary(connection, "primary-collection"));
  const totals = new Map<string, CollectionOverviewTotals>();
  if (namespaces.length === 0) return totals;
  // Named parameters repeat across the CTE and the grouped select without
  // duplicating (or miscounting) the bound values.
  const placeholders = namespaces.map((_, index) => `@ns${index}`).join(",");
  const parameters = Object.fromEntries(namespaces.map((namespace, index) => [`ns${index}`, namespace]));
  const heads = connection.sqlite
    .prepare(`
    SELECT source.namespace, head.active_snapshot_id
    FROM collection_sources source
    JOIN collection_source_heads head ON head.source_namespace = source.namespace
    WHERE source.namespace IN (${placeholders})
  `)
    .all(parameters) as { namespace: string; active_snapshot_id: string }[];
  const headByNamespace = new Map(heads.map((head) => [head.namespace, head.active_snapshot_id]));
  const rows = connection.sqlite
    .prepare(`
    SELECT head.source_namespace AS source_namespace, lot.printing_id AS printing_id, lot.finish AS finish,
      count(*) AS lots, coalesce(sum(lot.quantity), 0) AS quantity
    FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
    WHERE head.source_namespace IN (${placeholders})
    GROUP BY head.source_namespace, lot.printing_id, lot.finish
  `)
    .all(parameters) as Array<{
    source_namespace: string;
    printing_id: string | null;
    finish: string | null;
    lots: number;
    quantity: number;
  }>;
  const latestPrice = latestComparisonLookup(connection);
  const totalsByNamespace = new Map<
    string,
    { lots: number; quantity: number; pricedLots: number; pricedQuantity: number; value: number }
  >();
  for (const row of rows) {
    const current = totalsByNamespace.get(row.source_namespace) ?? {
      lots: 0,
      quantity: 0,
      pricedLots: 0,
      pricedQuantity: 0,
      value: 0,
    };
    current.lots += row.lots;
    current.quantity += row.quantity;
    // Unknown or non-numeric prices stay unpriced; they never become zero.
    const amount = comparisonAmount(latestPrice(row.printing_id, row.finish));
    if (amount !== null) {
      current.pricedLots += row.lots;
      current.pricedQuantity += row.quantity;
      current.value += amount * row.quantity;
    }
    totalsByNamespace.set(row.source_namespace, current);
  }
  for (const namespace of namespaces) {
    const row = totalsByNamespace.get(namespace);
    totals.set(namespace, {
      activeSnapshotId: headByNamespace.get(namespace) ?? null,
      totalLots: row?.lots ?? 0,
      totalQuantity: row?.quantity ?? 0,
      currentValue: collectionCurrentValue({
        priced_lots: row?.pricedLots ?? 0,
        priced_quantity: row?.pricedQuantity ?? 0,
        current_value: row?.value ?? null,
      }),
    });
  }
  return totals;
}

/** Runs a request-local temp-table write on a connection that is otherwise query-only. */
function writeTempTables(connection: DatabaseConnection, write: () => void): void {
  const queryOnly = Boolean(connection.sqlite.pragma("query_only", { simple: true }));
  connection.sqlite.pragma("query_only=OFF");
  try {
    write();
  } finally {
    connection.sqlite.pragma(`query_only=${queryOnly ? "ON" : "OFF"}`);
  }
}

/**
 * The page's held printings, once per request and indexed. Joining the split `printings` view
 * made SQLite materialize every printing of a store with many components, and a materialized
 * CTE has no index of its own, so either join could take over ten seconds (#1603).
 */
function installHeldPrintingsTable(connection: DatabaseConnection, snapshotId: string): void {
  writeTempTables(connection, () => {
    connection.sqlite.exec("DROP TABLE IF EXISTS temp.held_printings");
    connection.sqlite
      .prepare(`CREATE TEMP TABLE held_printings AS SELECT * FROM printings WHERE printing_id IN (
        SELECT lot.printing_id FROM collection_snapshot_lots member
        JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
        WHERE member.snapshot_id=? AND lot.printing_id IS NOT NULL)`)
      .run(snapshotId);
    connection.sqlite.exec("CREATE INDEX temp.held_printings_id ON held_printings(printing_id)");
  });
}

/**
 * One request-local temp table of latest comparisons keeps the page's existing
 * price sort/filter SQL without joining the multi-component price union. The
 * lookup already uses the active component's index and a historical fallback.
 */
function installLatestComparisonTable(connection: DatabaseConnection, snapshotId: string): void {
  const pairs = connection.sqlite
    .prepare(`SELECT DISTINCT lot.printing_id, lot.finish FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
      WHERE member.snapshot_id=? AND lot.printing_id IS NOT NULL AND lot.finish IS NOT NULL`)
    .all(snapshotId) as { printing_id: string; finish: string }[];
  const lookup = latestComparisonLookup(connection);
  writeTempTables(connection, () => {
    connection.sqlite.exec(`DROP TABLE IF EXISTS temp.latest_comparison_prices;
      CREATE TEMP TABLE latest_comparison_prices(
        printing_id TEXT NOT NULL, finish TEXT NOT NULL, amount_state TEXT, amount_text TEXT,
        amount_reason TEXT, currency TEXT, observed_at TEXT, PRIMARY KEY(printing_id, finish))`);
    const insert = connection.sqlite.prepare("INSERT OR REPLACE INTO latest_comparison_prices VALUES(?,?,?,?,?,?,?)");
    for (const pair of pairs) {
      const row = lookup(pair.printing_id, pair.finish);
      // Keep unknown rows for their reason, but a malformed known amount is
      // unpriced in both the overview and the page.
      if (!row || (row.amount_state === "known" && comparisonAmount(row) === null)) continue;
      insert.run(
        pair.printing_id,
        pair.finish,
        row.amount_state,
        row.amount_text,
        row.amount_reason,
        row.currency,
        row.observed_at,
      );
    }
  });
}

export function getCollectionReviewPage(
  connection: DatabaseConnection,
  sourceNamespace: string,
  options: CollectionReviewOptions = {},
): CollectionReviewPage {
  assertCollectionReadSchema(connection);
  const namespace =
    options.ownedOnly && isInternalCollectionNamespace(sourceNamespace)
      ? validateInternalNamespace(sourceNamespace)
      : validateNamespace(sourceNamespace);
  const offset = options.allMatching
    ? 0
    : Number.isSafeInteger(options.offset) && (options.offset ?? 0) >= 0
      ? (options.offset ?? 0)
      : 0;
  const limit = options.allMatching
    ? 20_001
    : Number.isSafeInteger(options.limit)
      ? Math.min(300, Math.max(1, options.limit ?? 60))
      : 60;
  const query = options.query?.trim() ?? "";
  const queryMode = options.queryMode === "set" ? "set" : "card";
  const queryParameter = queryMode === "set" ? query.toLocaleLowerCase("en-US") : normalizeCatalogName(query);
  const setCode = options.setCode?.trim().toLocaleLowerCase("en-US") ?? "";
  const lotId = options.lotId?.trim() ?? "";
  const grouped = options.groupBy === "card";
  const oracleFilter = options.oracleId?.trim() ?? "";
  const direction = options.direction === "asc" ? "ASC" : "DESC";
  const sort = options.sort ?? "name";
  // A verified legacy catalog component predates the flavor fact. Its absence
  // must leave the existing Oracle name, search and order untouched.
  const flavorNameSql = connection.sqlite
    .prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'flavor_name'")
    .get()
    ? "printing.flavor_name"
    : "NULL";
  const head = connection.sqlite
    .prepare(`
    SELECT
      source.source_kind, head.active_snapshot_id, snapshot.previous_snapshot_id
    FROM collection_sources source
    JOIN collection_source_heads head ON head.source_namespace = source.namespace
    JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
    WHERE source.namespace = ?
  `)
    .get(namespace) as
    | {
        source_kind: "import" | "manual";
        active_snapshot_id: string;
        previous_snapshot_id: string | null;
      }
    | undefined;
  if (!head || isRetiredPrimary(connection, namespace)) {
    return {
      sourceNamespace: namespace,
      activeSnapshotId: null,
      previousSnapshotId: null,
      sourceKind: null,
      totalLots: 0,
      totalQuantity: 0,
      matchingLots: 0,
      matchingQuantity: 0,
      currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
      offset,
      limit,
      ...(grouped ? { matchingCards: 0 } : {}),
      items: [],
    };
  }

  installLatestComparisonTable(connection, head.active_snapshot_id);
  // Bound compound catalog views before joining them. Otherwise SQLite can
  // materialize every retained printing/image/price for a small collection page.
  // The view remains responsible for exact parent precedence and source pins.
  const split = isCatalogReadView(connection);
  const oracleId = lotCardSql("lot", connection.sqlite);
  if (split) installHeldPrintingsTable(connection, head.active_snapshot_id);
  const scoped = (imageIds = "SELECT printing_id FROM held_printings") =>
    split
      ? `WITH held_oracles AS MATERIALIZED (
    SELECT * FROM oracle_cards WHERE oracle_id IN (
      SELECT ${oracleId} FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
      WHERE member.snapshot_id=@snapshot
    )
  ), held_images AS MATERIALIZED (
    SELECT * FROM printing_images WHERE printing_id IN (${imageIds})
  ), held_image_faces AS MATERIALIZED (
    SELECT printing_id, min(face_index) AS face_index FROM held_images GROUP BY printing_id
  )`
      : "";
  const printingTable = split ? "held_printings" : "printings";
  const oracleTable = split ? "held_oracles" : "oracle_cards";
  const imageTable = split ? "held_images" : "printing_images";

  // Both modes join the request-local latest comparison table, so the page's
  // price sort/filter SQL is unchanged while each pair is resolved once above.
  const totals = connection.sqlite
    .prepare(`
    ${scoped()}
    SELECT count(*) AS total_lots, coalesce(sum(lot.quantity), 0) AS total_quantity,
      count(CASE WHEN comparison.amount_state = 'known' THEN 1 END) AS priced_lots,
      coalesce(sum(CASE WHEN comparison.amount_state = 'known' THEN lot.quantity ELSE 0 END), 0) AS priced_quantity,
      sum(CASE WHEN comparison.amount_state = 'known' THEN CAST(comparison.amount_text AS REAL) * lot.quantity ELSE 0 END) AS current_value
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    LEFT JOIN latest_comparison_prices comparison
      ON comparison.printing_id = lot.printing_id
      AND comparison.finish = lot.finish
    WHERE member.snapshot_id = @snapshot
  `)
    .get({ snapshot: head.active_snapshot_id }) as {
    total_lots: number;
    total_quantity: number;
    priced_lots: number;
    priced_quantity: number;
    current_value: number | null;
  };
  const queryExpression =
    queryMode === "set"
      ? "lower(coalesce(printing.set_code, '') || ' ' || coalesce(printing.set_name, ''))"
      : // A flavor-named printing is findable by either its printed name or the Oracle name.
        `fold_name(coalesce(${flavorNameSql}, '') || ' ' || coalesce(oracle.name, printing.name, ''))`;
  const filterSql = collectionFilterSql(options.filters ?? [], oracleId, options.commanderContext);
  const prices = options.catalogPriceFilters ?? [];
  const priceSql = catalogPriceBounds(prices, "CAST(comparison_price.amount_text AS REAL)");
  const priceClause = prices.length ? ` AND comparison_price.amount_state = 'known' ${priceSql.clause}` : "";
  const cheapestMatch = prices.some(({ operator }) => operator === "lt" || operator === "lte");
  const ownedClause = options.ownedOnly
    ? " AND oracle.oracle_id IS NOT NULL AND lot.printing_id IS NOT NULL AND lot.finish IS NOT NULL"
    : "";
  const setClause = setCode ? " AND lower(coalesce(printing.set_code, '')) = ?" : "";
  const lotClause = lotId ? " AND lot.id = ?" : "";
  const cardClause = oracleFilter ? ` AND (${oracleId}) = ?` : "";
  const filterWhere = `(? = '' OR instr(${queryExpression}, ?) > 0)${setClause}${lotClause}${cardClause}${filterSql.clause}${ownedClause}${priceClause}`;
  const where = `member.snapshot_id = @snapshot AND ${filterWhere}`;
  const whereParameters = [
    queryParameter,
    queryParameter,
    ...(setCode ? [setCode] : []),
    ...(lotId ? [lotId] : []),
    ...(oracleFilter ? [oracleFilter] : []),
    ...filterSql.parameters,
    ...priceSql.parameters,
  ];
  const matchingCardsSelect = grouped
    ? `, count(DISTINCT CASE WHEN (${oracleId}) IS NULL THEN 'lot:' || lot.id ELSE ${oracleId} END) AS matching_cards`
    : "";
  const matching = connection.sqlite
    .prepare(`
    ${scoped()}
    SELECT count(*) AS matching_lots, coalesce(sum(lot.quantity), 0) AS matching_quantity${matchingCardsSelect}
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    LEFT JOIN ${printingTable} printing ON printing.printing_id = lot.printing_id
    LEFT JOIN ${oracleTable} oracle ON oracle.oracle_id = ${oracleId}
    ${
      prices.length
        ? `LEFT JOIN latest_comparison_prices comparison_price
      ON comparison_price.printing_id = lot.printing_id AND comparison_price.finish = lot.finish`
        : ""
    }
    WHERE ${where}
  `)
    .get({ snapshot: head.active_snapshot_id }, ...whereParameters) as {
    matching_lots: number;
    matching_quantity: number;
    matching_cards?: number;
  };
  const displayedName = `coalesce(${flavorNameSql}, oracle.name, printing.name, 'Unknown card')`;
  const order =
    sort === "set"
      ? `coalesce(printing.set_name, '') COLLATE NOCASE ${direction}, coalesce(printing.set_code, '') COLLATE NOCASE ${direction}, ${displayedName} COLLATE NOCASE ASC`
      : sort === "collector-number"
        ? `CASE WHEN printing.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END ${direction},
           CAST(printing.collector_number AS INTEGER) ${direction},
           coalesce(printing.collector_number, '') COLLATE NOCASE ${direction}, ${displayedName} COLLATE NOCASE ASC`
        : sort === "rarity"
          ? `CASE WHEN printing.rarity_state = 'known' AND printing.rarity IN ('common', 'uncommon', 'rare', 'mythic', 'special', 'bonus') THEN 0 ELSE 1 END ASC,
           CASE printing.rarity
             WHEN 'common' THEN 0
             WHEN 'uncommon' THEN 1
             WHEN 'rare' THEN 2
             WHEN 'mythic' THEN 3
             WHEN 'special' THEN 4
             WHEN 'bonus' THEN 5
             ELSE NULL
           END ${direction}, ${displayedName} COLLATE NOCASE ASC, coalesce(printing.set_code, '') COLLATE NOCASE ASC, coalesce(printing.collector_number, '') COLLATE NOCASE ASC`
          : sort === "quantity"
            ? `lot.quantity ${direction}, ${displayedName} COLLATE NOCASE ASC`
            : sort === "price"
              ? `CASE WHEN comparison_price.amount_state = 'known' THEN 0 ELSE 1 END ASC,
             CASE WHEN comparison_price.amount_state = 'known' THEN CAST(comparison_price.amount_text AS REAL) END ${direction}, ${displayedName} COLLATE NOCASE ASC`
              : `${displayedName} COLLATE NOCASE ${direction}, coalesce(printing.set_code, '') COLLATE NOCASE ASC, coalesce(printing.collector_number, '') COLLATE NOCASE ASC`;
  const groupOrder =
    sort === "set"
      ? `coalesce(rep.set_name, '') COLLATE NOCASE ${direction}, coalesce(rep.set_code, '') COLLATE NOCASE ${direction}, rep.display_name COLLATE NOCASE ASC, rep.lot_id ASC`
      : sort === "collector-number"
        ? `CASE WHEN rep.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END ${direction},
           CAST(rep.collector_number AS INTEGER) ${direction},
           coalesce(rep.collector_number, '') COLLATE NOCASE ${direction}, rep.display_name COLLATE NOCASE ASC, rep.lot_id ASC`
        : sort === "rarity"
          ? `CASE WHEN rep.rarity_state = 'known' AND rep.rarity IN ('common', 'uncommon', 'rare', 'mythic', 'special', 'bonus') THEN 0 ELSE 1 END ASC,
           CASE rep.rarity
             WHEN 'common' THEN 0
             WHEN 'uncommon' THEN 1
             WHEN 'rare' THEN 2
             WHEN 'mythic' THEN 3
             WHEN 'special' THEN 4
             WHEN 'bonus' THEN 5
             ELSE NULL
           END ${direction}, rep.display_name COLLATE NOCASE ASC, coalesce(rep.set_code, '') COLLATE NOCASE ASC, coalesce(rep.collector_number, '') COLLATE NOCASE ASC, rep.lot_id ASC`
          : sort === "quantity"
            ? `facts.group_quantity ${direction}, rep.display_name COLLATE NOCASE ASC, rep.lot_id ASC`
            : sort === "price"
              ? // The tile shows its dearest printing's own price, so many cheap copies never outrank one dear card.
                `CASE WHEN rep.comparison_state = 'known' THEN 0 ELSE 1 END ASC,
             CASE WHEN rep.comparison_state = 'known' THEN CAST(rep.comparison_amount AS REAL) END ${direction}, rep.display_name COLLATE NOCASE ASC, rep.lot_id ASC`
              : `rep.display_name COLLATE NOCASE ${direction}, coalesce(rep.set_code, '') COLLATE NOCASE ASC, coalesce(rep.collector_number, '') COLLATE NOCASE ASC, rep.lot_id ASC`;
  // Choose the page before loading its image children. Images cannot affect
  // filtering or sorting, and a 60-lot page need not project every held scan.
  // Reuse the scoped catalog facts for every sort key. Separate scalar
  // subqueries can each materialize and index the entire printing view.
  const groupedCtes = `matched AS MATERIALIZED (
      SELECT
        lot.id AS lot_id,
        lot.printing_id AS printing_id,
        lot.finish AS finish,
        lot.quantity AS quantity,
        ${oracleId} AS card_key,
        comparison_price.amount_state AS comparison_state,
        comparison_price.amount_text AS comparison_amount,
        coalesce(${flavorNameSql}, oracle.name, printing.name, 'Unknown card') AS display_name,
        printing.set_code AS set_code,
        printing.set_name AS set_name,
        printing.collector_number AS collector_number,
        printing.rarity AS rarity,
        printing.rarity_state AS rarity_state
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      LEFT JOIN ${printingTable} printing ON printing.printing_id = lot.printing_id
      LEFT JOIN ${oracleTable} oracle ON oracle.oracle_id = ${oracleId}
      LEFT JOIN latest_comparison_prices comparison_price
        ON comparison_price.printing_id = lot.printing_id
        AND comparison_price.finish = lot.finish
      WHERE ${where}
    ),
    ranked AS MATERIALIZED (
      SELECT matched.*,
        CASE WHEN matched.card_key IS NULL THEN 'lot:' || matched.lot_id ELSE matched.card_key END AS group_key,
        row_number() OVER (
          PARTITION BY CASE WHEN matched.card_key IS NULL THEN 'lot:' || matched.lot_id ELSE matched.card_key END
          ORDER BY CASE WHEN matched.comparison_state = 'known' THEN 0 ELSE 1 END ASC,
            CASE WHEN matched.comparison_state = 'known' THEN CAST(matched.comparison_amount AS REAL) END ${cheapestMatch ? "ASC" : "DESC"},
            matched.lot_id ASC
        ) AS rn
      FROM matched
    ),
    group_facts AS MATERIALIZED (
      SELECT ranked.group_key AS group_key,
        count(*) AS group_lots,
        count(DISTINCT coalesce(ranked.printing_id, '') || '|' || coalesce(ranked.finish, '')) AS group_versions,
        sum(ranked.quantity) AS group_quantity,
        coalesce(sum(CASE WHEN ranked.comparison_state = 'known' THEN ranked.quantity ELSE 0 END), 0) AS group_priced_quantity,
        CASE WHEN count(CASE WHEN ranked.comparison_state = 'known' THEN 1 END) > 0
          THEN sum(CASE WHEN ranked.comparison_state = 'known' THEN CAST(ranked.comparison_amount AS REAL) * ranked.quantity ELSE 0 END)
          ELSE NULL END AS group_value
      FROM ranked
      GROUP BY ranked.group_key
    ),
    selected_lots AS MATERIALIZED (
      SELECT
        rep.lot_id AS lot_id,
        rep.printing_id AS printing_id,
        facts.group_lots AS group_lots,
        facts.group_versions AS group_versions,
        facts.group_quantity AS group_quantity,
        facts.group_priced_quantity AS group_priced_quantity,
        facts.group_value AS group_value,
        row_number() OVER (ORDER BY ${groupOrder}) AS page_rank
      FROM group_facts facts
      JOIN ranked rep ON rep.group_key = facts.group_key AND rep.rn = 1
      ORDER BY page_rank
      LIMIT ? OFFSET ?
    )`;
  const pageScoped = grouped
    ? split
      ? `${scoped("SELECT printing_id FROM selected_lots")}, ${groupedCtes}`
      : `WITH ${groupedCtes}`
    : split
      ? `${scoped("SELECT printing_id FROM selected_lots")}, selected_lots AS MATERIALIZED (
      SELECT lot.id AS lot_id, lot.printing_id
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
      LEFT JOIN held_printings printing ON printing.printing_id=lot.printing_id
      LEFT JOIN held_oracles oracle ON oracle.oracle_id=${oracleId}
      LEFT JOIN latest_comparison_prices comparison_price
        ON comparison_price.printing_id=lot.printing_id AND comparison_price.finish=lot.finish
      WHERE ${where}
      ORDER BY ${order}, coalesce(lot.import_row_ordinal, 0), lot.id
      LIMIT ? OFFSET ?
    )`
      : "";
  const rows = connection.sqlite
    .prepare(`
    ${pageScoped}
    SELECT
      lot.id, ${oracleId} AS oracle_id, lot.printing_id, lot.finish, lot.condition, lot.language,
      lot.quantity, lot.source_kind, lot.source_namespace, lot.import_batch_id,
      lot.import_row_ordinal, lot.purchase_price_amount, lot.purchase_price_currency,
      lot.acquired_at, lot.created_at, ${lotMarksSql("lot", connection.sqlite)},
      ${grouped ? "selected.group_lots, selected.group_versions, selected.group_quantity, selected.group_priced_quantity, selected.group_value," : ""}
      coalesce(oracle.name, printing.name, 'Unknown card') AS card_name,
      ${flavorNameSql} AS flavor_name,
      printing.set_code, printing.set_name, printing.collector_number, printing.rarity, printing.rarity_state,
      comparison_price.amount_text AS comparison_amount, comparison_price.amount_state AS comparison_state,
      comparison_price.amount_reason AS comparison_reason, comparison_price.currency AS comparison_currency,
      comparison_price.observed_at AS comparison_observed_at,
      CASE
        WHEN image.normal_uri_state = 'known' THEN image.normal_uri
        WHEN image.small_uri_state = 'known' THEN image.small_uri
      END AS image_uri,
      CASE
        WHEN image.normal_uri_state = 'known' THEN 'normal'
        WHEN image.small_uri_state = 'known' THEN 'small'
      END AS image_size,
      ${
        split
          ? "first_image.face_index"
          : `(
        SELECT min(first_image.face_index)
        FROM ${imageTable} first_image
        WHERE first_image.printing_id = printing.printing_id
      )`
      } AS image_face
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    ${split || grouped ? "JOIN selected_lots selected ON selected.lot_id=lot.id" : ""}
    LEFT JOIN ${printingTable} printing ON printing.printing_id = lot.printing_id
    LEFT JOIN ${oracleTable} oracle ON oracle.oracle_id = ${oracleId}
    LEFT JOIN latest_comparison_prices comparison_price
      ON comparison_price.printing_id = lot.printing_id
      AND comparison_price.finish = lot.finish
    ${split ? "LEFT JOIN held_image_faces first_image ON first_image.printing_id=printing.printing_id" : ""}
    LEFT JOIN ${imageTable} image
      ON image.printing_id = printing.printing_id
      AND image.face_index = ${
        split
          ? "first_image.face_index"
          : `(
        SELECT min(first_image.face_index)
        FROM ${imageTable} first_image
        WHERE first_image.printing_id = printing.printing_id
      )`
      }
    WHERE ${split || grouped ? "member.snapshot_id=@snapshot" : where}
    ${
      grouped
        ? "ORDER BY selected.page_rank"
        : `ORDER BY ${order},
      coalesce(lot.import_row_ordinal, 0), lot.id
    ${split ? "" : "LIMIT ? OFFSET ?"}`
    }
  `)
    .all({ snapshot: head.active_snapshot_id }, ...whereParameters, limit, offset) as Array<
    LotRow & {
      card_name: string;
      flavor_name: string | null;
      set_code: string | null;
      set_name: string | null;
      collector_number: string | null;
      rarity: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus" | null;
      rarity_state: "known" | "unknown" | null;
      image_uri: string | null;
      image_size: "small" | "normal" | null;
      image_face: number | null;
      signed: number | null;
      altered: number | null;
      misprint: number | null;
      comparison_amount: string | null;
      comparison_state: "known" | "unknown" | null;
      comparison_reason: string | null;
      comparison_currency: string | null;
      comparison_observed_at: string | null;
      group_lots?: number;
      group_versions?: number;
      group_quantity?: number;
      group_priced_quantity?: number;
      group_value?: number | null;
    }
  >;

  const proxyByLot = new Map<string, boolean | null>();
  if (rows.length > 0) {
    const ids = rows.map((row) => row.id);
    const proxyRows = connection.sqlite
      .prepare(
        `SELECT lot.id, ${lotSourceRowJsonSql("lot")} AS source_row_json,
          ${lotMergedProxyStateSql("lot", connection.sqlite)} AS merged_proxy_state
        FROM inventory_lots lot WHERE lot.id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(...ids) as Array<{ id: string; source_row_json: string | null; merged_proxy_state: unknown }>;
    for (const row of proxyRows) {
      const status = lotProxyStatus(row.source_row_json, row.merged_proxy_state);
      proxyByLot.set(row.id, status.state === "known" ? status.value : null);
    }
  }

  return {
    sourceNamespace: namespace,
    activeSnapshotId: head.active_snapshot_id,
    previousSnapshotId: head.previous_snapshot_id,
    sourceKind: head.source_kind,
    totalLots: totals.total_lots,
    totalQuantity: totals.total_quantity,
    matchingLots: matching.matching_lots,
    matchingQuantity: matching.matching_quantity,
    currentValue: collectionCurrentValue(totals),
    offset,
    limit,
    ...(grouped ? { matchingCards: matching.matching_cards ?? 0 } : {}),
    items: rows.map((row) => ({
      snapshotId: head.active_snapshot_id,
      lotId: row.id,
      ...(row.oracle_id ? { oracleId: row.oracle_id } : {}),
      ...(row.printing_id ? { printingId: row.printing_id } : {}),
      ...(row.finish ? { finish: row.finish } : {}),
      condition: row.condition,
      ...(row.language ? { language: row.language } : {}),
      quantity: row.quantity,
      sourceKind: row.source_kind,
      sourceNamespace: row.source_namespace,
      ...(row.import_batch_id ? { importBatchId: row.import_batch_id } : {}),
      ...(row.import_row_ordinal ? { importRowOrdinal: row.import_row_ordinal } : {}),
      ...(row.purchase_price_amount ? { purchasePriceAmount: row.purchase_price_amount } : {}),
      ...(row.purchase_price_currency ? { purchasePriceCurrency: row.purchase_price_currency } : {}),
      ...(row.acquired_at ? { acquiredAt: row.acquired_at } : {}),
      createdAt: row.created_at,
      cardName: row.card_name,
      ...(row.flavor_name ? { displayName: row.flavor_name } : {}),
      ...(row.set_code ? { setCode: row.set_code } : {}),
      ...(row.set_name ? { setName: row.set_name } : {}),
      ...(row.collector_number ? { collectorNumber: row.collector_number } : {}),
      ...(row.rarity_state === "known" && row.rarity ? { rarity: row.rarity } : {}),
      ...(row.image_uri && row.image_size && row.image_face !== null
        ? { imageUri: row.image_uri, imageSize: row.image_size, imageFace: row.image_face }
        : {}),
      signed: row.signed === null ? null : row.signed === 1,
      proxy: proxyByLot.get(row.id) ?? null,
      altered: row.altered === null ? null : row.altered === 1,
      misprint: row.misprint === null ? null : row.misprint === 1,
      comparisonPrice:
        row.comparison_state === "known" &&
        row.comparison_amount &&
        row.comparison_currency &&
        row.comparison_observed_at
          ? {
              state: "known" as const,
              amount: row.comparison_amount,
              currency: row.comparison_currency,
              observedAt: row.comparison_observed_at,
            }
          : row.comparison_state === "unknown" && row.comparison_reason && row.comparison_observed_at
            ? { state: "unknown" as const, reason: row.comparison_reason, observedAt: row.comparison_observed_at }
            : { state: "missing" as const },
      ...(grouped &&
      row.group_lots !== undefined &&
      row.group_versions !== undefined &&
      row.group_quantity !== undefined &&
      row.group_priced_quantity !== undefined
        ? {
            group: {
              lots: row.group_lots,
              versions: row.group_versions,
              quantity: row.group_quantity,
              pricedQuantity: row.group_priced_quantity,
              value: row.group_value === null || row.group_value === undefined ? null : row.group_value.toFixed(2),
            },
          }
        : {}),
    })),
  };
}

export interface CollectionCandidatePage {
  activeSnapshotId: string | null;
  items: Array<{
    lotId: string;
    oracleId: string | null;
    printingId: string | null;
    finish: Finish | null;
    cardName: string;
    imageFace: number | null;
    imageSize: "small" | "normal" | null;
    quantity: number;
  }>;
}

/**
 * Identity, name and art facts for one bounded binder page. The candidate list
 * reads many binders under a lot cap, so this skips the totals, matching count
 * and comparison-price work of the explorer page.
 */
export function getCollectionCandidatePage(
  connection: DatabaseConnection,
  sourceNamespace: string,
  options: { offset?: number; limit?: number } = {},
): CollectionCandidatePage {
  assertCollectionReadSchema(connection);
  const namespace = validateNamespace(sourceNamespace);
  const offset = Number.isSafeInteger(options.offset) && (options.offset ?? 0) >= 0 ? (options.offset ?? 0) : 0;
  const limit = Number.isSafeInteger(options.limit) ? Math.min(301, Math.max(1, options.limit ?? 60)) : 60;
  const head = connection.sqlite
    .prepare(`
      SELECT head.active_snapshot_id
      FROM collection_sources source
      JOIN collection_source_heads head ON head.source_namespace = source.namespace
      JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
      WHERE source.namespace = ?
    `)
    .get(namespace) as { active_snapshot_id: string } | undefined;
  if (!head || isRetiredPrimary(connection, namespace)) return { activeSnapshotId: null, items: [] };

  const split = isCatalogReadView(connection);
  const oracleId = lotCardSql("lot", connection.sqlite);
  const heldPrintingIds = `SELECT lot.printing_id FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
    WHERE member.snapshot_id=@snapshot AND lot.printing_id IS NOT NULL`;
  const scoped = split
    ? `WITH ${heldPrintingsCte(heldPrintingIds)}, held_oracles AS MATERIALIZED (
    SELECT * FROM oracle_cards WHERE oracle_id IN (
      SELECT ${oracleId} FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
      WHERE member.snapshot_id=@snapshot
    )
  ), held_images AS MATERIALIZED (
    SELECT * FROM printing_images WHERE printing_id IN (${heldPrintingIds})
  ), held_image_faces AS MATERIALIZED (
    SELECT printing_id, min(face_index) AS face_index FROM held_images GROUP BY printing_id
  )`
    : "";
  const printingTable = split ? "held_printings" : "printings";
  const oracleTable = split ? "held_oracles" : "oracle_cards";
  const imageJoin = split
    ? `LEFT JOIN held_image_faces image_face ON image_face.printing_id = printing.printing_id
      LEFT JOIN held_images image ON image.printing_id = printing.printing_id AND image.face_index = image_face.face_index`
    : `LEFT JOIN printing_images image ON image.printing_id = printing.printing_id
      AND image.face_index = (
        SELECT min(first_image.face_index) FROM printing_images first_image
        WHERE first_image.printing_id = printing.printing_id
      )`;
  const rows = connection.sqlite
    .prepare(`
    ${scoped}
    SELECT lot.id AS lot_id, ${oracleId} AS oracle_id, lot.printing_id, lot.finish, lot.quantity,
      coalesce(oracle.name, printing.name, 'Unknown card') AS card_name,
      CASE WHEN image.normal_uri_state = 'known' OR image.small_uri_state = 'known'
        THEN image.face_index END AS image_face,
      CASE WHEN image.normal_uri_state = 'known' THEN 'normal'
        WHEN image.small_uri_state = 'known' THEN 'small' END AS image_size
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    LEFT JOIN ${printingTable} printing ON printing.printing_id = lot.printing_id
    LEFT JOIN ${oracleTable} oracle ON oracle.oracle_id = ${oracleId}
    ${imageJoin}
    WHERE member.snapshot_id = @snapshot
    ORDER BY card_name COLLATE NOCASE ASC,
      coalesce(printing.set_code, '') COLLATE NOCASE ASC,
      coalesce(printing.collector_number, '') COLLATE NOCASE ASC,
      coalesce(lot.import_row_ordinal, 0), lot.id
    LIMIT ? OFFSET ?
  `)
    .all({ snapshot: head.active_snapshot_id }, limit, offset) as Array<{
    lot_id: string;
    oracle_id: string | null;
    printing_id: string | null;
    finish: Finish | null;
    card_name: string;
    image_face: number | null;
    image_size: "small" | "normal" | null;
    quantity: number;
  }>;
  return {
    activeSnapshotId: head.active_snapshot_id,
    items: rows.map((row) => ({
      lotId: row.lot_id,
      oracleId: row.oracle_id,
      printingId: row.printing_id,
      finish: row.finish,
      cardName: row.card_name,
      imageFace: row.image_face,
      imageSize: row.image_size,
      quantity: row.quantity,
    })),
  };
}

function collectionFilterSql(
  filters: CollectionExplorerFilter[],
  oracleId: string,
  commanderContext?: AvailableCommanderCatalogContext,
): { clause: string; parameters: Array<string | number> } {
  const clauses: string[] = [];
  const parameters: Array<string | number> = [];
  // Printing facts are the lot's own printing, so every term of a search agrees on one copy.
  const searchContext: SearchFilterContext = {
    oracleId,
    oracle: "oracle",
    printingFilter(filter) {
      const negated = filter.negated === true;
      if (filter.kind === "finish") {
        return {
          sql: negated ? "lot.finish IS NOT NULL AND lot.finish <> ?" : "lot.finish = ?",
          parameters: [filter.value],
        };
      }
      if (filter.kind === "language") {
        return {
          sql: negated ? "lot.language IS NOT NULL AND lower(lot.language) <> ?" : "lower(lot.language) = ?",
          parameters: [filter.value],
        };
      }
      if (filter.kind === "rarity") {
        return {
          sql: `printing.rarity_state = 'known' AND printing.rarity ${negated ? "<>" : "="} ?`,
          parameters: [filter.value],
        };
      }
      if (filter.kind === "booster") {
        return {
          sql: negated
            ? "booster_kind(printing.set_code, printing.collector_number) <> 'unknown' AND booster_kind(printing.set_code, printing.collector_number) <> ?"
            : "booster_kind(printing.set_code, printing.collector_number) = ?",
          parameters: [filter.value],
        };
      }
      return {
        sql: negated
          ? "printing.set_code IS NOT NULL AND lower(printing.set_code) <> ?"
          : "lower(printing.set_code) = ?",
        parameters: [filter.value.toLocaleLowerCase("en-US")],
      };
    },
  };
  for (const filter of filters) {
    if (filter.kind === "commander-color" || filter.kind === "commander-legality") continue;
    if (filter.kind === "quantity") {
      clauses.push(`lot.quantity ${numericSqlOperator(filter.operator)} ?`);
      parameters.push(filter.value);
    } else if (filter.kind === "condition") {
      clauses.push(
        "replace(replace(lower(lot.condition), ' ', '_'), '-', '_') = replace(replace(lower(?), ' ', '_'), '-', '_')",
      );
      parameters.push(filter.value);
    } else if (filter.kind === "purchase-price") {
      clauses.push(
        `lot.purchase_price_amount IS NOT NULL AND CAST(lot.purchase_price_amount AS REAL) ${numericSqlOperator(filter.operator)} CAST(? AS REAL)`,
      );
      parameters.push(filter.value);
    } else {
      const part = filter.kind === "any-of" ? anyOfSql(filter, searchContext) : searchFilterSql(filter, searchContext);
      clauses.push(part.sql);
      parameters.push(...part.parameters);
    }
  }
  const commander = commanderFilterSql(oracleId, commanderFiltersFrom(filters), commanderContext);
  return {
    clause: `${clauses.length > 0 ? ` AND ${clauses.map((clause) => `(${clause})`).join(" AND ")}` : ""}${commander.clause}`,
    parameters: [...parameters, ...commander.parameters],
  };
}

function numericSqlOperator(operator: "eq" | "lt" | "gt"): "=" | "<" | ">" {
  if (operator === "lt") return "<";
  if (operator === "gt") return ">";
  return "=";
}

const collectionSetTotals = memoizeCatalogSnapshot((connection) => {
  const activeSnapshots = activeCatalogSources(connection);
  const printingsTable = isCatalogReadView(connection) ? "active_search_printings" : "printings";
  const snapshotPlaceholders = activeSnapshots.map(() => "?").join(", ");
  const positions =
    activeSnapshots.length === 0
      ? []
      : (connection.sqlite
          .prepare(`
    SELECT
      lower(printing.set_code) AS set_code,
      max(coalesce(printing.set_name, printing.set_code)) AS set_name,
      printing.collector_number AS collector_number,
      printing.oracle_id AS oracle_id,
      min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
    FROM ${printingsTable} printing
    WHERE printing.source_snapshot_id IN (${snapshotPlaceholders})
      AND printing.oracle_id IS NOT NULL
      AND printing.language = 'en'
      AND instr(printing.games_json, '"paper"') > 0
    GROUP BY lower(printing.set_code), printing.collector_number, printing.oracle_id
  `)
          .all(...activeSnapshots) as Array<{
          set_code: string;
          set_name: string;
          collector_number: string;
          oracle_id: string;
          released_at: string | null;
        }>);
  const sets = new Map<string, CollectionSetBase>();
  for (const position of positions) {
    const set = sets.get(position.set_code) ?? {
      setCode: position.set_code,
      setName: position.set_name,
      releasedAt: position.released_at,
      totalCards: 0,
      eligiblePositionKeys: new Set<string>(),
    };
    set.totalCards += 1;
    set.eligiblePositionKeys.add(
      collectionSetPositionKey(position.set_code, position.collector_number, position.oracle_id),
    );
    if (!set.releasedAt || (position.released_at && position.released_at < set.releasedAt))
      set.releasedAt = position.released_at;
    sets.set(position.set_code, set);
  }
  return sets;
});

const heldSetPrintingFacts = memoizeCatalogSnapshot(() => ({ printingIds: "", rows: "[]" }));

function installHeldSetPrintings(connection: DatabaseConnection, snapshotId: string): void {
  const printingIds = connection.sqlite
    .prepare(`
    SELECT json_group_array(printing_id) FROM (
      SELECT DISTINCT lot.printing_id
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ? AND lot.printing_id IS NOT NULL
      ORDER BY lot.printing_id
    )
  `)
    .pluck()
    .get(snapshotId) as string;
  // Only the immutable printing projection is reused. Read the binder IDs and ownership on every request.
  const facts = heldSetPrintingFacts(connection);
  if (facts.printingIds !== printingIds) {
    facts.rows = connection.sqlite
      .prepare(`
      SELECT json_group_array(json_object('id', printing_id, 'set', set_code, 'number', collector_number))
      FROM printings
      WHERE oracle_id IS NOT NULL AND printing_id IN (SELECT value FROM json_each(?))
    `)
      .pluck()
      .get(printingIds) as string;
    facts.printingIds = printingIds;
  }
  writeTempTables(connection, () => {
    connection.sqlite.exec("DROP TABLE IF EXISTS temp.held_set_printings");
    connection.sqlite
      .prepare(`
      CREATE TEMP TABLE held_set_printings AS
      SELECT value->>'id' AS printing_id, value->>'set' AS set_code, value->>'number' AS collector_number
      FROM json_each(?)
    `)
      .run(facts.rows);
    connection.sqlite.exec("CREATE INDEX temp.held_set_printings_id ON held_set_printings(printing_id)");
  });
}

/**
 * Browse catalog sets with Collection-owned completion. A held card counts once when its
 * exact set code, collector number, and Oracle identity match, regardless of language or finish.
 */
export function getCollectionSetProgressPage(
  connection: DatabaseConnection,
  sourceNamespace: string,
  options: CollectionSetProgressOptions = {},
): CollectionSetProgressPage {
  assertCollectionReadSchema(connection);
  const namespace = validateNamespace(sourceNamespace);
  const offset = Number.isSafeInteger(options.offset) && (options.offset ?? 0) >= 0 ? (options.offset ?? 0) : 0;
  const limit = Number.isSafeInteger(options.limit) ? Math.min(120, Math.max(1, options.limit ?? 60)) : 60;
  const query = options.query?.trim().toLocaleLowerCase("en-US") ?? "";
  const includeTokenSets = query.includes("token");
  const sort = options.sort ?? "release";
  const direction = options.direction === "asc" ? 1 : -1;
  const head = connection.sqlite
    .prepare(`
    SELECT head.active_snapshot_id
    FROM collection_source_heads head
    WHERE head.source_namespace = ?
  `)
    .get(namespace) as { active_snapshot_id: string } | undefined;
  const snapshotId = isRetiredPrimary(connection, namespace) ? null : (head?.active_snapshot_id ?? null);
  const sets = collectionSetTotals(connection);
  const oracleId = lotCardSql("lot", connection.sqlite);
  const split = isCatalogReadView(connection);
  if (snapshotId && split) installHeldSetPrintings(connection, snapshotId);
  const printingTable = split ? "held_set_printings" : "printings";
  const knownPrinting = split ? "" : " AND printing.oracle_id IS NOT NULL";
  const ownedPositionRows = snapshotId
    ? (connection.sqlite
        .prepare(`
    SELECT DISTINCT lower(printing.set_code) AS set_code,
      printing.collector_number AS collector_number, ${oracleId} AS oracle_id
    FROM collection_snapshot_lots member
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    JOIN ${printingTable} printing ON printing.printing_id = lot.printing_id
    WHERE member.snapshot_id = ?${knownPrinting} AND ${oracleId} IS NOT NULL
  `)
        .all(snapshotId) as Array<{ set_code: string; collector_number: string; oracle_id: string }>)
    : [];
  const ownedCounts = new Map<string, number>();
  for (const { set_code, collector_number, oracle_id } of ownedPositionRows) {
    const set = sets.get(set_code);
    if (set?.eligiblePositionKeys.has(collectionSetPositionKey(set_code, collector_number, oracle_id)))
      ownedCounts.set(set_code, (ownedCounts.get(set_code) ?? 0) + 1);
  }
  const filteredSets = [...sets.values()]
    .map((set) => {
      const ownedCards = ownedCounts.get(set.setCode) ?? 0;
      return { ...set, ownedCards, completionPercent: (ownedCards / set.totalCards) * 100 };
    })
    .filter(
      (set) =>
        (query === "" || set.setCode.includes(query) || set.setName.toLocaleLowerCase("en-US").includes(query)) &&
        (includeTokenSets || !set.setName.toLocaleLowerCase("en-US").includes("token")) &&
        (!options.hideUnowned || set.ownedCards > 0),
    );
  filteredSets.sort((left, right) => compareCollectionSets(left, right, sort, direction));
  const totalSets = filteredSets.length;
  const rows = filteredSets.slice(offset, offset + limit);
  return {
    offset,
    limit,
    totalSets,
    sets: rows.map((row) => ({
      setCode: row.setCode,
      setName: row.setName,
      releasedAt: row.releasedAt
        ? { state: "known" as const, value: row.releasedAt }
        : { state: "unknown" as const, reason: "not-in-source" },
      totalCards: row.totalCards,
      ownedCards: row.ownedCards,
      completionPercent: row.completionPercent,
    })),
  };
}

function collectionSetPositionKey(setCode: string, collectorNumber: string, oracleId: string): string {
  return `${setCode}\u0000${collectorNumber}\u0000${oracleId}`;
}

function compareCollectionSets(
  left: CollectionSetBase & { ownedCards: number; completionPercent: number },
  right: CollectionSetBase & { ownedCards: number; completionPercent: number },
  sort: NonNullable<CollectionSetProgressOptions["sort"]>,
  direction: number,
): number {
  if (sort === "release") {
    if (!left.releasedAt && right.releasedAt) return 1;
    if (left.releasedAt && !right.releasedAt) return -1;
  }
  const value =
    sort === "name"
      ? left.setName.localeCompare(right.setName, "en-US", { sensitivity: "base" })
      : sort === "code"
        ? left.setCode.localeCompare(right.setCode, "en-US", { sensitivity: "base" })
        : sort === "count"
          ? left.totalCards - right.totalCards
          : sort === "completion"
            ? left.completionPercent - right.completionPercent
            : sort === "owned"
              ? left.ownedCards - right.ownedCards
              : (left.releasedAt ?? "").localeCompare(right.releasedAt ?? "");
  return value === 0
    ? left.setName.localeCompare(right.setName, "en-US", { sensitivity: "base" }) ||
        left.setCode.localeCompare(right.setCode, "en-US", { sensitivity: "base" })
    : value * direction;
}

function importLotFlag(value: unknown, flag: "signed" | "altered" | "misprint"): number | null {
  if (!value || typeof value !== "object") return null;
  const found = (value as Record<string, unknown>)[flag];
  return typeof found === "boolean" ? Number(found) : null;
}

function ensureImportBatch(
  connection: DatabaseConnection,
  sourceNamespace: string,
  preview: CollectionImportPreview,
  appliedAt: string,
): string {
  const batchId = randomUUID();
  connection.sqlite
    .prepare(`
    INSERT INTO import_batches (
      id, source_namespace, content_sha256, source_content_sha256,
      adapter_version, status, created_at, applied_at
    ) VALUES (?, ?, ?, ?, ?, 'preview', ?, NULL)
  `)
    .run(
      batchId,
      sourceNamespace,
      preview.contentSha256,
      preview.sourceContentSha256,
      preview.adapterVersion,
      appliedAt,
    );
  const hasFlags = hasInventoryLotFlags(connection.sqlite);
  const rows: {
    ordinal: number;
    raw: string;
    resolution: string;
    oracleId: string | null;
    printingId: string | null;
  }[] = [];
  const lots: Record<string, unknown>[] = [];
  preview.rows.forEach((row, index) => {
    if (row.state !== "matched" || !row.value || row.resolution?.state !== "matched") {
      throw new CollectionStoreError("Only fully matched previews can be applied.", "preview-not-applicable", preview);
    }
    const ordinal = index + 1;
    const oracleId = row.resolution.oracleId.state === "known" ? row.resolution.oracleId.value : null;
    rows.push({
      ordinal,
      raw: JSON.stringify(row.raw),
      resolution: JSON.stringify({
        sourceRowNumber: row.rowNumber,
        resolution: row.resolution,
        ...(row.correction ? { correction: row.correction } : {}),
      }),
      oracleId,
      printingId: row.resolution.printingId ?? null,
    });
    const attributes = resolveLotAttributes(row.resolution.lotDefaults, row.value);
    lots.push({
      id: randomUUID(),
      oracleId,
      printingId: row.resolution.printingId ?? null,
      finish: attributes.finish,
      condition: attributes.condition,
      language: attributes.language,
      quantity: row.value.quantity,
      ordinal,
      purchasePrice: row.value.purchasePrice ?? null,
      purchaseCurrency: row.value.purchasePrice ? (row.value.purchaseCurrency ?? null) : null,
      acquiredAt: row.value.addedAt ?? null,
      ...(hasFlags
        ? {
            signed: importLotFlag(row.value, "signed"),
            altered: importLotFlag(row.value, "altered"),
            misprint: importLotFlag(row.value, "misprint"),
          }
        : {}),
    });
  });
  connection.sqlite
    .prepare(`
    INSERT INTO import_rows (
      batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json,
      resolved_oracle_id, resolved_printing_id
    )
    SELECT ?, json_extract(value, '$.ordinal'), json_extract(value, '$.raw'), 'matched',
      json_extract(value, '$.resolution'), json_extract(value, '$.oracleId'),
      json_extract(value, '$.printingId')
    FROM json_each(?)
  `)
    .run(batchId, JSON.stringify(rows));
  const flagColumns = hasFlags ? ", signed, altered, misprint" : "";
  const flagValues = hasFlags
    ? ", json_extract(value, '$.signed'), json_extract(value, '$.altered'), json_extract(value, '$.misprint')"
    : "";
  connection.sqlite
    .prepare(`
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal,
      purchase_price_amount, purchase_price_currency, acquired_at, created_at${flagColumns}
    )
    SELECT json_extract(value, '$.id'), json_extract(value, '$.oracleId'),
      json_extract(value, '$.printingId'), json_extract(value, '$.finish'),
      json_extract(value, '$.condition'), json_extract(value, '$.language'),
      json_extract(value, '$.quantity'), 'import', ?, ?, json_extract(value, '$.ordinal'),
      json_extract(value, '$.purchasePrice'), json_extract(value, '$.purchaseCurrency'),
      json_extract(value, '$.acquiredAt'), ?${flagValues}
    FROM json_each(?)
  `)
    .run(sourceNamespace, batchId, appliedAt, JSON.stringify(lots));
  return batchId;
}

function assertApplicablePreview(preview: CollectionImportPreview, acknowledgeWarnings: boolean): void {
  const hasErrors = preview.issues.some((issue) => issue.severity === "error");
  const hasWarnings = preview.issues.some((issue) => issue.severity === "warning");
  if (
    hasErrors ||
    (hasWarnings && !acknowledgeWarnings) ||
    preview.rows.length === 0 ||
    preview.rows.some((row) => row.state !== "matched")
  ) {
    throw new CollectionStoreError(
      hasWarnings && !hasErrors && !acknowledgeWarnings
        ? "Import preview warnings must be acknowledged before applying."
        : "Import preview contains rows that cannot be applied.",
      "preview-not-applicable",
      preview,
    );
  }
}

export function validateManualHolding(
  connection: DatabaseConnection,
  input: ManualHoldingInput,
): Required<Pick<ManualHoldingInput, "quantity" | "condition">> & Omit<ManualHoldingInput, "condition"> {
  const fail = (detail: string): never => {
    throw new CollectionStoreError(detail, "invalid-manual-holding");
  };
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 1_000_000) {
    fail("Manual quantity must be a whole number from 1 through 1,000,000.");
  }
  if (!input.oracleId && !input.printingId) fail("Manual holding requires an Oracle or printing ID.");
  if (input.oracleId && !uuidSchema.safeParse(input.oracleId).success) fail("Oracle ID must be a UUID.");
  if (input.printingId && !printingIdSchema.safeParse(input.printingId).success) {
    fail("Printing ID must be a UUID.");
  }
  const resolution = resolveCatalogReference(connection, {
    ...(input.oracleId ? { oracleId: input.oracleId } : {}),
    ...(input.printingId ? { printingId: input.printingId } : {}),
  });
  if (resolution.state !== "resolved") fail("Manual holding identifiers do not resolve together.");
  const resolved = resolution as Extract<typeof resolution, { state: "resolved" }>;
  if (input.finish && input.printingId) {
    const present = connection.sqlite
      .prepare(`
      SELECT 1 FROM printing_finishes WHERE printing_id = ? AND finish = ?
    `)
      .get(input.printingId, input.finish);
    if (!present) fail("Selected finish is not available for the printing.");
  }
  if (input.language && !/^[a-z]{2,3}$/.test(input.language)) {
    fail("Language must be a lowercase two- or three-letter code.");
  }
  if (Boolean(input.purchasePriceAmount) !== Boolean(input.purchasePriceCurrency)) {
    fail("Manual purchase amount and currency must be supplied together.");
  }
  if (input.purchasePriceAmount && !decimalStringSchema.safeParse(input.purchasePriceAmount).success) {
    fail("Manual purchase amount is invalid.");
  }
  if (input.purchasePriceCurrency && !currencyCodeSchema.safeParse(input.purchasePriceCurrency).success) {
    fail("Manual purchase currency is invalid.");
  }
  if (input.acquiredAt && !timestampSchema.safeParse(input.acquiredAt).success) {
    fail("Manual acquired timestamp is invalid.");
  }
  const resolvedOracleId = resolved.oracleId.state === "known" ? resolved.oracleId.value : input.oracleId;
  const defaults = resolved.printingId ? printingLotDefaults(connection, resolved.printingId) : undefined;
  const attributes = resolveLotAttributes(defaults, input);
  return {
    ...input,
    ...(resolvedOracleId ? { oracleId: resolvedOracleId } : {}),
    ...(resolved.printingId ? { printingId: resolved.printingId } : {}),
    ...(attributes.finish ? { finish: attributes.finish } : {}),
    condition: attributes.condition,
    ...(attributes.language ? { language: attributes.language } : {}),
  };
}

export function insertManualLot(
  connection: DatabaseConnection,
  lotId: string,
  sourceNamespace: string,
  holding: ReturnType<typeof validateManualHolding>,
  createdAt: string,
): void {
  connection.sqlite
    .prepare(`
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal,
      purchase_price_amount, purchase_price_currency, acquired_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, NULL, NULL, ?, ?, ?, ?)
  `)
    .run(
      lotId,
      holding.oracleId ?? null,
      holding.printingId ?? null,
      holding.finish ?? null,
      holding.condition,
      holding.language ?? null,
      holding.quantity,
      sourceNamespace,
      holding.purchasePriceAmount ?? null,
      holding.purchasePriceCurrency ?? null,
      holding.acquiredAt ?? null,
      createdAt,
    );
}

function ensureSource(
  connection: DatabaseConnection,
  namespace: string,
  sourceKind: "import" | "manual",
  timestamp: string,
): void {
  const existing = connection.sqlite
    .prepare(`
    SELECT source_kind FROM collection_sources WHERE namespace = ?
  `)
    .get(namespace) as { source_kind: string } | undefined;
  if (existing && existing.source_kind !== sourceKind) {
    throw new CollectionStoreError(
      `Collection source ${JSON.stringify(namespace)} already has a different kind.`,
      "source-kind-conflict",
    );
  }
  if (!existing) {
    connection.sqlite
      .prepare(`
      INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `)
      .run(namespace, sourceKind, timestamp, timestamp);
  }
}

function setSourceHead(connection: DatabaseConnection, namespace: string, snapshotId: string, timestamp: string): void {
  connection.sqlite
    .prepare(`
    INSERT INTO collection_source_heads (source_namespace, active_snapshot_id)
    VALUES (?, ?)
    ON CONFLICT (source_namespace) DO UPDATE SET active_snapshot_id = excluded.active_snapshot_id
  `)
    .run(namespace, snapshotId);
  connection.sqlite
    .prepare(`
    UPDATE collection_sources SET updated_at = ? WHERE namespace = ?
  `)
    .run(timestamp, namespace);
}

function getSourceHead(connection: DatabaseConnection, namespace: string): SourceHeadRow | undefined {
  return connection.sqlite
    .prepare(`
    SELECT
      source.source_kind, head.active_snapshot_id, snapshot.import_batch_id,
      batch.content_sha256, snapshot.previous_snapshot_id
    FROM collection_sources source
    JOIN collection_source_heads head ON head.source_namespace = source.namespace
    JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
    LEFT JOIN import_batches batch ON batch.id = snapshot.import_batch_id
    WHERE source.namespace = ?
  `)
    .get(namespace) as SourceHeadRow | undefined;
}

function currentSnapshotContainsLot(connection: DatabaseConnection, snapshotId: string, lotId: string): boolean {
  return Boolean(
    connection.sqlite
      .prepare(`
    SELECT 1 FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id = ?
  `)
      .get(snapshotId, lotId),
  );
}

function assertExpectedHead(options: { expectedActiveSnapshotId?: string | null }, actual: string | null): void {
  if (Object.hasOwn(options, "expectedActiveSnapshotId") && options.expectedActiveSnapshotId !== actual) {
    throw staleHead(options.expectedActiveSnapshotId ?? null, actual);
  }
}

function staleHead(expected: string | null, actual: string | null): CollectionStoreError {
  return new CollectionStoreError(
    `Collection source changed since preview (expected ${expected ?? "none"}, found ${actual ?? "none"}).`,
    "stale-source-head",
  );
}

function validateNamespace(input: string): string {
  const namespace = input.trim();
  if (!namespace || namespace.length > 200) {
    throw new CollectionStoreError(
      "Collection source namespace must contain 1 through 200 characters.",
      "source-not-found",
    );
  }
  // The `deck-owned*` family belongs to hidden per-registration physical
  // sources. No import, manual holding or undo path may write into it.
  if (isInternalCollectionNamespace(namespace)) {
    throw new CollectionStoreError("That collection source namespace is reserved.", "source-not-found");
  }
  return namespace;
}

/**
 * Internal-only counterpart to `validateNamespace`: it accepts exactly the
 * reserved hidden-source family and nothing else. Only the reviewed physical
 * release flows that own such a source call it.
 */
function validateInternalNamespace(input: string): string {
  const namespace = input.trim();
  if (!namespace || namespace.length > 200 || !isInternalCollectionNamespace(namespace)) {
    throw new CollectionStoreError("That collection source namespace is reserved.", "source-not-found");
  }
  return namespace;
}

function validateTimestamp(input: string, label: string): string {
  if (!timestampSchema.safeParse(input).success) {
    throw new CollectionStoreError(`${label} must be an ISO timestamp with an offset.`, "schema-incompatible");
  }
  return input;
}

function assertCollectionReadSchema(connection: DatabaseConnection): void {
  // Verified split readers have independent user/catalog schema versions. Their
  // opener checks both before creating this readonly projection. Writers still
  // require the legacy schema and are separately gated until 5H.
  if (!isCatalogReadView(connection)) assertCurrentSchema(connection);
}

function assertCurrentSchema(connection: DatabaseConnection): void {
  if (isCatalogUserWrite(connection)) return;
  const version = getSchemaVersion(connection);
  if (version < 15 || version > CURRENT_SCHEMA_VERSION) {
    throw new CollectionStoreError("Database must be migrated before collection changes.", "schema-incompatible");
  }
}

function assertNoForeignKeyFailures(connection: DatabaseConnection): void {
  const failures = connection.sqlite.pragma("foreign_key_check") as unknown[];
  if (failures.length > 0) throw new Error("Collection transaction violated foreign keys.");
}

function assertForeignKeyEnforcement(connection: DatabaseConnection): void {
  if (connection.sqlite.pragma("foreign_keys", { simple: true }) !== 1) {
    throw new Error("Collection writes require foreign key enforcement.");
  }
}

function importReport(
  state: "applied" | "no-op",
  sourceNamespace: string,
  snapshotId: string,
  previousSnapshotId: string | null,
  importBatchId: string,
  preview: CollectionImportPreview,
): ApplyCollectionImportReport {
  return {
    state,
    sourceNamespace,
    snapshotId,
    ...(previousSnapshotId ? { previousSnapshotId } : {}),
    importBatchId,
    contentSha256: preview.contentSha256,
    sourceContentSha256: preview.sourceContentSha256,
    rows: preview.summary.sourceRows,
    quantity: preview.summary.parsedQuantity,
    preview,
  };
}
