import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import {
  type CatalogMaintenanceStore,
  type CatalogReadLease,
  type CatalogReadStore,
  type CatalogRefreshReport,
  type CatalogUserWritePlan,
  type CatalogWriteStore,
  type CommanderFactsRefreshReport,
  catalogReviewBinding,
  catalogVerificationRuntime,
  createSharedCatalogReader,
  type DatabaseConnection,
  type FetchImplementation,
  fetchBoosterContents as fetchBoosterContentsData,
  fetchRulings as fetchRulingsData,
  migrateDatabase,
  openDatabase,
  placeBundledDeckKitData,
  PRICE_HISTORY_FILENAME,
  PrintingImageCache,
  type RefreshCommanderFactsOptions,
  requireCatalogReview,
  useBoosterContents,
  type VerifiedBackup,
} from "@mtg-tool/data";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import Fastify from "fastify";
import { type AutomaticBackupCheck, scheduleAutomaticBackup } from "./automatic-backup.js";
import type { BuildStatusConfig } from "./build-status.js";
import { loadBundledCommanderRulesProfileArtifact } from "./bundled-commander-profile.js";
import type { CatalogAutoRefreshSetting } from "./catalog-auto-refresh.js";
import { createLocalAi } from "./local-ai.js";
import type { LocalAiSetting } from "./local-ai-setting.js";
import { createCatalogWarmUp } from "./catalog-warm-up.js";
import { createComparisonRunner } from "./comparison-runner.js";
import { DeckImportPreviewCache } from "./deck-preview-cache.js";
import type { ImportProgressTracker } from "./import-progress.js";
import {
  createBundledFirstRun,
  createFirstRunRefreshCompletion,
  type FirstRunStoreBuilder,
  runMaintenanceJob,
} from "./maintenance.js";
import {
  createManagedBackupContextResolver,
  type ManagedBackupContextResolver,
  type ManagedBackupDescriptor,
} from "./managed-backup-retirement.js";
import { registerBuildStatusRoutes } from "./routes/build-status.js";
import { registerLocalAiRoutes } from "./routes/local-ai.js";
import { registerCardsRoutes } from "./routes/cards.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerCollectionRoutes } from "./routes/collection.js";
import { registerCommanderFactsRoutes } from "./routes/commander-facts.js";
import {
  type CommanderProfileDeps,
  type CommanderProfileRuntime,
  registerCommanderProfileRoutes,
} from "./routes/commander-profile.js";
import { registerDecksRoutes } from "./routes/decks.js";
import { type ManagedBackupEnrollmentService, registerMaintenanceRoutes } from "./routes/maintenance.js";
import { registerMediaRoutes } from "./routes/media.js";
import { registerNamedCollectionRoutes } from "./routes/named-collections.js";
import { registerPreconsRoutes } from "./routes/precons.js";
import { registerPriceHistoryRoutes } from "./routes/price-history.js";
import { registerRuleBookRoutes } from "./routes/rule-book.js";
import { registerSetsRoutes } from "./routes/sets.js";
import {
  activeCatalogSummary,
  type BackupControls,
  type CatalogRefreshControls,
  isStorageFullError,
  MAX_COLLECTION_BYTES,
  type MediaControls,
  STORAGE_FULL_RESPONSE,
} from "./routes/shared.js";
import { registerStorageObservationRoutes } from "./routes/storage-observation.js";
import { registerWishlistRoutes } from "./routes/wishlist.js";
import { registerTradeRoutes } from "./routes/trades.js";
import { isAllowedOrigin, isLoopbackAuthority } from "./security.js";
import {
  type AppStorageLayout,
  createStorageObservationController,
  type StorageObservationProvider,
} from "./storage-observation.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** How the route runs on the verified split catalog store; untagged /api routes answer 503 there. */
    splitStore?: "read" | "write" | "health" | "maintenance" | "job" | "static";
  }
}

