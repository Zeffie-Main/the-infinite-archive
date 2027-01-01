import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { CatalogReviewBinding } from "@mtg-tool/data";
import {
  activeCommanderFactsRow,
  appendDeckVersion,
  cardVersionFacts,
  CatalogUserWriteError,
  type CatalogUserWritePlan,
  CollectionConservationError,
  commanderCardFactsFromCatalogProjection,
  createDeck,
  type DatabaseConnection,
  DeckConflictError,
  type DeckFileFormat,
  type DeckFileImportTimings,
  DeckFormatUnsupportedError,
  DeckPhysicalHistoryError,
  deleteDeck,
  evaluateCommanderDeckLegality,
  evaluateCommanderDeckValidation,
  exportDeckCsv,
  exportManaBoxDeckText,
  getActiveCommanderRulesProfile,
  getActiveDeck,
  getDeckIdState,
  getDeckPlan,
  getDeckVersion,
  getPrintingBrowser,
  getRegisteredDeckLocationCards,
  getRegisteredDeckLocationOverview,
  hasDeckVersionChecks,
  hasNamedCollectionMetadata,
  hasRegisteredDeckFacet,
  listDeckArtOptions,
  listDecks,
  listDeckVersions,
  mergeDeckFileImportEntries,
  notFrontCard,
  prepareDeckDeleteUserWrite,
  prepareDeckFileImport,
  prepareDeckPresentationUserWrite,
  prepareDeckUserWrite,
  preparePlaintextDeckDocument,
  prepareStoredDeckBuildability,
  previewDeckFileImportProgressive,
  previewDeckTextExport,
  previewPlaintextDeckImport,
  RegisteredDeckLocationIntegrityError,
  readActiveCommanderCatalogFacts,
  readOwnedCountsByOracle,
  readDeckVersionChecks,
  readModernLegalities,
  readStoredDeckBracket,
  readStoredDeckValidation,
  resolveCatalogReference,
  resolveNamedCollectionScope,
  saveDeckPresentation,
  saveDeckVersionCheck,
  sharpPictureFirst,
} from "@mtg-tool/data";
import {
  DECK_TITLE_MAX_LENGTH,
  buildabilityOptionsSchema,
  collectionLocationCardsQuerySchema,
  collectionLocationKindSchema,
  commanderDeckLegalityQuerySchema,
  commanderDeckLegalityResponseSchema,
  commanderDeckValidationQuerySchema,
  commanderDeckValidationResponseSchema,
  type DeckBoard,
  type DeckDocument,
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckKitBracketResult,
  type DeckKitEntrySection,
  type DeckKitManaResult,
  type DeckValidationSnapshotCard,
  deckArtOptionsResponseSchema,
  deckConstructionSearchResponseSchema,
  deckDocumentSchema,
  deckDraftFactsRequestSchema,
  deckDraftFactsResponseSchema,
  deckDrawConsistencySchema,
  deckEntryCatalogFactsResponseSchema,
  deckEntrySchema,
  deckFormatSchema,
  deckIdSchema,
  deckKitBuildWishesSchema,
  deckKitReadRequestInputSchema,
  deckManaPipsSchema,
  deckPlanRequestSchema,
  deckPreferenceSnapshotSchema,
  deckPresentationSaveRequestSchema,
  deckTextExportQuerySchema,
  deckValidationSnapshotResponseSchema,
  deckVersionIdSchema,
  storedBracketSchema,
  joinManaCostFaces,
  namedCollectionIdSchema,
  namedCollectionSourceNamespaceSchema,
  neutralSocialPolicy,
  paperRefusal,
  uuidSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type ComparisonRunner, ComparisonRunnerError } from "../comparison-runner.js";
import { type ConstructionPool, constructionSearch } from "../deck-kit/construction-search.js";
import { deckRole, readDeckRoleTags } from "../deck-kit/deck-roles.js";
import { readDefaultPrintings } from "../deck-kit/default-printing.js";
import { readOwnedPrintings } from "../deck-kit/owned-printings.js";
import { DeckImportPreviewCache } from "../deck-preview-cache.js";
import { ImportProgressTracker } from "../import-progress.js";
import { PreviewCache } from "../preview-cache.js";
import { registerRegisteredDeckRoutes } from "./registered-decks.js";
import {
  activeCatalogSummary,
  isStorageFullError,
  parseDeckFileReviewChoices,
  parseDeckImportChoices,
  requestImportId,
  STORAGE_FULL_RESPONSE,
  safeErrorMessage,
} from "./shared.js";

export interface DecksDeps {
  catalog: DatabaseConnection | undefined;
  deckKitCardDataDir?: string;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  /** Runs a catalog-only read on the shared statement-cached reader (no per-request planning). */
  sharedCatalogRead?: <T>(request: FastifyRequest, read: (connection: DatabaseConnection) => T) => Promise<T>;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  catalogAfterWriteForRequest?: (request: FastifyRequest) => Promise<DatabaseConnection | undefined>;
  releaseCatalogForRequest?: (request: FastifyRequest) => void;
  comparisonRunner: ComparisonRunner;
  importProgress?: ImportProgressTracker;
  now: () => Date;
  previewCache: DeckImportPreviewCache;
}

/** Transport mapping for comparison runner failures; keeps every application error a bounded client response. */
function comparisonFailureResponse(error: ComparisonRunnerError): {
  statusCode: 409 | 503;
  message: string;
} {
  if (error.code === "comparison-busy")
    return { statusCode: 409, message: "A collection comparison is still finishing. Try again shortly." };
  if (error.code === "comparison-timeout")
    return { statusCode: 503, message: "Collection comparison took too long. Choose fewer collections and try again." };
  return { statusCode: 503, message: "Collection comparison could not finish. Try again." };
}

async function afterWriteReview(deps: DecksDeps, request: FastifyRequest) {
  if (!deps.applyCatalogUserWrite) return {};
  await deps.catalogAfterWriteForRequest?.(request);
  const catalogReview = deps.catalogReviewForRequest?.(request);
  return catalogReview ? { catalogReview } : {};
}

const entryOracleId = (entry: DeckEntry) => (entry.identity.state === "known" ? [entry.identity.oracleId] : []);

/** Every deck is a paper deck: the reason the first of these cards can't join one. */
function paperEntryRefusal(catalog: DatabaseConnection, entries: DeckEntry[]): string | undefined {
  const version = cardVersionFacts(catalog, "oracle_id", entries.flatMap(entryOracleId));
  for (const entry of entries) {
    const refusal = entryOracleId(entry).map((oracleId) => paperRefusal(version.get(oracleId) ?? {}))[0];
    if (refusal) return `${entry.name}: ${refusal}`;
  }
  return undefined;
}

/** `Copy of <title>`, cut to the title limit without splitting a surrogate pair. */
function copiedDeckTitle(title: string): string {
  const prefixed = `Copy of ${title}`;
  if (prefixed.length <= DECK_TITLE_MAX_LENGTH) return prefixed;
  let cut = prefixed.slice(0, DECK_TITLE_MAX_LENGTH);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

const priceScaleDigits = 8;

const deckKitSections = {
  commander: "commander",
  mainboard: "main",
  sideboard: "sideboard",
  companion: "companion",
  maybeboard: "maybeboard",
  considering: "maybeboard",
} satisfies Record<DeckBoard, DeckKitEntrySection>;

const buildRequestSchema = z.strictObject({
  versionId: deckVersionIdSchema,
  pool: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("none") }),
    z.strictObject({ kind: z.literal("all") }),
    z.strictObject({ kind: z.literal("binder"), namespace: namedCollectionSourceNamespaceSchema }),
  ]),
  bracket: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
  newCardsBudget: z
    .number()
    .min(0.01)
    .max(100000)
    .refine((value) => Number.isFinite(value) && Number(value.toFixed(2)) === value)
    .optional(),
  wishes: deckKitBuildWishesSchema.optional(),
});

/**
 * The import id seeds the new deck id, so a retried apply whose success
 * response was lost finds the deck the first attempt committed instead of
 * creating a second one. A different id always seeds a different deck.
 */
function newDeckIdForImport(importId: string): DeckDocument["deckId"] {
  return deckIdFromSeed(`deck-import:${importId}`);
}

