import { existsSync } from "node:fs";
import {
  type DatabaseConnection,
  getCollectionCardGroups,
  getCurrentCollectionLots,
  getPrintingBrowser,
  listNamedCollectionDestinations,
  listNamedCollectionOwnedCopies,
  NamedCollectionReadIntegrityError,
  openPriceHistory,
  readCollectionValueTrend,
  readOwnedPriceChanges,
  readPrintingPriceTrend,
  resolveNamedCollectionScope,
} from "@mtg-tool/data";
import { namedCollectionIdSchema } from "@mtg-tool/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { boundedInteger, COLLECTION_SOURCE } from "./shared.js";

export interface PriceHistoryDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  /** Undefined when the app runs without a legacy single-file database. */
  priceHistoryPath: string | undefined;
}

const CURRENCIES = new Set(["USD", "EUR"]);
const FINISHES = new Set(["nonfoil", "foil", "etched"]);

/** Reads the capture file when it exists; no capture yet is an empty trend, not an error. */
export function withHistory<T>(path: string, empty: T, read: (history: DatabaseConnection) => T): T {
  if (!existsSync(path)) return empty;
  const history = openPriceHistory(path, { readonly: true });
  try {
    return read(history);
  } finally {
    history.close();
  }
}

type CollectionValueLots = ReadonlyArray<{ printingId?: string; finish?: string; quantity: number }>;
type CollectionValueLotsResult =
  | { ok: true; lots: CollectionValueLots }
  | { ok: false; status: 400 | 404 | 503; body: Record<string, unknown> };

function valueLots(
  groups: ReadonlyArray<{ printingId: string | null; finish: string | null; quantity: number }>,
): CollectionValueLots {
  return groups.map(({ printingId, finish, quantity }) => ({
    ...(printingId ? { printingId } : {}),
    ...(finish ? { finish } : {}),
    quantity,
  }));
}

// The breakdown's own copy source: resolved named binders, or the legacy primary source without metadata.
function collectionValueLots(catalog: DatabaseConnection, collectionId: string | undefined): CollectionValueLotsResult {
  if (collectionId !== undefined) {
    const parsed = namedCollectionIdSchema.safeParse(collectionId);
    if (!parsed.success) return { ok: false, status: 400, body: { error: "collectionId must be a UUID" } };
    const scope = resolveNamedCollectionScope(catalog, parsed.data);
    if (scope.state === "unavailable")
      return {
        ok: false,
        status: 503,
        body: { error: "Named collection metadata is not available", code: scope.reason },
      };
    if (scope.state === "not-found") return { ok: false, status: 404, body: { error: "Named collection not found" } };
    return { ok: true, lots: valueLots(getCollectionCardGroups(catalog, [scope.sourceNamespace])) };
  }
  const listed = listNamedCollectionDestinations(catalog);
  if (listed.state === "unavailable") {
    return { ok: true, lots: getCurrentCollectionLots(catalog, COLLECTION_SOURCE) };
  }
  const namespaces: string[] = [];
  for (const destination of listed.destinations) {
    const scope = resolveNamedCollectionScope(catalog, destination.collectionId);
    if (scope.state === "unavailable")
      return {
        ok: false,
        status: 503,
        body: { error: "Named collection metadata is not available", code: scope.reason },
      };
    if (scope.state !== "available")
      return { ok: false, status: 503, body: { error: "Named collection metadata is inconsistent" } };
    namespaces.push(scope.sourceNamespace);
  }
  return { ok: true, lots: valueLots(getCollectionCardGroups(catalog, namespaces)) };
}

export function registerPriceHistoryRoutes(app: FastifyInstance, deps: PriceHistoryDeps) {
  app.get("/api/price-history/printings/:printingId", { config: { splitStore: "read" } }, async (request, reply) => {
    if (!deps.priceHistoryPath) return reply.code(503).send({ error: "Price history unavailable" });
    const { printingId } = request.params as { printingId: string };
    const query = request.query as { finish?: string; currency?: string; days?: string };
    const finish = query.finish ?? "nonfoil";
    const currency = (query.currency ?? "USD").toUpperCase();
    if (!/^[0-9a-f-]{36}$/.test(printingId))
      return reply.code(400).send({ error: "printingId must be a printing UUID" });
    if (!FINISHES.has(finish)) return reply.code(400).send({ error: "finish must be nonfoil, foil, or etched" });
    if (!CURRENCIES.has(currency)) return reply.code(400).send({ error: "currency must be USD or EUR" });
    const days = boundedInteger(query.days, 1, 3650, 90);
    return withHistory(deps.priceHistoryPath, { currency, finish, points: [] }, (history) =>
      readPrintingPriceTrend(history, { printingId, finish, currency, days }),
    );
  });

  app.get("/api/price-history/collection", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!deps.priceHistoryPath || !catalog) return reply.code(503).send({ error: "Price history unavailable" });
    const query = request.query as { currency?: string; days?: string; collectionId?: string };
    const currency = (query.currency ?? "USD").toUpperCase();
    if (!CURRENCIES.has(currency)) return reply.code(400).send({ error: "currency must be USD or EUR" });
    const days = boundedInteger(query.days, 1, 3650, 90);
    let lookup: CollectionValueLotsResult;
    try {
      lookup = collectionValueLots(catalog, query.collectionId);
    } catch (error) {
      if (error instanceof NamedCollectionReadIntegrityError)
        return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
      throw error;
    }
    if (!lookup.ok) return reply.code(lookup.status).send(lookup.body);
    return withHistory(deps.priceHistoryPath, { currency, points: [] }, (history) =>
      readCollectionValueTrend(history, { currency, lots: lookup.lots, days }),
    );
  });

  app.get("/api/price-history/owned-changes", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!deps.priceHistoryPath || !catalog) return reply.code(503).send({ error: "Price history unavailable" });
    const query = request.query as { limit?: string };
    const limit = boundedInteger(query.limit, 1, 20, 6);
    let owned: ReturnType<typeof listNamedCollectionOwnedCopies>;
    try {
      owned = listNamedCollectionOwnedCopies(catalog);
    } catch (error) {
      if (error instanceof NamedCollectionReadIntegrityError)
        return reply.code(503).send({ error: "Named collection metadata is inconsistent" });
      throw error;
    }
    if (owned.state === "unavailable")
      return reply.code(503).send({
        error: "Named collection metadata is not available",
        code: owned.reason,
      });
    const result = withHistory(deps.priceHistoryPath, { asOf: null, since: null, changes: [] }, (history) =>
      readOwnedPriceChanges(history, {
        copies: owned.copies,
        limit: Number.MAX_SAFE_INTEGER,
      }),
    );
    const changes: Array<{
      printingId: string;
      name: string;
      setCode: string;
      collectorNumber: string;
      finish: string;
      price: string;
      change: string;
    }> = [];
    for (const change of result.changes) {
      if (changes.length >= limit) break;
      const printing = getPrintingBrowser(
        catalog,
        { printingId: change.printingId },
        { exactPrintingOnly: true, languages: [] },
      );
      if (printing.state !== "resolved") continue;
      const variant = printing.variants.find((item) => item.printingId === change.printingId);
      if (!variant) continue;
      changes.push({
        printingId: change.printingId,
        name: variant.canonicalName,
        setCode: variant.setCode,
        collectorNumber: variant.collectorNumber,
        finish: change.finish,
        price: change.price,
        change: change.change,
      });
    }
    return { asOf: result.asOf, since: result.since, changes };
  });
}
