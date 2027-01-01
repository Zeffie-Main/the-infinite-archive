import {
  CatalogUserWriteError,
  type DatabaseConnection,
  applyRegisteredDeckRegistration,
  disassembleRegisteredDeck,
  getRegisteredDeck,
  hasRegisteredDeckFacet,
  listRegisteredDecks,
  planRegisteredDeckRegistration,
  prepareRegisteredDeckDisassembleUserWrite,
  prepareRegisteredDeckRegistrationUserWrite,
  RegisteredDeckError,
  RegisteredDeckSchemaError,
  type DisassembleRegisteredDeckInput,
} from "@mtg-tool/data";
import {
  deckIdSchema,
  deckVersionIdSchema,
  registeredDeckDisassembleRequestSchema,
  registeredDeckDisassembleResponseSchema,
  registeredDeckListSchema,
  registeredDeckRegistrationApplyRequestSchema,
  registeredDeckRegistrationPlanSchema,
  registeredDeckRegistrationRequestSchema,
  registeredDeckRegistrationResponseSchema,
  registeredDeckStateSchema,
} from "@mtg-tool/shared";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DecksDeps } from "./decks.js";

function catalogFor(deps: DecksDeps, request: FastifyRequest): DatabaseConnection | undefined {
  return deps.catalogForRequest?.(request) ?? deps.catalog;
}

function schemaUnsupported(reply: FastifyReply) {
  return reply.code(409).send({
    error: "This store has no registered-deck schema. Create a new empty store before using it.",
    code: "registered-deck-schema-unsupported",
  });
}

const reviewKeys = [
  "version",
  "storeId",
  "generationId",
  "dependencySetId",
  "activationSequence",
  "referenceEpoch",
  "gateRevision",
  "sourceSnapshotId",
] as const;

/** Wire-safe review equality; the authoritative lease check still runs in the writer. */
function sameReview(left: unknown, right: unknown): boolean {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  return reviewKeys.every((key) => (left as Record<string, unknown>)[key] === (right as Record<string, unknown>)[key]);
}

function failure(error: unknown, reply: FastifyReply) {
  if (error instanceof RegisteredDeckSchemaError) return schemaUnsupported(reply);
  if (error instanceof CatalogUserWriteError) return reply.code(error.status).send({ error: error.message });
  if (error instanceof RegisteredDeckError) {
    const status =
      error.code === "not-registered" || error.code === "deck-not-found" || error.code === "version-not-found"
        ? 404
        : error.code === "stale-collection" ||
            error.code === "stale-copy-count" ||
            error.code === "stale-registration" ||
            error.code === "stale-deck" ||
            error.code === "already-registered" ||
            error.code === "collection-unavailable" ||
            error.code === "active-registration" ||
            error.code === "collection-not-empty"
          ? 409
          : 400;
    return reply.code(status).send({ error: error.message, code: error.code });
  }
  return reply.code(400).send({ error: "The registered-deck action could not be completed. Refresh and try again." });
}

/**
 * Routes for the copy-owned registered-deck model. Every one is gated on the
 * `registered_decks` facet: a store without it answers `unavailable`.
 */
