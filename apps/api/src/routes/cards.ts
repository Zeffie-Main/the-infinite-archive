import {
  type AvailableCommanderCatalogContext,
  type CatalogSearchMatch,
  catalogManaCosts,
  commanderFiltersFrom,
  commanderSelectionFromFilters,
  type DatabaseConnection,
  getActiveCommanderRulesProfile,
  getDeckPrintingPicker,
  getDeckTokenRelations,
  getPrintingBrowser,
  listCatalogCardNames,
  listTokenPrintings,
  randomCatalogCard,
  readRulings,
  resolveCommanderCatalogContext,
  searchCatalog,
} from "@mtg-tool/data";
import {
  cardRandomResponseSchema,
  cardRulingsResponseSchema,
  catalogExplorerFiltersSchema,
  commanderCatalogContextResponseSchema,
  commanderCatalogSelectionSchema,
  deckPrintingOptionsResponseSchema,
  deckPrintingPickerQuerySchema,
  type DeckTokensResponse,
  type Finish,
  oracleIdSchema,
  type PriceBasis,
  printingBrowserTextFactsResponseSchema,
  printingIdSchema,
  tokenPrintingOptionsResponseSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { withAddPrinting } from "../deck-kit/default-printing.js";
import { boundedInteger, commaValues, PRICE_BASES } from "./shared.js";

export interface CardsDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  /** Runs a synchronous catalog-only read on the long-lived shared reader (statements planned once). */
  sharedCatalogRead?: <T>(request: FastifyRequest, read: (connection: DatabaseConnection) => T) => Promise<T>;
  rulingsPath?: string;
}

/** One batch may warm at most this many printings; the deck client chunks to 25. */
const MAX_BATCH_PRINTINGS = 100;

type PrintingComparisonQuery = {
  currency?: string;
  provider?: string;
  basis?: string;
  condition?: string;
};

function printingComparisonOptions(query: PrintingComparisonQuery) {
  const currency = (query.currency ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: "Currency must be a three-letter code" };
  const provider = query.provider?.trim().toLocaleLowerCase("en-US") || "scryfall";
  if (provider.length > 100) return { error: "Provider must be 100 characters or fewer" };
  const basis = query.basis ?? "daily-estimate";
  if (!PRICE_BASES.has(basis as PriceBasis)) return { error: "Unknown price basis" };
  const condition = query.condition?.trim() || null;
  if (condition && condition.length > 100) return { error: "Condition must be 100 characters or fewer" };
  return { options: { currency, provider, basis: basis as PriceBasis, condition } };
}

function withFlavorPrinting(
  catalog: DatabaseConnection,
  matches: ReturnType<typeof withAddPrinting<CatalogSearchMatch>>,
) {
  return matches.map((match) => {
    if (match.matchKind !== "printed" || !match.printingId) return match;
    const result = getPrintingBrowser(
      catalog,
      { printingId: match.printingId },
      { exactPrintingOnly: true, languages: [] },
    );
    if (result.state !== "resolved") return match;
    const variants = result.variants.filter((variant) => variant.printingId === match.printingId);
    const variant = variants.find((item) => item.flavorName === match.matchedName);
    if (!variant) return match;
    const finish = (["nonfoil", "foil", "etched"] as const).find((value) =>
      variants.some((item) => item.finish === value),
    );
    const image = variant.images.find((item) => item.smallUri.state === "known" || item.normalUri.state === "known");
    const { addPrinting: _addPrinting, preview: _preview, defaultFinish: _defaultFinish, ...rest } = match;
    return {
      ...rest,
      flavorPrinting: {
        setCode: variant.setCode,
        collectorNumber: variant.collectorNumber,
        ...(image ? { faceIndex: image.faceIndex, smallImage: image.smallUri.state === "known" } : {}),
      },
      ...(finish ? { defaultFinish: finish } : {}),
      ...(finish && image
        ? {
            addPrinting: {
              printingId: variant.printingId,
              finish,
              faceIndex: image.faceIndex,
              imageSize: image.smallUri.state === "known" ? ("small" as const) : ("normal" as const),
              smallImage: image.smallUri.state === "known",
            },
          }
        : {}),
    };
  });
}

