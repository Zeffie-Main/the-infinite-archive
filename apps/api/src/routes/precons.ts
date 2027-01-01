import { createHash, randomUUID } from "node:crypto";
import {
  buildPreconCopyDocument,
  type CatalogReviewBinding,
  type CatalogUserWritePlan,
  CatalogUserWriteError,
  createDeck,
  exportDeckCsv,
  exportManaBoxDeckText,
  type DatabaseConnection,
  getDeckTokenRelations,
  loadPreconDirectory,
  PreconCopyRefusedError,
  prepareDeckUserWrite,
} from "@mtg-tool/data";
import { deckIdSchema, deckVersionIdSchema, type PreconFactsResponse, type PreconListItem } from "@mtg-tool/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { readDeckRoleTags } from "../deck-kit/deck-roles.js";
import { PreviewCache } from "../preview-cache.js";
import { deckEntryFactsResponse } from "./decks.js";
import { safeErrorMessage } from "./shared.js";

interface PreconsDeps {
  catalogForRequest: (request: FastifyRequest) => DatabaseConnection | undefined;
  projectionPath?: string;
  deckKitCardDataDir?: string;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  now: () => Date;
}

/**
 * Precon reads are derived only from the immutable projection and the active
 * catalog, so the verified read identity plus the connection's commit counter
 * and the projected deck id are the whole cache key (the same shape as the
 * deck-facts key).
 */
function preconCacheKey(
  deps: PreconsDeps,
  request: FastifyRequest,
  catalog: DatabaseConnection,
  ...parts: string[]
): string {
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
  return JSON.stringify([catalogIdentity, catalog.sqlite.pragma("data_version", { simple: true }), ...parts]);
}

/** The guarded deck write accepts exact foil only when the catalog lists it for that printing. */
function foilFinishPrintings(catalog: DatabaseConnection, printingIds: readonly string[]): Set<string> {
  const ids = [...new Set(printingIds)];
  if (ids.length === 0) return new Set();
  const rows = catalog.sqlite
    .prepare(
      `SELECT printing_id FROM printing_finishes
       WHERE finish = 'foil' AND printing_id IN (${ids.map(() => "?").join(",")})`,
    )
    .pluck()
    .all(...ids) as string[];
  return new Set(rows);
}

