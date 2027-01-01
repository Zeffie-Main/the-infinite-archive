import { Buffer } from "node:buffer";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  getCatalogSetReleaseDate,
  getCurrentCollectionLots,
  getPrintingImageReference,
  buildCollectionImageTargets,
  buildPrintingImageTargets,
  estimatePictures,
  getDeckTokenRelations,
  getDeckVersion,
  hydrateImageTargets,
  listDecks,
  listNamedCollectionIdentities,
  loadPreconDirectory,
  removePictures,
  setPicturePrintings,
  ImageProviderError,
  isSetSymbolCode,
  resolveMainCollectionTarget,
  resolveNamedCollectionScope,
  type CachedPrintingImage,
  type CachedSetSymbol,
  type CatalogReadLease,
  type CatalogReadStore,
  type DatabaseConnection,
  type PrintingImageCache,
  type PrintingImageReference,
} from "@mtg-tool/data";
import {
  pictureSelectionSchema,
  type PictureSelection,
  printingImageFaceIndexMaximum,
  printingImageFaceIndexMinimum,
} from "@mtg-tool/shared";
import { readDeckArt } from "./decks.js";
import { safeErrorMessage, type MediaControls, type MediaHydrationTarget } from "./shared.js";

export interface MediaDeps {
  preconProjectionPath?: string;
  catalog: DatabaseConnection | undefined;
  catalogReadStore?: CatalogReadStore;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  hasCatalog?: (request: FastifyRequest) => boolean;
  /** Runs a synchronous catalog-only read on the long-lived shared reader (statements planned once). */
  sharedCatalogRead?: <T>(request: FastifyRequest, read: (connection: DatabaseConnection) => T) => Promise<T>;
  imageCache: PrintingImageCache | undefined;
  media: MediaControls;
  now: () => Date;
  verificationRunning?: () => boolean;
}

function cachedImageEtag(sha256: string): string {
  return `"${sha256}"`;
}