export function registerCardsRoutes(app: FastifyInstance, deps: CardsDeps) {
  const readCatalog = <T>(
    request: FastifyRequest,
    catalog: DatabaseConnection,
    read: (connection: DatabaseConnection) => T,
  ) => (deps.sharedCatalogRead ? deps.sharedCatalogRead(request, read) : Promise.resolve(read(catalog)));
  app.get("/api/cards/search", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as { q?: string; limit?: string; nameOnly?: string; collectionOnly?: string };
    const term = query.q?.trim() ?? "";
    if (!term || term.length > 200) {
      return reply.code(400).send({ error: "Search requires 1 through 200 characters" });
    }
    const requestedLimit = Number.parseInt(query.limit ?? "12", 10);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 12;
    return {
      query: term,
      matches: withFlavorPrinting(
        catalog,
        withAddPrinting(
          catalog,
          searchCatalog(catalog, term, {
            limit,
            nameOnly: query.nameOnly === "1",
            ...(query.collectionOnly === "1" ? { collectionOnly: true } : {}),
          }),
        ),
      ),
    };
  });

  app.get("/api/cards/random", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const match = await readCatalog(request, catalog, (connection) => {
      const picked = randomCatalogCard(connection);
      if (!picked) return undefined;
      return withFlavorPrinting(connection, withAddPrinting(connection, [picked]))[0];
    });
    if (!match) return reply.code(404).send({ error: "No cards yet" });
    return cardRandomResponseSchema.parse({ match });
  });

  app.get("/api/cards/mana-costs", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const ids = commaValues((request.query as { oracleIds?: string }).oracleIds);
    if (ids.length > 300 || !ids.every((id) => oracleIdSchema.safeParse(id).success)) {
      return reply.code(400).send({ error: "Mana costs need 300 or fewer valid Oracle IDs" });
    }
    return { costs: catalogManaCosts(catalog, ids) };
  });

  app.get("/api/cards/deck-tokens", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const ids = commaValues((request.query as { oracleIds?: string }).oracleIds);
    if (ids.length > 300 || !ids.every((id) => oracleIdSchema.safeParse(id).success)) {
      return reply.code(400).send({ error: "Deck tokens need 300 or fewer valid Oracle IDs" });
    }
    return { tokens: getDeckTokenRelations(catalog, ids) } satisfies DeckTokensResponse;
  });

  app.get("/api/cards/token-printings", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as { name?: unknown; typeLine?: unknown };
    const name = typeof query.name === "string" ? query.name.trim() : "";
    if (!name || name.length > 500) {
      return reply.code(400).send({ error: "Token printings need a name of 1 through 500 characters" });
    }
    const typeLine = typeof query.typeLine === "string" ? query.typeLine.trim() : "";
    if (typeLine.length > 500) {
      return reply.code(400).send({ error: "A token type line must be 500 characters or fewer" });
    }
    const options = listTokenPrintings(catalog, { name, ...(typeLine ? { typeLine } : {}) }).map((option) => ({
      ...option,
      ...(option.faceIndex === undefined
        ? {}
        : { imageUrl: `/api/images/${encodeURIComponent(option.printingId)}/${option.faceIndex}/small` }),
    }));
    return tokenPrintingOptionsResponseSchema.parse({ options });
  });

  app.get("/api/cards/commander-context", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as { commanders?: unknown };
    if (typeof query.commanders !== "string" || query.commanders.length > 1_000) {
      return reply.code(400).send({ error: "Commander selection is required" });
    }
    let input: unknown;
    try {
      input = JSON.parse(query.commanders);
    } catch {
      return reply.code(400).send({ error: "Commander selection must be valid JSON" });
    }
    const selection = commanderCatalogSelectionSchema.safeParse(input);
    if (!selection.success) {
      return reply.code(400).send({ error: "Commander selection is invalid" });
    }
    const resolved = resolveCommanderCatalogContext(catalog, selection.data);
    if (resolved.state === "unavailable") {
      return commanderCatalogContextResponseSchema.parse(resolved);
    }
    const { profile: _profile, ...response } = resolved;
    return commanderCatalogContextResponseSchema.parse(response);
  });

  app.get("/api/cards/directory", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      offset?: string;
      limit?: string;
      q?: string;
      filters?: string;
      groupPrintings?: string;
      priceMatch?: string;
      sort?: string;
      direction?: string;
    };
    if (query.q && query.q.length > 200) {
      return reply.code(400).send({ error: "Card-name search must be 200 characters or fewer" });
    }
    let filters: unknown = [];
    if (query.filters) {
      if (query.filters.length > 8_000) return reply.code(400).send({ error: "Catalog filters are too large" });
      try {
        filters = JSON.parse(query.filters);
      } catch {
        return reply.code(400).send({ error: "Catalog filters must be valid JSON" });
      }
    }
    const parsedFilters = catalogExplorerFiltersSchema.safeParse(filters);
    if (!parsedFilters.success) return reply.code(400).send({ error: "Catalog filters are invalid" });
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
    return listCatalogCardNames(catalog, {
      offset: boundedInteger(query.offset, 0, 1_000_000, 0),
      limit: boundedInteger(query.limit, 1, 300, 60),
      query: query.q,
      filters: parsedFilters.data,
      groupPrintings: query.groupPrintings !== "0",
      includePriceMatch: query.priceMatch === "1",
      sort: query.sort === "price" ? "price" : query.sort === "rarity" ? "rarity" : "name",
      direction: query.direction === "desc" ? "desc" : "asc",
      commanderContext,
    });
  });

  app.get("/api/cards/printing-picker", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = deckPrintingPickerQuerySchema.safeParse(request.query);
    if (!query.success)
      return reply.code(400).send({ error: "Expected an Oracle ID and an optional current printing and finish" });
    const { oracleId, currentPrintingId, currentFinish, otherLanguages } = query.data;
    const startedAt = performance.now();
    const result = getDeckPrintingPicker(
      catalog,
      oracleId,
      currentPrintingId && currentFinish ? { printingId: currentPrintingId, finish: currentFinish } : undefined,
      otherLanguages !== undefined,
    );
    const banned = getActiveCommanderRulesProfile(catalog)?.profile.bannedOracleIds;
    reply.header("Server-Timing", `printing-picker;dur=${(performance.now() - startedAt).toFixed(1)}`);
    if (result.state === "conflict") return reply.code(409).send(result);
    if (result.state !== "resolved") return reply.code(404).send(result);
    return deckPrintingOptionsResponseSchema.parse({
      ...result,
      ...(banned?.state === "known" ? { commanderBanned: banned.value.includes(oracleId) } : {}),
    });
  });

  app.get("/api/cards/:oracleId/rulings", { config: { splitStore: "read" } }, async (request, reply) => {
    const { oracleId } = request.params as { oracleId: string };
    if (!oracleIdSchema.safeParse(oracleId).success) {
      return reply.code(400).send({ error: "Oracle ID must be a UUID" });
    }
    const answer = deps.rulingsPath ? readRulings(deps.rulingsPath, oracleId) : { state: "not-downloaded" as const };
    return cardRulingsResponseSchema.parse(answer);
  });

  app.get("/api/cards/printings", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const query = request.query as {
      q?: string;
      setCode?: string;
      oracleId?: string;
      printingId?: string;
      printingIds?: string;
      scope?: string;
      currency?: string;
      provider?: string;
      basis?: string;
      condition?: string;
      languages?: string;
      finishes?: string;
    };
    // One request warms a deck's whole hover cache. Unknown IDs stay per-item
    // results so one missing card never fails the batch.
    if (query.printingIds !== undefined) {
      const printingIds = [...new Set(commaValues(query.printingIds))];
      if (printingIds.length === 0) {
        return reply.code(400).send({ error: "At least one printing ID required" });
      }
      if (printingIds.length > MAX_BATCH_PRINTINGS) {
        return reply.code(400).send({ error: `At most ${MAX_BATCH_PRINTINGS} printing IDs per request` });
      }
      if (!printingIds.every((printingId) => printingIdSchema.safeParse(printingId).success)) {
        return reply.code(400).send({ error: "Printing IDs must be UUIDs" });
      }
      const comparison = printingComparisonOptions(query);
      if ("error" in comparison) return reply.code(400).send({ error: comparison.error });
      const printings = await readCatalog(request, catalog, (connection) =>
        printingIds.map((printingId) => {
          const result = getPrintingBrowser(
            connection,
            { printingId },
            { comparison: comparison.options, exactPrintingOnly: true },
          );
          return {
            printingId,
            result: result.state === "resolved" ? printingBrowserTextFactsResponseSchema.parse(result) : result,
          };
        }),
      );
      return { printings };
    }
    const reference = {
      ...(query.q?.trim() ? { name: query.q.trim() } : {}),
      ...(query.oracleId?.trim() ? { oracleId: query.oracleId.trim() } : {}),
      ...(query.printingId?.trim() ? { printingId: query.printingId.trim() } : {}),
    };
    if (Object.keys(reference).length === 0) {
      return reply.code(400).send({ error: "Card name or identifier required" });
    }
    if (query.scope !== undefined && query.scope !== "oracle" && query.scope !== "printing") {
      return reply.code(400).send({ error: "Scope must be oracle or printing" });
    }
    if (query.scope === "printing" && !query.printingId?.trim()) {
      return reply.code(400).send({ error: "Printing scope requires an exact printing ID" });
    }
    const comparison = printingComparisonOptions(query);
    if ("error" in comparison) return reply.code(400).send({ error: comparison.error });
    const requestedFinishes = commaValues(query.finishes);
    const finishes = requestedFinishes.filter(
      (finish): finish is Finish => finish === "nonfoil" || finish === "foil" || finish === "etched",
    );
    if (finishes.length !== requestedFinishes.length) {
      return reply.code(400).send({ error: "Finish must be nonfoil, foil, or etched" });
    }
    const printingStartedAt = performance.now();
    const result = await readCatalog(request, catalog, (connection) =>
      getPrintingBrowser(connection, reference, {
        comparison: comparison.options,
        languages: commaValues(query.languages),
        finishes,
        exactPrintingOnly: query.scope === "printing",
      }),
    );
    reply.header("Server-Timing", `printing-browser;dur=${(performance.now() - printingStartedAt).toFixed(1)}`);
    if (result.state === "unresolved") return reply.code(404).send(result);
    if (result.state === "conflict") return reply.code(409).send(result);
    // Fail closed if a data-layer projection ever loses the explicit
    // text-face contract. The browser must never render malformed text as a
    // sourced card fact.
    return printingBrowserTextFactsResponseSchema.parse(result);
  });
}