function deckIdFromSeed(seed: string): DeckDocument["deckId"] {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return deckIdSchema.parse(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

type DeckImportConflict = { error: string; code: "deck-import-id-used"; deckId?: string };

/**
 * A retried new-deck import must not silently replace or duplicate the deck its
 * id already created. The active deck is named so the sheet can offer Open
 * deck; a retained `decks` row only explains why the id cannot be reused.
 */
function deckImportConflict(
  connection: DatabaseConnection,
  deckId: DeckDocument["deckId"],
): DeckImportConflict | undefined {
  const state = getDeckIdState(connection, deckId);
  if (!state) return undefined;
  if (state.state === "active") {
    return {
      error: `This import already created the deck '${state.document.version.title}'. Open it from Decks, or start a new import.`,
      code: "deck-import-id-used",
      deckId: state.document.deckId,
    };
  }
  return {
    error: "This import already created a deck that is no longer active. Start a new import.",
    code: "deck-import-id-used",
  };
}

/** The guarded writer may surface its raw SQLite primary-key failure; never leak it. */
function isDeckIdConflict(error: unknown): boolean {
  let cause: unknown = error;
  for (let depth = 0; cause && depth < 4; depth++) {
    if (typeof cause === "object" && cause !== null) {
      const code = (cause as { code?: unknown }).code;
      const message =
        typeof (cause as { message?: unknown }).message === "string" ? (cause as { message: string }).message : "";
      if (code === "SQLITE_CONSTRAINT_PRIMARYKEY" && message.includes("decks.id")) return true;
    }
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return false;
}

export function decimalUnits(amount: string): bigint {
  const [integer = "0", fraction = ""] = amount.split(".");
  return BigInt(`${integer}${fraction.padEnd(priceScaleDigits, "0")}`);
}

export function decimalAmount(units: bigint): string {
  const padded = units.toString().padStart(priceScaleDigits + 1, "0");
  const integer = padded.slice(0, -priceScaleDigits);
  const fraction = padded.slice(-priceScaleDigits).replace(/0+$/, "");
  return fraction ? `${integer}.${fraction}` : integer;
}

/**
 * Earliest still-fresh known price observation. Reads the current catalog component's own rows:
 * the union view needs a branch scan per older component (0.7-1.0 s on an 8-component store).
 * shortcut: a price row held only by an older component is ignored, upgrade if refreshes stop carrying prices forward.
 */
export function currentComponentPriceExpiry(catalog: DatabaseConnection, priceCutoff: string): string | null {
  const attached = (catalog.sqlite.pragma("database_list") as { name: string }[]).some((db) => db.name === "catalog_0");
  return (
    catalog.sqlite
      .prepare(`
      SELECT min(observation.observed_at) AS observed_at
      FROM ${attached ? "catalog_0." : ""}price_observations observation
      LEFT JOIN source_snapshots source ON source.id = observation.source_snapshot_id
      WHERE observation.amount_state = 'known' AND observation.observed_at > ?
        AND (observation.source_snapshot_id IS NULL OR source.status = 'active')
    `)
      .get(priceCutoff) as { observed_at: string | null }
  ).observed_at;
}

export function deckPriceFacts(document: ReturnType<typeof getDeckVersion>, catalog: DatabaseConnection, now: string) {
  const playableEntries =
    document?.version.entries.filter((entry) => entry.board === "commander" || entry.board === "mainboard") ?? [];
  const totalQuantity = playableEntries.reduce((sum, entry) => sum + entry.quantity, 0);
  let pricedQuantity = 0;
  let total = 0n;
  const unpricedEntries: typeof playableEntries = [];
  const entryPrices: Array<{ entryId: string; amount: string | null }> = [];
  const priceByRequirement = new Map<string, string | null>();
  for (const entry of playableEntries) {
    if (entry.identity.state !== "known") {
      entryPrices.push({ entryId: entry.entryId, amount: null });
      unpricedEntries.push(entry);
      continue;
    }
    const assignedPrinting = entry.printing.state === "printing" ? entry.printing : undefined;
    const exactFinish = assignedPrinting?.finish.state === "exact" ? assignedPrinting.finish.value : undefined;
    const requirementKey = assignedPrinting
      ? `printing:${assignedPrinting.printingId}:${exactFinish ?? "any"}`
      : `oracle:${entry.identity.oracleId}`;
    let amount = priceByRequirement.get(requirementKey);
    if (amount === undefined) {
      const browser = getPrintingBrowser(
        catalog,
        assignedPrinting ? { printingId: assignedPrinting.printingId } : { oracleId: entry.identity.oracleId },
        {
          exactPrintingOnly: Boolean(assignedPrinting),
          ...(assignedPrinting ? { languages: [] } : {}),
          ...(exactFinish ? { finishes: [exactFinish] } : {}),
          now,
        },
      );
      const variant =
        browser.state === "resolved"
          ? browser.variants.find((candidate) => candidate.eligible && candidate.comparisonPrice.state === "known")
          : undefined;
      amount = variant?.comparisonPrice.state === "known" ? variant.comparisonPrice.amount : null;
      priceByRequirement.set(requirementKey, amount);
    }
    if (amount === null) {
      entryPrices.push({ entryId: entry.entryId, amount: null });
      unpricedEntries.push(entry);
      continue;
    }
    total += decimalUnits(amount) * BigInt(entry.quantity);
    pricedQuantity += entry.quantity;
    entryPrices.push({ entryId: entry.entryId, amount });
  }
  // An empty deck has nothing to price: unavailable, never a complete $0.
  if (totalQuantity > 0 && pricedQuantity === totalQuantity) {
    return {
      priceSummary: {
        state: "complete" as const,
        amount: decimalAmount(total),
        currency: "USD",
        pricedQuantity,
        totalQuantity,
      },
      entryPrices,
    };
  }
  if (pricedQuantity > 0) {
    const printingIds = [
      ...new Set(
        unpricedEntries.flatMap((entry) => (entry.printing.state === "printing" ? [entry.printing.printingId] : [])),
      ),
    ];
    const printings = new Map<string, { setCode: string; collectorNumber: string }>();
    if (printingIds.length > 0) {
      const rows = catalog.sqlite
        .prepare(`
          SELECT p.printing_id, p.set_code, p.collector_number
          FROM printings p JOIN source_snapshots source ON source.id = p.source_snapshot_id AND source.status = 'active'
          WHERE p.printing_id IN (SELECT value FROM json_each(?)) AND instr(p.games_json, '"paper"') > 0
        `)
        .all(JSON.stringify(printingIds)) as Array<{
        printing_id: string;
        set_code: string;
        collector_number: string;
      }>;
      for (const row of rows)
        printings.set(row.printing_id, { setCode: row.set_code, collectorNumber: row.collector_number });
    }
    return {
      priceSummary: {
        state: "partial" as const,
        amount: decimalAmount(total),
        currency: "USD",
        pricedQuantity,
        totalQuantity,
        unpriced: unpricedEntries.map((entry) => {
          const printing = entry.printing.state === "printing" ? printings.get(entry.printing.printingId) : undefined;
          return {
            entryId: entry.entryId,
            name: entry.name,
            quantity: entry.quantity,
            ...(printing?.setCode ? { setCode: printing.setCode } : {}),
            ...(printing?.collectorNumber ? { collectorNumber: printing.collectorNumber } : {}),
          };
        }),
      },
      entryPrices,
    };
  }
  return {
    priceSummary: { state: "unavailable" as const, currency: "USD", pricedQuantity: 0 as const, totalQuantity },
    entryPrices,
  };
}

export function deckPriceSummary(
  document: ReturnType<typeof getDeckVersion>,
  catalog: DatabaseConnection,
  now: string,
) {
  return deckPriceFacts(document, catalog, now).priceSummary;
}

/**
 * The catalog's active identity plus any commit another connection made. The
 * split store's read lease is the verified identity; otherwise the active
 * snapshots are. Versions are immutable, so the version id carries the deck.
 */
function catalogCacheIdentity(deps: DecksDeps, request: FastifyRequest, catalog: DatabaseConnection): string {
  const review = deps.catalogReviewForRequest?.(request);
  const catalogIdentity = review
    ? [
        review.storeId,
        review.generationId,
        review.dependencySetId,
        review.activationSequence,
        review.referenceEpoch,
        review.gateRevision,
        review.sourceSnapshotId,
      ]
    : (catalog.sqlite
        .prepare("SELECT id FROM source_snapshots WHERE status='active' ORDER BY id")
        .pluck()
        .all() as string[]);
  return JSON.stringify([catalogIdentity, catalog.sqlite.pragma("data_version", { simple: true })]);
}

/**
 * The response depends on the immutable version and the catalog's active
 * identity: the verified read lease when the split store serves the request,
 * otherwise the active snapshots themselves. Independent Commander facts
 * refresh on their own identity, so it joins the key too. Prices are
 * time-relative: the earliest still-current observation is a stable key part
 * until it crosses the 48-hour cutoff, when a fresh computation can differ.
 */
function deckFactsCacheKey(
  catalog: DatabaseConnection,
  deckId: string,
  versionId: string,
  identity: string,
  nextPriceExpiry: string | null,
  roleTagsKey: string,
): string {
  return JSON.stringify([
    deckId,
    versionId,
    identity,
    activeCommanderFactsRow(catalog)?.id ?? "",
    nextPriceExpiry,
    roleTagsKey,
  ]);
}

/** Stable across API restarts and unrelated user writes. */
function deckCheckCatalogIdentity(catalog: DatabaseConnection): string {
  const snapshots = catalog.sqlite
    .prepare("SELECT id FROM source_snapshots WHERE status='active' ORDER BY id")
    .pluck()
    .all();
  const profiles = catalog.sqlite
    .prepare("SELECT profile_id FROM commander_rules_profile_heads ORDER BY format")
    .pluck()
    .all();
  return JSON.stringify([1, snapshots, activeCommanderFactsRow(catalog)?.id ?? null, profiles]);
}

const bracketRefreshSchema = commanderDeckValidationQuerySchema.extend({ refreshSpellbook: z.boolean().optional() });

async function persistDeckCheck(
  deps: DecksDeps,
  request: FastifyRequest,
  catalog: DatabaseConnection,
  check: Parameters<typeof saveDeckVersionCheck>[1],
) {
  try {
    if (!hasDeckVersionChecks(catalog)) return false;
    if (deps.applyCatalogUserWrite) {
      await deps.applyCatalogUserWrite(request, deps.catalogReviewForRequest?.(request), {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply: (user) => saveDeckVersionCheck(user, check),
      });
    } else {
      saveDeckVersionCheck(catalog, check);
    }
    return true;
  } catch (error) {
    request.log.warn({ err: error }, "Could not save deck version check");
    return false;
  }
}

export function registerDecksRoutes(app: FastifyInstance, deps: DecksDeps) {
  let activeBuild: { controller: AbortController; done: Promise<void> } | undefined;
  const importProgress = deps.importProgress ?? new ImportProgressTracker(() => deps.now().getTime());
  // Versions are immutable, so reuse their whole response until the catalog,
  // the price freshness window or a version write changes the key.
  const responseCache = new PreviewCache<DeckEntryCatalogFactsResponse>((response) => response, {
    maxEntries: 32,
    ttlMilliseconds: 24 * 60 * 60 * 1000,
  });
  // min(observed_at) scans every price row, but its result only moves when the
  // earliest still-fresh observation crosses the 48-hour cutoff. Reuse it per
  // catalog identity (a snapshot or price write changes that identity).
  let priceExpiryMemo: { identity: string; observedAt: string | null } | undefined;
  const nextPriceExpiry = (catalog: DatabaseConnection, identity: string, now: Date): string | null => {
    const priceCutoff = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
    const memo = priceExpiryMemo;
    if (memo?.identity === identity && (memo.observedAt === null || memo.observedAt > priceCutoff))
      return memo.observedAt;
    const observedAt = currentComponentPriceExpiry(catalog, priceCutoff);
    priceExpiryMemo = { identity, observedAt };
    return observedAt;
  };
  // Mana analysis reads only its immutable version and local card data.
  const manaCache = new PreviewCache<DeckKitManaResult>((response) => response, {
    maxEntries: 32,
    ttlMilliseconds: 24 * 60 * 60 * 1000,
  });
  const bracketPreviews = new PreviewCache<Extract<DeckKitBracketResult, { status: "ok" }>>((result) => result);
  const bracketWrites = new Map<string, Promise<unknown>>();
  let bracketKitIdentity: string | undefined;
  registerRegisteredDeckRoutes(app, deps);
  app.addHook("onResponse", async (request, reply) => {
    if (request.method !== "GET" && reply.statusCode < 400) responseCache.clear();
  });
  app.addHook("onClose", async () => {
    importProgress.clear();
  });
  app.get("/api/decks/import/progress/:importId", { config: { splitStore: "job" } }, async (request, reply) => {
    const parsed = uuidSchema.safeParse((request.params as { importId?: unknown }).importId);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid import progress id" });
    const progress = importProgress.get(parsed.data.toLowerCase());
    if (!progress) return reply.code(404).send({ error: "Import progress not found" });
    return progress;
  });
  app.get("/api/physical/locations/:kind/:locationId/cards", { config: { splitStore: "read" } }, (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const params = request.params as { kind: unknown; locationId: unknown },
      query = request.query as Record<string, unknown>;
    const kind = collectionLocationKindSchema.safeParse(params.kind),
      id = uuidSchema.safeParse(params.locationId);
    if (
      !kind.success ||
      !id.success ||
      Object.keys(query).some((key) => key !== "options") ||
      typeof query.options !== "string" ||
      query.options.length > 2000
    )
      return reply.code(400).send({ error: "Current-location query is invalid" });
    try {
      if (!hasRegisteredDeckFacet(catalog.sqlite))
        return reply.code(503).send({ error: "Current copy locations are unavailable on this store." });
      const options = collectionLocationCardsQuerySchema.safeParse(JSON.parse(query.options));
      if (!options.success) return reply.code(400).send({ error: "Current-location options are invalid" });
      const result = getRegisteredDeckLocationCards(catalog, kind.data, id.data, options.data);
      return result.state === "stale"
        ? reply
            .code(409)
            .send({ error: "Physical locations changed. Reload the current copies.", code: "stale-locations" })
        : result.state === "not-found"
          ? reply.code(404).send(result)
          : result;
    } catch (error) {
      if (error instanceof CollectionConservationError)
        return reply.code(409).send({ error: error.message, code: "collection-conservation" });
      if (error instanceof RegisteredDeckLocationIntegrityError)
        return reply.code(409).send({ error: error.message, code: error.code });
      return reply
        .code(503)
        .send({ error: "Current-location cards could not be verified. Retry after checking the local service." });
    }
  });
  app.get("/api/physical/locations", { config: { splitStore: "read" } }, (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (Object.keys(request.query as Record<string, unknown>).length)
      return reply.code(400).send({ error: "Physical location query is invalid" });
    try {
      if (!hasRegisteredDeckFacet(catalog.sqlite))
        return reply.code(503).send({ error: "Current copy locations are unavailable on this store." });
      return getRegisteredDeckLocationOverview(catalog);
    } catch (error) {
      if (error instanceof CollectionConservationError)
        return reply.code(409).send({ error: error.message, code: "collection-conservation" });
      if (error instanceof RegisteredDeckLocationIntegrityError)
        return reply.code(409).send({ error: error.message, code: error.code });
      throw error;
    }
  });
  app.post("/api/decks/import/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const active = activeCatalogSummary(catalog);
    if (!active) return reply.code(503).send({ error: "An active deps.catalog is required for deck import" });
    const body = request.body as { text?: unknown } | null;
    if (!body || typeof body.text !== "string") {
      return reply.code(400).send({ error: "Deck text is required" });
    }
    const binding = deps.catalogReviewForRequest?.(request);
    return {
      ...previewPlaintextDeckImport(catalog, body.text),
      expectedCatalogSnapshotId: active.snapshotId,
      ...(binding ? { expectedCatalogReview: binding } : {}),
    };
  });

  app.post("/api/decks/import/file/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const importId = requestImportId(request);
    if (importId === undefined) return reply.code(400).send({ error: "Invalid import progress id" });
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const catalogStartedAt = performance.now();
    const active = activeCatalogSummary(catalog);
    const catalogSummaryMs = performance.now() - catalogStartedAt;
    if (!active) return reply.code(503).send({ error: "An active deps.catalog is required for deck import" });
    const body = request.body as { content?: unknown; format?: unknown; deckFormat?: unknown } | null;
    if (
      !body ||
      typeof body.content !== "string" ||
      (body.format !== "manabox-deck-text-v1" && body.format !== "deck-csv-v1")
    ) {
      return reply.code(400).send({ error: "Supported deck file content and format are required" });
    }
    const deckFormat = deckFormatSchema.optional().safeParse(body.deckFormat);
    if (!deckFormat.success) return reply.code(400).send({ error: "Deck format is invalid" });
    const previewStartedAt = performance.now();
    const resolutionTimings: DeckFileImportTimings = {
      catalogResolutionMs: 0,
      uniqueCatalogResolutions: 0,
      printingLookupMs: 0,
      printingDetailMs: 0,
      finishValidationMs: 0,
      snapshotLookupMs: 0,
    };
    if (importId) importProgress.start(importId);
    try {
      const preview = await previewDeckFileImportProgressive(
        catalog,
        body.content,
        body.format,
        resolutionTimings,
        ({ completed, total }) => {
          if (importId) importProgress.update(importId, "matching", completed, total);
        },
        deckFormat.data,
      );
      const binding = deps.catalogReviewForRequest?.(request);
      const previewMs = performance.now() - previewStartedAt;
      reply.header(
        "Server-Timing",
        `catalog-summary;dur=${catalogSummaryMs.toFixed(1)}, deck-preview;dur=${previewMs.toFixed(1)}, name-resolution;dur=${resolutionTimings.catalogResolutionMs.toFixed(1)};desc=${resolutionTimings.uniqueCatalogResolutions}, printing-lookup;dur=${resolutionTimings.printingLookupMs.toFixed(1)}, printing-details;dur=${resolutionTimings.printingDetailMs.toFixed(1)}, finish-check;dur=${resolutionTimings.finishValidationMs.toFixed(1)}, snapshot-lookups;dur=${resolutionTimings.snapshotLookupMs.toFixed(1)}`,
      );
      deps.previewCache.set(
        DeckImportPreviewCache.key(
          `${body.format}:${deckFormat.data ?? "unspecified"}`,
          active.snapshotId,
          preview.sourceContentSha256,
          binding,
        ),
        preview,
        preview.sourceBytes,
      );
      return {
        ...preview,
        expectedCatalogSnapshotId: active.snapshotId,
        ...(binding ? { expectedCatalogReview: binding } : {}),
      };
    } catch (error) {
      if (importId) importProgress.fail(importId);
      throw error;
    }
  });

  app.post("/api/decks/import/file/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    const importId = requestImportId(request);
    if (importId === undefined) return reply.code(400).send({ error: "Invalid import progress id" });
    if (importId) importProgress.start(importId, "preparing");
    // Once the run is announced, every refusal ends it below 100 so the poller
    // never keeps waiting on a dead id or reports a false success.
    const refuse = (status: number, payload: Record<string, unknown>) => {
      if (importId) importProgress.fail(importId);
      return reply.code(status).send(payload);
    };
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return refuse(503, { error: "Catalog unavailable" });
    const active = activeCatalogSummary(catalog);
    if (!active) return refuse(503, { error: "An active deps.catalog is required for deck import" });
    const body = request.body as {
      expectedCatalogReview?: unknown;
      content?: unknown;
      format?: unknown;
      deckFormat?: unknown;
      sourceContentSha256?: unknown;
      expectedCatalogSnapshotId?: unknown;
      title?: unknown;
      notes?: unknown;
      preferences?: unknown;
      choices?: unknown;
      targetDeckId?: unknown;
      expectedActiveVersionId?: unknown;
    } | null;
    if (
      !body ||
      typeof body.content !== "string" ||
      (body.format !== "manabox-deck-text-v1" && body.format !== "deck-csv-v1") ||
      typeof body.sourceContentSha256 !== "string"
    ) {
      return refuse(400, { error: "Reviewed deck file content, format, and source hash are required" });
    }
    const deckFormat = deckFormatSchema.optional().safeParse(body.deckFormat);
    if (!deckFormat.success) return refuse(400, { error: "Deck format is invalid" });
    if (body.expectedCatalogSnapshotId !== active.snapshotId)
      return refuse(409, { error: "Catalog changed after preview; review the deck file again" });
    // Hash the submitted content again before trusting any cached review (D080).
    const sourceContentSha256 = createHash("sha256").update(body.content, "utf8").digest("hex");
    if (sourceContentSha256 !== body.sourceContentSha256) {
      return refuse(409, { error: "Deck file changed after preview; review it again." });
    }
    const cachedPreview = deps.previewCache.get(
      DeckImportPreviewCache.key(
        `${body.format}:${deckFormat.data ?? "unspecified"}`,
        active.snapshotId,
        sourceContentSha256,
        deps.catalogReviewForRequest?.(request),
      ),
    );
    if (typeof body.title !== "string" || typeof body.notes !== "string")
      return refuse(400, { error: "Deck title and notes are required" });
    if (!body.title.trim() || body.title.length > DECK_TITLE_MAX_LENGTH)
      return refuse(400, { error: `A deck name between 1 and ${DECK_TITLE_MAX_LENGTH} characters is required` });
    const preferences = deckPreferenceSnapshotSchema.safeParse(body.preferences);
    if (!preferences.success) return refuse(400, { error: "Deck preferences are invalid" });
    const choices = parseDeckFileReviewChoices(body.choices);
    if (!choices) return refuse(400, { error: "Deck file review choices are invalid" });
    const targetDeckId = body.targetDeckId === undefined ? undefined : deckIdSchema.safeParse(body.targetDeckId);
    const expectedVersionId =
      body.expectedActiveVersionId === undefined
        ? undefined
        : deckVersionIdSchema.safeParse(body.expectedActiveVersionId);
    if (
      (body.targetDeckId !== undefined && !targetDeckId?.success) ||
      (body.expectedActiveVersionId !== undefined && !expectedVersionId?.success) ||
      (body.targetDeckId === undefined) !== (body.expectedActiveVersionId === undefined)
    ) {
      return refuse(400, { error: "Updating a deck requires its ID and expected active version" });
    }
    const current = targetDeckId?.success ? getActiveDeck(catalog, targetDeckId.data) : undefined;
    if (targetDeckId?.success && !current) return refuse(404, { error: "Deck not found" });
    if (current && expectedVersionId?.success && current.version.versionId !== expectedVersionId.data) {
      return refuse(409, { error: "Deck changed after it was read; refresh before importing a new revision" });
    }
    if (current && deckFormat.data !== undefined && deckFormat.data !== current.version.format) {
      return refuse(409, { error: "Deck format does not match the target deck; review the deck file again." });
    }
    // A new-deck apply whose import id already created a deck must not create a
    // second one or silently replay stale details. Updates keep their version guard.
    const importDeckId = !targetDeckId && importId ? newDeckIdForImport(importId) : undefined;
    if (importDeckId) {
      const conflict = deckImportConflict(catalog, importDeckId);
      if (conflict) return refuse(409, conflict);
    }
    const createdAt = deps.now().toISOString();
    try {
      // A cache miss re-resolves the submitted file with the same yielding pass
      // as the preview, so the preparing percent stays measured.
      const reviewedPreview =
        cachedPreview ??
        (await previewDeckFileImportProgressive(
          catalog,
          body.content,
          body.format as DeckFileFormat,
          undefined,
          ({ completed, total }) => {
            if (importId) importProgress.update(importId, "preparing", completed, total);
          },
          deckFormat.data,
        ));
      const reviewed = prepareDeckFileImport(
        catalog,
        {
          content: body.content,
          format: body.format as DeckFileFormat,
          deckFormat: deckFormat.data,
          sourceContentSha256: body.sourceContentSha256,
          expectedCatalogSnapshotId: active.snapshotId,
          choices,
          deckId: current?.deckId ?? importDeckId ?? deckIdSchema.parse(randomUUID()),
          deckCreatedAt: current?.createdAt ?? createdAt,
          versionId: deckVersionIdSchema.parse(randomUUID()),
          versionCreatedAt: createdAt,
          title: current?.version.title ?? body.title,
          notes: body.notes,
          preferences: current?.version.preferences ?? preferences.data,
          createEntryId: randomUUID,
          createUnresolvedId: randomUUID,
        },
        reviewedPreview,
      );
      // A paste whose card lines all failed must not create an empty deck.
      if (reviewed.version.entries.length === 0) {
        return refuse(400, { error: "No deck lines matched a card; nothing was imported." });
      }
      if (importId) {
        // The document is assembled from every reviewed row; a cache hit has no
        // per-row resolutions to re-run, so name that completed pass here.
        importProgress.update(importId, "preparing", reviewedPreview.rows.length, reviewedPreview.rows.length);
        importProgress.beginSave(importId);
        // Let one poll see the Saving phase before the transaction blocks the
        // event loop; the bar holds there until success reports 100.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (current && expectedVersionId?.success) {
        const document = deckDocumentSchema.parse({
          ...reviewed,
          version: {
            ...reviewed.version,
            format: current.version.format,
            revision: current.version.revision + 1,
            previousVersionId: current.version.versionId,
            notes: current.version.notes,
            preferences: current.version.preferences,
            entries: mergeDeckFileImportEntries(current.version.entries, reviewed.version.entries),
            tokens: current.version.tokens,
          },
        });
        const saved = deps.applyCatalogUserWrite
          ? await deps.applyCatalogUserWrite(
              request,
              body.expectedCatalogReview,
              prepareDeckUserWrite(catalog, document, expectedVersionId.data),
            )
          : appendDeckVersion(catalog, document, expectedVersionId.data);
        if (importId) importProgress.complete(importId);
        return { document: saved, ...(await afterWriteReview(deps, request)) };
      }
      const saved = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(request, body.expectedCatalogReview, prepareDeckUserWrite(catalog, reviewed))
        : createDeck(catalog, reviewed);
      if (importId) importProgress.complete(importId);
      return reply.code(201).send({ document: saved, ...(await afterWriteReview(deps, request)) });
    } catch (error) {
      if (importDeckId && isDeckIdConflict(error)) {
        let conflict: DeckImportConflict | undefined;
        if (deps.applyCatalogUserWrite) {
          // The writer commits to the user store; refresh the read lease before
          // naming the deck that won the concurrent create.
          const refreshed = await deps.catalogAfterWriteForRequest?.(request);
          conflict = refreshed ? deckImportConflict(refreshed, importDeckId) : undefined;
        } else {
          conflict = deckImportConflict(catalog, importDeckId);
        }
        if (importId) importProgress.fail(importId);
        return reply.code(409).send(
          conflict ?? {
            error: "This import already created a deck. Open it from Decks, or start a new import.",
            code: "deck-import-id-used",
          },
        );
      }
      if (importId) importProgress.fail(importId);
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      const message = safeErrorMessage(error);
      return reply.code(error instanceof DeckConflictError ? 409 : 400).send({ error: message });
    }
  });

  app.post("/api/decks/import/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const active = activeCatalogSummary(catalog);
    if (!active) return reply.code(503).send({ error: "An active deps.catalog is required for deck import" });
    const body = request.body as {
      expectedCatalogReview?: unknown;
      text?: unknown;
      sourceContentSha256?: unknown;
      expectedCatalogSnapshotId?: unknown;
      title?: unknown;
      notes?: unknown;
      preferences?: unknown;
      choices?: unknown;
    } | null;
    if (!body || typeof body.text !== "string" || typeof body.sourceContentSha256 !== "string") {
      return reply.code(400).send({ error: "Reviewed deck text and its source hash are required" });
    }
    if (body.expectedCatalogSnapshotId !== active.snapshotId) {
      return reply.code(409).send({ error: "Catalog changed after preview; review the deck text again" });
    }
    if (typeof body.title !== "string" || typeof body.notes !== "string") {
      return reply.code(400).send({ error: "Deck title and notes are required" });
    }
    if (!body.title.trim() || body.title.length > DECK_TITLE_MAX_LENGTH) {
      return reply
        .code(400)
        .send({ error: `A deck name between 1 and ${DECK_TITLE_MAX_LENGTH} characters is required` });
    }
    const preferences = deckPreferenceSnapshotSchema.safeParse(body.preferences);
    if (!preferences.success) return reply.code(400).send({ error: "Deck preferences are invalid" });
    const choices = parseDeckImportChoices(body.choices);
    if (!choices) return reply.code(400).send({ error: "Deck review choices are invalid" });
    const createdAt = deps.now().toISOString();
    try {
      const document = preparePlaintextDeckDocument(catalog, {
        text: body.text,
        sourceContentSha256: body.sourceContentSha256,
        expectedCatalogSnapshotId: active.snapshotId,
        choices,
        deckId: deckIdSchema.parse(randomUUID()),
        deckCreatedAt: createdAt,
        versionId: deckVersionIdSchema.parse(randomUUID()),
        versionCreatedAt: createdAt,
        title: body.title,
        notes: body.notes,
        preferences: preferences.data,
        createEntryId: randomUUID,
        createUnresolvedId: randomUUID,
      });
      if (document.version.entries.length === 0) {
        return reply.code(400).send({ error: "No deck lines matched a card; nothing was imported." });
      }
      const saved = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(request, body.expectedCatalogReview, prepareDeckUserWrite(catalog, document))
        : createDeck(catalog, document);
      return reply.code(201).send({ document: saved, ...(await afterWriteReview(deps, request)) });
    } catch (error) {
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      const message = safeErrorMessage(error);
      return reply.code(error instanceof DeckConflictError ? 409 : 400).send({ error: message });
    }
  });

  app.get("/api/decks", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const catalogReview = deps.catalogReviewForRequest?.(request);
    return { decks: listDecks(catalog), ...(catalogReview ? { catalogReview } : {}) };
  });

  app.get("/api/decks/plan", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as Record<string, unknown>;
    const rawDeckIds =
      typeof query.deckId === "string"
        ? [query.deckId]
        : Array.isArray(query.deckId) && query.deckId.every((value): value is string => typeof value === "string")
          ? query.deckId
          : [];
    const share = query.share === undefined ? false : query.share === "1" ? true : null;
    const parsed =
      share !== null &&
      Object.keys(query).every((key) => key === "deckId" || key === "share") &&
      deckPlanRequestSchema.safeParse({ deckIds: rawDeckIds, share });
    if (!parsed || !parsed.success) return reply.code(400).send({ error: "Deck IDs are invalid" });
    const result = getDeckPlan(catalog, parsed.data.deckIds, parsed.data.share);
    if (result.state === "deck-not-found")
      return reply.code(404).send({ error: "Deck not found", deckId: result.deckId });
    if (result.state === "deck-registered")
      return reply.code(400).send({ error: "Registered decks cannot be planned" });
    return result.plan;
  });

  app.post("/api/deck-kit/read-request", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const body = deckKitReadRequestInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Deck build request is invalid" });
    const cardDataDir = deps.deckKitCardDataDir;
    if (!cardDataDir) return { status: "missing-card-cache" };
    const controller = new AbortController();
    const { signal } = controller;
    const disconnect = () => controller.abort();
    const closeRequest = () => {
      if (!request.raw.complete) disconnect();
    };
    request.raw.once("close", closeRequest);
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    try {
      const { loadDeckRequestCards } = await import("../deck-kit/analyze.js");
      const cards = await loadDeckRequestCards(cardDataDir);
      if (!cards || !cards.length) return { status: "missing-card-cache" };
      const { readDeckRequest } = await import("../deck-kit/read-request.js");
      const result = await readDeckRequest({
        text: body.data.text,
        openDeck: body.data.openDeck,
        cards,
        signal,
        resolveCommander: (name) => {
          const match = resolveCatalogReference(catalog, { name });
          if (match.state !== "resolved" || match.oracleId.state !== "known") return null;
          return { name: match.canonicalName, oracleId: match.oracleId.value };
        },
      });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted || reply.raw.destroyed) return reply;
      console.error("Deck request read failed", error);
      return reply.code(503).send({ error: "Deck request could not be read." });
    } finally {
      request.raw.off("close", closeRequest);
      reply.raw.off("close", disconnect);
    }
  });

  app.post("/api/decks", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const body = request.body as {
      title?: unknown;
      format?: unknown;
      expectedCatalogReview?: unknown;
      initialEntry?: unknown;
      commanders?: unknown;
    } | null;
    if (!body || typeof body.title !== "string" || !body.title.trim() || body.title.length > DECK_TITLE_MAX_LENGTH) {
      return reply
        .code(400)
        .send({ error: `A deck name between 1 and ${DECK_TITLE_MAX_LENGTH} characters is required` });
    }
    const format = deckFormatSchema.safeParse(body.format === undefined ? "commander-paper-multiplayer" : body.format);
    if (!format.success) {
      return reply.code(400).send({ error: "Deck format is invalid", code: "invalid-deck-format" });
    }
    if (body.initialEntry !== undefined && body.commanders !== undefined) {
      return reply.code(400).send({ error: "Start with a card or with commanders, not both" });
    }
    const initialEntry = deckEntrySchema.optional().safeParse(body.initialEntry);
    if (
      !initialEntry.success ||
      (initialEntry.data && (initialEntry.data.board !== "mainboard" || initialEntry.data.identity.state !== "known"))
    ) {
      return reply.code(400).send({ error: "The initial entry must be a valid Main board card with a known identity" });
    }
    let commanders: DeckEntry[] | undefined;
    if (body.commanders !== undefined) {
      const parsedCommanders = z.array(deckEntrySchema).min(1).max(2).safeParse(body.commanders);
      if (
        !parsedCommanders.success ||
        parsedCommanders.data.some(
          (entry) => entry.board !== "commander" || entry.quantity !== 1 || entry.identity.state !== "known",
        )
      ) {
        return reply.code(400).send({ error: "The commanders must be valid commander cards with a known identity" });
      }
      commanders = parsedCommanders.data;
    }
    const startingEntries = commanders ?? (initialEntry.data ? [initialEntry.data] : undefined);
    const refusal = startingEntries && paperEntryRefusal(catalog, startingEntries);
    if (refusal) return reply.code(400).send({ error: refusal });
    const seedEntry = initialEntry.data ?? commanders?.[0];
    const createdAt = deps.now().toISOString();
    const document = {
      schemaVersion: 1 as const,
      deckId: seedEntry
        ? deckIdFromSeed(`deck-initial-entry:${seedEntry.entryId.toLowerCase()}`)
        : deckIdSchema.parse(randomUUID()),
      createdAt,
      version: {
        versionId: deckVersionIdSchema.parse(randomUUID()),
        revision: 1,
        previousVersionId: null,
        createdAt,
        title: body.title.trim(),
        format: format.data,
        notes: "",
        preferences: deckPreferenceSnapshotSchema.parse({
          schemaVersion: 1,
          budget: { state: "unknown", reason: "not-provided" },
          collectionMode: { state: "unknown", reason: "not-provided" },
          availability: { state: "unknown", reason: "not-provided" },
          strategy: { state: "unknown", reason: "not-provided" },
          normalizedStrategyTags: { state: "unknown", reason: "not-provided" },
          powerIntent: { state: "unknown", reason: "not-provided" },
          complexity: { state: "unknown", reason: "not-provided" },
          proxies: { state: "unknown", reason: "not-provided" },
          infiniteCombos: { state: "unknown", reason: "not-provided" },
          tutors: { state: "unknown", reason: "not-provided" },
          reservedList: { state: "unknown", reason: "not-provided" },
          protectedCards: [],
          dislikedCards: [],
          printingChoices: {
            gameMedium: "paper",
            preferredLanguages: { state: "unknown", reason: "not-provided" },
            allowedFinishes: { state: "unknown", reason: "not-provided" },
            conditions: { state: "unknown", reason: "not-provided" },
          },
          socialPolicy: neutralSocialPolicy(),
        }),
        entries: startingEntries ?? [],
        tokens: [],
      },
    };
    try {
      const saved = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(request, body.expectedCatalogReview, prepareDeckUserWrite(catalog, document))
        : createDeck(catalog, document);
      return reply.code(201).send({ document: saved, ...(await afterWriteReview(deps, request)) });
    } catch (error) {
      if (seedEntry && isDeckIdConflict(error))
        return reply
          .code(409)
          .send({ error: "This add already created a deck. Check the saved result or open Decks." });
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      if (error instanceof DeckFormatUnsupportedError)
        return reply.code(409).send({ error: error.message, code: error.code });
      return reply
        .code(error instanceof CatalogUserWriteError ? error.status : 400)
        .send({ error: safeErrorMessage(error) });
    }
  });

  // A copy is a new unregistered deck holding no physical copies. The schema's
  // per-deck IDs are deckId, versionId, entryId and unresolvedId; tokens and
  // preferences reference catalog/Oracle/printing IDs, not entry IDs.
  app.post<{ Params: { deckId: string } }>(
    "/api/decks/:deckId/duplicate",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
      if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
      const original = getActiveDeck(catalog, deckId.data);
      if (!original) return reply.code(404).send({ error: "Deck not found" });
      const body = (request.body as { expectedCatalogReview?: unknown } | null | undefined) ?? null;
      const artwork = listDecks(catalog).find((deck) => deck.deckId === deckId.data)?.artwork ?? null;
      const createdAt = deps.now().toISOString();
      const document = deckDocumentSchema.parse({
        schemaVersion: 1,
        deckId: deckIdSchema.parse(randomUUID()),
        createdAt,
        version: {
          ...original.version,
          versionId: deckVersionIdSchema.parse(randomUUID()),
          revision: 1,
          previousVersionId: null,
          createdAt,
          title: copiedDeckTitle(original.version.title),
          entries: original.version.entries.map((entry) =>
            deckEntrySchema.parse({
              ...entry,
              entryId: randomUUID(),
              ...(entry.identity.state === "unknown"
                ? { identity: { ...entry.identity, unresolvedId: randomUUID() } }
                : {}),
            }),
          ),
        },
      });
      try {
        const saved = deps.applyCatalogUserWrite
          ? await deps.applyCatalogUserWrite(
              request,
              body?.expectedCatalogReview,
              prepareDeckUserWrite(catalog, document),
            )
          : createDeck(catalog, document);
        if (artwork) {
          try {
            const presentation = {
              deckId: saved.deckId,
              expectedActiveVersionId: saved.version.versionId,
              title: saved.version.title,
              artwork,
              versionId: deckVersionIdSchema.parse(randomUUID()),
              versionCreatedAt: deps.now().toISOString(),
            };
            if (deps.applyCatalogUserWrite) {
              await deps.applyCatalogUserWrite(
                request,
                body?.expectedCatalogReview,
                prepareDeckPresentationUserWrite(catalog, presentation),
              );
            } else {
              saveDeckPresentation(catalog, presentation);
            }
          } catch (error) {
            // The copy exists; a cover copy failure must not turn it into an error.
            request.log.warn({ err: error }, "Could not copy deck artwork");
          }
        }
        return reply.code(201).send({ document: saved, ...(await afterWriteReview(deps, request)) });
      } catch (error) {
        if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
        if (error instanceof DeckFormatUnsupportedError)
          return reply.code(409).send({ error: error.message, code: error.code });
        return reply
          .code(error instanceof CatalogUserWriteError ? error.status : 400)
          .send({ error: safeErrorMessage(error) });
      }
    },
  );

  app.post("/api/decks/:deckId/versions", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    const body = request.body as {
      document?: unknown;
      expectedActiveVersionId?: unknown;
      expectedCatalogReview?: unknown;
    } | null;
    const parsed = deckDocumentSchema.safeParse(body?.document);
    const expected = deckVersionIdSchema.safeParse(body?.expectedActiveVersionId);
    if (!parsed.success || !expected.success || parsed.data.deckId !== deckId.data) {
      return reply
        .code(400)
        .send({ error: "A matching canonical deck document and expected active version are required" });
    }
    const active = getActiveDeck(catalog, deckId.data);
    if (!active) return reply.code(404).send({ error: "Deck not found" });
    if (active.version.versionId !== expected.data) {
      return reply.code(409).send({ error: "Deck changed after it was read; refresh before applying a new version" });
    }
    if (parsed.data.createdAt !== active.createdAt) {
      return reply.code(400).send({ error: "A deck edit cannot change the stable deck creation time" });
    }
    // Cards already in the deck never block a save.
    const saved = new Set(active.version.entries.flatMap(entryOracleId));
    const refusal = paperEntryRefusal(
      catalog,
      parsed.data.version.entries.filter((entry) => entryOracleId(entry).some((oracleId) => !saved.has(oracleId))),
    );
    if (refusal) return reply.code(400).send({ error: refusal });
    const nowIso = deps.now().toISOString();
    const document = {
      ...parsed.data,
      version: {
        ...parsed.data.version,
        versionId: deckVersionIdSchema.parse(randomUUID()),
        revision: active.version.revision + 1,
        previousVersionId: active.version.versionId,
        createdAt: nowIso,
      },
    };
    try {
      const saved = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(
            request,
            body?.expectedCatalogReview,
            prepareDeckUserWrite(catalog, document, expected.data),
          )
        : appendDeckVersion(catalog, document, expected.data);
      return { document: saved, ...(await afterWriteReview(deps, request)) };
    } catch (error) {
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      if (error instanceof DeckFormatUnsupportedError)
        return reply.code(409).send({ error: error.message, code: error.code });
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      const message = safeErrorMessage(error);
      return reply.code(error instanceof DeckConflictError ? 409 : 400).send({ error: message });
    }
  });

  app.delete("/api/decks/:deckId", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = request.body as { expectedActiveVersionId?: unknown; expectedCatalogReview?: unknown } | null;
    const expected = deckVersionIdSchema.safeParse(body?.expectedActiveVersionId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    if (!expected.success) return reply.code(400).send({ error: "Expected active deck version is required" });
    try {
      const deleted = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(
            request,
            body?.expectedCatalogReview,
            prepareDeckDeleteUserWrite(catalog, deckId.data, expected.data),
          )
        : deleteDeck(catalog, deckId.data, expected.data);
      if (!deleted) return reply.code(404).send({ error: "Deck not found" });
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof DeckPhysicalHistoryError)
        return reply.code(409).send({ error: error.message, code: error.code });
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      const message = safeErrorMessage(error);
      return reply.code(error instanceof DeckConflictError ? 409 : 400).send({ error: message });
    }
  });

  async function readStoredChecks(catalog: DatabaseConnection, document: DeckDocument, includeBracket = true) {
    const row = readDeckVersionChecks(catalog, document.deckId, document.version.versionId);
    const storedValidation = readStoredDeckValidation(row, document.deckId, document.version.versionId);
    const catalogIdentity = deckCheckCatalogIdentity(catalog);
    const validation = storedValidation
      ? row?.validation_identity === catalogIdentity
        ? storedValidation
        : { ...storedValidation, identityStale: true as const }
      : { state: "not-validated" as const };
    const stored = storedBracketSchema.safeParse(readStoredDeckBracket(row));
    let bracket = null;
    if (includeBracket && stored.success && row?.bracket_at && row.bracket_identity && deps.deckKitCardDataDir) {
      const { cardDataIdentity, bracketEvidenceIdentity, kitLibSha256, spellbookCacheIdentity } = await import(
        "../deck-kit/analyze.js"
      );
      const cardData = await cardDataIdentity(deps.deckKitCardDataDir);
      bracketKitIdentity ??= await kitLibSha256();
      const spellbook = await spellbookCacheIdentity(deps.deckKitCardDataDir);
      const evidence = await bracketEvidenceIdentity(deps.deckKitCardDataDir);
      const identity = JSON.stringify([catalogIdentity, cardData, bracketKitIdentity, spellbook, evidence]);
      bracket = {
        ...stored.data,
        bracketAt: row.bracket_at,
        ...(row.bracket_identity === identity ? {} : { identityStale: true as const }),
      };
    }
    return { validation, bracket };
  }

  app.get("/api/decks/:deckId", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    const catalogReview = deps.catalogReviewForRequest?.(request);
    return document
      ? {
          document: { ...document, checks: await readStoredChecks(catalog, document) },
          ...(catalogReview ? { catalogReview } : {}),
        }
      : reply.code(404).send({ error: "Deck not found" });
  });

  app.get("/api/decks/:deckId/legality", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const query = commanderDeckLegalityQuerySchema.safeParse(request.query);
    if (!deckId.success || !query.success) {
      return reply.code(400).send({ error: "Deck legality request is invalid" });
    }
    const document =
      query.data.versionId === undefined
        ? getActiveDeck(catalog, deckId.data)
        : getDeckVersion(catalog, deckId.data, query.data.versionId);
    if (document?.version.format === "no-format") {
      return commanderDeckLegalityResponseSchema.parse({
        state: "unsupported-format",
        format: "no-format",
        deckId: document.deckId,
        deckVersionId: document.version.versionId,
        deckRevision: document.version.revision,
      });
    }
    const cardLegalities =
      document && document.version.format !== "commander-paper-multiplayer" && deps.deckKitCardDataDir
        ? await readModernLegalities(deps.deckKitCardDataDir)
        : undefined;
    return commanderDeckLegalityResponseSchema.parse(
      evaluateCommanderDeckLegality(catalog, {
        deckId: deckId.data,
        ...(cardLegalities ? { cardLegalities } : {}),
        ...(document
          ? { versionId: document.version.versionId }
          : query.data.versionId === undefined
            ? {}
            : { versionId: query.data.versionId }),
      }),
    );
  });

  app.get("/api/decks/:deckId/validation", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const query = commanderDeckValidationQuerySchema.safeParse(request.query);
    if (!deckId.success || !query.success) {
      return reply.code(400).send({ error: "Deck validation request is invalid" });
    }
    const versionId = query.data.versionId;
    const document = versionId ? getDeckVersion(catalog, deckId.data, versionId) : getActiveDeck(catalog, deckId.data);
    if (!document) {
      return {
        state: "unavailable",
        reason: versionId ? "version-not-found" : "deck-not-found",
        deckId: deckId.data,
        ...(versionId ? { requestedVersionId: versionId } : {}),
        detail: versionId
          ? `Deck version ${versionId} does not exist for deck ${deckId.data}.`
          : `Deck ${deckId.data} does not exist.`,
      };
    }
    return (await readStoredChecks(catalog, document, false)).validation;
  });

  app.post("/api/decks/:deckId/validation", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = commanderDeckValidationQuerySchema.safeParse(request.body);
    if (!deckId.success || !body.success) {
      return reply.code(400).send({ error: "Deck validation request is invalid" });
    }
    const identity = deckCheckCatalogIdentity(catalog);
    const evaluation = commanderDeckValidationResponseSchema.parse(
      evaluateCommanderDeckValidation(catalog, { deckId: deckId.data, ...body.data }),
    );
    if (evaluation.state !== "evaluated") return evaluation;
    const validatedAt = deps.now().toISOString();
    if (identity === deckCheckCatalogIdentity(catalog)) {
      await persistDeckCheck(deps, request, catalog, {
        kind: "validation",
        deckId: deckId.data,
        versionId: evaluation.deckVersionId,
        json: JSON.stringify(evaluation),
        at: validatedAt,
        identity,
      });
    }
    return { ...evaluation, validatedAt };
  });

  app.get("/api/decks/:deckId/checks", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success) return reply.code(400).send({ error: "Deck checks request is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (versionId.data !== undefined && versionId.data !== document.version.versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck to run checks." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    if (!deps.deckKitCardDataDir) return { status: "missing-card-cache" };

    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    deps.releaseCatalogForRequest?.(request);
    try {
      const { analyzeCommanderList } = await import("../deck-kit/analyze.js");
      return await analyzeCommanderList({ entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir });
    } catch {
      return reply.code(503).send({ error: "Deck checks could not be completed." });
    }
  });

  // Build mode's Add cards panel: catalog name matches with owned counts for one pool, a
  // pinned USD price, a budget status and the facts each row matched on.
  app.get("/api/decks/:deckId/construction-search", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as Record<string, unknown>;
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const text = typeof query.q === "string" ? query.q.trim() : "";
    const sort = query.sort ?? "name";
    const pool = query.pool ?? "all";
    const rawBudget = query.budget;
    const budget =
      rawBudget === undefined
        ? undefined
        : typeof rawBudget === "string" && /^\d{1,7}(\.\d{1,2})?$/.test(rawBudget)
          ? Number(rawBudget)
          : NaN;
    if (
      !deckId.success ||
      text.length < 2 ||
      text.length > 200 ||
      (sort !== "name" && sort !== "owned-budget") ||
      typeof pool !== "string" ||
      (budget !== undefined && Number.isNaN(budget))
    ) {
      return reply.code(400).send({ error: "Deck construction search request is invalid" });
    }
    if (!getActiveDeck(catalog, deckId.data)) return reply.code(404).send({ error: "Deck not found" });
    let resolvedPool: ConstructionPool;
    if (pool === "all" || pool === "none") {
      resolvedPool = { kind: pool };
    } else {
      if (!namedCollectionIdSchema.safeParse(pool).success) {
        return reply.code(400).send({ error: "Deck construction search request is invalid" });
      }
      const scope = resolveNamedCollectionScope(catalog, pool);
      if (scope.state !== "available") return reply.code(404).send({ error: "Binder not found" });
      resolvedPool = { kind: "binder", namespace: scope.sourceNamespace, name: scope.displayName };
    }
    return reply.header("cache-control", "no-store").send(
      deckConstructionSearchResponseSchema.parse(
        constructionSearch(catalog, {
          query: text,
          pool: resolvedPool,
          ...(budget === undefined ? {} : { budget }),
          sort,
          collectionOnly: query.collectionOnly === "1",
          now: deps.now().toISOString(),
        }),
      ),
    );
  });

  app.get("/api/decks/:deckId/mana", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success) return reply.code(400).send({ error: "Deck mana request is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (versionId.data !== undefined && versionId.data !== document.version.versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck to check mana." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    if (!deps.deckKitCardDataDir) return { status: "missing-card-cache" };

    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    try {
      const { cardDataIdentity, manaLedgerForList } = await import("../deck-kit/analyze.js");
      const cardData = await cardDataIdentity(deps.deckKitCardDataDir);
      const catalogIdentity = catalogCacheIdentity(deps, request, catalog);
      const cacheKey = cardData
        ? JSON.stringify([deckId.data, document.version.versionId, catalogIdentity, cardData])
        : undefined;
      deps.releaseCatalogForRequest?.(request);
      const cached = cacheKey ? manaCache.get(cacheKey) : undefined;
      if (cached) return cached;
      const result = await manaLedgerForList({ entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir });
      if (cacheKey && result.status === "ok") manaCache.set(cacheKey, result);
      return result;
    } catch {
      return reply.code(503).send({ error: "Deck mana could not be calculated." });
    }
  });

  app.get("/api/decks/:deckId/draw-consistency", { config: { splitStore: "read" } }, deckDrawConsistency);

  async function deckDrawConsistency(request: FastifyRequest, reply: FastifyReply) {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success) return reply.code(400).send({ error: "Deck draw request is invalid" });
    const document = versionId.data
      ? getDeckVersion(catalog, deckId.data, versionId.data)
      : getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck or version not found" });
    if (document.version.format !== "commander-paper-multiplayer" || !deps.deckKitCardDataDir) {
      return { state: "unknown" };
    }
    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    deps.releaseCatalogForRequest?.(request);
    try {
      const { drawConsistencyForList } = await import("../deck-kit/analyze.js");
      return deckDrawConsistencySchema.parse(
        await drawConsistencyForList(
          { entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir },
          document.version.versionId,
        ),
      );
    } catch {
      return reply.code(503).send({ error: "Deck draw consistency could not be calculated." });
    }
  }

  app.get("/api/decks/:deckId/mana-pips", { config: { splitStore: "read" } }, deckManaPips);

  async function deckManaPips(request: FastifyRequest, reply: FastifyReply) {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success)
      return reply.code(400).send({ error: "Deck mana pips request is invalid" });
    const document = versionId.data
      ? getDeckVersion(catalog, deckId.data, versionId.data)
      : getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck or version not found" });
    if (document.version.format !== "commander-paper-multiplayer" || !deps.deckKitCardDataDir) {
      return { state: "unknown" };
    }
    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    deps.releaseCatalogForRequest?.(request);
    try {
      const { manaPipsForList } = await import("../deck-kit/analyze.js");
      return deckManaPipsSchema.parse(
        await manaPipsForList({ entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir }),
      );
    } catch {
      return reply.code(503).send({ error: "Deck mana pips could not be calculated." });
    }
  }

  app.get("/api/decks/:deckId/bracket", { config: { splitStore: "read" } }, deckBracket);
  // The existing client uses this only while the Spellbook switch is on.
  app.post("/api/decks/:deckId/bracket/refresh", { config: { splitStore: "write" } }, deckBracket);

  async function deckBracket(request: FastifyRequest, reply: FastifyReply) {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const write = request.method === "POST";
    const options = write
      ? bracketRefreshSchema.safeParse(request.body)
      : commanderDeckValidationQuerySchema.safeParse(request.query);
    if (!deckId.success || !options.success) return reply.code(400).send({ error: "Deck bracket request is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    const versionId = document.version.versionId;
    if (options.data.versionId !== undefined && options.data.versionId !== versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck to check the bracket." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    const cardDataDir = deps.deckKitCardDataDir;
    if (!cardDataDir) return { status: "missing-card-cache" };
    const refreshSpellbook =
      write && (!("refreshSpellbook" in options.data) || options.data.refreshSpellbook !== false);
    const key = versionId;
    const compute = async () => {
      const {
        bracketEvidenceIdentity,
        bracketForList,
        cardDataIdentity,
        kitLibSha256,
        refreshBracketForList,
        spellbookCacheIdentity,
      } = await import("../deck-kit/analyze.js");
      const catalogIdentity = deckCheckCatalogIdentity(catalog);
      const cardData = await cardDataIdentity(cardDataDir);
      bracketKitIdentity ??= await kitLibSha256();
      const spellbook = await spellbookCacheIdentity(cardDataDir);
      const baseIdentity = [catalogIdentity, cardData, bracketKitIdentity];
      const evidence = await bracketEvidenceIdentity(cardDataDir);
      const identity = JSON.stringify([...baseIdentity, spellbook, evidence]);
      const row = readDeckVersionChecks(catalog, deckId.data, versionId);
      const stored = storedBracketSchema.safeParse(readStoredDeckBracket(row));
      const hasStored = stored.success && !!row?.bracket_at && !!row.bracket_identity;
      const matches = hasStored && row?.bracket_identity === identity;
      if (!write && hasStored) return (await readStoredChecks(catalog, document)).bracket;
      const attempted = matches && row.bracket_spellbook_attempted === 1;
      const shouldRefresh = refreshSpellbook && !attempted;
      if (matches && !shouldRefresh) return { ...stored.data, bracketAt: row.bracket_at };
      const entries = document.version.entries.map(({ board, name, quantity }) => ({
        inputName: name,
        quantity,
        section: deckKitSections[board],
      }));
      const input = { entries, profileId: "commander", cardDataDir };
      const previewKey = JSON.stringify([key, identity]);
      const result = shouldRefresh
        ? await refreshBracketForList(input, (error) =>
            request.log.debug({ err: error }, "Commander Spellbook bracket refresh failed"),
          )
        : (bracketPreviews.get(previewKey) ?? (await bracketForList(input)));
      if (result.status !== "ok") return result;
      if (!write) {
        bracketPreviews.set(previewKey, result);
        return { ...result, needsStore: true };
      }
      const bracketAt = deps.now().toISOString();
      const finalSpellbook = shouldRefresh ? await spellbookCacheIdentity(cardDataDir) : spellbook;
      const saved =
        cardData === (await cardDataIdentity(cardDataDir)) &&
        evidence === (await bracketEvidenceIdentity(cardDataDir)) &&
        catalogIdentity === deckCheckCatalogIdentity(catalog) &&
        (await persistDeckCheck(deps, request, catalog, {
          kind: "bracket",
          deckId: deckId.data,
          versionId,
          json: JSON.stringify(result),
          at: bracketAt,
          identity: JSON.stringify([...baseIdentity, finalSpellbook, evidence]),
          spellbookAttempted: attempted || shouldRefresh,
        }));
      if (saved) bracketPreviews.delete(previewKey);
      return saved ? { ...result, bracketAt } : { ...result, needsStore: true };
    };
    try {
      if (!write) return await compute();
      // Serialize writes for one immutable version so concurrent refreshes see the stored attempt.
      const current = (bracketWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(compute);
      bracketWrites.set(key, current);
      try {
        return await current;
      } finally {
        if (bracketWrites.get(key) === current) bracketWrites.delete(key);
      }
    } catch {
      return reply.code(503).send({ error: "Deck bracket could not be calculated." });
    }
  }

  app.get("/api/decks/:deckId/table-fit", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success)
      return reply.code(400).send({ error: "Deck table fit request is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (versionId.data !== undefined && versionId.data !== document.version.versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck to check table fit." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    if (!deps.deckKitCardDataDir) return { status: "missing-card-cache" };

    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    deps.releaseCatalogForRequest?.(request);
    try {
      const { tableFitForList } = await import("../deck-kit/analyze.js");
      return await tableFitForList(
        { entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir },
        document.version.preferences.socialPolicy,
      );
    } catch {
      return reply.code(503).send({ error: "Deck table fit could not be calculated." });
    }
  });

  app.get("/api/decks/:deckId/proposals", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const versionId = deckVersionIdSchema.optional().safeParse((request.query as { versionId?: unknown }).versionId);
    if (!deckId.success || !versionId.success)
      return reply.code(400).send({ error: "Deck proposals request is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (versionId.data !== undefined && versionId.data !== document.version.versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck to see new proposals." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    if (!deps.deckKitCardDataDir) return { status: "missing-card-cache" };

    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    const exactPrintings = new Map<string, string>();
    for (const entry of document.version.entries)
      if (entry.board === "mainboard" && entry.printing.state === "printing")
        exactPrintings.set(entry.name, entry.printing.printingId);
    try {
      const { proposalsForList } = await import("../deck-kit/analyze.js");
      const result = await proposalsForList({ entries, profileId: "commander", cardDataDir: deps.deckKitCardDataDir });
      if (result.status === "ok") {
        for (const { add } of result.proposals) {
          const match = resolveCatalogReference(catalog, { name: add.name });
          if (match.state === "resolved" && match.oracleId.state === "known") {
            add.name = match.canonicalName;
            add.oracleId = match.oracleId.value;
          }
        }
        const cutOracleIds = new Map<string, string>();
        for (const { cut } of result.proposals) {
          if (exactPrintings.has(cut.name)) continue;
          const match = resolveCatalogReference(catalog, { name: cut.name });
          if (match.state === "resolved" && match.oracleId.state === "known")
            cutOracleIds.set(cut.name, match.oracleId.value);
        }
        const printings = readDefaultPrintings(catalog, [
          ...result.proposals.flatMap(({ add }) => (add.oracleId ? [add.oracleId] : [])),
          ...cutOracleIds.values(),
        ]);
        for (const { cut, add } of result.proposals) {
          const addPicked = add.oracleId ? printings.get(add.oracleId) : undefined;
          if (addPicked) add.printingId = addPicked.printingId;
          const cutPicked = cutOracleIds.has(cut.name) ? printings.get(cutOracleIds.get(cut.name)!) : undefined;
          const cutPrintingId = exactPrintings.get(cut.name) ?? cutPicked?.printingId;
          if (cutPrintingId) cut.printingId = cutPrintingId;
        }
      }
      return result;
    } catch {
      return reply.code(503).send({ error: "Deck proposals could not be calculated." });
    }
  });

  app.post("/api/decks/:deckId/build", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = buildRequestSchema.safeParse(request.body);
    if (!deckId.success || !body.success) return reply.code(400).send({ error: "Deck build request is invalid" });
    const { versionId, pool, bracket, newCardsBudget, wishes } = body.data;
    if (pool.kind === "none" && newCardsBudget !== undefined) {
      return reply.code(400).send({ error: "Choose a binder to set an amount for new cards." });
    }
    if (wishes?.maxTotal !== undefined && pool.kind !== "none") {
      return reply.code(400).send({ error: "Use the amount for new cards with a binder." });
    }
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (versionId !== document.version.versionId) {
      return reply.code(409).send({ error: "The active deck version changed. Refresh the deck before building." });
    }
    if (document.version.format !== "commander-paper-multiplayer") {
      return { status: "unsupported-profile", profileId: document.version.format };
    }
    if (!document.version.entries.some(({ board }) => board === "commander")) {
      return reply.code(400).send({ error: "Add a commander first" });
    }
    const cardDataDir = deps.deckKitCardDataDir;
    if (!cardDataDir) return { status: "missing-card-cache" };

    let resolvedPool: ConstructionPool = { kind: "none" };
    if (pool.kind === "all") resolvedPool = pool;
    if (pool.kind === "binder") {
      // The browser's destination list exposes public binder IDs.
      const source = hasNamedCollectionMetadata(catalog)
        ? (catalog.sqlite.prepare("SELECT id FROM named_collections WHERE source_namespace = ?").get(pool.namespace) as
            | { id: string }
            | undefined)
        : undefined;
      const scope = resolveNamedCollectionScope(catalog, source?.id ?? pool.namespace);
      if (scope.state !== "available") return reply.code(404).send({ error: "Binder not found" });
      resolvedPool = { kind: "binder", namespace: scope.sourceNamespace, name: scope.displayName };
    }

    const entries = document.version.entries.map(({ board, name, quantity }) => ({
      inputName: name,
      quantity,
      section: deckKitSections[board],
    }));
    const previous = activeBuild;
    previous?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const disconnect = () => controller.abort();
    const closeRequest = () => {
      if (!request.raw.complete) disconnect();
    };
    request.raw.once("close", closeRequest);
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    const namespace = resolvedPool.kind === "binder" ? resolvedPool.namespace : undefined;
    const work = (async () => {
      await previous?.done;
      signal.throwIfAborted();
      const { buildForList } = await import("../deck-kit/analyze.js");
      return buildForList(
        { entries, profileId: "commander", cardDataDir },
        bracket,
        signal,
        resolvedPool.kind === "none"
          ? undefined
          : (oracleIds) => readOwnedCountsByOracle(catalog, oracleIds, namespace),
        newCardsBudget,
        wishes,
      );
    })();
    const job = {
      controller,
      done: work.then(
        () => undefined,
        () => undefined,
      ),
    };
    activeBuild = job;
    try {
      const result = await work;
      signal.throwIfAborted();
      if ("error" in result) return reply.code(400).send(result);
      if (result.status === "ok") {
        const cards = result.takes.flatMap((take) => take.cards);
        const resolvedNames = new Map<string, string>();
        for (const card of cards) {
          const originalName = card.name;
          const match = resolveCatalogReference(catalog, {
            name: card.name,
            ...(card.oracleId ? { oracleId: card.oracleId } : {}),
          });
          card.oracleId = null;
          if (match.state === "resolved" && match.oracleId.state === "known") {
            card.name = match.canonicalName;
            card.oracleId = match.oracleId.value;
            resolvedNames.set(originalName, card.name);
          }
        }
        const unresolved = cards.filter((card) => !card.oracleId);
        if (unresolved.length)
          return reply
            .code(422)
            .send({ error: `Unable to resolve: ${unresolved.map((card) => card.name).join(", ")}.` });
        const shownName = new Map(document.version.entries.map((entry) => [entry.name.toLowerCase(), entry.name]));
        for (const take of result.takes) {
          for (const card of take.newCards?.cards ?? []) {
            const resolved = resolvedNames.get(card.name);
            if (resolved) {
              card.name = resolved;
              continue;
            }
            const match = resolveCatalogReference(catalog, { name: card.name });
            if (match.state === "resolved" && match.oracleId.state === "known") {
              card.name = shownName.get(match.canonicalName.toLowerCase()) ?? match.canonicalName;
            }
          }
        }
        if (resolvedPool.kind === "none" && hasNamedCollectionMetadata(catalog)) {
          const oracleIds = [...new Set(cards.flatMap(({ oracleId }) => (oracleId ? [oracleId] : [])))];
          const counts = readOwnedCountsByOracle(catalog, oracleIds);
          for (const card of cards) {
            if (card.oracleId) card.owned = Math.min(card.quantity, counts.get(card.oracleId) ?? 0);
          }
        }
      }
      if (result.status === "ok") {
        if (!result.takes[0]) return reply.code(422).send({ error: "The generator returned no deck." });
        const generated = result.takes[0].cards;
        const printings = readDefaultPrintings(
          catalog,
          generated.map((card) => card.oracleId!),
          newCardsBudget !== undefined || wishes?.maxTotal !== undefined || wishes?.maxPerCard !== undefined,
        );
        // Owned pool: keep the exact owned printing and finish (#1138). The
        // default pool keeps #1009's printing with an open finish.
        const ownedPrintings =
          resolvedPool.kind === "none"
            ? null
            : readOwnedPrintings(
                catalog,
                generated.map((card) => card.oracleId!),
                namespace,
              );
        const generatedEntries = generated.map((card) => {
          const owned = ownedPrintings?.get(card.oracleId!);
          const picked = owned ?? printings.get(card.oracleId!);
          return deckEntrySchema.parse({
            entryId: randomUUID(),
            name: card.name,
            quantity: card.quantity,
            board: "mainboard" as const,
            identity: { state: "known" as const, oracleId: card.oracleId! },
            printing: picked
              ? {
                  state: "printing" as const,
                  printingId: picked.printingId,
                  finish: owned?.finish ? { state: "exact" as const, value: owned.finish } : { state: "any" as const },
                }
              : { state: "unlocked" as const },
          });
        });
        const replacement = [
          ...document.version.entries.filter((entry) => entry.board !== "mainboard"),
          ...generatedEntries,
        ];
        const { tags } = await readDeckRoleTags(deps.deckKitCardDataDir);
        const facts = deckEntryFactsResponse(catalog, replacement, "newest", tags);
        const missing = generatedEntries.filter(
          (entry) => !facts.some((fact) => fact.entryId === entry.entryId && fact.art.state === "known"),
        );
        if (missing.length)
          return reply
            .code(422)
            .send({ error: `Unable to resolve printing: ${missing.map((entry) => entry.name).join(", ")}.` });
        return { ...result, entries: replacement, facts };
      }
      return result;
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      if (signal.aborted) return reply.code(409).send({ error: "Deck build was cancelled." });
      // Log the cause (message and stack, never the deck) and say it, so a failure is not a mystery (#1187).
      console.error("Deck build failed", error);
      return reply
        .code(503)
        .send({ error: `The deck could not be generated${error instanceof Error ? `: ${error.message}` : "."}` });
    } finally {
      if (activeBuild === job) activeBuild = undefined;
      request.raw.off("close", closeRequest);
      reply.raw.off("close", disconnect);
    }
  });

  // Read-only snapshot of every saved deck's passive validation and named card
  // statuses. The browser compares two snapshots around a manual refresh; this
  // route never writes a deck and never invents a status.
  app.get("/api/decks/validation-snapshot", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    // The active rules profile owns the only banned list a saved deck can be
    // checked against. Without it, banned status is unknown, never clean.
    const banned = getActiveCommanderRulesProfile(catalog)?.profile.bannedOracleIds;
    const bannedOracleIds = banned?.state === "known" ? new Set(banned.value) : undefined;
    const decks = listDecks(catalog).map((summary) => {
      const base = {
        deckId: summary.deckId,
        deckVersionId: summary.versionId,
        deckRevision: summary.revision,
        title: summary.title,
      };
      const document = getDeckVersion(catalog, summary.deckId, summary.versionId);
      const evaluation = evaluateCommanderDeckValidation(catalog, {
        deckId: summary.deckId,
        versionId: summary.versionId,
      });
      if (!document || !bannedOracleIds || evaluation.state !== "evaluated") {
        return {
          ...base,
          check: {
            state: "unknown" as const,
            detail: bannedOracleIds
              ? "Deck validation is unavailable for this saved version."
              : "The active rules profile's banned-card list is unavailable.",
          },
        };
      }
      const names = new Map<DeckValidationSnapshotCard["oracleId"], string>();
      for (const entry of document.version.entries) {
        if (entry.board !== "commander" && entry.board !== "mainboard") continue;
        if (entry.identity.state === "known") names.set(entry.identity.oracleId, entry.name);
      }
      const cards: DeckValidationSnapshotCard[] = [];
      for (const [oracleId, name] of names) {
        if (document.version.format === "commander-paper-multiplayer" && bannedOracleIds.has(oracleId))
          cards.push({ oracleId, name, status: "banned" });
      }
      for (const status of ["off-color", "duplicate-name", "card-facts-missing"] as const) {
        for (const oracleId of evaluation.result.issueOracleIds?.[status] ?? []) {
          const name = names.get(oracleId);
          if (name) cards.push({ oracleId, name, status });
        }
      }
      return { ...base, check: { state: "checked" as const, validation: evaluation.result, cards } };
    });
    return deckValidationSnapshotResponseSchema.parse({ decks });
  });

  app.put("/api/decks/:deckId/presentation", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    const raw = request.body as Record<string, unknown> | null;
    const { expectedCatalogReview, ...presentation } = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const body = deckPresentationSaveRequestSchema.safeParse(deps.applyCatalogUserWrite ? presentation : request.body);
    if (!body.success) return reply.code(400).send({ error: "Deck presentation is invalid" });
    if (!getActiveDeck(catalog, deckId.data)) return reply.code(404).send({ error: "Deck not found" });

    try {
      const input = {
        deckId: deckId.data,
        expectedActiveVersionId: body.data.expectedActiveVersionId,
        title: body.data.title,
        artwork: body.data.artwork,
        versionId: deckVersionIdSchema.parse(randomUUID()),
        versionCreatedAt: deps.now().toISOString(),
      };
      const result = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(
            request,
            expectedCatalogReview,
            prepareDeckPresentationUserWrite(catalog, input),
          )
        : saveDeckPresentation(catalog, input);
      return { document: result.document, artwork: result.artwork, ...(await afterWriteReview(deps, request)) };
    } catch (error) {
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      const message = safeErrorMessage(error);
      return reply.code(error instanceof DeckConflictError ? 409 : 400).send({ error: message });
    }
  });

  app.get("/api/decks/:deckId/export/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const query = deckTextExportQuerySchema.safeParse(request.query);
    if (!deckId.success || !query.success) return reply.code(400).send({ error: "Deck export query is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (document.version.versionId !== query.data.expectedActiveVersionId)
      return reply.code(409).send({ error: "Deck changed after it was read; reopen the export preview" });
    return reply.header("cache-control", "no-store").send(previewDeckTextExport(catalog, document, query.data));
  });

  app.get("/api/decks/:deckId/export/manabox.txt", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    const query = request.query as { includePrintings?: unknown; expectedActiveVersionId?: unknown };
    if (
      query.includePrintings !== undefined &&
      query.includePrintings !== "true" &&
      query.includePrintings !== "false"
    ) {
      return reply.code(400).send({ error: "includePrintings must be true or false" });
    }
    const expectedVersion =
      query.expectedActiveVersionId === undefined
        ? undefined
        : deckVersionIdSchema.safeParse(query.expectedActiveVersionId);
    if (expectedVersion && !expectedVersion.success)
      return reply.code(400).send({ error: "Expected deck version is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (expectedVersion?.success && expectedVersion.data !== document.version.versionId) {
      return reply.code(409).send({ error: "Deck changed after it was read; reopen the TXT preview" });
    }
    try {
      const content = exportManaBoxDeckText(catalog, document, {
        includePrintings: query.includePrintings !== "false",
      });
      const filename =
        document.version.title
          .trim()
          .toLocaleLowerCase("en-US")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "deck";
      return reply
        .header("content-type", "text/plain; charset=utf-8")
        .header("x-mtg-tool-deck-version-id", document.version.versionId)
        .header("content-disposition", `attachment; filename="${filename}.txt"`)
        .send(content);
    } catch (error) {
      return reply.code(409).send({ error: safeErrorMessage(error) });
    }
  });

  app.get("/api/decks/:deckId/export/deck.csv", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    const query = request.query as { includePrintings?: unknown; expectedActiveVersionId?: unknown };
    if (
      query.includePrintings !== undefined &&
      query.includePrintings !== "true" &&
      query.includePrintings !== "false"
    ) {
      return reply.code(400).send({ error: "includePrintings must be true or false" });
    }
    const expectedVersion =
      query.expectedActiveVersionId === undefined
        ? undefined
        : deckVersionIdSchema.safeParse(query.expectedActiveVersionId);
    if (expectedVersion && !expectedVersion.success)
      return reply.code(400).send({ error: "Expected deck version is invalid" });
    const document = getActiveDeck(catalog, deckId.data);
    if (!document) return reply.code(404).send({ error: "Deck not found" });
    if (expectedVersion?.success && expectedVersion.data !== document.version.versionId) {
      return reply.code(409).send({ error: "Deck changed after it was read; reopen the CSV export" });
    }
    try {
      const content = exportDeckCsv(catalog, document, {
        includePrintings: query.includePrintings !== "false",
      });
      const filename =
        document.version.title
          .trim()
          .toLocaleLowerCase("en-US")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "deck";
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-mtg-tool-deck-version-id", document.version.versionId)
        .header("content-disposition", `attachment; filename="${filename}.csv"`)
        .send(content);
    } catch (error) {
      return reply.code(409).send({ error: safeErrorMessage(error) });
    }
  });

  app.get("/api/decks/:deckId/versions", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success) return reply.code(400).send({ error: "Deck ID is invalid" });
    if (!getActiveDeck(catalog, deckId.data)) return reply.code(404).send({ error: "Deck not found" });
    return { versions: listDeckVersions(catalog, deckId.data) };
  });

  app.get("/api/decks/:deckId/versions/:versionId", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const params = request.params as { deckId?: unknown; versionId?: unknown };
    const deckId = deckIdSchema.safeParse(params.deckId);
    const versionId = deckVersionIdSchema.safeParse(params.versionId);
    if (!deckId.success || !versionId.success) return reply.code(400).send({ error: "Deck or version ID is invalid" });
    const document = getDeckVersion(catalog, deckId.data, versionId.data);
    return document ? { document } : reply.code(404).send({ error: "Deck version not found" });
  });

  app.get(
    "/api/decks/:deckId/versions/:versionId/buildability",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const params = request.params as { deckId?: unknown; versionId?: unknown };
      const deckId = deckIdSchema.safeParse(params.deckId),
        versionId = deckVersionIdSchema.safeParse(params.versionId);
      if (!deckId.success || !versionId.success)
        return reply.code(400).send({ error: "Deck or version ID is invalid" });
      const query = request.query as Record<string, unknown>;
      if (
        Object.keys(query).some((key) => key !== "options" && key !== "pair") ||
        typeof query.options !== "string" ||
        query.options.length > 10_000 ||
        (query.pair !== undefined && query.pair !== "1")
      )
        return reply.code(400).send({ error: "Explicit buildability options are required" });
      // Collection mode needs the exact and relaxed compares together. One worker
      // run computes both so isolation, timeout, the result cap and the busy guard
      // cover the pair exactly as they cover a single compare.
      const pair = query.pair === "1";
      let raw: unknown;
      try {
        raw = JSON.parse(query.options);
      } catch {
        return reply.code(400).send({ error: "Buildability options are invalid" });
      }
      const options = buildabilityOptionsSchema.safeParse(raw);
      if (!options.success) return reply.code(400).send({ error: "Buildability options are invalid" });
      if (deps.comparisonRunner.busy)
        return reply.code(409).send({ error: "A collection comparison is still finishing. Try again shortly." });
      const abort = new AbortController();
      const disconnected = () => {
        if (!reply.raw.writableEnded) abort.abort();
      };
      reply.raw.once("close", disconnected);
      request.raw.once("aborted", disconnected);
      let result:
          | Awaited<ReturnType<typeof deps.comparisonRunner.run>>
          | Awaited<ReturnType<typeof deps.comparisonRunner.runPair>>
          | ReturnType<typeof prepareStoredDeckBuildability>,
        prepareMs = 0,
        compareMs = 0;
      try {
        if (request.raw.aborted || reply.raw.destroyed) abort.abort();
        abort.signal.throwIfAborted();
        const prepareStarted = performance.now();
        const prepared = prepareStoredDeckBuildability(catalog, deckId.data, versionId.data, options.data);
        prepareMs = performance.now() - prepareStarted;
        // The pinned input is read-only data. No native connection or write authority
        // crosses into the disposable pure-compute worker.
        deps.releaseCatalogForRequest?.(request);
        const compareStarted = performance.now();
        result =
          prepared.state !== "prepared"
            ? prepared
            : pair
              ? await deps.comparisonRunner.runPair(prepared.input, abort.signal)
              : await deps.comparisonRunner.run(prepared.input, abort.signal);
        compareMs = performance.now() - compareStarted;
        abort.signal.throwIfAborted();
      } catch (error) {
        if (abort.signal.aborted || (error instanceof ComparisonRunnerError && error.code === "comparison-aborted"))
          return reply.code(503).send({ error: "Collection comparison cancelled" });
        if (error instanceof ComparisonRunnerError) {
          const failure = comparisonFailureResponse(error);
          return reply.code(failure.statusCode).send({ error: failure.message });
        }
        if (error instanceof CollectionConservationError)
          return reply.code(409).send({ error: error.message, code: "collection-conservation" });
        if (error instanceof RegisteredDeckLocationIntegrityError)
          return reply.code(409).send({ error: error.message, code: error.code });
        throw error;
      } finally {
        reply.raw.removeListener("close", disconnected);
        request.raw.removeListener("aborted", disconnected);
      }
      reply.header(
        "Server-Timing",
        `buildability-prepare;dur=${prepareMs.toFixed(1)}, buildability-compare;dur=${compareMs.toFixed(1)}`,
      );
      if (Array.isArray(result)) return reply.send(result);
      if (result.state === "not-found")
        return reply
          .code(404)
          .send({ error: result.reason === "collection" ? "Collection not found" : "Deck version not found" });
      if (result.state === "unavailable" && result.reason !== "comparison-too-large")
        return reply.code(503).send({ error: "Collection comparison unavailable", reason: result.reason });
      return result;
    },
  );

  app.get(
    "/api/decks/:deckId/versions/:versionId/art-options",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const params = request.params as { deckId?: unknown; versionId?: unknown };
      const deckId = deckIdSchema.safeParse(params.deckId);
      const versionId = deckVersionIdSchema.safeParse(params.versionId);
      if (!deckId.success || !versionId.success)
        return reply.code(400).send({ error: "Deck or version ID is invalid" });
      if (!getDeckVersion(catalog, deckId.data, versionId.data)) {
        return reply.code(404).send({ error: "Deck version not found" });
      }
      return deckArtOptionsResponseSchema.parse({ options: listDeckArtOptions(catalog, versionId.data) });
    },
  );

  app.get(
    "/api/decks/:deckId/versions/:versionId/facts",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const params = request.params as { deckId?: unknown; versionId?: unknown };
      const deckId = deckIdSchema.safeParse(params.deckId);
      const versionId = deckVersionIdSchema.safeParse(params.versionId);
      if (!deckId.success || !versionId.success)
        return reply.code(400).send({ error: "Deck or version ID is invalid" });
      const document = getDeckVersion(catalog, deckId.data, versionId.data);
      if (!document) return reply.code(404).send({ error: "Deck version not found" });
      const now = deps.now();
      const identity = catalogCacheIdentity(deps, request, catalog);
      const { key: roleTagsKey, tags } = await readDeckRoleTags(deps.deckKitCardDataDir);
      const cacheKey = deckFactsCacheKey(
        catalog,
        deckId.data,
        versionId.data,
        identity,
        nextPriceExpiry(catalog, identity, now),
        roleTagsKey,
      );
      let response = responseCache.get(cacheKey);
      if (!response) {
        // The price lookups prepare ~6 statements per distinct card; on the per-request connection that
        // blocked the loop for ~2 s on a cold start, the shared reader plans each shape once.
        const nowIso = now.toISOString();
        const priceFacts = deps.sharedCatalogRead
          ? await deps.sharedCatalogRead(request, (reader) => deckPriceFacts(document, reader, nowIso))
          : deckPriceFacts(document, catalog, nowIso);
        response = deckEntryCatalogFactsResponseSchema.parse({
          versionId: versionId.data,
          priceSummary: priceFacts.priceSummary,
          entryPrices: priceFacts.entryPrices,
          facts: deckEntryFactsResponse(catalog, document.version.entries, "newest", tags),
        });
        responseCache.set(cacheKey, response);
      }
      return response;
    },
  );

  // Build mode's draft entries are not in a saved version, so their facts cannot
  // come from the GET above. This POST resolves them without writing anything.
  app.post(
    "/api/decks/:deckId/versions/:versionId/facts",
    { config: { splitStore: "read" } },
    async (request, reply) => {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const params = request.params as { deckId?: unknown; versionId?: unknown };
      const deckId = deckIdSchema.safeParse(params.deckId);
      const versionId = deckVersionIdSchema.safeParse(params.versionId);
      if (!deckId.success || !versionId.success)
        return reply.code(400).send({ error: "Deck or version ID is invalid" });
      if (!getDeckVersion(catalog, deckId.data, versionId.data))
        return reply.code(404).send({ error: "Deck version not found" });
      const body = deckDraftFactsRequestSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "Draft card facts request is invalid" });
      const { tags } = await readDeckRoleTags(deps.deckKitCardDataDir);
      return deckDraftFactsResponseSchema.parse({
        versionId: versionId.data,
        facts: deckEntryFactsResponse(catalog, body.data.entries, "newest", tags),
      });
    },
  );
}