export function registerRegisteredDeckRoutes(app: FastifyInstance, deps: DecksDeps) {
  app.get("/api/registered-decks", { config: { splitStore: "read" } }, (request, reply) => {
    if (Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Registered decks accept no query parameters" });
    const catalog = catalogFor(deps, request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!hasRegisteredDeckFacet(catalog.sqlite)) return registeredDeckListSchema.parse({ state: "unavailable" });
    try {
      return registeredDeckListSchema.parse({ state: "available", decks: listRegisteredDecks(catalog) });
    } catch (error) {
      return failure(error, reply);
    }
  });

  app.get("/api/decks/:deckId/registered", { config: { splitStore: "read" } }, (request, reply) => {
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    if (!deckId.success || Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Registered deck request is invalid" });
    const catalog = catalogFor(deps, request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!hasRegisteredDeckFacet(catalog.sqlite)) return registeredDeckStateSchema.parse({ state: "unavailable" });
    try {
      if (!catalog.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(deckId.data))
        throw new RegisteredDeckError("Deck not found.", "deck-not-found");
      return registeredDeckStateSchema.parse({
        state: "available",
        registration: getRegisteredDeck(catalog, deckId.data),
      });
    } catch (error) {
      return failure(error, reply);
    }
  });

  /**
   * Build/Update review on the copy model. The browser sends matching options,
   * never lot ids; the plan binds the deck version, binder heads and exact copies.
   */
  app.post("/api/decks/:deckId/registered/preview", { config: { splitStore: "read" } }, (request, reply) => {
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = registeredDeckRegistrationRequestSchema.safeParse(request.body);
    if (!deckId.success || !body.success || Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Registration preview request is invalid" });
    const catalog = catalogFor(deps, request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!hasRegisteredDeckFacet(catalog.sqlite)) return schemaUnsupported(reply);
    try {
      const started = performance.now();
      const { plan } = planRegisteredDeckRegistration(catalog, { ...body.data, deckId: deckId.data });
      const catalogReview = deps.catalogReviewForRequest?.(request);
      reply.header("Server-Timing", `registered-deck-preview;dur=${(performance.now() - started).toFixed(1)}`);
      return registeredDeckRegistrationPlanSchema.parse({
        ...plan,
        ...(catalogReview ? { catalogReview } : {}),
      });
    } catch (error) {
      return failure(error, reply);
    }
  });

  app.post("/api/decks/:deckId/registered/apply", { config: { splitStore: "write" } }, async (request, reply) => {
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = registeredDeckRegistrationApplyRequestSchema.safeParse(request.body);
    if (!deckId.success || !body.success || Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Registration apply request is invalid" });
    const catalog = catalogFor(deps, request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!hasRegisteredDeckFacet(catalog.sqlite)) return schemaUnsupported(reply);
    const input = {
      mode: body.data.mode,
      versionId: body.data.versionId,
      options: body.data.options,
      deckId: deckId.data,
      changedAt: deps.now().toISOString(),
    };
    try {
      let registration;
      if (Boolean(deps.applyCatalogUserWrite) !== Boolean(deps.catalogReviewForRequest))
        throw new CatalogUserWriteError("Registration write services are unavailable", 503);
      if (deps.applyCatalogUserWrite && deps.catalogReviewForRequest) {
        const current = deps.catalogReviewForRequest(request);
        const expectedCatalogReview = body.data.expectedCatalogReview;
        if (!expectedCatalogReview)
          throw new CatalogUserWriteError("A complete catalog review binding is required; preview again", 400);
        // The review the browser actually saw must still be this request's lease;
        // comparing the current binding with itself would authorize any catalog change.
        if (!sameReview(current, expectedCatalogReview))
          throw new CatalogUserWriteError("Catalog or user state changed after preview; review again", 409);
        const prepared = prepareRegisteredDeckRegistrationUserWrite(catalog, input);
        if (prepared.fingerprint !== body.data.fingerprint)
          throw new RegisteredDeckError(
            "The copies or registration changed since the review. Review the deck again.",
            "stale-registration",
          );
        registration = await deps.applyCatalogUserWrite(request, expectedCatalogReview, prepared);
      } else {
        registration = applyRegisteredDeckRegistration(catalog, input, body.data.fingerprint).registration;
      }
      return registeredDeckRegistrationResponseSchema.parse({
        state: "registered",
        mode: body.data.mode,
        registration,
      });
    } catch (error) {
      return failure(error, reply);
    }
  });

  app.post("/api/decks/:deckId/registered/disassemble", { config: { splitStore: "write" } }, async (request, reply) => {
    const deckId = deckIdSchema.safeParse((request.params as { deckId?: unknown }).deckId);
    const body = registeredDeckDisassembleRequestSchema.safeParse(request.body);
    if (!deckId.success || !body.success || Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Disassemble request is invalid" });
    const catalog = catalogFor(deps, request);
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!hasRegisteredDeckFacet(catalog.sqlite)) return schemaUnsupported(reply);
    const at = deps.now().toISOString();
    try {
      let input: DisassembleRegisteredDeckInput;
      if (body.data.mode === "move") {
        input = {
          deckId: deckId.data,
          destination: { mode: "move", collectionId: body.data.collectionId },
          changedAt: at,
        };
      } else if (body.data.mode === "move-new") {
        input = { deckId: deckId.data, destination: { mode: "move-new", displayName: "Unfiled" }, changedAt: at };
      } else if (body.data.mode === "delete") {
        input = { deckId: deckId.data, destination: { mode: "delete" }, changedAt: at };
      } else {
        input = {
          deckId: deckId.data,
          destination: {
            mode: "new-deck",
            title: body.data.title,
            identity: {
              deckId: deckIdSchema.parse(randomUUID()),
              versionId: deckVersionIdSchema.parse(randomUUID()),
              at,
            },
          },
          changedAt: at,
        };
      }
      if (body.data.expectedCopyCount !== undefined) input.expectedCopyCount = body.data.expectedCopyCount;
      const result = deps.applyCatalogUserWrite
        ? await deps.applyCatalogUserWrite(
            request,
            deps.catalogReviewForRequest?.(request),
            prepareRegisteredDeckDisassembleUserWrite(catalog, input),
          )
        : disassembleRegisteredDeck(catalog, input);
      return registeredDeckDisassembleResponseSchema.parse({
        state: "disassembled",
        deckId: result.deckId,
        releasedQuantity: result.releasedQuantity,
        mode: result.mode,
        ...(result.destinationCollectionId ? { destinationCollectionId: result.destinationCollectionId } : {}),
        ...(result.newDeckId ? { newDeckId: result.newDeckId } : {}),
      });
    } catch (error) {
      return failure(error, reply);
    }
  });
}
