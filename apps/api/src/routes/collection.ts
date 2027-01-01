import { CatalogUserWriteError, prepareCollectionUserWrite, type CatalogUserWritePlan } from "@mtg-tool/data";
import { Buffer } from "node:buffer";
import {
  type AvailableCommanderCatalogContext,
  type ApplyCollectionImportOptions,
  applyCollectionImport,
  assertPrimaryImportAllowed,
  CollectionStoreError,
  commanderFiltersFrom,
  commanderSelectionFromFilters,
  type DatabaseConnection,
  type CatalogReviewBinding,
  exportCurrentCollectionCsv,
  exportCurrentCollectionText,
  getCollectionHeadStatus,
  getCurrentCollectionLots,
  readCollectionHolders,
  getCollectionReviewPage,
  getCollectionSetProgressPage,
  previewCollectionImport,
  resolveCommanderCatalogContext,
} from "@mtg-tool/data";
import { type CollectionPrintingHolder, collectionExplorerFiltersSchema, oracleIdSchema } from "@mtg-tool/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { boundedInteger, COLLECTION_SOURCE, compactPreview, MAX_COLLECTION_BYTES, parseCorrections } from "./shared.js";

type PrintingCountsTotals = Map<
  string,
  {
    printingId: string;
    finish: string;
    quantity: number;
    holders: Map<string, CollectionPrintingHolder>;
  }
>;

const MAX_BATCH_ORACLE_IDS = 8;

function parseBatchOracleIds(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length > MAX_BATCH_ORACLE_IDS * 37 - 1) return null;
  const ids = value.split(",");
  if (ids.length > MAX_BATCH_ORACLE_IDS) return null;
  const seen = new Set<string>();
  for (const id of ids) {
    if (!oracleIdSchema.safeParse(id).success) return null;
    const key = id.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
  }
  return ids;
}

function collectPrintingCounts(catalog: DatabaseConnection, oracleIds: ReadonlySet<string>) {
  const holders = readCollectionHolders(catalog);
  const byOracle = new Map<string, PrintingCountsTotals>();
  for (const lot of getCurrentCollectionLots(catalog)) {
    const oracleId = lot.oracleId;
    if (!oracleId || !oracleIds.has(oracleId) || !lot.printingId || !lot.finish) continue;
    const holder = holders.get(lot.sourceNamespace);
    if (holder === "retired") continue;
    let totals = byOracle.get(oracleId);
    if (!totals) {
      totals = new Map();
      byOracle.set(oracleId, totals);
    }
    const key = `${lot.printingId}:${lot.finish}`;
    const total = totals.get(key) ?? {
      printingId: lot.printingId,
      finish: lot.finish,
      quantity: 0,
      holders: new Map<string, CollectionPrintingHolder>(),
    };
    const held = total.holders.get(lot.sourceNamespace) ?? {
      ...(holder ?? { kind: "binder" as const, collectionId: null, displayName: null }),
      quantity: 0,
    };
    held.quantity += lot.quantity;
    total.holders.set(lot.sourceNamespace, held);
    total.quantity += lot.quantity;
    totals.set(key, total);
  }
  return byOracle;
}

function serializePrintingCounts(totals: PrintingCountsTotals | undefined) {
  return [...(totals?.values() ?? [])].map((total) => ({ ...total, holders: [...total.holders.values()] }));
}

export interface CollectionDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  catalogAfterWriteForRequest?: (request: FastifyRequest) => Promise<DatabaseConnection | undefined>;
  now: () => Date;
}

