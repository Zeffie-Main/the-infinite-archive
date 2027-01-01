import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  type ApplyNamedCollectionImportOptions,
  type AvailableCommanderCatalogContext,
  type CatalogReviewBinding,
  CatalogUserWriteError,
  type CatalogUserWritePlan,
  type CollectionImportCorrection,
  type CollectionImportResolution,
  type CollectionReviewOptions,
  type CollectionSetProgressOptions,
  CollectionStoreError,
  commanderFiltersFrom,
  commanderSelectionFromFilters,
  type DatabaseConnection,
  exportAllNamedCollectionsCsv,
  exportNamedCollectionCsv,
  exportNamedCollectionText,
  generateNewNamedCollectionDestination,
  getNamedCollectionHistory,
  getNamedCollectionLot,
  getNamedCollectionLots,
  getNamedCollectionOverviewBreakdown,
  getNamedCollectionPage,
  getNamedCollectionSetProgressPage,
  hasBinderPresentationFacet,
  hasNamedCollectionMetadata,
  hasRegisteredDeckFacet,
  listCollectionCandidates,
  listNamedCollectionDestinations,
  listNamedCollectionOverview,
  lotPriceResetReviewHash,
  NamedCollectionExportRepresentabilityError,
  type NamedCollectionImportReview,
  type NamedCollectionLotMergeReview,
  NamedCollectionReadIntegrityError,
  namedCollectionDeletionImpact,
  namedCollectionRetirementFacetState,
  prepareCollectionUndoUserWrite,
  prepareEmptyNamedCollectionUserWrite,
  prepareNamedCollectionCardAddUserWrite,
  prepareNamedCollectionDeletionUserWrite,
  prepareNamedCollectionImportUserWriteProgressive,
  prepareNamedCollectionLotBulkUserWrite,
  prepareNamedCollectionLotCorrectionUserWrite,
  prepareNamedCollectionLotMergeUserWrite,
  prepareNamedCollectionLotPriceResetUserWrite,
  prepareNamedCollectionLotTransferUserWrite,
  prepareNamedCollectionMergeUserWrite,
  prepareNamedCollectionRenameUserWrite,
  prepareNamedCollectionRestoreUserWrite,
  prepareNamedCollectionRetirementUserWrite,
  preparePairedCollectionUndoUserWrite,
  resolveCommanderCatalogContext,
  resolveNamedCollectionScope,
  reviewNamedCollectionImportProgressive,
  reviewNamedCollectionLotMerge,
  reviewNamedCollectionLotPriceReset,
  reviewNamedCollectionMerge,
} from "@mtg-tool/data";
import {
  binderAccentColorSchema,
  binderCoverImageMaxBytes,
  binderCoverImageSchema,
  binderPresentationUpgradeRequiredCode,
  type CollectionDestination,
  catalogReviewBindingSchema,
  collectionCandidatesResponseSchema,
  catalogExplorerFiltersSchema,
  collectionExplorerFiltersSchema,
  destinationReviewFingerprintSchema,
  namedCollectionCardAddRequestSchema,
  namedCollectionCreateRequestSchema,
  namedCollectionCreateResponseSchema,
  namedCollectionDisplayNameSchema,
  namedCollectionIdSchema,
  namedCollectionLifecycleSchema,
  namedCollectionLotBulkRequestSchema,
  namedCollectionLotCorrectionRequestSchema,
  namedCollectionLotCorrectionResponseSchema,
  namedCollectionLotMergePreviewSchema,
  namedCollectionLotMergeRequestSchema,
  namedCollectionLotMergeResponseSchema,
  namedCollectionLotsResponseSchema,
  namedCollectionLotPriceResetPreviewRequestSchema,
  namedCollectionLotPriceResetPreviewSchema,
  namedCollectionLotPriceResetReviewSchema,
  namedCollectionLotPriceResetResponseSchema,
  namedCollectionLotTransferRequestSchema,
  namedCollectionMergeRequestSchema,
  namedCollectionOverviewBreakdownQuerySchema,
  namedCollectionMergeResponseSchema,
  namedCollectionRenameRequestSchema,
  namedCollectionRenameResponseSchema,
  namedCollectionRestoreRequestSchema,
  namedCollectionRestoreResponseSchema,
  namedCollectionRetireRequestSchema,
  namedCollectionRetireResponseSchema,
  namedCollectionUndoRequestSchema,
  namedCollectionUndoResponseSchema,
  printingIdSchema,
  snapshotIdSchema,
  uuidSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ImportProgressTracker } from "../import-progress.js";
import {
  NamedCollectionPreviewCache,
  type PublicNamedCollectionDestination,
} from "../named-collection-preview-cache.js";
import { withHistory } from "./price-history.js";
import {
  boundedInteger,
  compactPreview,
  isStorageFullError,
  MAX_COLLECTION_BYTES,
  requestImportId,
  STORAGE_FULL_RESPONSE,
} from "./shared.js";

const importFormatSchema = z.enum(["auto", "generic-collection-csv", "manabox-collection-csv"]);
const destinationsQuerySchema = z.strictObject({});
const mergePreviewQuerySchema = z.strictObject({
  sourceId: namedCollectionIdSchema,
  destinationId: namedCollectionIdSchema,
});

const correctionSchema = z.strictObject({
  rowNumber: z.number().int().min(2),
  printingId: printingIdSchema.refine((value) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
  ),
});