export interface BuildAppOptions {
  /** Verified split-store injection for ported readers, previews and paired guarded imports. */
  catalogReadStore?: CatalogReadStore;
  /** Bounded guarded import writer paired with the verified read store. */
  catalogWriteStore?: CatalogWriteStore;
  catalogMaintenanceStore?: CatalogMaintenanceStore;
  serveWeb?: boolean;
  webRoot?: string;
  catalogDatabasePath?: string | false;
  priceHistoryPath?: string;
  preconProjectionPath?: string;
  catalogWorkingDirectory?: string;
  backupDirectory?: string;
  /** Optional exact-selection persistence capability; review alone never calls it. */
  setBackupDirectory?: ((directory: string) => Promise<void>) & {
    getManagedBackupContext?(): Promise<ManagedBackupDescriptor>;
  };
  /** Trusted enrollment owner; binds the persisted selection, never renderer paths. */
  managedBackupEnrollment?: ManagedBackupEnrollmentService;
  /** The one run-context decision shared with the production scheduler gate. */
  managedBackupContextResolver?: ManagedBackupContextResolver;
  /** Trusted startup authority only; renderer input never selects observed paths. */
  storageObservationProvider?: StorageObservationProvider;
  /** Trusted app-owned folders measured in the same read-only storage job. */
  storageObservationLayout?: AppStorageLayout;
  /**
   * Production-only automatic-backup wiring. The check runs once, after the
   * server is listening. Tests and other servers omit it, so they never schedule.
   */
  automaticBackup?: {
    delayMs?: number;
    check: (signal: AbortSignal) => Promise<AutomaticBackupCheck>;
  };
  /**
   * Production-only automatic card-data update check: one metadata-only check
   * after warm-up, then every intervalMs while this process serves. Tests omit
   * it so no scheduler can reach the card-data source.
   */
  automaticCatalogCheck?: { intervalMs?: number };
  /** Production only: persisted opt-out for the one refresh per start that follows the first check. */
  catalogAutoRefresh?: CatalogAutoRefreshSetting;
  localAiSetting?: LocalAiSetting;
  imageCacheDirectory?: string | false;
  deckKitCardDataDir?: string;
  /** Defaults beside price-history.sqlite. */
  boosterContentsPath?: string;
  /** Test seam; defaults to the MTGJSON booster-contents fetch. */
  fetchBoosterContents?: typeof fetchBoosterContentsData;
  /** Defaults beside booster-contents.json. */
  rulingsPath?: string;
  /** Test seam; defaults to the Scryfall rulings fetch. */
  fetchRulings?: typeof fetchRulingsData;
  /** Test seam; defaults to re-checking the Commander rules profile after card replacement. */
  onCardDataReplaced?: () => Promise<void>;
  /** Defaults to the checkout's .local data folder; the saved rules live at its root. */
  ruleBookRoot?: string;
  /** Test seam; defaults to the Wizards rules download. */
  ruleBookFetch?: FetchImplementation;
  imageFetcher?: typeof fetch;
  rulesDataRefreshRunner?: (options: RefreshCommanderFactsOptions) => Promise<CommanderFactsRefreshReport>;
  /** Trusted offline setup candidate; false explicitly disables the bundled candidate. */
  commanderRulesProfileArtifact?: unknown;
  /** Defaults to the bundled Modern rules, but only beside the bundled Commander candidate. */
  modernRulesProfileArtifact?: CommanderProfileDeps["modernArtifact"];
  /** Test seam for the trusted Scryfall-derived candidate; production reads the app's card file. */
  commanderScryfallProfile?: CommanderProfileDeps["scryfallProfile"];
  refreshRunner?: (options: {
    main: DatabaseConnection;
    workingDirectory: string;
    signal?: AbortSignal;
    onProgress?: (progress: CatalogRefreshProgress) => void;
  }) => Promise<CatalogRefreshReport>;
  backupRunner?: (connection: DatabaseConnection, backupPath: string) => Promise<VerifiedBackup>;
  /** Test-owned progress state; production creates one inside the named routes. */
  importProgressTracker?: ImportProgressTracker;
  /** Trusted startup build identity for the presentation-only build status read. */
  buildStatus?: BuildStatusConfig;
  /** One plain sentence when an app update left the saved data on its older version (#1919). */
  savedDataNotice?: string;
  now?: () => Date;
  /**
   * No application selection exists: serve the legacy development store
   * read-only and build/select the current store after its first full download.
   */
  firstRun?: {
    repoRoot: string;
    /**
     * The installer's prebuilt card-data folder. When set, first run builds and
     * selects the store from it at start; a failure leaves the download path.
     */
    bundleDirectory?: string;
    /** Test seam: replaces the out-of-process store builder. */
    build?: FirstRunStoreBuilder;
  };
}

// The built app is same-origin; card images and set symbols may also come from Scryfall's image hosts.
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://cards.scryfall.io https://svgs.scryfall.io",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// Provider SVGs are untrusted documents when opened directly; sandbox them and
// disable every resource load except their own inline presentation styles.
const setSymbolContentSecurityPolicy = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

// The only successful /api response the browser may cache: card-image bytes,
// which the media route validates and tags with the stored sha256 ETag.
const cardImageRoute = "/api/images/:printingId/:face/:size";

/**
 * The shell owns this process over IPC. Tell it once that the first-run store is
 * selected so it can drain this legacy server and start the selected one.
 */
export function sendFirstRunComplete(
  parent: { connected?: boolean; send?: (message: unknown) => unknown } = process,
  owner = process.env.MTG_RUNTIME_OWNER,
): void {
  if (!owner || !parent.connected || !parent.send) return;
  parent.send({ format: "archive-owned-runtime-v1", owner, status: "first-run-complete" });
}

const catalogReaderUnavailable = { error: "Catalog reader unavailable; verification or recovery required" };
class RequestCatalogViewError extends Error {}