export function registerPreconsRoutes(app: FastifyInstance, deps: PreconsDeps): void {
  let directory: ReturnType<typeof loadPreconDirectory> | undefined;
  const read = () => (directory ??= loadPreconDirectory(deps.projectionPath));
  const options = { config: { splitStore: "read" as const }, exposeHeadRoute: false };
  const listCache = new PreviewCache<PreconListItem[]>((precons) => precons, {
    maxEntries: 2,
    ttlMilliseconds: 24 * 60 * 60 * 1000,
  });
  // The projection is immutable, so a precon's detail and facts only change
  // with the catalog snapshot; facts reuse the detail instead of re-reading it.
  type PreconDetail = NonNullable<ReturnType<ReturnType<typeof loadPreconDirectory>["detail"]>>;
  const detailCache = new PreviewCache<PreconDetail>((precon) => precon, {
    maxEntries: 256,
    ttlMilliseconds: 24 * 60 * 60 * 1000,
  });
  const factsCache = new PreviewCache<PreconFactsResponse>((response) => response, {
    maxEntries: 256,
    ttlMilliseconds: 24 * 60 * 60 * 1000,
  });
  const cachedDetail = (catalog: DatabaseConnection, request: FastifyRequest, preconId: string) => {
    const cacheKey = preconCacheKey(deps, request, catalog, preconId);
    let precon = detailCache.get(cacheKey);
    if (!precon) {
      precon = read().detail(catalog, preconId);
      if (precon) detailCache.set(cacheKey, precon);
    }
    return { cacheKey, precon };
  };

  app.get("/api/precons", options, async (request, reply) => {
    const catalog = deps.catalogForRequest(request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const cacheKey = preconCacheKey(deps, request, catalog);
    let precons = listCache.get(cacheKey);
    if (!precons) {
      precons = read().list(catalog);
      listCache.set(cacheKey, precons);
    }
    return { precons };
  });

  app.get<{ Params: { preconId: string } }>("/api/precons/:preconId", options, async (request, reply) => {
    const catalog = deps.catalogForRequest(request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const { precon } = cachedDetail(catalog, request, request.params.preconId);
    if (!precon) return reply.code(404).send({ error: "Precon not found" });
    return precon;
  });

  const buildReadDocument = (catalog: DatabaseConnection, precon: PreconDetail) => {
    const foilPrintings = foilFinishPrintings(
      catalog,
      [...precon.commanders, ...precon.mainBoard].flatMap((entry) =>
        entry.foil === true && entry.identity === "known" ? [entry.printingId] : [],
      ),
    );
    let index = 0;
    const id = () => {
      const bytes = createHash("sha256").update(`${precon.id}:${index++}`).digest();
      bytes[6] = (bytes[6]! & 15) | 64;
      bytes[8] = (bytes[8]! & 63) | 128;
      const hex = bytes.subarray(0, 16).toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
    const { document } = buildPreconCopyDocument(
      precon,
      {
        deckId: deckIdSchema.parse(id()),
        versionId: deckVersionIdSchema.parse(id()),
        createdAt: "2000-01-01T00:00:00.000Z",
        createEntryId: id,
        createUnresolvedId: id,
      },
      (printingId) => foilPrintings.has(printingId),
    );
    return document;
  };

  app.get<{ Params: { preconId: string } }>("/api/precons/:preconId/facts", options, async (request, reply) => {
    const catalog = deps.catalogForRequest(request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const { cacheKey, precon } = cachedDetail(catalog, request, request.params.preconId);
    if (!precon) return reply.code(404).send({ error: "Precon not found" });
    const { key: roleTagsKey, tags } = await readDeckRoleTags(deps.deckKitCardDataDir);
    const factsKey = JSON.stringify([cacheKey, roleTagsKey]);
    const cached = factsCache.get(factsKey);
    if (cached) return cached;
    try {
      const entries = buildReadDocument(catalog, precon).version.entries;
      const oracleIds = [
        ...new Set(
          entries.flatMap((entry) =>
            (entry.board === "commander" || entry.board === "mainboard") && entry.identity.state === "known"
              ? [entry.identity.oracleId]
              : [],
          ),
        ),
      ].sort();
      const tokens = precon.tokens.length ? [] : getDeckTokenRelations(catalog, oracleIds);
      const response: PreconFactsResponse = {
        entries,
        facts: deckEntryFactsResponse(catalog, entries, "newest", tags),
        tokens,
      };
      factsCache.set(factsKey, response);
      return response;
    } catch (error) {
      if (error instanceof PreconCopyRefusedError)
        return reply.code(422).send({ error: error.message, code: error.code });
      throw error;
    }
  });

  app.get<{ Params: { preconId: string }; Querystring: { format?: string; includePrintings?: string } }>(
    "/api/precons/:preconId/export",
    options,
    async (request, reply) => {
      const catalog = deps.catalogForRequest(request);
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const { format, includePrintings } = request.query;
      if (
        (format !== "txt" && format !== "csv") ||
        (includePrintings !== undefined && includePrintings !== "true" && includePrintings !== "false")
      )
        return reply.code(400).send({ error: "Invalid export options" });
      const precon = read().detail(catalog, request.params.preconId);
      if (!precon) return reply.code(404).send({ error: "Precon not found" });
      try {
        const document = buildReadDocument(catalog, precon);
        const options = { includePrintings: includePrintings !== "false" };
        const content =
          format === "txt"
            ? exportManaBoxDeckText(catalog, document, options)
            : exportDeckCsv(catalog, document, options);
        return reply
          .header("content-type", format === "txt" ? "text/plain; charset=utf-8" : "text/csv; charset=utf-8")
          .send(content);
      } catch (error) {
        return reply.code(error instanceof PreconCopyRefusedError ? 422 : 409).send({ error: safeErrorMessage(error) });
      }
    },
  );

  app.post<{ Params: { preconId: string } }>(
    "/api/precons/:preconId/copy",
    { config: { splitStore: "write" }, exposeHeadRoute: false },
    async (request, reply) => {
      const catalog = deps.catalogForRequest(request);
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      const precon = read().detail(catalog, request.params.preconId);
      if (!precon) return reply.code(404).send({ error: "Precon not found" });
      const createdAt = deps.now().toISOString();
      const foilPrintings = foilFinishPrintings(
        catalog,
        [...precon.commanders, ...precon.mainBoard].flatMap((entry) =>
          entry.foil === true && entry.identity === "known" ? [entry.printingId] : [],
        ),
      );
      let copied: ReturnType<typeof buildPreconCopyDocument>;
      try {
        copied = buildPreconCopyDocument(
          precon,
          {
            deckId: deckIdSchema.parse(randomUUID()),
            versionId: deckVersionIdSchema.parse(randomUUID()),
            createdAt,
            createEntryId: randomUUID,
            createUnresolvedId: randomUUID,
          },
          (printingId) => foilPrintings.has(printingId),
        );
      } catch (error) {
        if (error instanceof PreconCopyRefusedError)
          return reply.code(422).send({ error: error.message, code: error.code });
        throw error;
      }
      try {
        const saved = deps.applyCatalogUserWrite
          ? await deps.applyCatalogUserWrite(
              request,
              deps.catalogReviewForRequest?.(request),
              prepareDeckUserWrite(catalog, copied.document),
            )
          : createDeck(catalog, copied.document);
        return reply.code(201).send({ deckId: saved.deckId, copied: copied.copied, unresolved: copied.unresolved });
      } catch (error) {
        return reply
          .code(error instanceof CatalogUserWriteError ? error.status : 400)
          .send({ error: safeErrorMessage(error) });
      }
    },
  );
}