export function deckEntryFactsResponse(
  catalog: DatabaseConnection,
  entries: DeckDocument["version"]["entries"],
  illustrativeOrder: "newest" | "cards-tab" = "newest",
  tags?: Awaited<ReturnType<typeof readDeckRoleTags>>["tags"],
) {
  const unknown = (reason: "not-provided" | "not-in-source" | "not-applicable" | "unresolved") => ({
    state: "unknown" as const,
    reason,
  });
  // The active facts projection can be newer than the catalog's mana_value
  // column (the independent Commander facts refresh), so read it first.
  const activeFacts = readActiveCommanderCatalogFacts(
    catalog,
    entries.flatMap((entry) => (entry.identity.state === "known" ? [entry.identity.oracleId] : [])),
  );
  const projectedManaValues = new Map(
    activeFacts.state === "available"
      ? activeFacts.projections.map(
          (projection) => [projection.oracleId, projection.companionPredicateInputs.manaValue] as const,
        )
      : [],
  );
  // The card menu reads the same source-backed Commander eligibility the deck
  // validator uses, so a missing projection stays unknown instead of "not a commander".
  const projectedCommanderEligibility = new Map(
    activeFacts.state === "available"
      ? activeFacts.projections.map(
          (projection) =>
            [projection.oracleId, commanderCardFactsFromCatalogProjection(projection).commanderEligibility] as const,
        )
      : [],
  );
  const oracleStatement = catalog.sqlite.prepare(`
    WITH selected_faces AS MATERIALIZED (SELECT * FROM card_faces WHERE oracle_id = ?)
    SELECT o.color_identity_json, o.mana_value, o.mana_value_state, o.mana_value_reason, f.facts_json
    FROM oracle_cards o
    JOIN source_snapshots source ON source.id = o.source_snapshot_id AND source.status = 'active'
    LEFT JOIN selected_faces f ON f.oracle_id = o.oracle_id
    WHERE o.oracle_id = ?
    ORDER BY f.face_index
  `);
  const flavorNameColumn = catalog.sqlite
    .prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'flavor_name'")
    .get()
    ? "p.flavor_name"
    : "NULL";
  const printingStatement = catalog.sqlite.prepare(`
      SELECT p.set_code, p.rarity, p.rarity_state, ${flavorNameColumn} AS flavor_name
      FROM printings p JOIN source_snapshots source ON source.id = p.source_snapshot_id AND source.status = 'active'
      WHERE p.printing_id = ? AND p.oracle_id = ? AND instr(p.games_json, '"paper"') > 0
    `);
  // One batched query per kind (exact printing, illustrative art) for the whole deck, not one per entry.
  const exactArt = readDeckArt(
    catalog,
    "exact",
    entries.flatMap((entry) =>
      entry.identity.state === "known" && entry.printing.state === "printing" ? [entry.printing.printingId] : [],
    ),
  );
  const illustrativeArt = readDeckArt(
    catalog,
    illustrativeOrder,
    entries.flatMap((entry) =>
      entry.identity.state === "known" && entry.printing.state !== "printing" ? [entry.identity.oracleId] : [],
    ),
  );
  const facts = entries.map((entry) => {
    if (entry.identity.state !== "known")
      return {
        entryId: entry.entryId,
        manaValue: unknown("unresolved"),
        type: unknown("unresolved"),
        colors: unknown("unresolved"),
        rarity: unknown("unresolved"),
        set: unknown("unresolved"),
        manaCost: unknown("unresolved"),
        art: unknown("unresolved"),
        commanderEligibility: unknown("unresolved"),
      };
    const oracle = oracleStatement.all(entry.identity.oracleId, entry.identity.oracleId) as Array<{
      color_identity_json: string;
      mana_value: number | null;
      mana_value_state: string;
      mana_value_reason: string | null;
      facts_json: string | null;
    }>;
    const faceData = oracle.flatMap((row) => {
      if (!row.facts_json) return [];
      try {
        const face = JSON.parse(row.facts_json) as {
          typeLine?: { state?: string; value?: string };
          manaCost?: { state?: string; value?: string };
          oracleText?: { state?: string; value?: string };
        };
        return [
          {
            typeLine: face.typeLine?.state === "known" ? face.typeLine.value : undefined,
            manaCost: face.manaCost?.state === "known" ? face.manaCost.value : undefined,
            oracleText: face.oracleText?.state === "known" ? face.oracleText.value : undefined,
          },
        ];
      } catch {
        return [];
      }
    });
    const faceTypes = faceData.flatMap((face) => (face.typeLine ? [face.typeLine] : []));
    const faceCosts = faceData.map((face) => face.manaCost);
    const typeLine =
      oracle.length > 0 && faceTypes.length === oracle.length ? [...new Set(faceTypes)].join(" // ") : "";
    const role =
      tags !== undefined && typeLine
        ? deckRole(
            entry.identity.oracleId,
            typeLine,
            faceData
              .map((face) => face.oracleText)
              .filter(Boolean)
              .join("\n"),
            tags,
          )
        : undefined;
    const colorJson = oracle[0]?.color_identity_json;
    let colors: string[] | null = null;
    if (colorJson) {
      try {
        colors = JSON.parse(colorJson) as string[];
      } catch {
        colors = null;
      }
    }
    let rarity: { state: "known"; value: string } | { state: "unknown"; reason: string } = unknown("not-provided");
    let set: { state: "known"; value: string } | { state: "unknown"; reason: string } = unknown("not-provided");
    let displayName: string | undefined;
    if (entry.printing.state === "printing") {
      const printing = printingStatement.get(entry.printing.printingId, entry.identity.oracleId) as
        | { set_code: string; rarity: string | null; rarity_state: string; flavor_name: string | null }
        | undefined;
      if (printing) {
        set = { state: "known", value: printing.set_code };
        rarity =
          printing.rarity_state === "known" && printing.rarity
            ? { state: "known", value: printing.rarity }
            : unknown("not-in-source");
        displayName = printing.flavor_name ?? undefined;
      }
    }
    const exactPrinting = entry.printing.state === "printing";
    const artRow =
      entry.printing.state === "printing"
        ? exactArt.get(entry.printing.printingId)
        : illustrativeArt.get(entry.identity.oracleId);
    // An exact printing must belong to the entry's Oracle card, as the per-entry query required.
    const artMatches = artRow && (!exactPrinting || artRow.oracle_id === entry.identity.oracleId);
    const art =
      artRow && artMatches
        ? {
            state: "known" as const,
            printingId: artRow.printing_id,
            faceIndex: artRow.face_index,
            setCode: artRow.set_code,
            collectorNumber: artRow.collector_number,
            rarity:
              artRow.rarity_state === "known" && artRow.rarity
                ? { state: "known" as const, value: artRow.rarity }
                : unknown(
                    (artRow.rarity_reason as
                      | "not-provided"
                      | "not-in-source"
                      | "not-applicable"
                      | "unresolved"
                      | null) ?? "not-in-source",
                  ),
            previewKind: exactPrinting ? ("assigned" as const) : ("illustrative" as const),
            smallImage: artRow.small_image === 1,
          }
        : unknown("not-in-source");
    const projectedManaValue = projectedManaValues.get(entry.identity.oracleId);
    const projectedEligibility = projectedCommanderEligibility.get(entry.identity.oracleId);
    const catalogManaValue =
      oracle[0]?.mana_value_state === "known" && oracle[0].mana_value !== null
        ? { state: "known" as const, value: oracle[0].mana_value }
        : undefined;
    const joinedManaCost = joinManaCostFaces(faceCosts);
    const manaCost =
      oracle.length > 0 &&
      faceData.length === oracle.length &&
      (joinedManaCost !== "" || faceCosts.every((cost) => cost !== undefined))
        ? { state: "known" as const, value: joinedManaCost }
        : unknown("not-in-source");
    return {
      entryId: entry.entryId,
      ...(displayName ? { displayName } : {}),
      ...(role ? { role } : {}),
      manaValue:
        projectedManaValue?.state === "known"
          ? projectedManaValue
          : (catalogManaValue ??
            unknown(
              (projectedManaValue?.state === "unknown"
                ? projectedManaValue.reason
                : (oracle[0]?.mana_value_reason as
                    | "not-provided"
                    | "not-in-source"
                    | "not-applicable"
                    | "unresolved"
                    | null)) ?? "not-in-source",
            )),
      type: typeLine ? { state: "known" as const, value: typeLine } : unknown("not-in-source"),
      colors: colors ? { state: "known" as const, value: colors } : unknown("not-in-source"),
      rarity,
      set,
      manaCost,
      art,
      commanderEligibility: projectedEligibility?.state === "known" ? projectedEligibility : unknown("not-in-source"),
    };
  });
  return deckEntryCatalogFactsResponseSchema.shape.facts.parse(facts);
}