export function registerStorageFullErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RequestCatalogViewError) return reply.code(503).send(catalogReaderUnavailable);
    if (!isStorageFullError(error)) return reply.send(error);
    return reply.code(507).send(STORAGE_FULL_RESPONSE);
  });
}

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: false,
    bodyLimit: MAX_COLLECTION_BYTES + 1024 * 1024,
    frameworkErrors(error, _request, reply) {
      const statusCode = error.statusCode ?? 500;
      const body = JSON.stringify(
        statusCode >= 500
          ? { error: "Internal Server Error", message: error.message, statusCode }
          : { error: "Bad Request", code: error.code, message: error.message, statusCode },
      );
      reply.raw.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "cache-control": "no-store",
      });
      reply.raw.end(body);
    },
  });
  registerStorageFullErrorHandler(app);
  if (options.catalogWriteStore && !options.catalogReadStore)
    throw new Error("A catalog writer requires its verified read store");
  if (options.catalogMaintenanceStore && (!options.catalogReadStore || !options.backupDirectory)) {
    throw new Error("Catalog maintenance requires its verified read store and an explicit backup directory");
  }
  if (options.firstRun && options.catalogReadStore) {
    throw new Error("A first-run setup cannot use a selected store");
  }
  await options.catalogMaintenanceStore?.recover?.();
  const writeToken = randomUUID();
  // One long-lived reader per composition serves catalog-only reads; the warm-up plans its statements at start.
  const sharedCatalogReader = options.catalogReadStore && createSharedCatalogReader(options.catalogReadStore);
  const warmUp = createCatalogWarmUp(
    options.catalogReadStore?.warm && sharedCatalogReader
      ? {
          warm: async () => {
            await options.catalogReadStore!.warm!();
            await sharedCatalogReader.warm();
          },
        }
      : options.catalogReadStore,
  );
  const savedRequests = new WeakSet<FastifyRequest>();
  let verificationTask: Promise<void> | undefined;
  let closing = false;
  const verificationBusy = () =>
    !!verificationTask || options.catalogReadStore?.verificationStatus?.().state === "running";
  const now = options.now ?? (() => new Date());
  const storageObservation = createStorageObservationController(
    options.storageObservationProvider,
    now,
    options.storageObservationLayout,
  );
  const comparisonRunner = createComparisonRunner();
  let catalog: DatabaseConnection | undefined;
  let commanderProfileRuntime: CommanderProfileRuntime | undefined;
  const readerLeases = new WeakMap<FastifyRequest, CatalogReadLease>();
  const liveReaderLeases = new Set<CatalogReadLease>();
  const catalogForRequest = (request: FastifyRequest) => {
    try {
      return readerLeases.get(request)?.connection ?? catalog;
    } catch (cause) {
      throw new RequestCatalogViewError(catalogReaderUnavailable.error, { cause });
    }
  };
  const sharedCatalogRead = <T>(request: FastifyRequest, read: (connection: DatabaseConnection) => T) => {
    const lease = readerLeases.get(request);
    return sharedCatalogReader && lease
      ? sharedCatalogReader.use(lease, read)
      : Promise.resolve(read(catalogForRequest(request)!));
  };
  const hasCatalogForRequest = (request: FastifyRequest) => readerLeases.has(request) || Boolean(catalog);
  const catalogReviewForRequest = (request: FastifyRequest) => {
    const lease = readerLeases.get(request);
    return lease ? catalogReviewBinding(lease) : undefined;
  };
  function releaseReader(request: FastifyRequest) {
    const lease = readerLeases.get(request);
    if (!lease) return;
    readerLeases.delete(request);
    liveReaderLeases.delete(lease);
    lease.release();
  }
  const applyCatalogUserWrite = options.catalogWriteStore
    ? async <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => {
        const lease = readerLeases.get(request);
        if (!lease) throw new Error("Verified request lease required");
        requireCatalogReview(review, lease);
        const saved = await options.catalogWriteStore!.apply(lease, plan);
        savedRequests.add(request);
        return saved;
      }
    : undefined;
  const catalogAfterWriteForRequest = async (request: FastifyRequest) => {
    releaseReader(request);
    try {
      const lease = await options.catalogReadStore!.acquire();
      if (request.raw.aborted || request.raw.socket.destroyed) {
        lease.release();
        return undefined;
      }
      readerLeases.set(request, lease);
      liveReaderLeases.add(lease);
      return lease.connection;
    } catch {
      releaseReader(request);
      return undefined;
    }
  };
  const refresh: CatalogRefreshControls = { state: { state: "idle" }, abort: undefined, task: undefined };
  const rulesRefresh: CatalogRefreshControls = { state: { state: "idle" }, abort: undefined, task: undefined };
  const backup: BackupControls = { state: { state: "idle" }, task: undefined, automatic: { state: "idle" } };
  const media: MediaControls = { state: { state: "idle" }, abort: undefined, task: undefined };
  const deckPreviewCache = new DeckImportPreviewCache();
  // The selected-store server calls buildApp directly, bypassing index.ts.
  const deckKitCardDataDir =
    options.deckKitCardDataDir ??
    (options.catalogMaintenanceStore && process.env.MTG_TOOL_DECK_KIT_DATA
      ? resolve(process.env.MTG_TOOL_DECK_KIT_DATA)
      : options.catalogMaintenanceStore && process.env.MTG_TOOL_DATA_ROOT
        ? join(process.env.MTG_TOOL_DATA_ROOT, "deck-kit")
        : undefined);
  const deckFactsCardDataDir =
    deckKitCardDataDir ??
    (options.catalogMaintenanceStore
      ? resolve(dirname(fileURLToPath(import.meta.url)), "../../../.local/deck-kit")
      : undefined);

  const defaultDatabasePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../.local/catalog/catalog.sqlite",
  );
  if (options.catalogReadStore && options.catalogDatabasePath !== undefined && options.catalogDatabasePath !== false) {
    throw new Error("A split reader store cannot be combined with a legacy database pathname");
  }
  const databasePath = options.catalogReadStore
    ? false
    : options.catalogDatabasePath === undefined
      ? defaultDatabasePath
      : options.catalogDatabasePath;
  if (databasePath !== false) {
    await mkdir(dirname(databasePath), { recursive: true });
    catalog = openDatabase(databasePath);
    migrateDatabase(catalog);
  }
  const catalogWorkingDirectory =
    options.catalogWorkingDirectory ?? (databasePath === false ? "" : join(dirname(databasePath), "ingestion"));
  const firstRun = options.firstRun;
  // Once this process publishes (or observes) a first-run selection, the legacy
  // store may no longer be written or refreshed: the selected store needs a restart.
  let firstRunReady = false;
  // The first-run flow finishes by publishing a new selection from the downloaded
  // archive; the running process keeps serving the read-only legacy store.
  const completeFirstRun = firstRun
    ? (() => {
        const complete = createFirstRunRefreshCompletion({
          repoRoot: firstRun.repoRoot,
          legacyCatalogPath: databasePath || undefined,
          ...(firstRun.build ? { build: firstRun.build } : {}),
        });
        return async (report: CatalogRefreshReport, workingDirectory: string, signal?: AbortSignal) => {
          await complete(report, workingDirectory, signal);
          firstRunReady = true;
          sendFirstRunComplete();
        };
      })()
    : undefined;
  if (firstRun?.bundleDirectory) {
    const bundled = createBundledFirstRun({
      repoRoot: firstRun.repoRoot,
      bundleDirectory: firstRun.bundleDirectory,
      ...(firstRun.build ? { build: firstRun.build } : {}),
    });
    // Runs in the refresh slot, so the notice shows progress and no second start can race it.
    app.addHook("onListen", async () => {
      const controller = new AbortController();
      const startedAt = now().toISOString();
      refresh.abort = controller;
      refresh.state = { state: "running", startedAt, origin: "included" };
      refresh.task = (async () => {
        // Place the installer's deck-builder data before the card-database step;
        // its failure is logged and never stops that step.
        if (deckKitCardDataDir) {
          try {
            await placeBundledDeckKitData({
              bundleDirectory: firstRun.bundleDirectory!,
              dataDir: deckKitCardDataDir,
              signal: controller.signal,
            });
          } catch (error: unknown) {
            if (!closing)
              console.error(
                "The bundled deck-builder data could not be used; the card-data download stays available",
                error,
              );
          }
        }
        await bundled(controller.signal);
      })()
        .then(() => {
          firstRunReady = true;
          const cardsReady = Boolean(deckKitCardDataDir && existsSync(join(deckKitCardDataDir, "cards.json")));
          refresh.state = {
            state: "succeeded",
            startedAt,
            completedAt: now().toISOString(),
            origin: "included",
            ...(cardsReady ? {} : { deckData: { state: "failed" } }),
          };
          sendFirstRunComplete();
        })
        .catch((error: unknown) => {
          if (!closing)
            console.error("The bundled card data could not be used; the card-data download stays available", error);
          refresh.state = { state: "failed", startedAt, completedAt: now().toISOString(), origin: "included" };
        })
        .finally(() => {
          refresh.abort = undefined;
          refresh.task = undefined;
        });
    });
  }
  const backupDirectory =
    options.backupDirectory ?? (databasePath === false ? "" : join(dirname(databasePath), "backups"));
  let currentBackupDirectory = backupDirectory;
  const setBackupDirectory = options.setBackupDirectory
    ? async (directory: string) => {
        await options.setBackupDirectory!(directory);
        currentBackupDirectory = directory;
      }
    : undefined;
  // One resolver: status, both starts and the production scheduler gate must
  // agree on whether this folder is enrolled, automatically managed or refused.
  const managedBackupContextResolver =
    options.managedBackupContextResolver ??
    (options.managedBackupEnrollment
      ? createManagedBackupContextResolver(options.managedBackupEnrollment, options.setBackupDirectory)
      : undefined);
  const defaultImageCacheDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.local/media/images");
  const imageCacheDirectory =
    options.imageCacheDirectory === undefined ? defaultImageCacheDirectory : options.imageCacheDirectory;
  const imageCache =
    imageCacheDirectory === false ? undefined : new PrintingImageCache(imageCacheDirectory, options.imageFetcher);
  const refreshRunner =
    options.refreshRunner ??
    (async (input: {
      workingDirectory: string;
      signal?: AbortSignal;
      onProgress?: (progress: CatalogRefreshProgress) => void;
    }) =>
      (await runMaintenanceJob(
        {
          kind: "refresh",
          databasePath: databasePath as string,
          workingDirectory: input.workingDirectory,
        },
        { signal: input.signal, onProgress: input.onProgress },
      )) as CatalogRefreshReport);
  const backupRunner =
    options.backupRunner ??
    (async (_connection: DatabaseConnection, backupPath: string) =>
      (await runMaintenanceJob({
        kind: "backup",
        databasePath: databasePath as string,
        backupPath,
      })) as VerifiedBackup);
  const rulesRunner = async (input: RefreshCommanderFactsOptions) => {
    const report = options.rulesDataRefreshRunner
      ? await options.rulesDataRefreshRunner(input)
      : ((await runMaintenanceJob(
          { kind: "rules-data", databasePath: databasePath as string, workingDirectory: input.workingDirectory },
          { signal: input.signal, onProgress: input.onProgress },
        )) as CommanderFactsRefreshReport);
    // The refresh has committed; derive its Commander lists through the serial slot.
    await commanderProfileRuntime?.checkAfterCardDataRefresh();
    return report;
  };
  // The production store owns its own rules-data refresh, so the same completion
  // hook wraps that method instead of the worker runner above.
  const rulesMaintenanceStore = options.catalogMaintenanceStore
    ? new Proxy(options.catalogMaintenanceStore, {
        get(target, property) {
          if (property === "refreshRulesData") {
            return async (input: Parameters<NonNullable<CatalogMaintenanceStore["refreshRulesData"]>>[0]) => {
              const report = await target.refreshRulesData!(input);
              await commanderProfileRuntime?.checkAfterCardDataRefresh();
              return report;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : undefined;

  app.addHook("preClose", async () => {
    await comparisonRunner.close();
  });
  const localAi = createLocalAi(options.localAiSetting);
  app.addHook("preClose", async () => localAi.close());
  app.addHook("onClose", async () => {
    closing = true;
    commanderProfileRuntime?.stop();
    warmUp.stop();
    options.catalogReadStore?.stopVerification?.();
    refresh.abort?.abort();
    rulesRefresh.abort?.abort();
    media.abort?.abort();
    await storageObservation.close();
    await Promise.allSettled(
      [
        refresh.task,
        rulesRefresh.task,
        backup.task,
        backup.reviewTask,
        backup.enrollmentTask,
        media.task,
        verificationTask,
        commanderProfileRuntime?.idle(),
      ].filter(Boolean) as Promise<void>[],
    );
    for (const lease of liveReaderLeases) lease.release();
    liveReaderLeases.clear();
    sharedCatalogReader?.close();
    catalog?.close();
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!isLoopbackAuthority(request.headers.host ?? "")) {
      return reply.code(403).send({ error: "Loopback host required" });
    }

    const origin = request.headers.origin;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      return reply.code(403).send({ error: "Loopback origin required" });
    }
    const planRoute =
      request.method === "GET" &&
      (request.url.split("?")[0] === "/api/decks/plan" || request.url.split("?")[0] === "/api/decks/plan/");
    if (
      Object.entries(request.query as Record<string, unknown>).some(
        ([key, value]) =>
          typeof value !== "string" &&
          !(
            planRoute &&
            (key === "deckId" || key === "share") &&
            Array.isArray(value) &&
            value.every((item) => typeof item === "string")
          ),
      )
    ) {
      return reply.code(400).send({ error: "Each query parameter must have one text value" });
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      if (!origin || !isAllowedOrigin(origin)) {
        return reply.code(403).send({ error: "Loopback origin required for changes" });
      }
      if (request.headers["x-mtg-tool-write-token"] !== writeToken) {
        return reply.code(403).send({ error: "Current local write token required" });
      }
      if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
        return reply.code(415).send({ error: "Changes require JSON content" });
      }
    }
    // The selection is published; the running process still holds the legacy
    // store open, so no further write or refresh is valid until a restart.
    if (firstRunReady && !["GET", "HEAD", "OPTIONS"].includes(request.method) && request.url.startsWith("/api/")) {
      return reply.code(503).send({
        error: "The first-run store is ready. Restart The Infinite Archive to use it.",
        code: "first-run-restart-required",
      });
    }
    // No selection exists yet: nothing may be written into the legacy development
    // store, because selecting the new store would silently discard it. The one
    // permitted change is the download that creates that store.
    if (
      firstRun &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      request.url.split("?")[0] !== "/api/catalog/refresh" &&
      request.url.split("?")[0] !== "/api/catalog/refresh/cancel"
    ) {
      return reply.code(503).send({
        error: "Download card data first. The first card-data download creates this store.",
        code: "first-run-catalog-required",
      });
    }
    if (
      options.catalogReadStore &&
      request.url.startsWith("/api/") &&
      !request.is404 &&
      request.routeOptions.url !== "/*"
    ) {
      const mode = request.routeOptions.config?.splitStore;
      // Job status/cancellation must remain reachable during pending smoke or recovery.
      if (mode === "job" || ((mode === "maintenance" || mode === "health") && options.catalogMaintenanceStore)) return;
      // Static presentation reads never open the catalog or wait for warm-up.
      if (mode === "static") return;
      if (mode !== "read" && mode !== "health" && !(mode === "write" && options.catalogWriteStore)) {
        return reply.code(503).send({ error: "This split-store operation is not available yet" });
      }
      try {
        // A request during the warm-up waits for that same check instead of
        // repeating it; both paths keep every stale-data refusal.
        await warmUp.idle();
        const lease = await options.catalogReadStore.acquire();
        if (reply.raw.destroyed || request.raw.aborted) {
          lease.release();
          return reply.code(503).send({ error: "Catalog request closed" });
        }
        readerLeases.set(request, lease);
        liveReaderLeases.add(lease);
        reply.raw.once("close", () => releaseReader(request));
        request.raw.once("aborted", () => releaseReader(request));
      } catch {
        return reply.code(503).send(catalogReaderUnavailable);
      }
    }
  });

  app.addHook("onResponse", async (request) => {
    releaseReader(request);
    // After the response, so a save's own fresh-reader acquire runs first.
    if (savedRequests.delete(request)) warmUp.afterSave();
  });
  app.addHook("onTimeout", async (request) => {
    releaseReader(request);
    // A save that committed but timed out on the wire still deserves its warm-up.
    if (savedRequests.delete(request)) warmUp.afterSave();
  });

  app.addHook("onListen", async () => {
    // Startup and recovery are complete; pre-pay the first request's verification.
    options.catalogReadStore?.startVerification?.();
    warmUp.afterStart();
  });

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header(
      "content-security-policy",
      request.routeOptions.url === "/api/set-symbols/:code" ? setSymbolContentSecurityPolicy : contentSecurityPolicy,
    );
    const cacheableImage =
      request.method === "GET" &&
      request.routeOptions.url === cardImageRoute &&
      (reply.statusCode === 200 || reply.statusCode === 304);
    if ((request.url.startsWith("/api/") || request.routeOptions.url?.startsWith("/api/")) && !cacheableImage)
      reply.header("cache-control", "no-store");
    if (
      ["GET", "HEAD"].includes(request.method) &&
      readerLeases.has(request) &&
      options.catalogReadStore?.verificationStatus?.().state === "failed"
    ) {
      reply.code(503).type("application/json");
      return JSON.stringify({ error: "Catalog verification failed; restore or rebuild the catalog" });
    }
    return payload;
  });

  app.get("/api/health", { config: { splitStore: "health" } }, async (request, reply) => {
    const maintenance = await options.catalogMaintenanceStore?.status();
    // The first-run notice uses this header instead of the user agent; the strict
    // JSON health contract stays unchanged for the browser.
    if (firstRun && process.env.MTG_RUNTIME_OWNER) reply.header("x-mtg-tool-shell", "1");
    // The desktop shell shows this once after it opens; the JSON contract stays unchanged.
    if (options.savedDataNotice) reply.header("x-mtg-tool-saved-data-notice", options.savedDataNotice);
    return {
      service: "mtg-tool",
      status: "ok" as const,
      writeToken,
      catalog: firstRun
        ? null
        : maintenance
          ? maintenance.active
          : catalogForRequest(request)
            ? activeCatalogSummary(catalogForRequest(request)!)
            : null,
      ...(maintenance ? { catalogAvailability: maintenance.availability } : {}),
    };
  });

  registerBuildStatusRoutes(app, options.buildStatus);
  registerLocalAiRoutes(app, localAi);
  const defaultDataRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.local");
  registerRuleBookRoutes(app, {
    dataRoot: options.ruleBookRoot ?? defaultDataRoot,
    ...(options.ruleBookFetch ? { fetch: options.ruleBookFetch } : {}),
  });

  app.get("/api/catalog/verification", { config: { splitStore: "job" } }, async (_request, reply) => {
    const status = options.catalogReadStore?.verificationStatus?.();
    if (!status) return reply.code(503).send({ error: "Catalog verification is unavailable" });
    // The measurement and the failure reason come from the deep worker, never
    // from a stored number. Progress is attached only while the store reports a
    // running check, so a terminal status can never keep publishing a counter.
    const runtime = catalogVerificationRuntime();
    return {
      ...status,
      ...(status.state === "running" && runtime.progress ? { progress: runtime.progress } : {}),
      ...(status.state === "failed" && runtime.error ? { error: runtime.error } : {}),
    };
  });
  app.post("/api/catalog/verification", { config: { splitStore: "job" } }, async (request, reply) => {
    const store = options.catalogReadStore;
    if (!store?.verifyNow || !store.verificationStatus)
      return reply.code(503).send({ error: "Catalog verification is unavailable" });
    if (
      Object.keys(request.query as object).length ||
      !request.body ||
      typeof request.body !== "object" ||
      Array.isArray(request.body) ||
      Object.keys(request.body).length
    )
      return reply.code(400).send({ error: "Verification accepts an empty JSON object" });
    if (store.verificationStatus().state === "failed")
      return reply.code(503).send({ error: "Catalog verification failed; restore or rebuild the catalog" });
    if (
      verificationBusy() ||
      refresh.task ||
      rulesRefresh.task ||
      backup.task ||
      backup.reviewTask ||
      backup.enrollmentTask ||
      media.task ||
      storageObservation.isRunning()
    )
      return reply.code(409).send({ error: "Another update or backup is running. Try again when it finishes." });
    verificationTask = Promise.resolve()
      .then(() => store.verifyNow!())
      .catch((error: unknown) => {
        if (!closing) console.error("Catalog verification failed; catalog use is blocked", error);
      })
      .finally(() => {
        verificationTask = undefined;
      });
    return reply.code(202).send({ state: "running" });
  });

  const boosterContentsPath =
    options.boosterContentsPath ??
    (options.priceHistoryPath
      ? join(dirname(options.priceHistoryPath), "booster-contents.json")
      : databasePath === false
        ? undefined
        : join(dirname(databasePath), "booster-contents.json"));
  await useBoosterContents(boosterContentsPath ?? null);
  const rulingsPath =
    options.rulingsPath ?? (boosterContentsPath ? join(dirname(boosterContentsPath), "rulings.sqlite") : undefined);
  const catalogRoutes = registerCatalogRoutes(app, {
    catalog,
    catalogReadStore: options.catalogReadStore,
    now,
    refresh,
    refreshRunner,
    catalogWorkingDirectory,
    maintenanceStore: options.catalogMaintenanceStore,
    deckKitCardDataDir,
    boosterContentsPath,
    fetchBoosterContents: options.fetchBoosterContents ?? fetchBoosterContentsData,
    rulingsPath,
    fetchRulings: options.fetchRulings ?? fetchRulingsData,
    onLegacyRefreshComplete: completeFirstRun,
    onCatalogActivated: async () => commanderProfileRuntime?.checkAfterCatalogActivation(),
    onCardDataReplaced:
      options.onCardDataReplaced ?? (async () => commanderProfileRuntime?.checkAfterCardDataRefresh()),
    autoRefresh: options.catalogAutoRefresh,
    otherMaintenanceRunning: () =>
      !!backup.task ||
      !!backup.reviewTask ||
      !!backup.enrollmentTask ||
      !!rulesRefresh.task ||
      storageObservation.isRunning(),
    verificationRunning: () => verificationBusy(),
    waitForVerification: () =>
      verificationTask ?? (verificationBusy() ? options.catalogReadStore?.verifyNow?.() : undefined),
  });
  registerCommanderFactsRoutes(app, {
    catalog,
    now,
    refresh: rulesRefresh,
    runner: rulesRunner,
    workingDirectory: catalogWorkingDirectory,
    maintenanceStore: rulesMaintenanceStore,
    otherMaintenanceRunning: () =>
      !!backup.task ||
      !!backup.reviewTask ||
      !!backup.enrollmentTask ||
      !!refresh.task ||
      storageObservation.isRunning() ||
      verificationBusy(),
  });
  const maintenanceRoutes = registerMaintenanceRoutes(app, {
    catalog,
    now,
    backup,
    backupRunner,
    backupDirectory,
    getBackupDirectory: () => currentBackupDirectory,
    setBackupDirectory,
    maintenanceStore: options.catalogMaintenanceStore,
    managedBackupEnrollment: options.managedBackupEnrollment,
    managedBackupContextResolver,
    otherMaintenanceRunning: () =>
      !!refresh.task || !!rulesRefresh.task || !!backup.enrollmentTask || storageObservation.isRunning(),
    verificationRunning: () => verificationBusy(),
  });
  if (options.automaticBackup) {
    let scheduled: { cancel(): void } | undefined;
    app.addHook("onListen", async () => {
      scheduled = scheduleAutomaticBackup({
        delayMs: options.automaticBackup!.delayMs,
        check: options.automaticBackup!.check,
        start: (signal) => maintenanceRoutes.startAutomaticBackup(signal),
        report: (state) => {
          backup.automatic = state;
        },
      });
    });
    app.addHook("preClose", async () => {
      scheduled?.cancel();
    });
  }
  registerStorageObservationRoutes(app, {
    controller: storageObservation,
    otherMaintenanceRunning: () =>
      !!backup.task ||
      !!backup.reviewTask ||
      !!backup.enrollmentTask ||
      !!refresh.task ||
      !!rulesRefresh.task ||
      verificationBusy(),
  });
  registerMediaRoutes(app, {
    preconProjectionPath: options.preconProjectionPath,
    catalog,
    catalogForRequest,
    hasCatalog: hasCatalogForRequest,
    ...(sharedCatalogReader ? { sharedCatalogRead } : {}),
    catalogReadStore: options.catalogReadStore,
    imageCache,
    media,
    now,
    verificationRunning: () => verificationBusy(),
  });
  registerCardsRoutes(app, { catalog, catalogForRequest, sharedCatalogRead, rulingsPath });
  registerSetsRoutes(app, { catalog, catalogForRequest });
  registerPreconsRoutes(app, {
    catalogForRequest,
    projectionPath: options.preconProjectionPath,
    deckKitCardDataDir: deckFactsCardDataDir,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    now,
  });
  const priceHistoryPath =
    options.priceHistoryPath ??
    (databasePath === false ? undefined : join(dirname(databasePath), PRICE_HISTORY_FILENAME));
  registerPriceHistoryRoutes(app, { catalog, catalogForRequest, priceHistoryPath });
  registerCollectionRoutes(app, {
    catalog,
    catalogForRequest,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    catalogAfterWriteForRequest,
    now,
  });
  registerNamedCollectionRoutes(app, {
    catalog,
    catalogForRequest,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    importProgress: options.importProgressTracker,
    priceHistoryPath,
    now,
  });
  commanderProfileRuntime = registerCommanderProfileRoutes(app, {
    catalog,
    catalogForRequest,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    readStore: options.catalogReadStore,
    writeStore: options.catalogWriteStore,
    artifact:
      options.commanderRulesProfileArtifact === undefined
        ? await loadBundledCommanderRulesProfileArtifact()
        : options.commanderRulesProfileArtifact === false
          ? undefined
          : options.commanderRulesProfileArtifact,
    modernArtifact:
      options.modernRulesProfileArtifact ??
      (options.commanderRulesProfileArtifact === undefined
        ? await loadBundledCommanderRulesProfileArtifact("modern-2026-09-25-v1.json")
        : undefined),
    deckKitCardDataDir,
    ...(options.commanderScryfallProfile === undefined ? {} : { scryfallProfile: options.commanderScryfallProfile }),
    otherMaintenanceRunning: () =>
      !!backup.task ||
      !!backup.reviewTask ||
      !!backup.enrollmentTask ||
      !!refresh.task ||
      !!rulesRefresh.task ||
      storageObservation.isRunning(),
    now,
  });
  // A bounded, non-blocking chance after the catalog is ready. Server start never
  // waits for the check, and a failure leaves the last-good profile in place.
  app.addHook("onListen", async () => {
    void warmUp.idle().then(() => commanderProfileRuntime?.checkOnOpen());
  });
  if (options.automaticCatalogCheck) {
    const intervalMs = options.automaticCatalogCheck.intervalMs ?? 24 * 60 * 60 * 1000;
    let timer: ReturnType<typeof setInterval> | undefined;
    let checking = false;
    let stopped = false;
    let refreshOffered = false;
    const checkForUpdate = async () => {
      // Another maintenance job, a tick while one request is in flight, or a closing app waits.
      if (checking || closing || stopped) return;
      if (!options.catalogMaintenanceStore?.check && !catalog) return;
      checking = true;
      try {
        // A new install verifies its card data at first start; skipping here would lose the update for a day.
        await catalogRoutes.waitForVerification?.();
        if (closing || stopped || catalogRoutes.busy()) return;
        const check = await catalogRoutes.checkCatalog();
        // One automatic refresh per start, from the first successful check only; a failed
        // run is shown in the refresh status and waits for the next start or a manual run.
        if (!refreshOffered) {
          refreshOffered = true;
          const started = await catalogRoutes.refreshAtStart(check, () => closing || stopped);
          if (!started) await catalogRoutes.refreshDeckExtrasAtStart(check, () => closing || stopped);
        }
      } catch {
        // An offline or failed check leaves the active catalog in use.
      } finally {
        checking = false;
      }
    };
    app.addHook("onListen", async () => {
      void warmUp.idle().then(() => {
        if (closing || stopped) return;
        void checkForUpdate();
        timer = setInterval(() => void checkForUpdate(), intervalMs);
        timer.unref?.();
      });
    });
    app.addHook("onClose", async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    });
  }
  registerDecksRoutes(app, {
    catalog,
    deckKitCardDataDir: deckFactsCardDataDir,
    catalogForRequest,
    sharedCatalogRead,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    catalogAfterWriteForRequest,
    releaseCatalogForRequest: releaseReader,
    comparisonRunner,
    importProgress: options.importProgressTracker,
    now,
    previewCache: deckPreviewCache,
  });

  registerWishlistRoutes(app, {
    catalog,
    catalogForRequest,
    catalogReviewForRequest,
    applyCatalogUserWrite,
    catalogAfterWriteForRequest,
    now,
  });
  registerTradeRoutes(app, { catalog, catalogForRequest, catalogReviewForRequest, applyCatalogUserWrite, now });

  if (options.serveWeb ?? true) {
    const webRoot = options.webRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
    try {
      await access(resolve(webRoot, "index.html"));
      await app.register(fastifyStatic, { root: webRoot });
      app.setNotFoundHandler((request, reply) => {
        const pathname = new URL(request.url, "http://localhost").pathname;
        if (pathname.startsWith("/api/") || pathname.startsWith("/assets/") || /\.[^/]+$/.test(pathname)) {
          return reply.code(404).send({ error: "Not found" });
        }
        return reply.sendFile("index.html");
      });
    } catch {
      app.get("/", (_request, reply) => reply.code(503).send({ error: "Web build unavailable; run pnpm build" }));
    }
  }

  return app;
}
