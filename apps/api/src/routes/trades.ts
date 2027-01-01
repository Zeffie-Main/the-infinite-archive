import {
  CatalogUserWriteError,
  hasTradesTable,
  listTrades,
  prepareTradeUserWrite,
  readTrade,
  type TradeChange,
  TradeStoreError,
  writeTrade,
} from "@mtg-tool/data";
import { tradeCreateRequestSchema, tradeUpdateRequestSchema } from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { isStorageFullError, safeErrorMessage, STORAGE_FULL_RESPONSE } from "./shared.js";
import type { WishlistDeps } from "./wishlist.js";

type TradesDeps = Omit<WishlistDeps, "catalogAfterWriteForRequest">;
const paramsSchema = z.object({ tradeId: z.uuid() });
const invalidRequest = { error: "Trade request is invalid" };

export function registerTradeRoutes(app: FastifyInstance, deps: TradesDeps) {
  function openStore(request: FastifyRequest, reply: FastifyReply) {
    const store = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (store && hasTradesTable(store.sqlite)) return store;
    reply.code(503).send({
      error: store ? "Saved trades need a one-time store upgrade." : "Catalog unavailable",
    });
    return undefined;
  }

  async function write(request: FastifyRequest, reply: FastifyReply, change: TradeChange) {
    const store = openStore(request, reply);
    if (!store) return reply;
    try {
      const now = deps.now().toISOString();
      // Trades have no catalog inputs to review. Use the binding of this request's lease.
      const trade = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(
            request,
            deps.catalogReviewForRequest?.(request),
            prepareTradeUserWrite(store, change, now),
          )
        : writeTrade(store, change, now);
      return reply.code(change.type === "create" ? 201 : trade ? 200 : 204).send(trade);
    } catch (error) {
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      if (error instanceof CatalogUserWriteError || error instanceof TradeStoreError)
        return reply.code(error.status).send({ error: error.message });
      return reply.code(400).send({ error: safeErrorMessage(error) });
    }
  }

  app.get("/api/trades", { config: { splitStore: "read" } }, async (request, reply) => {
    const store = openStore(request, reply);
    return store ? { trades: listTrades(store) } : reply;
  });
  app.get("/api/trades/:tradeId", { config: { splitStore: "read" } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send(invalidRequest);
    const store = openStore(request, reply);
    if (!store) return reply;
    try {
      return readTrade(store, params.data.tradeId);
    } catch (error) {
      if (error instanceof TradeStoreError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });
  app.post("/api/trades", { config: { splitStore: "write" } }, async (request, reply) => {
    if (!tradeCreateRequestSchema.safeParse(request.body).success) return reply.code(400).send(invalidRequest);
    return write(request, reply, { type: "create" });
  });
  app.put("/api/trades/:tradeId", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const body = tradeUpdateRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send(invalidRequest);
    return write(request, reply, { type: "update", id: params.data.tradeId, ...body.data });
  });
  app.delete("/api/trades/:tradeId", { config: { splitStore: "write" } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send(invalidRequest);
    return write(request, reply, { type: "delete", id: params.data.tradeId });
  });
}