const correctionsSchema = z
  .array(correctionSchema)
  .max(100_000)
  .superRefine((corrections, context) => {
    const seen = new Set<number>();
    for (const correction of corrections) {
      if (seen.has(correction.rowNumber)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate correction row ${correction.rowNumber}`,
        });
        return;
      }
      seen.add(correction.rowNumber);
    }
  });

const publicDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("new"),
    proposedCollectionId: namedCollectionIdSchema,
    name: namedCollectionDisplayNameSchema,
  }),
  z.strictObject({
    kind: z.literal("existing"),
    collectionId: namedCollectionIdSchema,
  }),
]);

const previewDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("new"),
    name: namedCollectionDisplayNameSchema,
  }),
  z.strictObject({
    kind: z.literal("existing"),
    collectionId: namedCollectionIdSchema,
  }),
]);

const previewBodySchema = z.strictObject({
  csv: z.string(),
  format: importFormatSchema.optional(),
  corrections: correctionsSchema.optional(),
  destination: previewDestinationSchema,
});

const applyBodySchema = z.strictObject({
  csv: z.string(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceContentSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  destinationReviewFingerprint: destinationReviewFingerprintSchema,
  expectedActiveSnapshotId: snapshotIdSchema.nullable(),
  expectedCatalogReview: catalogReviewBindingSchema,
  format: importFormatSchema.optional(),
  corrections: correctionsSchema.optional(),
  acknowledgeWarnings: z.boolean().optional(),
  destination: publicDestinationSchema,
});

function canonicalizeCorrections(corrections: readonly CollectionImportCorrection[]): CollectionImportCorrection[] {
  const byRow = new Map<number, string>();
  for (const correction of corrections) {
    byRow.set(correction.rowNumber, correction.printingId.toLowerCase());
  }
  return [...byRow.entries()]
    .map(([rowNumber, printingId]) => ({ rowNumber, printingId }))
    .sort((left, right) => left.rowNumber - right.rowNumber || left.printingId.localeCompare(right.printingId));
}

function sameCorrections(
  left: readonly CollectionImportCorrection[],
  right: readonly CollectionImportCorrection[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftItem = left[index]!;
    const rightItem = right[index]!;
    if (leftItem.rowNumber !== rightItem.rowNumber || leftItem.printingId !== rightItem.printingId) {
      return false;
    }
  }
  return true;
}

function sameCatalogReview(left: CatalogReviewBinding, right: CatalogReviewBinding): boolean {
  return (
    left.version === right.version &&
    left.storeId === right.storeId &&
    left.generationId === right.generationId &&
    left.dependencySetId === right.dependencySetId &&
    left.activationSequence === right.activationSequence &&
    left.referenceEpoch === right.referenceEpoch &&
    left.gateRevision === right.gateRevision &&
    left.sourceSnapshotId === right.sourceSnapshotId
  );
}

/**
 * The reviewed per-row resolutions may be reused only while this request reads
 * the exact catalog the preview proved. Without a current binding, or after any
 * catalog change, the apply resolves the file fully; file hashes and destination
 * head are still compared before mutation.
 */
export function reviewedImportResolutionCache(
  binding: CatalogReviewBinding | undefined,
  reviewed: CatalogReviewBinding,
  resolutions: ReadonlyMap<string, CollectionImportResolution>,
): Map<string, CollectionImportResolution> | undefined {
  return binding && sameCatalogReview(binding, reviewed) ? new Map(resolutions) : undefined;
}

function publicDestination(destination: CollectionDestination): PublicNamedCollectionDestination {
  return destination.kind === "new"
    ? {
        kind: "new",
        proposedCollectionId: destination.proposedCollectionId,
        name: destination.name,
      }
    : {
        kind: "existing",
        collectionId: destination.collectionId,
      };
}

function matchesPublicDestination(
  left: PublicNamedCollectionDestination,
  right: PublicNamedCollectionDestination,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "existing") {
    return right.kind === "existing" && left.collectionId === right.collectionId;
  }
  return right.kind === "new" && left.proposedCollectionId === right.proposedCollectionId && left.name === right.name;
}

function namedReviewResponse(review: NamedCollectionImportReview, binding: CatalogReviewBinding) {
  return {
    state: review.preview.state,
    destination: publicDestination(review.destination),
    destinationReviewFingerprint: review.fingerprint,
    expectedActiveSnapshotId: review.expectedActiveSnapshotId,
    mode: review.mode,
    preview: compactPreview(review.preview, review.expectedActiveSnapshotId),
    expectedCatalogReview: binding,
  };
}

type BinderPresentationRejection = { status: 400 | 413; error: string; code: string };

/**
 * Binder presentation is validated before any write plan exists, so a refused
 * palette entry, an embedded image or an oversize reference changes nothing.
 */
function binderPresentationRejection(body: unknown): BinderPresentationRejection | undefined {
  if (!body || typeof body !== "object") return undefined;
  const candidate = body as { accentColor?: unknown; coverImage?: unknown };
  if (
    candidate.accentColor !== undefined &&
    candidate.accentColor !== null &&
    !binderAccentColorSchema.safeParse(candidate.accentColor).success
  )
    return {
      status: 400,
      error: "Binder color must be one of the supported palette colors",
      code: "binder-accent-color-invalid",
    };
  if (candidate.coverImage !== undefined && candidate.coverImage !== null) {
    if (
      typeof candidate.coverImage === "string" &&
      Buffer.byteLength(candidate.coverImage, "utf8") > binderCoverImageMaxBytes
    )
      return {
        status: 413,
        error: "Binder cover image reference is too large",
        code: "binder-cover-image-too-large",
      };
    if (!binderCoverImageSchema.safeParse(candidate.coverImage).success)
      return {
        status: 400,
        error: "Binder cover image must be a local card image reference",
        code: "binder-cover-image-invalid",
      };
  }
  return undefined;
}

const lotMergeParamsSchema = z.strictObject({ collectionId: namedCollectionIdSchema });
const lotCorrectionParamsSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  lotId: uuidSchema,
});

function lotMergeReviewHash(review: NamedCollectionLotMergeReview): string {
  return createHash("sha256").update(JSON.stringify(review)).digest("hex");
}

function sendNamedError(reply: FastifyReply, error: unknown) {
  if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
  if (error instanceof CatalogUserWriteError) {
    return reply.code(error.status).send({ error: error.message });
  }
  if (error instanceof z.ZodError) {
    return reply.code(400).send({ error: "Invalid named collection request" });
  }
  if (error instanceof CollectionStoreError) {
    if (
      error.code === "destination-review-stale" ||
      error.code === "destination-name-collision" ||
      error.code === "destination-id-collision" ||
      error.code === "destination-source-collision" ||
      error.code === "stale-source-head" ||
      error.code === "named-collection-name-stale" ||
      error.code === "binder-presentation-stale" ||
      error.code === "named-collection-name-collision" ||
      error.code === "named-collection-stale-head" ||
      error.code === "named-collection-lot-merge-stale" ||
      error.code === "named-collection-upgrade-required" ||
      error.code === "named-collection-merge-counts-stale" ||
      error.code === "named-collection-merge-empty-source" ||
      error.code === "named-collection-merge-same-binder" ||
      error.code === "named-collection-relocation-stale" ||
      error.code === "named-collection-already-retired" ||
      error.code === "named-collection-not-retired" ||
      error.code === "named-collection-stale-retirement" ||
      error.code === "named-collection-internal-protected"
    ) {
      return reply.code(409).send({ error: error.message, code: error.code });
    }
    if (error.code === "named-collection-lot-merge-invalid" || error.code === "binder-cover-image-unavailable") {
      return reply.code(400).send({ error: error.message, code: error.code });
    }
    if (error.code === "invalid-manual-holding") {
      return reply.code(400).send({ error: error.message, code: error.code });
    }
    if (error.code === "named-collection-lot-merge-catalog-required") {
      return reply.code(503).send({ error: error.message, code: error.code });
    }
    if (error.code === "named-collection-not-found" || error.code === "manual-lot-not-found") {
      return reply.code(404).send({ error: error.message, code: error.code });
    }
    if (error.code === "schema-incompatible" || error.code === "named-collection-metadata-unsupported") {
      return reply.code(503).send({ error: "Collection store is unavailable", code: error.code });
    }
    return reply.code(422).send({ error: error.message, code: error.code });
  }
  if (error instanceof NamedCollectionReadIntegrityError) {
    return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
  }
  // Unexpected failures are otherwise silent: the client only sees the generic 500.
  console.error("Unhandled named collection error", error);
  return reply.code(500).send({ error: "Named collection operation failed" });
}

interface NamedCollectionDetailQuery {
  offset?: string;
  limit?: string;
  q?: string;
  setCode?: string;
  mode?: string;
  sort?: string;
  direction?: string;
  filters?: string;
  group?: string;
  owned?: "1";
  card?: string;
}

type DetailQueryResult =
  | { ok: true; options: CollectionReviewOptions }
  | { ok: false; status: number; body: Record<string, unknown> };

// The scoped explorer accepts exactly the Main collection query surface but
// resolves no other source: filters, sorting and paging stay collection-bound.
function collectionReviewOptionsFromQuery(
  catalog: DatabaseConnection,
  query: NamedCollectionDetailQuery,
): DetailQueryResult {
  if (query.q && query.q.length > 200) {
    return { ok: false, status: 400, body: { error: "Collection search must be 200 characters or fewer" } };
  }
  if (query.setCode && !/^[a-z0-9]{1,20}$/i.test(query.setCode)) {
    return { ok: false, status: 400, body: { error: "Collection set code is invalid" } };
  }
  if ((query.group !== undefined || query.owned === "1") && query.group !== "card") {
    return { ok: false, status: 400, body: { error: "Collection grouping is invalid" } };
  }
  let card: string | undefined;
  if (query.card !== undefined) {
    const parsedCard = uuidSchema.safeParse(query.card);
    if (!parsedCard.success) {
      return { ok: false, status: 400, body: { error: "Collection card must be a UUID" } };
    }
    card = parsedCard.data.toLowerCase();
  }
  let filters: unknown = [];
  if (query.filters) {
    if (query.filters.length > 8_000) {
      return { ok: false, status: 400, body: { error: "Collection filters are too large" } };
    }
    try {
      filters = JSON.parse(query.filters);
    } catch {
      return { ok: false, status: 400, body: { error: "Collection filters must be valid JSON" } };
    }
  }
  const catalogFilters = query.owned === "1" ? catalogExplorerFiltersSchema.safeParse(filters) : undefined;
  if (catalogFilters && !catalogFilters.success) {
    return { ok: false, status: 400, body: { error: "Collection filters are invalid" } };
  }
  const catalogPriceFilters = catalogFilters?.data?.filter((filter) => filter.kind === "price");
  const parsedFilters = collectionExplorerFiltersSchema.safeParse(
    catalogFilters?.data?.filter((filter) => filter.kind !== "price") ?? filters,
  );
  if (!parsedFilters.success) {
    return { ok: false, status: 400, body: { error: "Collection filters are invalid" } };
  }
  let commanderContext: AvailableCommanderCatalogContext | undefined;
  try {
    const selection = commanderSelectionFromFilters(commanderFiltersFrom(parsedFilters.data));
    if (selection) {
      const resolved = resolveCommanderCatalogContext(catalog, selection);
      if (resolved.state === "unavailable") {
        return { ok: false, status: 422, body: { error: resolved.detail, commanderContext: resolved } };
      }
      commanderContext = resolved;
    }
  } catch (error) {
    return {
      ok: false,
      status: 400,
      body: { error: error instanceof Error ? error.message : "Commander filters are invalid" },
    };
  }
  return {
    ok: true,
    options: {
      offset: boundedInteger(query.offset, 0, 100_000, 0),
      limit: boundedInteger(query.limit, 1, 300, 60),
      query: query.q,
      queryMode: query.mode === "set" ? "set" : "card",
      setCode: query.setCode,
      sort:
        query.sort === "set" ||
        query.sort === "collector-number" ||
        query.sort === "rarity" ||
        query.sort === "quantity" ||
        query.sort === "price"
          ? query.sort
          : "name",
      direction: query.direction === "asc" ? "asc" : "desc",
      filters: parsedFilters.data,
      ...(query.owned === "1" ? { ownedOnly: true, catalogPriceFilters } : {}),
      commanderContext,
      ...(query.group === "card" ? { groupBy: "card" as const } : {}),
      ...(card ? { oracleId: card } : {}),
    },
  };
}

const overviewQuerySchema = z.strictObject({});
const ownedOverviewQuerySchema = z.strictObject({ owned: z.literal("1").optional() });
const allCollectionsExportQuerySchema = z.strictObject({
  format: z.literal("generic-all-collections-csv").optional(),
});
const lifecycleQuerySchema = z.strictObject({});
const exportQuerySchema = z.strictObject({
  format: z.enum(["generic-collection-csv", "manabox-collection-csv"]).optional(),
});
const exportTextQuerySchema = z.strictObject({});
const historyQuerySchema = z.strictObject({ offset: z.string().optional(), limit: z.string().optional() });
const lotQuerySchema = z.strictObject({});
const detailQuerySchema = z.strictObject({
  offset: z.string().optional(),
  limit: z.string().optional(),
  q: z.string().optional(),
  setCode: z.string().optional(),
  mode: z.string().optional(),
  sort: z.string().optional(),
  direction: z.string().optional(),
  filters: z.string().optional(),
  group: z.string().optional(),
  owned: z.literal("1").optional(),
  card: z.string().optional(),
});
const selectionQuerySchema = detailQuerySchema.omit({ owned: true });
const setsQuerySchema = z.strictObject({
  offset: z.string().optional(),
  limit: z.string().optional(),
  q: z.string().optional(),
  sort: z.string().optional(),
  direction: z.string().optional(),
  hideUnowned: z.string().optional(),
});

export interface NamedCollectionDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  importProgress?: ImportProgressTracker;
  /** Absent when no price capture file can exist; the week change is then unknown. */
  priceHistoryPath?: string | undefined;
  now: () => Date;
}

function catalogReferenceEpoch(connection: DatabaseConnection): number | null {
  const control = connection.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_reference_control'")
    .get();
  if (!control) return null;
  return (
    (connection.sqlite.prepare("SELECT reference_epoch FROM catalog_reference_control WHERE id = 1").pluck().get() as
      | number
      | undefined) ?? null
  );
}

function collectionCandidatesRevision(connection: DatabaseConnection): string {
  const referenceEpoch = catalogReferenceEpoch(connection);
  const rows = connection.sqlite
    .prepare(`
      SELECT
        (SELECT coalesce(max(rowid), 0) FROM collection_sources) AS sources,
        (SELECT count(*) FROM collection_sources) AS source_count,
        (SELECT coalesce(max(rowid), 0) FROM collection_snapshots) AS snapshots,
        (SELECT coalesce(max(rowid), 0) FROM collection_snapshot_lots) AS memberships,
        (SELECT coalesce(max(rowid), 0) FROM inventory_lots) AS lots,
        (SELECT group_concat(source_namespace || ':' || active_snapshot_id, '|')
          FROM (SELECT source_namespace, active_snapshot_id FROM collection_source_heads ORDER BY source_namespace)
        ) AS heads,
        (SELECT group_concat(id, '|')
          FROM (SELECT id FROM source_snapshots WHERE status = 'active' ORDER BY id)
        ) AS catalog
    `)
    .get();
  if (!hasNamedCollectionMetadata(connection)) return JSON.stringify([rows, null, referenceEpoch]);
  const retired =
    namedCollectionRetirementFacetState(connection.sqlite) === "exact"
      ? connection.sqlite
          .prepare(
            `SELECT coalesce(max(rowid), 0) AS identities, count(*) AS identity_count,
              sum(CASE WHEN retired_at IS NOT NULL THEN 1 ELSE 0 END) AS retired
            FROM named_collections`,
          )
          .get()
      : connection.sqlite
          .prepare("SELECT coalesce(max(rowid), 0) AS identities, count(*) AS identity_count FROM named_collections")
          .get();
  return JSON.stringify([rows, retired, referenceEpoch]);
}

export function registerNamedCollectionRoutes(app: FastifyInstance, deps: NamedCollectionDeps) {
  const cache = new NamedCollectionPreviewCache({ now: () => deps.now().getTime() });
  const importProgress = deps.importProgress ?? new ImportProgressTracker(() => deps.now().getTime());
  let candidateCache: { key: string; response: ReturnType<typeof listCollectionCandidates> } | undefined;

  app.addHook("onClose", async () => {
    cache.clear();
    importProgress.clear();
    candidateCache = undefined;
  });

  app.get("/api/collection/import/progress/:importId", { config: { splitStore: "job" } }, async (request, reply) => {
    const parsed = z.strictObject({ importId: uuidSchema }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid import progress id" });
    const progress = importProgress.get(parsed.data.importId.toLowerCase());
    if (!progress) return reply.code(404).send({ error: "Import progress not found" });
    return progress;
  });

  app.get("/api/collection/named/destinations", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!destinationsQuerySchema.safeParse(request.query).success) {
      return reply.code(400).send({ error: "Invalid named collection destinations query" });
    }

    try {
      const listed = listNamedCollectionDestinations(catalog);
      if (listed.state === "unavailable") {
        return reply.send(listed);
      }
      return {
        state: "available" as const,
        destinations: listed.destinations,
      };
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  app.get("/api/collection/named/collections", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = ownedOverviewQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: "Invalid named collection overview query" });
    }
    try {
      const startedAt = performance.now();
      const overview = listNamedCollectionOverview(catalog, query.data.owned === "1");
      reply.header("Server-Timing", `collection-overview;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return overview;
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  app.get("/api/collection/named/overview-breakdown", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = namedCollectionOverviewBreakdownQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: "Invalid named collection overview query" });
    }
    try {
      const startedAt = performance.now();
      const read = (history?: DatabaseConnection) =>
        getNamedCollectionOverviewBreakdown(catalog, history && { history, now: deps.now() }, query.data.collectionId);
      const breakdown =
        (deps.priceHistoryPath ? withHistory(deps.priceHistoryPath, undefined, read) : undefined) ?? read();
      if (breakdown.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
      reply.header("Server-Timing", `collection-breakdown;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return breakdown;
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  // Read-only card candidates across every active binder for the Commander
  // overlay's Collection list. It returns facts only and never a write plan.
  app.get("/api/collection/named/candidates", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!overviewQuerySchema.safeParse(request.query).success) {
      return reply.code(400).send({ error: "Invalid collection candidates query" });
    }
    try {
      // The candidate list is expensive to build over many binders. Keep the
      // last response only while the collection rows, identity rows, active
      // catalog snapshot and catalog reference epoch are unchanged; imports,
      // binder writes, renames, retirements and catalog refreshes all change it.
      const key = collectionCandidatesRevision(catalog);
      if (candidateCache?.key !== key) {
        candidateCache = {
          key,
          response: collectionCandidatesResponseSchema.parse(listCollectionCandidates(catalog)),
        };
      }
      return candidateCache.response;
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  // All-collections export is a static path registered before the scoped
  // /:collectionId routes. The complete file is built on the current request
  // lease before any header or body is published.
  app.get(
    "/api/collection/named/collections/export.csv",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const query = allCollectionsExportQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ error: "Invalid all-collections export query" });
      }
      let result: ReturnType<typeof exportAllNamedCollectionsCsv>;
      try {
        result = exportAllNamedCollectionsCsv(catalog, query.data.format);
      } catch (error) {
        if (error instanceof NamedCollectionReadIntegrityError) {
          return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
        }
        if (error instanceof NamedCollectionExportRepresentabilityError) {
          return reply.code(409).send({
            error: error.message,
            code: "collection-export-unavailable",
          });
        }
        return sendNamedError(reply, error);
      }
      if (result.state === "unavailable") {
        return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
      }
      const suffix = deps.now().toISOString().slice(0, 10);
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="mtg-collections-${suffix}.csv"`)
        .header("x-mtg-tool-export-format", result.export.format)
        .header("x-mtg-tool-export-rows", String(result.export.rows))
        .header("x-mtg-tool-export-quantity", String(result.export.quantity))
        .header("x-mtg-tool-export-collections", String(result.export.includedCollections))
        .header("x-mtg-tool-export-empty-collections-omitted", String(result.export.omittedEmptyCollections))
        .send(result.export.content);
    },
  );

  // Bounded lifecycle decision for one active named collection on the current
  // registered-deck store; every active binder is deletable.
  app.get(
    "/api/collection/named/collections/:collectionId/lifecycle",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!lifecycleQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid named collection lifecycle query" });
      }
      try {
        const scope = resolveNamedCollectionScope(catalog, collectionId);
        if (scope.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: scope.reason });
        }
        if (scope.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        const deletion = namedCollectionDeletionImpact(catalog, scope.collectionId);
        return namedCollectionLifecycleSchema.parse({
          collectionId: scope.collectionId,
          canDelete: true,
          reason: null,
          displayName: scope.displayName,
          activeSnapshotId: scope.activeSnapshotId,
          deletion: {
            registeredDecks: deletion.registeredDecks,
            registeredCopies: deletion.registeredCopies,
            relocatedCopies: deletion.relocatedCopies,
          },
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Explicit scoped maintenance export. The UUID resolves under the existing
  // request lease; the response carries only bounded public metadata headers and
  // the exact active-lot CSV, never the internal source namespace.
  app.get(
    "/api/collection/named/collections/:collectionId/export.csv",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const parsedShape = exportQuerySchema.safeParse(request.query);
      if (!parsedShape.success) return reply.code(400).send({ error: "Unknown collection export format" });
      let result: ReturnType<typeof exportNamedCollectionCsv>;
      try {
        result = exportNamedCollectionCsv(catalog, collectionId, { format: parsedShape.data.format });
      } catch (error) {
        if (error instanceof NamedCollectionReadIntegrityError) {
          return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
        }
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "Collection export unavailable" });
      }
      if (result.state === "unavailable") {
        return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
      }
      if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
      const suffix = deps.now().toISOString().slice(0, 10);
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="mtg-collection-${suffix}.csv"`)
        .header("x-mtg-tool-export-rows", String(result.export.rows))
        .header("x-mtg-tool-export-quantity", String(result.export.quantity))
        .header("x-mtg-tool-export-format", result.export.format)
        .send(result.export.content);
    },
  );

  // Explicit scoped text export. It resolves the same UUID under the request
  // lease and integrity checks as the CSV path, but emits only quantity/name
  // lines per physical lot; no source namespace or printing facts are published.
  app.get(
    "/api/collection/named/collections/:collectionId/export.txt",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!exportTextQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid collection text export query" });
      }
      let result: ReturnType<typeof exportNamedCollectionText>;
      try {
        result = exportNamedCollectionText(catalog, collectionId);
      } catch (error) {
        if (error instanceof NamedCollectionReadIntegrityError) {
          return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
        }
        return reply
          .code(409)
          .send({ error: error instanceof Error ? error.message : "Collection export unavailable" });
      }
      if (result.state === "unavailable") {
        return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
      }
      if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
      const suffix = deps.now().toISOString().slice(0, 10);
      return reply
        .header("content-type", "text/plain; charset=utf-8")
        .header("content-disposition", `attachment; filename="mtg-collection-${suffix}.txt"`)
        .header("x-mtg-tool-export-rows", String(result.export.rows))
        .header("x-mtg-tool-export-quantity", String(result.export.quantity))
        .header("x-mtg-tool-export-format", result.export.format)
        .send(result.export.content);
    },
  );

  app.get(
    "/api/collection/named/collections/:collectionId",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const parsedShape = detailQuerySchema.safeParse(request.query);
      if (!parsedShape.success) return reply.code(400).send({ error: "Invalid named collection query" });
      const parsedQuery = collectionReviewOptionsFromQuery(catalog, parsedShape.data);
      if (!parsedQuery.ok) return reply.code(parsedQuery.status).send(parsedQuery.body);
      try {
        const result = getNamedCollectionPage(catalog, collectionId, parsedQuery.options);
        if (result.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
        }
        if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        return result.page;
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Create one empty manual binder. The name is the only public input; the
  // server owns the collection id, source namespace, empty snapshot and head.
  app.post("/api/collection/named/collections", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!deps.applyCatalogUserWrite)
      return reply.code(503).send({
        error: "Named collection creation requires a guarded catalog writer",
        code: "catalog-writer-unavailable",
      });
    const presentation = binderPresentationRejection(request.body);
    if (presentation) return reply.code(presentation.status).send(presentation);
    const parsed = namedCollectionCreateRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid named collection create body" });
    const binding = deps.catalogReviewForRequest?.(request);
    if (!binding)
      return reply.code(503).send({
        error: "Catalog review binding is unavailable",
        code: "catalog-review-unavailable",
      });
    try {
      if (!hasNamedCollectionMetadata(catalog)) {
        return reply.code(503).send({
          error: "Named collection metadata is not available",
          code: "named-collection-metadata-absent",
        });
      }
      if (
        ((parsed.data.accentColor ?? null) !== null || (parsed.data.coverImage ?? null) !== null) &&
        !hasBinderPresentationFacet(catalog.sqlite)
      )
        return reply.code(503).send({
          error: "Binder accent and cover need the binder-presentation storage upgrade on this store",
          code: binderPresentationUpgradeRequiredCode,
        });
      const plan = prepareEmptyNamedCollectionUserWrite(catalog, {
        displayName: parsed.data.displayName,
        ...(parsed.data.accentColor === undefined ? {} : { accentColor: parsed.data.accentColor }),
        ...(parsed.data.coverImage === undefined ? {} : { coverImage: parsed.data.coverImage }),
        createdAt: deps.now().toISOString(),
      });
      const report = await deps.applyCatalogUserWrite(request, binding, plan);
      return namedCollectionCreateResponseSchema.parse({
        collectionId: report.collectionId,
        displayName: report.displayName,
        accentColor: report.accentColor,
        coverImage: report.coverImage,
      });
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  // Guarded metadata-only rename of one existing imported/manual collection.
  // The expected current label is compared atomically with the update, so a
  // concurrent rename is a 409 rather than a silent overwrite. IDs, kind,
  // namespaces, heads, lots, history, decks, quantities and prices are untouched.
  app.patch(
    "/api/collection/named/collections/:collectionId",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Named collection rename requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const presentation = binderPresentationRejection(request.body);
      if (presentation) return reply.code(presentation.status).send(presentation);
      const parsed = namedCollectionRenameRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid named collection rename body" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        if (
          ((parsed.data.accentColor ?? null) !== null || (parsed.data.coverImage ?? null) !== null) &&
          !hasBinderPresentationFacet(catalog.sqlite)
        )
          return reply.code(503).send({
            error: "Binder accent and cover need the binder-presentation storage upgrade on this store",
            code: binderPresentationUpgradeRequiredCode,
          });
        const plan = prepareNamedCollectionRenameUserWrite(catalog, {
          collectionId,
          displayName: parsed.data.displayName,
          expectedDisplayName: parsed.data.expectedDisplayName,
          ...(parsed.data.accentColor === undefined ? {} : { accentColor: parsed.data.accentColor }),
          ...(parsed.data.coverImage === undefined ? {} : { coverImage: parsed.data.coverImage }),
          ...(parsed.data.expectedAccentColor === undefined
            ? {}
            : { expectedAccentColor: parsed.data.expectedAccentColor }),
          ...(parsed.data.expectedCoverImage === undefined
            ? {}
            : { expectedCoverImage: parsed.data.expectedCoverImage }),
          renamedAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        return namedCollectionRenameResponseSchema.parse({
          collectionId: report.collectionId,
          displayName: report.displayName,
          accentColor: report.accentColor,
          coverImage: report.coverImage,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.get("/api/collection/named/merge/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const parsed = mergePreviewQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid binder merge query" });
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    const binding = deps.catalogReviewForRequest?.(request);
    if (!catalog || !binding) return reply.code(503).send({ error: "Verified catalog unavailable" });
    try {
      const review = reviewNamedCollectionMerge(catalog, parsed.data.sourceId, parsed.data.destinationId);
      return namedCollectionMergeRequestSchema.parse({ ...review, expectedCatalogReview: binding });
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  app.post("/api/collection/named/merge/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    if (!lifecycleQuerySchema.safeParse(request.query).success)
      return reply.code(400).send({ error: "Invalid binder merge query" });
    const parsed = namedCollectionMergeRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid binder merge body" });
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog || !deps.applyCatalogUserWrite)
      return reply.code(503).send({ error: "Binder merge requires a guarded catalog writer" });
    try {
      const { expectedCatalogReview, ...review } = parsed.data;
      const plan = prepareNamedCollectionMergeUserWrite(catalog, { ...review, timestamp: deps.now().toISOString() });
      const report = await deps.applyCatalogUserWrite(request, expectedCatalogReview, plan);
      cache.clear();
      candidateCache = undefined;
      return namedCollectionMergeResponseSchema.parse(report);
    } catch (error) {
      return sendNamedError(reply, error);
    }
  });

  app.get(
    "/api/collection/named/collections/:collectionId/merge-cards/preview",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const params = lotMergeParamsSchema.safeParse(request.params);
      if (!params.success || !lifecycleQuerySchema.safeParse(request.query).success)
        return reply.code(400).send({ error: "Invalid binder card merge parameters" });
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      const binding = deps.catalogReviewForRequest?.(request);
      if (!catalog || !binding) return reply.code(503).send({ error: "Verified catalog unavailable" });
      try {
        const review = reviewNamedCollectionLotMerge(catalog, params.data.collectionId);
        return namedCollectionLotMergePreviewSchema.parse({
          collectionId: review.collectionId,
          displayName: review.displayName,
          review: {
            expectedActiveSnapshotId: review.activeSnapshotId,
            expectedGroupsHash: lotMergeReviewHash(review),
            expectedCatalogReview: binding,
          },
          groups: review.groups.map(({ lotIds, oracleId: _oracleId, ...facts }) => ({
            ...facts,
            lotCount: lotIds.length,
          })),
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.post(
    "/api/collection/named/collections/:collectionId/merge-cards/apply",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const params = lotMergeParamsSchema.safeParse(request.params);
      const parsed = namedCollectionLotMergeRequestSchema.safeParse(request.body);
      if (!params.success || !parsed.success || !lifecycleQuerySchema.safeParse(request.query).success)
        return reply.code(400).send({ error: "Invalid binder card merge request" });
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog || !deps.applyCatalogUserWrite)
        return reply.code(503).send({ error: "Card merge requires a guarded catalog writer" });
      try {
        const { expectedActiveSnapshotId, expectedGroupsHash, expectedCatalogReview } = parsed.data;
        const review = reviewNamedCollectionLotMerge(catalog, params.data.collectionId);
        if (expectedActiveSnapshotId !== review.activeSnapshotId || expectedGroupsHash !== lotMergeReviewHash(review))
          throw new CollectionStoreError(
            "The binder changed since it was reviewed. Review the merge again.",
            "named-collection-lot-merge-stale",
          );
        if (review.groups.length === 0)
          throw new CollectionStoreError("No matching copies to merge.", "named-collection-lot-merge-invalid");
        const plan = prepareNamedCollectionLotMergeUserWrite(catalog, {
          collectionId: params.data.collectionId,
          expectedActiveSnapshotId,
          groups: review.groups,
          mergedAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, expectedCatalogReview, plan);
        cache.clear();
        candidateCache = undefined;
        return namedCollectionLotMergeResponseSchema.parse({
          collectionId: report.collectionId,
          snapshotId: report.snapshotId,
          mergedGroups: report.groups.length,
          mergedCopies: report.groups.reduce((total, group) => total + group.quantity, 0),
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.post(
    "/api/collection/named/collections/:collectionId/reset-prices/preview",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const params = lotMergeParamsSchema.safeParse(request.params);
      const parsed = namedCollectionLotPriceResetPreviewRequestSchema.safeParse(request.body);
      if (!params.success || !parsed.success)
        return reply.code(400).send({ error: "Invalid binder price reset request" });
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      const binding = deps.catalogReviewForRequest?.(request);
      if (!catalog || !binding) return reply.code(503).send({ error: "Verified catalog unavailable" });
      try {
        const review = reviewNamedCollectionLotPriceReset(catalog, params.data.collectionId, parsed.data.mode);
        return namedCollectionLotPriceResetPreviewSchema.parse({
          mode: parsed.data.mode,
          review: {
            mode: parsed.data.mode,
            expectedActiveSnapshotId: review.activeSnapshotId,
            expectedReviewHash: lotPriceResetReviewHash(review),
            expectedCatalogReview: binding,
          },
          changedCopies: review.changedCopies,
          changedLots: review.changedLots,
          alreadySameCopies: review.alreadySameCopies,
          withoutPriceCopies: review.withoutPriceCopies,
          totalBefore: review.totalBefore,
          totalAfter: review.totalAfter,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.post(
    "/api/collection/named/collections/:collectionId/reset-prices/apply",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const params = lotMergeParamsSchema.safeParse(request.params);
      const parsed = namedCollectionLotPriceResetReviewSchema.safeParse(request.body);
      if (!params.success || !parsed.success || !lifecycleQuerySchema.safeParse(request.query).success)
        return reply.code(400).send({ error: "Invalid binder price reset request" });
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog || !deps.applyCatalogUserWrite)
        return reply.code(503).send({ error: "Resetting paid prices requires a guarded catalog writer" });
      try {
        const { mode, expectedActiveSnapshotId, expectedReviewHash, expectedCatalogReview } = parsed.data;
        const review = reviewNamedCollectionLotPriceReset(catalog, params.data.collectionId, mode);
        if (
          expectedActiveSnapshotId !== review.activeSnapshotId ||
          expectedReviewHash !== lotPriceResetReviewHash(review)
        )
          throw new CollectionStoreError(
            "The binder or prices changed since they were reviewed. Review the reset again.",
            "named-collection-lot-merge-stale",
          );
        if (review.changedLots === 0)
          throw new CollectionStoreError("Nothing to change.", "named-collection-lot-merge-invalid");
        const plan = prepareNamedCollectionLotPriceResetUserWrite(catalog, {
          collectionId: params.data.collectionId,
          mode,
          expectedActiveSnapshotId,
          expectedReviewHash,
          resetAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, expectedCatalogReview, plan);
        cache.clear();
        candidateCache = undefined;
        return namedCollectionLotPriceResetResponseSchema.parse({
          collectionId: report.collectionId,
          snapshotId: report.snapshotId,
          changedLots: report.changedLots,
          changedCopies: report.changedCopies,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Guarded binder Delete. This is the only route the binder UI calls. It runs
  // the frozen deletion closure (release/detach/retire or facet identity removal)
  // and never the generic retirement authority; /retire keeps refusing a facet.
  app.post(
    "/api/collection/named/collections/:collectionId/delete",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Named collection deletion requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!lifecycleQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid named collection delete query" });
      }
      const parsed = namedCollectionRetireRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid named collection delete body" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        const plan = prepareNamedCollectionDeletionUserWrite(catalog, {
          collectionId,
          expectedDisplayName: parsed.data.expectedDisplayName,
          expectedActiveSnapshotId: parsed.data.expectedActiveSnapshotId,
          expectedRelocatedCopies: parsed.data.expectedRelocatedCopies,
          retiredAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        return namedCollectionRetireResponseSchema.parse({
          state: report.state,
          collectionId: report.collectionId,
          displayName: report.displayName,
          retiredAt: report.retiredAt,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Guarded metadata-only retirement. The reviewed label and active head are
  // compared inside the Core CAS; the server owns retiredAt. Nothing resolves
  // the normal active scope first, so an already-retired ID still reaches the
  // Core lifecycle authority and returns its exact typed refusal.
  app.post(
    "/api/collection/named/collections/:collectionId/retire",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Named collection retirement requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!lifecycleQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid named collection retirement query" });
      }
      const parsed = namedCollectionRetireRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid named collection retirement body" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        const plan = prepareNamedCollectionRetirementUserWrite(catalog, {
          collectionId,
          expectedDisplayName: parsed.data.expectedDisplayName,
          expectedActiveSnapshotId: parsed.data.expectedActiveSnapshotId,
          expectedRelocatedCopies: parsed.data.expectedRelocatedCopies,
          retiredAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        return namedCollectionRetireResponseSchema.parse({
          state: report.state,
          collectionId: report.collectionId,
          displayName: report.displayName,
          retiredAt: report.retiredAt,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Guarded restore keyed by the exact retirement receipt. The Core lookup owns
  // authority for retired rows; the normal active-scope resolver is deliberately
  // not called here. The optional label is the only identity-visible change.
  app.post(
    "/api/collection/named/collections/:collectionId/restore",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Named collection restore requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!lifecycleQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid named collection restore query" });
      }
      const parsed = namedCollectionRestoreRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid named collection restore body" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        const plan = prepareNamedCollectionRestoreUserWrite(catalog, {
          collectionId,
          expectedDisplayName: parsed.data.expectedDisplayName,
          expectedActiveSnapshotId: parsed.data.expectedActiveSnapshotId,
          expectedRetiredAt: parsed.data.expectedRetiredAt,
          ...(parsed.data.displayName === undefined ? {} : { displayName: parsed.data.displayName }),
          restoredAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        return namedCollectionRestoreResponseSchema.parse({
          state: report.state,
          collectionId: report.collectionId,
          displayName: report.displayName,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // Selection read: every matching lot of one binder, in the detail route's
  // own filter and sort order, ignoring paging and grouping.
  app.get(
    "/api/collection/named/collections/:collectionId/lots",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const parsedShape = selectionQuerySchema.safeParse(request.query);
      if (!parsedShape.success) return reply.code(400).send({ error: "Invalid named collection query" });
      const parsedQuery = collectionReviewOptionsFromQuery(catalog, parsedShape.data);
      if (!parsedQuery.ok) return reply.code(parsedQuery.status).send(parsedQuery.body);
      try {
        const result = getNamedCollectionLots(catalog, collectionId, parsedQuery.options);
        if (result.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
        }
        if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        if (result.state === "too-many") {
          return reply
            .code(409)
            .send({ error: "Select at most 20,000 cards at once. Use a filter to narrow the list." });
        }
        return namedCollectionLotsResponseSchema.parse({
          collectionId: result.collectionId,
          activeSnapshotId: result.activeSnapshotId,
          lots: result.lots,
        });
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.get(
    "/api/collection/named/collections/:collectionId/lots/:lotId",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId, lotId } = request.params as { collectionId: string; lotId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(lotId)) {
        return reply.code(400).send({ error: "Collection lot ID must be a UUID" });
      }
      if (!lotQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send({ error: "Invalid named collection lot query" });
      }
      try {
        const result = getNamedCollectionLot(catalog, collectionId, lotId);
        if (result.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
        }
        if (result.state === "not-found") {
          return reply.code(404).send({ error: "Collection lot not found in the selected collection" });
        }
        return { collectionId: result.collectionId, item: result.item };
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  // One guarded correction of a binder lot's exact printing and finish. The
  // client echoes the head it previewed; a changed head writes nothing.
  app.post(
    "/api/collection/named/collections/:collectionId/lots/:lotId/correction",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Lot correction requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const params = lotCorrectionParamsSchema.safeParse(request.params);
      const body = namedCollectionLotCorrectionRequestSchema.safeParse(request.body);
      if (!params.success || !body.success) {
        if (params.success && !body.success) {
          if (body.error.issues.some((issue) => issue.path[0] === "purchasePrice"))
            return reply.code(400).send({ error: "Enter the price as a number, like 1.50." });
          if (body.error.issues.some((issue) => issue.path[0] === "quantity"))
            return reply.code(400).send({ error: "Enter the quantity as a whole number from 1 to 1,000,000." });
        }
        return reply.code(400).send({ error: "Invalid collection lot correction request" });
      }
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        const plan = prepareNamedCollectionLotCorrectionUserWrite(catalog, {
          collectionId: params.data.collectionId,
          lotId: params.data.lotId,
          printingId: body.data.printingId,
          finish: body.data.finish,
          expectedActiveSnapshotId: body.data.expectedActiveSnapshotId,
          correctedAt: deps.now().toISOString(),
          ...(body.data.quantity === undefined ? {} : { quantity: body.data.quantity }),
          ...(body.data.condition === undefined ? {} : { condition: body.data.condition }),
          ...(body.data.language === undefined ? {} : { language: body.data.language }),
          ...(body.data.purchasePrice === undefined ? {} : { purchasePrice: body.data.purchasePrice }),
          ...(body.data.proxy === undefined ? {} : { proxy: body.data.proxy }),
          ...(body.data.signed === undefined ? {} : { signed: body.data.signed }),
          ...(body.data.altered === undefined ? {} : { altered: body.data.altered }),
          ...(body.data.misprint === undefined ? {} : { misprint: body.data.misprint }),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        candidateCache = undefined;
        return namedCollectionLotCorrectionResponseSchema.parse({
          collectionId: report.collectionId,
          previousSnapshotId: report.previousSnapshotId,
          snapshotId: report.snapshotId,
          replacedLotId: report.replacedLotId,
          lotId: report.lotId,
          printingId: report.printingId,
          finish: report.finish,
        });
      } catch (error) {
        if (error instanceof CollectionStoreError && error.code === "stale-source-head") {
          return reply.code(409).send({
            error: "This binder changed in another window. Reload it and try again.",
            code: error.code,
          });
        }
        return sendNamedError(reply, error);
      }
    },
  );

  // Remove, move or copy some copies of one binder lot. The client echoes the
  // head of every binder it read; a changed head writes nothing.
  app.post(
    "/api/collection/named/collections/:collectionId/lots/:lotId/transfer",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Changing a binder card requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const params = lotCorrectionParamsSchema.safeParse(request.params);
      const body = namedCollectionLotTransferRequestSchema.safeParse(request.body);
      if (!params.success || !body.success) {
        if (params.success && body.error?.issues.some((issue) => issue.path[0] === "quantity"))
          return reply.code(400).send({ error: "Enter the quantity as a whole number from 1 to 1,000,000." });
        return reply.code(400).send({ error: "Invalid binder card request" });
      }
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        const plan = prepareNamedCollectionLotTransferUserWrite(catalog, {
          ...body.data,
          ...params.data,
          changedAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        candidateCache = undefined;
        return report;
      } catch (error) {
        if (error instanceof CollectionStoreError && error.code === "stale-source-head") {
          return reply.code(409).send({
            error: "A binder changed in another window. Reload it and try again.",
            code: error.code,
          });
        }
        return sendNamedError(reply, error);
      }
    },
  );

  app.post(
    "/api/collection/named/collections/:collectionId/lots/bulk",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Changing binder cards requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      const id = namedCollectionIdSchema.safeParse(collectionId);
      const body = namedCollectionLotBulkRequestSchema.safeParse(request.body);
      if (!id.success || !body.success) return reply.code(400).send({ error: "Invalid bulk binder card request" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        const plan = prepareNamedCollectionLotBulkUserWrite(catalog, {
          ...body.data,
          collectionId: id.data,
          changedAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        candidateCache = undefined;
        return report;
      } catch (error) {
        if (error instanceof CollectionStoreError && error.code === "stale-source-head") {
          return reply.code(409).send({
            error: "A binder changed in another window. Reload it and try again.",
            code: error.code,
          });
        }
        return sendNamedError(reply, error);
      }
    },
  );

  // Add new copies of one exact printing and finish. The client echoes the
  // binder's head, so a repeated click writes nothing; undo takes the add back.
  app.post(
    "/api/collection/named/collections/:collectionId/cards",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Adding a card to a binder requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const params = lotMergeParamsSchema.safeParse(request.params);
      const body = namedCollectionCardAddRequestSchema.safeParse(request.body);
      if (!params.success || !body.success) {
        if (params.success && body.error?.issues.some((issue) => issue.path[0] === "quantity"))
          return reply.code(400).send({ error: "Enter the quantity as a whole number from 1 to 1,000,000." });
        return reply.code(400).send({ error: "Invalid binder card request" });
      }
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        const plan = prepareNamedCollectionCardAddUserWrite(catalog, {
          ...body.data,
          ...params.data,
          changedAt: deps.now().toISOString(),
        });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        candidateCache = undefined;
        return report;
      } catch (error) {
        if (error instanceof CollectionStoreError && error.code === "stale-source-head")
          return reply.code(409).send({
            error: "This binder changed in another window. Reload it and try again.",
            code: error.code,
          });
        if (error instanceof CollectionStoreError && error.code === "named-collection-not-found")
          return reply.code(404).send({ error: "That binder does not exist any more.", code: error.code });
        return sendNamedError(reply, error);
      }
    },
  );

  // Minimal binder undo: move the reviewed head back to its predecessor, which
  // restores the replaced lot through the ordinary snapshot chain.
  app.post(
    "/api/collection/named/collections/:collectionId/undo",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      if (!deps.applyCatalogUserWrite)
        return reply.code(503).send({
          error: "Binder undo requires a guarded catalog writer",
          code: "catalog-writer-unavailable",
        });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success)
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      const body = namedCollectionUndoRequestSchema.safeParse(request.body);
      if (!body.success || body.data.also?.collectionId === collectionId.toLowerCase())
        return reply.code(400).send({ error: "Invalid binder undo request" });
      const binding = deps.catalogReviewForRequest?.(request);
      if (!binding)
        return reply.code(503).send({
          error: "Catalog review binding is unavailable",
          code: "catalog-review-unavailable",
        });
      try {
        if (!hasNamedCollectionMetadata(catalog)) {
          return reply.code(503).send({
            error: "Named collection metadata is not available",
            code: "named-collection-metadata-absent",
          });
        }
        const scope = resolveNamedCollectionScope(catalog, collectionId);
        if (scope.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: scope.reason });
        }
        if (scope.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        if (scope.activeSnapshotId === null)
          return reply.code(409).send({
            error: "Binder has no active editable snapshot.",
            code: "named-collection-stale-head",
          });
        if (
          hasRegisteredDeckFacet(catalog.sqlite) &&
          catalog.sqlite.prepare("SELECT 1 FROM registered_decks WHERE collection_id = ?").get(collectionId)
        )
          return reply.code(409).send({
            error: "Registered deck cards are changed in the deck, not in a binder.",
            code: "named-collection-registered-deck",
          });
        const undoneAt = deps.now().toISOString();
        const plan = body.data.also
          ? preparePairedCollectionUndoUserWrite(
              catalog,
              { collectionId: scope.collectionId, expectedActiveSnapshotId: body.data.expectedActiveSnapshotId },
              body.data.also,
              undoneAt,
            )
          : prepareCollectionUndoUserWrite(catalog, scope.sourceNamespace, {
              expectedActiveSnapshotId: body.data.expectedActiveSnapshotId,
              undoneAt,
            });
        const report = await deps.applyCatalogUserWrite(request, binding, plan);
        cache.clear();
        candidateCache = undefined;
        return namedCollectionUndoResponseSchema.parse({
          collectionId,
          fromSnapshotId: report.fromSnapshotId,
          toSnapshotId: report.toSnapshotId,
        });
      } catch (error) {
        if (
          body.data.also &&
          error instanceof CollectionStoreError &&
          error.code === "named-collection-registered-deck"
        )
          return reply.code(409).send({ error: error.message, code: error.code });
        return sendNamedError(reply, error);
      }
    },
  );

  app.get(
    "/api/collection/named/collections/:collectionId/history",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const query = request.query as { offset?: string; limit?: string };
      if (!historyQuerySchema.safeParse(query).success) {
        return reply.code(400).send({ error: "Invalid named collection history query" });
      }
      try {
        const result = getNamedCollectionHistory(catalog, collectionId, {
          offset: boundedInteger(query.offset, 0, 100_000, 0),
          limit: boundedInteger(query.limit, 1, 200, 50),
        });
        if (result.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
        }
        if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        return {
          collectionId: result.collectionId,
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          entries: result.entries,
        };
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.get(
    "/api/collection/named/collections/:collectionId/sets",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { collectionId } = request.params as { collectionId: string };
      if (!namedCollectionIdSchema.safeParse(collectionId).success) {
        return reply.code(400).send({ error: "Named collection ID must be a UUID" });
      }
      const query = request.query as {
        offset?: string;
        limit?: string;
        q?: string;
        sort?: string;
        direction?: string;
        hideUnowned?: string;
      };
      if (!setsQuerySchema.safeParse(query).success) {
        return reply.code(400).send({ error: "Invalid named collection sets query" });
      }
      if (query.q && query.q.length > 200) {
        return reply.code(400).send({ error: "Set search must be 200 characters or fewer" });
      }
      const sort =
        query.sort === "name" ||
        query.sort === "code" ||
        query.sort === "count" ||
        query.sort === "completion" ||
        query.sort === "owned"
          ? query.sort
          : "release";
      // Same bounded arguments and semantics as the Main set explorer.
      const options: CollectionSetProgressOptions = {
        offset: boundedInteger(query.offset, 0, 1_000_000, 0),
        limit: boundedInteger(query.limit, 1, 120, 60),
        query: query.q,
        sort,
        direction: query.direction === "asc" ? "asc" : "desc",
        hideUnowned: query.hideUnowned === "1" || query.hideUnowned === "true",
      };
      try {
        const result = getNamedCollectionSetProgressPage(catalog, collectionId, options);
        if (result.state === "unavailable") {
          return reply.code(503).send({ error: "Named collection metadata is not available", code: result.reason });
        }
        if (result.state === "not-found") return reply.code(404).send({ error: "Named collection not found" });
        return result.page;
      } catch (error) {
        return sendNamedError(reply, error);
      }
    },
  );

  app.post("/api/collection/named/import/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });

    const parsed = previewBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid named collection preview body" });
    }
    const body = parsed.data;
    const importId = requestImportId(request);
    if (importId === undefined) return reply.code(400).send({ error: "Invalid import progress id" });

    if (Buffer.byteLength(body.csv, "utf8") > MAX_COLLECTION_BYTES) {
      return reply.code(413).send({ error: "Collection CSV must be 25 MiB or smaller" });
    }

    if (!deps.applyCatalogUserWrite)
      return reply.code(503).send({
        error: "Named collection preview requires a guarded catalog writer",
        code: "catalog-writer-unavailable",
      });
    const binding = deps.catalogReviewForRequest?.(request);
    if (!binding) {
      return reply.code(503).send({
        error: "Catalog review binding is unavailable",
        code: "catalog-review-unavailable",
      });
    }

    try {
      const listed = listNamedCollectionDestinations(catalog);
      if (listed.state === "unavailable") {
        return reply.code(503).send({
          error: "Named collection metadata is not available",
          code: listed.reason,
        });
      }

      const destination: CollectionDestination =
        body.destination.kind === "new"
          ? generateNewNamedCollectionDestination(body.destination.name)
          : {
              kind: "existing",
              collectionId: body.destination.collectionId,
            };

      const format = body.format ?? "auto";
      const corrections = canonicalizeCorrections(body.corrections ?? []);

      if (importId) importProgress.start(importId);
      const resolutions = new Map<string, CollectionImportResolution>();
      const review = await reviewNamedCollectionImportProgressive(
        catalog,
        body.csv,
        {
          destination,
          format,
          corrections,
        },
        resolutions,
        ({ completed, total }) => {
          if (importId) importProgress.update(importId, "matching", completed, total);
        },
      );

      cache.set(review.fingerprint, {
        destination: review.destination,
        publicDestination: publicDestination(review.destination),
        fingerprint: review.fingerprint,
        contentSha256: review.effectiveContentSha256,
        sourceContentSha256: review.sourceContentSha256,
        expectedActiveSnapshotId: review.expectedActiveSnapshotId,
        format,
        corrections,
        catalogReview: binding,
        resolutions,
        preview: review.preview,
      });

      return namedReviewResponse(review, binding);
    } catch (error) {
      if (importId) importProgress.fail(importId);
      return sendNamedError(reply, error);
    }
  });

  app.post("/api/collection/named/import/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });

    if (!deps.applyCatalogUserWrite) {
      return reply.code(503).send({
        error: "Named collection apply requires a guarded catalog writer",
        code: "catalog-writer-unavailable",
      });
    }

    const parsed = applyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid named collection apply body" });
    }
    const body = parsed.data;
    const importId = requestImportId(request);
    if (importId === undefined) return reply.code(400).send({ error: "Invalid import progress id" });

    if (Buffer.byteLength(body.csv, "utf8") > MAX_COLLECTION_BYTES) {
      return reply.code(413).send({ error: "Collection CSV must be 25 MiB or smaller" });
    }

    // Once the run is announced, every refusal ends it: a failed import is
    // terminal below 100 so the poller never keeps waiting on a dead id.
    const refuse = (status: number, payload: Record<string, unknown>) => {
      if (importId) importProgress.fail(importId);
      return reply.code(status).send(payload);
    };

    try {
      // A reused id starts a fresh run; the apply itself is the preparing pass.
      if (importId) importProgress.start(importId, "preparing");
      const listed = listNamedCollectionDestinations(catalog);
      if (listed.state === "unavailable") {
        return refuse(503, {
          error: "Named collection metadata is not available",
          code: listed.reason,
        });
      }

      const cached = cache.get(body.destinationReviewFingerprint);
      if (!cached) {
        return refuse(409, {
          error: "Destination review is absent or stale; preview again",
          code: "destination-review-stale",
        });
      }

      if (!matchesPublicDestination(cached.publicDestination, body.destination)) {
        return refuse(409, {
          error: "Destination does not match the reviewed destination; preview again",
          code: "destination-review-stale",
        });
      }

      if (cached.contentSha256 !== body.contentSha256) {
        return refuse(409, {
          error: "The selected file changed after preview; review it again",
          code: "destination-review-stale",
        });
      }

      if (cached.sourceContentSha256 !== body.sourceContentSha256) {
        return refuse(409, {
          error: "The selected file changed after preview; review it again",
          code: "destination-review-stale",
        });
      }

      if (cached.expectedActiveSnapshotId !== body.expectedActiveSnapshotId) {
        return refuse(409, {
          error: "Collection head changed after preview; review it again",
          code: "destination-review-stale",
        });
      }

      if (!sameCatalogReview(cached.catalogReview, body.expectedCatalogReview)) {
        return refuse(409, {
          error: "Catalog or user state changed after preview; review again",
          code: "destination-review-stale",
        });
      }

      const bodyCorrections = canonicalizeCorrections(body.corrections ?? []);
      if (cached.format !== (body.format ?? "auto")) {
        return refuse(409, {
          error: "Format changed after preview; review again",
          code: "destination-review-stale",
        });
      }
      if (!sameCorrections(cached.corrections, bodyCorrections)) {
        return refuse(409, {
          error: "Corrections changed after preview; review again",
          code: "destination-review-stale",
        });
      }

      const options: ApplyNamedCollectionImportOptions = {
        destination: cached.destination,
        destinationReviewFingerprint: body.destinationReviewFingerprint,
        format: body.format,
        corrections: bodyCorrections,
        acknowledgeWarnings: body.acknowledgeWarnings === true,
        appliedAt: deps.now().toISOString(),
      };

      // Re-resolving the same file is the largest avoidable share of apply. The
      // helper reuses the reviewed resolutions only while this request still
      // reads the catalog the preview proved; the guarded transaction re-checks
      // destination head and file hashes before mutation.
      const binding = deps.catalogReviewForRequest?.(request);
      const reviewedResolutions = reviewedImportResolutionCache(binding, cached.catalogReview, cached.resolutions);
      const plan = await prepareNamedCollectionImportUserWriteProgressive(
        catalog,
        body.csv,
        options,
        reviewedResolutions,
        ({ completed, total }) => {
          if (importId) importProgress.update(importId, "preparing", completed, total);
        },
        // Same proof as the resolutions: file hashes, destination, format and corrections matched the cache
        // above, and the catalog is the reviewed one. Without it the whole preview runs again.
        reviewedResolutions ? cached.preview : undefined,
      );
      if (plan.contentSha256 !== body.contentSha256) {
        return refuse(409, {
          error: "The selected file changed after preview; review it again",
          code: "destination-review-stale",
        });
      }

      if (importId) {
        importProgress.beginSave(importId);
        // Let one progress poll see the Saving phase before the transaction
        // blocks the event loop; it then holds until success reports 100.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const report = await deps.applyCatalogUserWrite(request, body.expectedCatalogReview, plan);
      cache.delete(body.destinationReviewFingerprint);
      if (importId) importProgress.complete(importId);

      return {
        state: report.state,
        collectionId: report.collectionId,
        destinationKind: report.destinationKind,
        snapshotId: report.snapshotId,
        previousSnapshotId: report.previousSnapshotId,
        contentSha256: report.contentSha256,
        sourceContentSha256: report.sourceContentSha256,
        rows: report.rows,
        quantity: report.quantity,
      };
    } catch (error) {
      if (importId) importProgress.fail(importId);
      return sendNamedError(reply, error);
    }
  });
}