export function registerCollectionRoutes(app: FastifyInstance, deps: CollectionDeps) {
  app.get("/api/collection", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      offset?: string;
      limit?: string;
      q?: string;
      setCode?: string;
      mode?: string;
      sort?: string;
      direction?: string;
      filters?: string;
    };
    if (query.q && query.q.length > 200) {
      return reply.code(400).send({ error: "Collection search must be 200 characters or fewer" });
    }
    if (query.setCode && !/^[a-z0-9]{1,20}$/i.test(query.setCode)) {
      return reply.code(400).send({ error: "Collection set code is invalid" });
    }
    let filters: unknown = [];
    if (query.filters) {
      if (query.filters.length > 8_000) return reply.code(400).send({ error: "Collection filters are too large" });
      try {
        filters = JSON.parse(query.filters);
      } catch {
        return reply.code(400).send({ error: "Collection filters must be valid JSON" });
      }
    }
    const parsedFilters = collectionExplorerFiltersSchema.safeParse(filters);
    if (!parsedFilters.success) {
      return reply.code(400).send({ error: "Collection filters are invalid" });
    }
    let commanderContext: AvailableCommanderCatalogContext | undefined;
    try {
      const selection = commanderSelectionFromFilters(commanderFiltersFrom(parsedFilters.data));
      if (selection) {
        const resolved = resolveCommanderCatalogContext(catalog, selection);
        if (resolved.state === "unavailable") {
          return reply.code(422).send({ error: resolved.detail, commanderContext: resolved });
        }
        commanderContext = resolved;
      }
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : "Commander filters are invalid",
      });
    }
    return getCollectionReviewPage(catalog, COLLECTION_SOURCE, {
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
      commanderContext,
    });
  });

  // Minimal read for app-wide surfaces: the active `primary-collection` head only.
  // It must stay cheap (one indexed row) so a page that never mounts Collection
  // can still enable or disable the CSV export truthfully.
  app.get("/api/collection/status", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    return getCollectionHeadStatus(catalog, COLLECTION_SOURCE);
  });

  // Owned copies per exact printing and finish for one card or a bounded batch, across every binder.
  app.get("/api/collection/printing-counts", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as { oracleId?: unknown; oracleIds?: unknown };
    if (query.oracleIds !== undefined) {
      if (query.oracleId !== undefined) {
        return reply.code(400).send({ error: "Use either oracleId or oracleIds, not both" });
      }
      const oracleIds = parseBatchOracleIds(query.oracleIds);
      if (!oracleIds) return reply.code(400).send({ error: "Oracle IDs must be 1 to 8 unique UUIDs" });
      const countsByOracle = collectPrintingCounts(catalog, new Set(oracleIds));
      return {
        results: oracleIds.map((oracleId) => ({
          oracleId,
          counts: serializePrintingCounts(countsByOracle.get(oracleId)),
        })),
      };
    }
    const { oracleId } = query;
    if (typeof oracleId !== "string" || !oracleId || oracleId.length > 100) {
      return reply.code(400).send({ error: "Oracle ID required" });
    }
    const countsByOracle = collectPrintingCounts(catalog, new Set([oracleId]));
    return { counts: serializePrintingCounts(countsByOracle.get(oracleId)) };
  });

  app.get("/api/collection/lots/:lotId", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const { lotId } = request.params as { lotId: string };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(lotId)) {
      return reply.code(400).send({ error: "Collection lot ID must be a UUID" });
    }
    const page = getCollectionReviewPage(catalog, COLLECTION_SOURCE, { lotId, limit: 1 });
    const item = page.items[0];
    if (!item) return reply.code(404).send({ error: "Collection lot not found in the active collection" });
    return { item };
  });

  app.get("/api/collection/sets", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      offset?: string;
      limit?: string;
      q?: string;
      sort?: string;
      direction?: string;
      hideUnowned?: string;
    };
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
    return getCollectionSetProgressPage(catalog, COLLECTION_SOURCE, {
      offset: boundedInteger(query.offset, 0, 1_000_000, 0),
      limit: boundedInteger(query.limit, 1, 120, 60),
      query: query.q,
      sort,
      direction: query.direction === "asc" ? "asc" : "desc",
      hideUnowned: query.hideUnowned === "1" || query.hideUnowned === "true",
    });
  });

  app.get("/api/collection/export.csv", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const format = (request.query as { format?: unknown }).format;
    if (format !== undefined && format !== "generic-collection-csv" && format !== "manabox-collection-csv") {
      return reply.code(400).send({ error: "Unknown collection export format" });
    }
    let exported: ReturnType<typeof exportCurrentCollectionCsv>;
    try {
      exported = exportCurrentCollectionCsv(catalog, COLLECTION_SOURCE, { format });
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "Collection export unavailable" });
    }
    const suffix = deps.now().toISOString().slice(0, 10);
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="mtg-collection-${suffix}.csv"`)
      .header("x-mtg-tool-export-rows", String(exported.rows))
      .header("x-mtg-tool-export-quantity", String(exported.quantity))
      .header("x-mtg-tool-export-format", exported.format)
      .send(exported.content);
  });

  app.get("/api/collection/export.txt", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (Object.keys(request.query as Record<string, unknown>).length > 0) {
      return reply.code(400).send({ error: "Invalid collection text export query" });
    }
    let exported: ReturnType<typeof exportCurrentCollectionText>;
    try {
      exported = exportCurrentCollectionText(catalog, COLLECTION_SOURCE);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "Collection export unavailable" });
    }
    const suffix = deps.now().toISOString().slice(0, 10);
    return reply
      .header("content-type", "text/plain; charset=utf-8")
      .header("content-disposition", `attachment; filename="mtg-collection-${suffix}.txt"`)
      .header("x-mtg-tool-export-rows", String(exported.rows))
      .header("x-mtg-tool-export-quantity", String(exported.quantity))
      .header("x-mtg-tool-export-format", exported.format)
      .send(exported.content);
  });

  // Destination-free read used by the import sheet's OK step. It validates and
  // resolves the same file as preview but never addresses or requires Main, so a
  // named import still validates after the primary collection is retired.
  app.post("/api/collection/import/validate", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const body = request.body as { csv?: unknown; format?: unknown; corrections?: unknown } | null;
    if (!body || typeof body.csv !== "string") {
      return reply.code(400).send({ error: "A CSV file is required" });
    }
    if (Buffer.byteLength(body.csv, "utf8") > MAX_COLLECTION_BYTES) {
      return reply.code(413).send({ error: "Collection CSV must be 25 MiB or smaller" });
    }
    const format =
      body.format === undefined || body.format === "auto"
        ? "auto"
        : body.format === "manabox-collection-csv" || body.format === "generic-collection-csv"
          ? body.format
          : undefined;
    if (!format) return reply.code(400).send({ error: "Unknown collection format" });
    const corrections = parseCorrections(body.corrections);
    if (!corrections) return reply.code(400).send({ error: "Invalid printing corrections" });
    return compactPreview(previewCollectionImport(catalog, body.csv, { format, corrections }), null);
  });

  app.post("/api/collection/import/preview", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const body = request.body as { csv?: unknown; format?: unknown; corrections?: unknown } | null;
    if (!body || typeof body.csv !== "string") {
      return reply.code(400).send({ error: "A CSV file is required" });
    }
    if (Buffer.byteLength(body.csv, "utf8") > MAX_COLLECTION_BYTES) {
      return reply.code(413).send({ error: "Collection CSV must be 25 MiB or smaller" });
    }
    const format =
      body.format === undefined || body.format === "auto"
        ? "auto"
        : body.format === "manabox-collection-csv" || body.format === "generic-collection-csv"
          ? body.format
          : undefined;
    if (!format) return reply.code(400).send({ error: "Unknown collection format" });
    const corrections = parseCorrections(body.corrections);
    if (!corrections) return reply.code(400).send({ error: "Invalid printing corrections" });
    try {
      assertPrimaryImportAllowed(catalog, COLLECTION_SOURCE);
    } catch (error) {
      if (error instanceof CollectionStoreError)
        return reply.code(409).send({ error: error.message, code: error.code });
      throw error;
    }
    const preview = previewCollectionImport(catalog, body.csv, { format, corrections });
    const current = getCollectionReviewPage(catalog, COLLECTION_SOURCE, { limit: 1 });
    const binding = deps.catalogReviewForRequest?.(request);
    return {
      ...compactPreview(preview, current.activeSnapshotId),
      ...(binding ? { expectedCatalogReview: binding } : {}),
    };
  });

  app.post("/api/collection/import/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const body = request.body as {
      expectedCatalogReview?: unknown;
      csv?: unknown;
      format?: unknown;
      contentSha256?: unknown;
      expectedActiveSnapshotId?: unknown;
      acknowledgeWarnings?: unknown;
      corrections?: unknown;
    } | null;
    if (!body || typeof body.csv !== "string" || typeof body.contentSha256 !== "string") {
      return reply.code(400).send({ error: "A reviewed CSV and content hash are required" });
    }
    if (Buffer.byteLength(body.csv, "utf8") > MAX_COLLECTION_BYTES) {
      return reply.code(413).send({ error: "Collection CSV must be 25 MiB or smaller" });
    }
    const format =
      body.format === "manabox-collection-csv" || body.format === "generic-collection-csv"
        ? body.format
        : body.format === undefined || body.format === "auto"
          ? "auto"
          : undefined;
    if (!format) return reply.code(400).send({ error: "Unknown collection format" });
    const corrections = parseCorrections(body.corrections);
    if (!corrections) return reply.code(400).send({ error: "Invalid printing corrections" });
    try {
      const options: ApplyCollectionImportOptions = {
        sourceNamespace: COLLECTION_SOURCE,
        format,
        corrections,
        acknowledgeWarnings: body.acknowledgeWarnings === true,
        expectedActiveSnapshotId: body.expectedActiveSnapshotId as string | null | undefined,
      };
      const plan = deps.applyCatalogUserWrite ? prepareCollectionUserWrite(catalog, body.csv, options) : undefined;
      const reviewedHash =
        plan?.contentSha256 ?? previewCollectionImport(catalog, body.csv, { format, corrections }).contentSha256;
      if (reviewedHash !== body.contentSha256) {
        return reply.code(409).send({ error: "The selected file changed after preview; review it again" });
      }
      if (body.expectedActiveSnapshotId !== null && typeof body.expectedActiveSnapshotId !== "string") {
        return reply.code(400).send({ error: "The reviewed collection version is required; preview the file again" });
      }
      const report = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(request, body.expectedCatalogReview, plan!)
        : applyCollectionImport(catalog, body.csv, options);
      const after = deps.applyCatalogUserWrite ? await deps.catalogAfterWriteForRequest?.(request) : catalog;
      let collection: ReturnType<typeof getCollectionReviewPage> | null = null;
      // The write receipt remains successful if a later display read is unavailable.
      if (after) {
        try {
          collection = getCollectionReviewPage(after, COLLECTION_SOURCE);
        } catch (error) {
          if (!deps.applyCatalogUserWrite) throw error;
        }
      }
      return {
        state: report.state,
        snapshotId: report.snapshotId,
        contentSha256: report.contentSha256,
        sourceContentSha256: report.sourceContentSha256,
        rows: report.rows,
        quantity: report.quantity,
        collection,
        ...(!collection ? { collectionUnavailable: true } : {}),
      };
    } catch (error) {
      if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
      if (error instanceof CollectionStoreError) {
        const status = ["stale-source-head", "primary-collection-retired", "primary-import-needs-binder"].includes(
          error.code,
        )
          ? 409
          : 422;
        return reply.code(status).send({ error: error.message, code: error.code });
      }
      throw error;
    }
  });
}
