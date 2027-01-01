import { randomUUID } from "node:crypto";
import {
  cardVersionFacts,
  CatalogUserWriteError,
  type CatalogReviewBinding,
  type CatalogUserWritePlan,
  CollectionStoreError,
  type DatabaseConnection,
  editedWishlistItem,
  exportWishlistCsv,
  exportWishlistText,
  getWantedPrices,
  getWishlist,
  hasWishlistLists,
  listWishlists,
  prepareWishlistUserWrite,
  readOwnedCountsByOracle,
  requireWishlist,
  requireWishlistItem,
  type WishlistChange,
  type WishlistPrintingLabels,
  WishlistWriteError,
  writeWishlist,
} from "@mtg-tool/data";
import {
  formatBinderCoverImage,
  paperRefusal,
  type WishlistDocument,
  type WishlistItem,
  type WishlistListResponse,
  type WishlistResponse,
  type WishlistSummary,
  wishlistAddItemRequestSchema,
  wishlistCreateRequestSchema,
  wishlistDeckEntry,
  wishlistEditItemRequestSchema,
  wishlistGotItemRequestSchema,
  wishlistListResponseSchema,
  wishlistRemoveRequestSchema,
  wishlistResponseSchema,
  wishlistUpdateRequestSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { decimalAmount, decimalUnits, deckEntryFactsResponse, readDeckArt } from "./decks.js";
import { isStorageFullError, safeErrorMessage, STORAGE_FULL_RESPONSE } from "./shared.js";

/**
 * Two stores, one set of routes. The single-file store writes directly. The verified split store reads the
 * wishlist facet through the request's lease and writes only through a sealed, review-bound user-write plan;
 * a split store without the wishlist tables answers 503 until its one-time upgrade is installed.
 */
export interface WishlistDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  catalogAfterWriteForRequest?: (request: FastifyRequest) => Promise<DatabaseConnection | undefined>;
  now: () => Date;
}

const exportQuery = z.strictObject({ format: z.enum(["txt", "csv"]) });
const listParams = z.object({ wishlistId: z.uuid() });
const itemParams = listParams.extend({ itemId: z.uuid() });

function printingLabels(catalog: DatabaseConnection, items: readonly WishlistItem[]): WishlistPrintingLabels {
  const labels = new Map<string, { setCode: string; collectorNumber: string }>();
  const statement = catalog.sqlite.prepare("SELECT set_code, collector_number FROM printings WHERE printing_id=?");
  for (const id of new Set(items.flatMap((item) => item.printingId ?? []))) {
    const row = statement.get(id) as { set_code: string; collector_number: string } | undefined;
    if (row) labels.set(id, { setCode: row.set_code, collectorNumber: row.collector_number });
  }
  return labels;
}

function summary(catalog: DatabaseConnection, { items, ...list }: WishlistDocument): WishlistSummary {
  const prices = getWantedPrices(catalog, items);
  const known = prices.flatMap((price, index) =>
    price === undefined ? [] : [decimalUnits(price) * BigInt(items[index]!.quantity)],
  );
  return {
    ...list,
    entries: items.length,
    copies: items.reduce((total, item) => total + item.quantity, 0),
    value: {
      currency: "USD",
      amount: items.length && !known.length ? null : decimalAmount(known.reduce((total, price) => total + price, 0n)),
      unknownPrices: items.length - known.length,
    },
  };
}

const detail = (catalog: DatabaseConnection, list: WishlistDocument): WishlistResponse => ({
  ...summary(catalog, list),
  items: list.items,
  printingLabels: Object.fromEntries(printingLabels(catalog, list.items)),
  facts: deckEntryFactsResponse(catalog, list.items.map(wishlistDeckEntry), "cards-tab") as WishlistResponse["facts"],
  owned: Object.fromEntries(
    readOwnedCountsByOracle(
      catalog,
      list.items.map((item) => item.oracleId),
    ),
  ),
});

/** Every list as its box shows it; the art of all lists comes from one read per kind of key. */
function boxes(catalog: DatabaseConnection): WishlistListResponse["wishlists"] {
  const lists = listWishlists(catalog);
  const items = lists.filter((list) => !list.coverImage).flatMap((list) => list.items);
  const exact = readDeckArt(
    catalog,
    "exact",
    items.flatMap((item) => item.printingId ?? []),
  );
  const any = readDeckArt(
    catalog,
    "cards-tab",
    items.flatMap((item) => (item.printingId ? [] : item.oracleId)),
  );
  return lists.map((list) => {
    const art = list.coverImage
      ? undefined
      : list.items.map((item) => (item.printingId ? exact.get(item.printingId) : any.get(item.oracleId))).find(Boolean);
    return {
      ...summary(catalog, list),
      fallbackImage: art
        ? formatBinderCoverImage({ printingId: art.printing_id, faceIndex: art.face_index, size: "normal" })
        : null,
    };
  });
}

