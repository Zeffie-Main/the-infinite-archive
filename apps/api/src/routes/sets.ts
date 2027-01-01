import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type BoosterFilterValue,
  getSetPrintingBrowserPage,
  listCatalogSets,
  searchCatalogSets,
  type DatabaseConnection,
  type SetPrintingSort,
} from "@mtg-tool/data";
import type { PriceBasis } from "@mtg-tool/shared";
import { boundedInteger, optionalNonNegativeInteger, PRICE_BASES } from "./shared.js";

const SET_PRINTING_SORTS = new Set<SetPrintingSort>(["number", "name", "price"]);
const BOOSTER_FILTER_VALUES = new Set<BoosterFilterValue>(["regular", "collector", "not-in-boosters", "unknown"]);

export interface SetsDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
}

export function registerSetsRoutes(app: FastifyInstance, deps: SetsDeps) {
  app.get("/api/sets/search", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as { q?: string; limit?: string };
    const term = query.q?.trim() ?? "";
    if (!term || term.length > 200) {
      return reply.code(400).send({ error: "Set search requires 1 through 200 characters" });
    }
    const requestedLimit = Number.parseInt(query.limit ?? "12", 10);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 12;
    return { query: term, matches: searchCatalogSets(catalog, term, { limit }) };
  });

  app.get("/api/sets", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      offset?: string;
      limit?: string;
      q?: string;
      sort?: string;
      direction?: string;
      releasedFrom?: string;
      releasedTo?: string;
      minimumPrintingCount?: string;
      maximumPrintingCount?: string;
    };
    if (query.q && query.q.length > 200) {
      return reply.code(400).send({ error: "Set filter must be 200 characters or fewer" });
    }
    for (const [label, value] of [
      ["releasedFrom", query.releasedFrom],
      ["releasedTo", query.releasedTo],
    ] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return reply.code(400).send({ error: `${label} must be a YYYY-MM-DD date` });
      }
    }
    const minimumPrintingCount = optionalNonNegativeInteger(query.minimumPrintingCount);
    const maximumPrintingCount = optionalNonNegativeInteger(query.maximumPrintingCount);
    if (minimumPrintingCount === "invalid" || maximumPrintingCount === "invalid") {
      return reply.code(400).send({ error: "Printing counts must be non-negative integers" });
    }
    const sort =
      query.sort === "name" || query.sort === "code" || query.sort === "release" || query.sort === "count"
        ? query.sort
        : "release";
    const direction = query.direction === "asc" ? "asc" : "desc";
    return listCatalogSets(catalog, {
      offset: boundedInteger(query.offset, 0, 100_000, 0),
      limit: boundedInteger(query.limit, 1, 120, 60),
      query: query.q,
      sort,
      direction,
      releasedFrom: query.releasedFrom,
      releasedTo: query.releasedTo,
      minimumPrintingCount: minimumPrintingCount ?? undefined,
      maximumPrintingCount: maximumPrintingCount ?? undefined,
    });
  });

  app.get("/api/sets/printings", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      setCode?: string;
      offset?: string;
      limit?: string;
      currency?: string;
      provider?: string;
      basis?: string;
      condition?: string;
      sort?: string;
      direction?: string;
      booster?: string;
    };
    const setCode = query.setCode?.trim() ?? "";
    if (!/^[a-z0-9]{1,20}$/i.test(setCode)) {
      return reply.code(400).send({ error: "A valid set code is required" });
    }
    const currency = (query.currency ?? "USD").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      return reply.code(400).send({ error: "Currency must be a three-letter code" });
    }
    const provider = query.provider?.trim().toLocaleLowerCase("en-US") || "scryfall";
    if (provider.length > 100) {
      return reply.code(400).send({ error: "Provider must be 100 characters or fewer" });
    }
    const basis = query.basis ?? "daily-estimate";
    if (!PRICE_BASES.has(basis as PriceBasis)) {
      return reply.code(400).send({ error: "Unknown price basis" });
    }
    const condition = query.condition?.trim() || null;
    if (condition && condition.length > 100) {
      return reply.code(400).send({ error: "Condition must be 100 characters or fewer" });
    }
    const sort = query.sort ?? "number";
    if (!SET_PRINTING_SORTS.has(sort as SetPrintingSort)) {
      return reply.code(400).send({ error: "Sort must be number, name or price" });
    }
    if (query.direction !== undefined && query.direction !== "asc" && query.direction !== "desc") {
      return reply.code(400).send({ error: "Direction must be asc or desc" });
    }
    const boosterValues = query.booster?.split(",") ?? [];
    if (!boosterValues.every((value) => BOOSTER_FILTER_VALUES.has(value as BoosterFilterValue))) {
      return reply.code(400).send({ error: "Booster must be regular, collector, not-in-boosters or unknown" });
    }
    const result = getSetPrintingBrowserPage(catalog, setCode, {
      offset: boundedInteger(query.offset, 0, 1_000_000, 0),
      limit: boundedInteger(query.limit, 1, 120, 60),
      comparison: { currency, provider, basis: basis as PriceBasis, condition },
      sort: sort as SetPrintingSort,
      ...(query.direction === undefined ? {} : { direction: query.direction }),
      boosters: boosterValues as BoosterFilterValue[],
    });
    if (result.state === "unresolved") return reply.code(404).send(result);
    return result;
  });
}