/** If-None-Match uses weak comparison; the stored sha is the one strong validator. */
function ifNoneMatchMatches(request: FastifyRequest, etag: string): boolean {
  const header = request.headers["if-none-match"];
  if (!header) return false;
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value.replace(/^W\//, "") === etag);
}

function sendCachedImage(
  request: FastifyRequest,
  reply: FastifyReply,
  image: CachedPrintingImage,
  reference: Extract<PrintingImageReference, { state: "known" }>,
  cacheState: "hit" | "stored",
) {
  // The route identity does not carry the sha, so a changed image must be
  // revalidated instead of served from an immutable URL cache.
  const etag = cachedImageEtag(image.sha256);
  reply
    .header("cache-control", "private, no-cache")
    .header("etag", etag)
    .header("x-mtg-tool-image-sha256", image.sha256);
  if (ifNoneMatchMatches(request, etag)) return reply.code(304).send();
  return reply
    .header("content-type", image.contentType)
    .header("content-length", String(image.byteLength))
    .header("x-mtg-tool-image-cache", cacheState)
    .header("x-mtg-tool-image-source", image.sourceUri)
    .header("x-mtg-tool-image-fetched-at", image.fetchedAt)
    .header("x-mtg-tool-image-provider-status", reference.status)
    .header("x-mtg-tool-image-snapshot", reference.sourceSnapshotId)
    .send(Buffer.from(image.bytes));
}

function sendCachedSetSymbol(reply: FastifyReply, symbol: CachedSetSymbol, cacheState: "hit" | "stored") {
  return reply
    .header("content-type", symbol.contentType)
    .header("content-length", String(symbol.byteLength))
    .header("x-mtg-tool-image-cache", cacheState)
    .header("x-mtg-tool-image-source", symbol.sourceUri)
    .header("x-mtg-tool-image-sha256", symbol.sha256)
    .header("x-mtg-tool-image-fetched-at", symbol.fetchedAt)
    .send(Buffer.from(symbol.bytes));
}

const SET_SYMBOL_RECHECK_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_SET_DAYS = 180;

/** Recent or unknown release dates are re-checked; older sets keep their cached icon. */
function shouldRecheckSetSymbol(
  catalog: () => DatabaseConnection | undefined,
  code: string,
  fetchedAt: string,
  now: Date,
  releaseDates: Map<string, string>,
): boolean {
  if (now.getTime() - Date.parse(fetchedAt) < SET_SYMBOL_RECHECK_AFTER_MS) return false;
  // Old sets never refresh fetchedAt, so remember known dates instead of querying per request.
  let releasedAt = releaseDates.get(code);
  if (!releasedAt) {
    try {
      const connection = catalog();
      releasedAt = connection ? getCatalogSetReleaseDate(connection, code) : undefined;
    } catch {
      releasedAt = undefined;
    }
    if (releasedAt) releaseDates.set(code, releasedAt);
  }
  if (!releasedAt) return true;
  const cutoff = new Date(now.getTime() - RECENT_SET_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return releasedAt >= cutoff;
}

function abortOnClientDisconnect(request: FastifyRequest, reply: FastifyReply) {
  const controller = new AbortController();
  const abortIfResponseInterrupted = () => {
    if (!reply.raw.writableFinished && request.raw.socket.destroyed) controller.abort();
  };
  request.raw.once("close", abortIfResponseInterrupted);
  request.raw.socket.once("close", abortIfResponseInterrupted);
  return {
    signal: controller.signal,
    stop: () => {
      request.raw.off("close", abortIfResponseInterrupted);
      request.raw.socket.off("close", abortIfResponseInterrupted);
    },
  };
}

function deckPicturePrintings(connection: DatabaseConnection) {
  const ids = new Set<string>();
  const unlocked = new Set<string>();
  for (const deck of listDecks(connection)) {
    const version = getDeckVersion(connection, deck.deckId, deck.versionId)?.version;
    if (!version) continue;
    const oracles = new Set<string>();
    for (const entry of version.entries) {
      if (entry.identity.state !== "known") continue;
      oracles.add(entry.identity.oracleId);
      if (entry.printing.state === "printing") ids.add(entry.printing.printingId);
      else unlocked.add(entry.identity.oracleId);
    }
    for (const token of [...version.tokens, ...getDeckTokenRelations(connection, [...oracles])]) {
      if (token.image) ids.add(token.image.printingId);
    }
    if (deck.artwork) ids.add(deck.artwork.printingId);
  }
  for (const art of readDeckArt(connection, "newest", [...unlocked]).values()) ids.add(art.printing_id);
  return [...ids];
}

function resolvePictures(connection: DatabaseConnection, requested: PictureSelection, projectionPath?: string) {
  const failure = (status: number, body: Record<string, unknown>) => ({ status, body });
  try {
    if ("kind" in requested) {
      const ids =
        requested.kind === "set"
          ? setPicturePrintings(connection, requested.setCode)
          : requested.kind === "decks"
            ? deckPicturePrintings(connection)
            : loadPreconDirectory(projectionPath).printingIds(connection);
      if (requested.kind === "set" && !ids.length) return failure(404, { error: "Set not found" });
      const displayName =
        requested.kind === "set"
          ? requested.setCode.toUpperCase()
          : requested.kind === "decks"
            ? "My decks"
            : "All precons";
      return {
        target: { displayName, snapshotId: null },
        built: buildPrintingImageTargets(connection, ids),
        sourceNamespace: undefined,
      };
    }
    let sourceNamespace: string;
    let target: MediaHydrationTarget;
    if (requested.collectionId !== undefined) {
      let scope: ReturnType<typeof resolveNamedCollectionScope>;
      try {
        scope = resolveNamedCollectionScope(connection, requested.collectionId);
      } catch {
        return failure(503, { error: "Named collection metadata is inconsistent" });
      }
      if (scope.state === "unavailable") {
        return failure(503, { error: "Named collection metadata is not available", code: scope.reason });
      }
      if (scope.state === "not-found") {
        return failure(404, { error: "Named collection not found" });
      }
      sourceNamespace = scope.sourceNamespace;
      target = {
        collectionId: scope.collectionId,
        displayName: scope.displayName,
        snapshotId: scope.activeSnapshotId,
      };
    } else {
      let main: ReturnType<typeof resolveMainCollectionTarget>;
      try {
        main = resolveMainCollectionTarget(connection);
      } catch {
        return failure(503, { error: "Collection metadata is inconsistent" });
      }
      sourceNamespace = main.sourceNamespace;
      target = {
        ...(main.collectionId ? { collectionId: main.collectionId } : {}),
        displayName: main.displayName,
        snapshotId: main.activeSnapshotId,
      };
    }

    return { target, built: buildCollectionImageTargets(connection, sourceNamespace), sourceNamespace };
  } catch {
    return failure(503, { error: "Could not read the selected cards." });
  }
}

function pictureKeepPrintings(
  connection: DatabaseConnection,
  requested: PictureSelection,
  selectedSourceNamespace: string | undefined,
): Set<string> {
  const keep = new Set<string>();
  if (!("kind" in requested) || requested.kind !== "decks") {
    for (const id of deckPicturePrintings(connection)) keep.add(id);
  }
  const binders = new Set(listNamedCollectionIdentities(connection.sqlite).map((identity) => identity.sourceNamespace));
  binders.add(resolveMainCollectionTarget(connection).sourceNamespace);
  for (const sourceNamespace of binders) {
    if (sourceNamespace === selectedSourceNamespace) continue;
    for (const lot of getCurrentCollectionLots(connection, sourceNamespace)) {
      if (typeof lot.printingId === "string") keep.add(lot.printingId);
    }
  }
  return keep;
}

export function registerMediaRoutes(app: FastifyInstance, deps: MediaDeps) {
  const setReleaseDates = new Map<string, string>();
  // A provider 404 is definitive for this app run: remember it so every later
  // deck open answers the placeholder without another provider round trip.
  const missingSetSymbols = new Set<string>();
  app.get("/api/media/status", { config: { splitStore: "job" } }, async (request, reply) => {
    const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
    if (!catalog && !deps.catalogReadStore) return reply.code(503).send({ error: "Catalog unavailable" });
    return { cache: { configured: Boolean(deps.imageCache) }, hydrate: deps.media.state };
  });

  app.get("/api/media/estimate", { config: { splitStore: "read" } }, async (request, reply) => {
    const parsed = pictureSelectionSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid picture selection" });
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog || !deps.imageCache) return reply.code(503).send({ error: "Picture storage unavailable" });
    const selection = resolvePictures(catalog, parsed.data, deps.preconProjectionPath);
    if ("status" in selection) return reply.code(selection.status).send(selection.body);
    const disconnect = abortOnClientDisconnect(request, reply);
    try {
      return await estimatePictures(deps.imageCache, selection.built, disconnect.signal);
    } finally {
      disconnect.stop();
    }
  });

  app.post("/api/media/remove", { config: { splitStore: "read" } }, async (request, reply) => {
    const parsed = pictureSelectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid picture selection" });
    if (deps.media.task) return reply.code(409).send({ error: "Pictures are being saved. Stop that first." });
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog || !deps.imageCache) return reply.code(503).send({ error: "Picture storage unavailable" });
    const selection = resolvePictures(catalog, parsed.data, deps.preconProjectionPath);
    if ("status" in selection) return reply.code(selection.status).send(selection.body);
    let keep: Set<string>;
    try {
      keep = pictureKeepPrintings(catalog, parsed.data, selection.sourceNamespace);
    } catch {
      return reply.code(503).send({ error: "Could not check which pictures your decks and binders use." });
    }
    const disconnect = abortOnClientDisconnect(request, reply);
    try {
      return await removePictures(deps.imageCache, selection.built, keep, disconnect.signal);
    } finally {
      disconnect.stop();
    }
  });

  app.post("/api/media/hydrate/collection", { config: { splitStore: "job" } }, async (request, reply) => {
    if (!deps.catalog && !deps.catalogReadStore) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!deps.imageCache) return reply.code(503).send({ error: "Local image cache is disabled" });
    if (deps.media.task) return reply.code(409).send({ error: "Collection image caching is already running" });
    if (deps.verificationRunning?.())
      return reply.code(409).send({ error: "The app is still checking your card data. Try again in a few minutes." });

    // Reserve the single job slot synchronously, before any await. The deferred
    // reservation is the running operation identity a second start sees, and it
    // stays in place until either a preflight refusal or the real job's terminal
    // cleanup. This is what prevents two starts and an orphaned job on shutdown.
    const previousState = deps.media.state;
    const controller = new AbortController();
    let resolveReservation!: () => void;
    const reservation = new Promise<void>((resolve) => {
      resolveReservation = resolve;
    });
    deps.media.abort = controller;
    deps.media.task = reservation;

    let lease: CatalogReadLease | undefined;
    let leaseReleased = false;
    const releaseLease = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      lease?.release();
    };
    const releaseReservation = () => {
      if (deps.media.abort === controller) deps.media.abort = undefined;
      if (deps.media.task === reservation) deps.media.task = undefined;
      resolveReservation();
    };
    const refuse = (status: number, body: Record<string, unknown>) => {
      deps.media.state = previousState;
      try {
        releaseLease();
      } finally {
        releaseReservation();
      }
      return reply.code(status).send(body);
    };

    const requested = pictureSelectionSchema.safeParse(request.body);
    if (!requested.success) {
      return refuse(400, { error: "Invalid picture selection" });
    }

    try {
      if (deps.catalogReadStore) {
        lease = await deps.catalogReadStore.acquire();
      } else if (!deps.catalog) {
        return refuse(503, { error: "Catalog unavailable" });
      }
    } catch {
      // A configured job lease that cannot be acquired is never replaced by an
      // unrelated catalog connection.
      return refuse(503, { error: "Catalog reader unavailable; verification or recovery required" });
    }

    // A cancel or onClose during acquisition must refuse to launch, not start a
    // job against a lease the caller is already tearing down.
    if (controller.signal.aborted) {
      return refuse(503, { error: "Image hydration request closed" });
    }

    let connection: DatabaseConnection;
    try {
      connection = lease?.connection ?? deps.catalog!;
    } catch {
      return refuse(503, { error: "Catalog reader unavailable; verification or recovery required" });
    }
    const selection = resolvePictures(connection, requested.data, deps.preconProjectionPath);
    if ("status" in selection) return refuse(selection.status, selection.body);
    const { target, built } = selection;
    const imageCache = deps.imageCache;
    const startedAt = deps.now().toISOString();
    const job = hydrateImageTargets(imageCache, built, {
      signal: controller.signal,
      concurrency: 4,
      onProgress: (progress) => {
        if (deps.media.state.state === "running") {
          deps.media.state = { ...deps.media.state, progress };
        }
      },
    });
    deps.media.state = { state: "running", startedAt, target };
    void job
      .then((outcome) => {
        deps.media.state = {
          state: outcome.cancelled ? "cancelled" : "succeeded",
          startedAt,
          completedAt: deps.now().toISOString(),
          target,
          summary: outcome.summary,
          failures: outcome.failures.slice(0, 200),
        };
      })
      .catch((error) => {
        deps.media.state = {
          state: controller.signal.aborted ? "cancelled" : "failed",
          startedAt,
          completedAt: deps.now().toISOString(),
          target,
          ...(controller.signal.aborted ? {} : { error: safeErrorMessage(error) }),
        };
      })
      .finally(() => {
        // Release before resolving: the reservation is the promise onClose
        // awaits, so the lease can never outlive the job it belongs to.
        try {
          releaseLease();
        } finally {
          releaseReservation();
        }
      })
      .catch(() => {
        deps.media.state = {
          state: "failed",
          startedAt,
          completedAt: deps.now().toISOString(),
          target,
          error: "Image caching cleanup failed; restart the local service.",
        };
      });

    return reply.code(202).send({ cache: { configured: true }, hydrate: deps.media.state });
  });

  app.post("/api/media/hydrate/collection/cancel", { config: { splitStore: "job" } }, async (_request, reply) => {
    if (!deps.media.task || !deps.media.abort) {
      return reply.code(409).send({ error: "No collection image caching job is running" });
    }
    deps.media.abort.abort();
    return reply.code(202).send({ cache: { configured: Boolean(deps.imageCache) }, hydrate: deps.media.state });
  });

  app.get("/api/images/:printingId/:face/:size", { config: { splitStore: "read" } }, async (request, reply) => {
    const catalogAvailable = deps.hasCatalog
      ? deps.hasCatalog(request)
      : Boolean(deps.catalogForRequest?.(request) ?? deps.catalog);
    if (!catalogAvailable) return reply.code(503).send({ error: "Catalog unavailable" });
    if (!deps.imageCache) return reply.code(503).send({ error: "Local image cache is disabled" });
    const imageCache = deps.imageCache;
    const params = request.params as { printingId?: unknown; face?: unknown; size?: unknown };
    const printingId = typeof params.printingId === "string" ? params.printingId : "";
    const face = typeof params.face === "string" ? params.face : "";
    const size = typeof params.size === "string" ? params.size : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(printingId)) {
      return reply.code(400).send({ error: "Printing ID must be a UUID" });
    }
    const faceIndex = Number.parseInt(face, 10);
    if (
      !/^-?\d+$/.test(face) ||
      !Number.isSafeInteger(faceIndex) ||
      faceIndex < printingImageFaceIndexMinimum ||
      faceIndex > printingImageFaceIndexMaximum
    ) {
      return reply.code(400).send({
        error: `Image face must be an integer between ${printingImageFaceIndexMinimum} and ${printingImageFaceIndexMaximum}`,
      });
    }
    if (size !== "small" && size !== "normal") {
      return reply.code(400).send({ error: "Image size must be small or normal" });
    }
    const readReference = (connection: DatabaseConnection) =>
      getPrintingImageReference(connection, printingId, faceIndex, size);
    let reference: PrintingImageReference | undefined;
    if (deps.sharedCatalogRead) {
      const shared = await deps.sharedCatalogRead(request, readReference);
      // The shared reader's original_art_images view is not current, so only a known printing_images row may be trusted from it.
      if (shared.state === "known") reference = shared;
    }
    if (!reference) {
      const catalog = deps.catalogForRequest?.(request) ?? deps.catalog;
      if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
      reference = readReference(catalog);
    }
    if (reference.state === "missing") {
      return reply
        .code(404)
        .send({ state: "missing", reason: "This exact printing face has no provider image record." });
    }
    if (reference.state === "unknown") {
      return reply.code(404).send({ state: "unknown", reason: reference.reason, status: reference.status });
    }
    try {
      const cached = await imageCache.read(reference.request);
      if (cached) return sendCachedImage(request, reply, cached, reference, "hit");
    } catch {
      // A failed cache read must not block the guarded provider fallback; corrupt
      // entries are removed by the store itself.
    }
    const disconnect = abortOnClientDisconnect(request, reply);
    try {
      const stored = await imageCache.fetchAndStore(reference.request, { signal: disconnect.signal });
      return sendCachedImage(request, reply, stored, reference, "stored");
    } catch (error) {
      if (disconnect.signal.aborted) {
        if (reply.raw.destroyed) return;
        return reply.code(499).send({ state: "cancelled" });
      }
      return reply.code(502).send({
        state: "unavailable",
        reason: safeErrorMessage(error),
        status: reference.status,
      });
    } finally {
      disconnect.stop();
    }
  });

  // Set symbols are catalog-independent chrome: keep them reachable while the
  // split catalog is warming, verifying or recovering.
  app.get("/api/set-symbols/:code", { config: { splitStore: "health" } }, async (request, reply) => {
    if (!deps.imageCache) return reply.code(503).send({ error: "Local image cache is disabled" });
    const imageCache = deps.imageCache;
    const params = request.params as { code?: unknown };
    const code = typeof params.code === "string" ? params.code.toLowerCase() : "";
    if (!isSetSymbolCode(code)) return reply.code(400).send({ error: "Set code must be alphanumeric" });
    const symbolRequest = { setCode: code };
    let cached: CachedSetSymbol | undefined;
    try {
      cached = await imageCache.readSetSymbol(symbolRequest);
    } catch {
      // A failed cache read must not block the guarded provider fallback; corrupt
      // entries are removed by the store itself.
    }
    if (cached) {
      const catalog = () => deps.catalogForRequest?.(request) ?? deps.catalog;
      if (shouldRecheckSetSymbol(catalog, code, cached.fetchedAt, deps.now(), setReleaseDates)) {
        // Stale-while-revalidate: answer from the cache, and let the one
        // app-run re-check settle or fail without affecting this response.
        void imageCache.revalidateSetSymbol(symbolRequest).catch(() => undefined);
      }
      return sendCachedSetSymbol(reply, cached, "hit");
    }
    // After the cache read, so a symbol cached since the 404 is served, not hidden.
    if (missingSetSymbols.has(code)) {
      return reply.code(204).header("x-mtg-tool-set-symbol", "missing").send();
    }
    const disconnect = abortOnClientDisconnect(request, reply);
    try {
      const stored = await imageCache.fetchAndStoreSetSymbol(symbolRequest, { signal: disconnect.signal });
      return sendCachedSetSymbol(reply, stored, "stored");
    } catch (error) {
      if (disconnect.signal.aborted) {
        if (reply.raw.destroyed) return;
        return reply.code(499).send({ state: "cancelled" });
      }
      if (error instanceof ImageProviderError && error.status === 404) {
        // A missing symbol is an expected state. A 2xx keeps the browser from
        // logging the answer as a failed resource load; the header names it.
        missingSetSymbols.add(code);
        return reply.code(204).header("x-mtg-tool-set-symbol", "missing").send();
      }
      return reply.code(502).send({ state: "unavailable", reason: safeErrorMessage(error) });
    } finally {
      disconnect.stop();
    }
  });
}