/** A printing must be of the card, and a finish must be one the printing (or any printing of the card) has. */
function requirePrinting(
  catalog: DatabaseConnection,
  { oracleId, printingId, finish }: Pick<WishlistItem, "oracleId" | "printingId" | "finish">,
): void {
  if (
    printingId !== null &&
    !catalog.sqlite.prepare("SELECT 1 FROM printings WHERE printing_id=? AND oracle_id=?").get(printingId, oracleId)
  )
    throw new WishlistWriteError("That printing is not of this card.", 400);
  if (
    finish !== null &&
    !catalog.sqlite
      .prepare(
        `SELECT 1 FROM printings p JOIN printing_finishes f ON f.printing_id=p.printing_id
         WHERE p.oracle_id=? AND f.finish=? AND p.printing_id=coalesce(?,p.printing_id) LIMIT 1`,
      )
      .get(oracleId, finish, printingId)
  )
    throw new WishlistWriteError(
      printingId === null ? "No printing of this card has that finish." : "That printing does not have that finish.",
      400,
    );
}

export function registerWishlistRoutes(app: FastifyInstance, deps: WishlistDeps) {
  const split = Boolean(deps.applyCatalogUserWrite);

  /** The store this request reads, or undefined after a 503. */
  function openStore(request: FastifyRequest, reply: FastifyReply): DatabaseConnection | undefined {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (catalog && (!split || hasWishlistLists(catalog.sqlite))) return catalog;
    reply.code(503).send({
      error: catalog
        ? "The wishlist is not installed in this store yet. It needs its one-time upgrade."
        : "Catalog unavailable",
    });
    return undefined;
  }
  /** What a split-store screen must echo back with its next write. */
  const review = (request: FastifyRequest) => {
    const catalogReview = split ? deps.catalogReviewForRequest?.(request) : undefined;
    return catalogReview ? { catalogReview } : {};
  };
  const notFound = { error: "Wishlist not found." };

  /** Checks and saves one change, then sends the saved list, or 204 after a deletion. */
  async function write(
    request: FastifyRequest,
    reply: FastifyReply,
    expectedCatalogReview: unknown,
    prepare: (catalog: DatabaseConnection) => WishlistChange,
    freshCatalog = false,
  ) {
    const catalog = openStore(request, reply);
    if (!catalog) return reply;
    try {
      const change = prepare(catalog);
      const now = deps.now().toISOString();
      const saved = split
        ? await deps.applyCatalogUserWrite!(
            request,
            expectedCatalogReview,
            prepareWishlistUserWrite(catalog, change, now),
          )
        : writeWishlist(catalog, change, now);
      // Card facts come from the lease that proved the write; the fresh lease then supplies the next review.
      if (!saved) return reply.code(204).send();
      let body: WishlistResponse;
      if (split && freshCatalog) {
        const after = await deps.catalogAfterWriteForRequest?.(request);
        if (!after) return reply.code(503).send({ error: "Catalog unavailable" });
        body = detail(after, saved);
      } else {
        body = detail(catalog, saved);
        if (split) await deps.catalogAfterWriteForRequest?.(request);
      }
      return wishlistResponseSchema.parse({ ...body, ...review(request) });
    } catch (error) {
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      if (error instanceof CatalogUserWriteError || error instanceof WishlistWriteError)
        return reply.code(error.status).send({ error: error.message });
      if (error instanceof CollectionStoreError) {
        if (error.code === "stale-source-head")
          return reply.code(409).send({ error: "A binder changed in another window. Try again." });
        if (error.code === "named-collection-not-found")
          return reply.code(404).send({ error: "That binder does not exist any more." });
        return reply.code(400).send({ error: error.message });
      }
      return reply.code(400).send({ error: safeErrorMessage(error) });
    }
  }

  app.get("/api/wishlists", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = openStore(request, reply);
    if (!catalog) return reply;
    return wishlistListResponseSchema.parse({
      wishlists: boxes(catalog),
      ...review(request),
    } satisfies WishlistListResponse);
  });

  app.get("/api/wishlists/:wishlistId", { config: { splitStore: "read" } }, async (request, reply) => {
    const params = listParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Wishlist ID is invalid" });
    const catalog = openStore(request, reply);
    if (!catalog) return reply;
    const list = getWishlist(catalog, params.data.wishlistId);
    if (!list) return reply.code(404).send(notFound);
    return wishlistResponseSchema.parse({ ...detail(catalog, list), ...review(request) });
  });

  app.get("/api/wishlists/:wishlistId/export", { config: { splitStore: "read" } }, async (request, reply) => {
    const params = listParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Wishlist ID is invalid" });
    const query = exportQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Choose txt or csv" });
    const catalog = openStore(request, reply);
    if (!catalog) return reply;
    const list = getWishlist(catalog, params.data.wishlistId);
    if (!list) return reply.code(404).send(notFound);
    const { format } = query.data;
    const result = (format === "csv" ? exportWishlistCsv : exportWishlistText)(
      list,
      printingLabels(catalog, list.items),
    );
    return (
      reply
        .header("content-type", format === "csv" ? "text/csv; charset=utf-8" : "text/plain; charset=utf-8")
        .header("x-mtg-tool-wishlist-revision", String(list.revision))
        // A list name can hold letters a plain header value cannot carry.
        .header(
          "content-disposition",
          `attachment; filename="wishlist.${format}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        )
        .send(result.content)
    );
  });

  app.post("/api/wishlists", { config: { splitStore: "write" } }, async (request, reply) => {
    const body = wishlistCreateRequestSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Wishlist request is invalid" });
    const { expectedCatalogReview, ...presentation } = body.data;
    return write(request, reply, expectedCatalogReview, () => ({
      type: "create",
      wishlistId: randomUUID(),
      ...presentation,
    }));
  });

  app.patch("/api/wishlists/:wishlistId", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = listParams.safeParse(request.params);
    const body = wishlistUpdateRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist request is invalid" });
    const { expectedCatalogReview, ...patch } = body.data;
    return write(request, reply, expectedCatalogReview, () => ({ type: "update", ...params.data, ...patch }));
  });

  app.delete("/api/wishlists/:wishlistId", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = listParams.safeParse(request.params);
    const body = wishlistRemoveRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist request is invalid" });
    const { expectedCatalogReview, expectedRevision } = body.data;
    return write(request, reply, expectedCatalogReview, () => ({ type: "delete", ...params.data, expectedRevision }));
  });

  app.post("/api/wishlists/:wishlistId/items", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = listParams.safeParse(request.params);
    const body = wishlistAddItemRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist card request is invalid" });
    const { expectedCatalogReview, ...entry } = body.data;
    return write(request, reply, expectedCatalogReview, (catalog) => {
      const change = { type: "add-item" as const, ...params.data, ...entry, itemId: randomUUID() };
      requireWishlist(catalog, change);
      const card = catalog.sqlite.prepare("SELECT name FROM oracle_cards WHERE oracle_id=?").get(entry.oracleId) as
        | { name: string }
        | undefined;
      if (!card) throw new WishlistWriteError("Card not found.", 404);
      const refusal = paperRefusal(cardVersionFacts(catalog, "oracle_id", [entry.oracleId]).get(entry.oracleId) ?? {});
      if (refusal) throw new WishlistWriteError(refusal, 400);
      requirePrinting(catalog, entry);
      return { ...change, name: card.name };
    });
  });

  app.patch("/api/wishlists/:wishlistId/items/:itemId", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = itemParams.safeParse(request.params);
    const body = wishlistEditItemRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist item request is invalid" });
    const { expectedCatalogReview, ...patch } = body.data;
    return write(request, reply, expectedCatalogReview, (catalog) => {
      const change = { type: "edit-item" as const, ...params.data, ...patch };
      const item = requireWishlistItem(requireWishlist(catalog, change), change.itemId);
      // A quantity or note stays editable when the saved printing has left the current card database.
      if (patch.printingId !== undefined || patch.finish !== undefined)
        requirePrinting(catalog, editedWishlistItem(item, change));
      return change;
    });
  });

  app.post(
    "/api/wishlists/:wishlistId/items/:itemId/got",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const params = itemParams.safeParse(request.params);
      const body = wishlistGotItemRequestSchema.safeParse(request.body);
      if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist item request is invalid" });
      const { expectedCatalogReview, ...details } = body.data;
      return write(
        request,
        reply,
        expectedCatalogReview,
        (catalog) => {
          const change = { type: "got-item" as const, ...params.data, ...details };
          const item = requireWishlistItem(requireWishlist(catalog, change), change.itemId);
          requirePrinting(catalog, {
            oracleId: item.oracleId,
            printingId: change.printingId,
            finish: change.finish,
          });
          return change;
        },
        true,
      );
    },
  );

  app.delete(
    "/api/wishlists/:wishlistId/items/:itemId",
    { config: { splitStore: "write" } },
    async (request, reply) => {
      const params = itemParams.safeParse(request.params);
      const body = wishlistRemoveRequestSchema.safeParse(request.body);
      if (!params.success || !body.success) return reply.code(400).send({ error: "Wishlist item request is invalid" });
      const { expectedCatalogReview, expectedRevision } = body.data;
      return write(request, reply, expectedCatalogReview, () => ({
        type: "remove-item",
        ...params.data,
        expectedRevision,
      }));
    },
  );
}