type DeckArtRow = {
  oracle_id: string;
  printing_id: string;
  set_code: string;
  collector_number: string;
  rarity: string | null;
  rarity_state: string;
  rarity_reason: string | null;
  face_index: number;
  small_image: number;
};

/**
 * The best paper printing image per wanted key: exact printing ids, or Oracle ids (English), a sharp picture first and
 * then the newest printing or the order the Cards tab picks its tile.
 */
export function readDeckArt(
  catalog: DatabaseConnection,
  pick: "exact" | "newest" | "cards-tab",
  keys: readonly string[],
): Map<string, DeckArtRow> {
  const exact = pick === "exact";
  const result = new Map<string, DeckArtRow>();
  if (keys.length === 0) return result;
  const faceOrder = "CASE WHEN image.face_index = -1 THEN 0 ELSE image.face_index + 1 END";
  const keyColumn = exact ? "p.printing_id" : "p.oracle_id";
  const rows = catalog.sqlite
    .prepare(`
      WITH selected_printings AS MATERIALIZED (
        SELECT * FROM printings p
        WHERE ${keyColumn} IN (SELECT value FROM json_each(?)) AND instr(p.games_json, '"paper"') > 0
          ${exact ? "" : "AND p.language = 'en'"} ${pick === "cards-tab" ? `AND ${notFrontCard("p")}` : ""}
      ), selected_images AS MATERIALIZED (
        SELECT * FROM printing_images
        WHERE printing_id IN (SELECT printing_id FROM selected_printings)
          AND (
            (small_uri_state = 'known' AND small_uri IS NOT NULL)
            OR (normal_uri_state = 'known' AND normal_uri IS NOT NULL)
          )
      )
      SELECT * FROM (
        SELECT p.oracle_id, p.printing_id, p.set_code, p.collector_number, p.rarity, p.rarity_state, p.rarity_reason,
          image.face_index,
          CASE WHEN image.small_uri_state = 'known' AND image.small_uri IS NOT NULL THEN 1 ELSE 0 END AS small_image,
          ROW_NUMBER() OVER (
            PARTITION BY ${keyColumn}
            ORDER BY ${
              pick === "cards-tab"
                ? `${sharpPictureFirst("p")}, CASE WHEN p.released_at_state = 'known' THEN 0 ELSE 1 END, p.released_at, p.set_code,
                   p.collector_number, p.printing_id, ${faceOrder}`
                : `${exact ? "" : `${sharpPictureFirst("p")}, `}${faceOrder}, p.released_at DESC, p.set_code COLLATE NOCASE, p.collector_number COLLATE NOCASE,
                   p.printing_id`
            }
          ) AS art_rank
        FROM selected_printings p
        JOIN source_snapshots source ON source.id = p.source_snapshot_id AND source.status = 'active'
        JOIN selected_images image ON image.printing_id = p.printing_id
      ) WHERE art_rank = 1
    `)
    .all(JSON.stringify([...new Set(keys)])) as Array<DeckArtRow & { art_rank: number }>;
  for (const row of rows) result.set(exact ? row.printing_id : row.oracle_id, row);
  return result;
}
