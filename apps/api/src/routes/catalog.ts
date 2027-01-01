import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type {
  BoosterContentsReport,
  CatalogMaintenanceStore,
  CatalogReadStore,
  CatalogRefreshReport,
  DatabaseConnection,
  FetchBoosterContentsOptions,
  FetchRulingsOptions,
  RulingsReport,
} from "@mtg-tool/data";
import {
  checkScryfallCatalog,
  readBoosterContents,
  readCatalogPins,
  readCatalogUpdateCheck,
  SCRYFALL_USER_AGENT,
  useBoosterContents,
} from "@mtg-tool/data";
import type { CatalogRefreshProgress, CatalogUpdateCheck } from "@mtg-tool/shared";
import type { CatalogAutoRefreshSetting } from "../catalog-auto-refresh.js";
import { fetchOracleCardData } from "../../../../packages/deck-kit/lib/fetch.mjs";
import type { DeckDataSourceStatus } from "../../../../packages/deck-kit/lib/fetch.mjs";
import {
  activeCatalogSummary,
  safeErrorMessage,
  type CatalogRefreshControls,
  type CatalogRefreshState,
} from "./shared.js";

const ORACLE_TAGS_FILE = "oracle-tags.json";

export interface CatalogDeps {
  catalog: DatabaseConnection | undefined;
  catalogReadStore?: CatalogReadStore;
  maintenanceStore?: CatalogMaintenanceStore;
  /** Any maintenance job except catalog verification. */
  otherMaintenanceRunning?: () => boolean;
  /** Reported separately so a refusal names verification instead of the generic job. */
  verificationRunning?: () => boolean;
  waitForVerification?: () => Promise<void> | undefined;
  /** Production only: the persisted "refresh card data at start" choice. */
  autoRefresh?: CatalogAutoRefreshSetting;
  now: () => Date;
  refresh: CatalogRefreshControls;
  refreshRunner: (options: {
    main: DatabaseConnection;
    workingDirectory: string;
    signal?: AbortSignal;
    onProgress?: (progress: CatalogRefreshProgress) => void;
  }) => Promise<CatalogRefreshReport>;
  catalogWorkingDirectory: string;
  deckKitCardDataDir?: string;
  boosterContentsPath?: string;
  fetchBoosterContents?: (options: FetchBoosterContentsOptions) => Promise<BoosterContentsReport>;
  rulingsPath?: string;
  fetchRulings?: (options: FetchRulingsOptions) => Promise<RulingsReport>;
  onCatalogActivated?: () => Promise<void>;
  /** Runs after the deck-kit card file was replaced, before refresh reports success. */
  onCardDataReplaced?: () => Promise<void>;
  /** First run only: builds and selects the current store after the first full download. */
  onLegacyRefreshComplete?: (
    report: CatalogRefreshReport,
    workingDirectory: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export function registerCatalogRoutes(app: FastifyInstance, deps: CatalogDeps) {
  // Check other jobs first: only a lone verification gets the specific state.
  const busyRefusal = () =>
    deps.otherMaintenanceRunning?.()
      ? { error: "Another update or backup is running. Try again when it finishes." }
      : deps.verificationRunning?.()
        ? {
            error: "The app is still checking your card data. Try again in a few minutes.",
            code: "catalog-verification-running",
          }
        : undefined;
  // One testable result shape whether the pins live with the maintenance store
  // or the legacy connection.
  const checkCatalog = async (): Promise<CatalogUpdateCheck> => {
    if (deps.maintenanceStore?.check) return deps.maintenanceStore.check();
    if (!deps.catalog) throw new Error("Catalog unavailable");
    const active = activeCatalogSummary(deps.catalog);
    return checkScryfallCatalog({
      active: active ? { snapshotId: active.snapshotId, providerUpdatedAt: active.providerUpdatedAt } : null,
      metadataSqlite: deps.catalog.sqlite,
    });
  };
  const lastCheck = (): CatalogUpdateCheck | null => {
    if (!deps.catalog) return null;
    return readCatalogUpdateCheck(deps.catalog.sqlite, readCatalogPins(deps.catalog.sqlite)?.snapshotId ?? null);
  };
  app.get("/api/catalog/status", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (deps.maintenanceStore) return { ...(await deps.maintenanceStore.status()), refresh: deps.refresh.state };
    if (!deps.catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    return { active: activeCatalogSummary(deps.catalog), check: lastCheck(), refresh: deps.refresh.state };
  });

  app.post("/api/catalog/check", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (!deps.maintenanceStore?.check && !deps.catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    if (deps.refresh.task)
      return reply.code(409).send({ error: "A card data update is running. Try again when it finishes." });
    const refused = busyRefusal();
    if (refused) return reply.code(409).send(refused);
    const check = await checkCatalog();
    if (deps.maintenanceStore?.check)
      return { ...(await deps.maintenanceStore.status()), check, refresh: deps.refresh.state };
    return { active: activeCatalogSummary(deps.catalog!), check, refresh: deps.refresh.state };
  });

  type DeckExtrasSource = "cards" | "tags" | "refs" | "forge-lists";
  const fetchDeckData = fetchOracleCardData as unknown as (options: {
    dataDir: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
    warn?: (message: string) => void;
    only?: DeckExtrasSource[];
  }) => Promise<DeckDataSourceStatus[]>;

  const fetchDeckDataSources = async (
    log: typeof app.log,
    signal: AbortSignal,
    { only, boosters, rulings }: { only?: DeckExtrasSource[]; boosters: boolean; rulings: boolean },
  ): Promise<DeckDataSourceStatus[]> => {
    const sources: DeckDataSourceStatus[] = [];
    if (only === undefined || only.length > 0) {
      const rows = await fetchDeckData({
        dataDir: deps.deckKitCardDataDir!,
        headers: { "User-Agent": SCRYFALL_USER_AGENT, Accept: "application/json" },
        signal,
        warn: (message) => {
          if (log.level) log.warn(message);
          else console.warn(message);
        },
        ...(only ? { only } : {}),
      });
      sources.push(...rows);
    }
    if (boosters && deps.boosterContentsPath && deps.fetchBoosterContents) {
      const boosterPath = deps.boosterContentsPath;
      const limited = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      try {
        limited.throwIfAborted();
        let connection = deps.catalog;
        let release: (() => void) | undefined;
        if (deps.catalogReadStore) {
          const lease = await deps.catalogReadStore.acquire();
          connection = lease.connection;
          release = () => lease.release();
        }
        try {
          if (!connection) throw new Error("Catalog unavailable");
          await deps.fetchBoosterContents({
            connection,
            path: boosterPath,
            signal: limited,
          });
          const verified = await readBoosterContents(boosterPath);
          if (verified.format !== 1) throw new Error("The saved booster contents file could not be verified");
          await useBoosterContents(boosterPath);
          sources.push({ source: "boosters", status: "updated" });
        } finally {
          release?.();
        }
      } catch (error) {
        const message = "Booster contents refresh failed";
        if (log.level) log.warn({ err: error }, message);
        else console.warn(message, safeErrorMessage(error));
        sources.push({ source: "boosters", status: existsSync(boosterPath) ? "kept" : "missing" });
      }
    }
    if (rulings && deps.rulingsPath && deps.fetchRulings) {
      const rulingPath = deps.rulingsPath;
      const limited = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      try {
        limited.throwIfAborted();
        await deps.fetchRulings({ path: rulingPath, signal: limited });
        sources.push({ source: "rulings", status: "updated" });
      } catch (error) {
        const message = "Card rulings refresh failed";
        if (log.level) log.warn({ err: error }, message);
        else console.warn(message, safeErrorMessage(error));
        sources.push({ source: "rulings", status: existsSync(rulingPath) ? "kept" : "missing" });
      }
    }
    return sources;
  };

  const startRefresh = (log: typeof app.log, cachedOnly = false) => {
    const activeCatalog = deps.catalog;
    const controller = new AbortController();
    let current: CatalogRefreshState = {
      state: "running",
      startedAt: deps.now().toISOString(),
    };
    deps.refresh.abort = controller;
    deps.refresh.state = current;
    // Progress belongs to the run that owns this closure. Anything arriving after
    // a newer run replaced the published state, or after this run reached a
    // terminal state, is ignored rather than reviving a finished refresh.
    const publishProgress = (progress: CatalogRefreshProgress): void => {
      if (current.state !== "running" || deps.refresh.state !== current) return;
      current = { ...current, progress };
      deps.refresh.state = current;
    };
    deps.refresh.task = Promise.resolve().then(async () => {
      try {
        let result;
        if (deps.maintenanceStore) {
          result = await deps.maintenanceStore.refresh({
            ...(cachedOnly ? { cachedOnly } : {}),
            signal: controller.signal,
            onProgress: publishProgress,
          });
        } else {
          const report = await deps.refreshRunner({
            main: activeCatalog!,
            workingDirectory: deps.catalogWorkingDirectory,
            signal: controller.signal,
            onProgress: publishProgress,
          });
          // The download is only finished once the first-run store is selected;
          // a failure here is a failed refresh with the store cause attached.
          await deps.onLegacyRefreshComplete?.(report, deps.catalogWorkingDirectory, controller.signal);
          result = report.activation;
        }
        await deps.onCatalogActivated?.();
        let deckData: CatalogRefreshState["deckData"];
        if (!cachedOnly && deps.deckKitCardDataDir) {
          current = { ...current, deckData: { state: "running" } };
          deps.refresh.state = current;
          try {
            const sources = await fetchDeckDataSources(log, controller.signal, { boosters: true, rulings: true });
            deckData = { state: "done", sources };
          } catch (error) {
            const message = "Deck-kit card cache refresh failed";
            if (log.level) log.warn({ err: error }, message);
            else console.warn(message, safeErrorMessage(error));
            deckData = { state: "failed" };
          }
        }
        if (deckData?.state === "done") await deps.onCardDataReplaced?.();
        current = {
          state: "succeeded",
          startedAt: current.startedAt,
          completedAt: deps.now().toISOString(),
          snapshotId: result.snapshotId,
          reusedActiveSnapshot: result.reusedActiveSnapshot,
          ...(deckData ? { deckData } : {}),
        };
      } catch (error) {
        const cancelled =
          controller.signal.aborted &&
          !(error && typeof error === "object" && "activationCommitted" in error && error.activationCommitted);
        current = {
          state: cancelled ? "cancelled" : "failed",
          startedAt: current.startedAt,
          completedAt: deps.now().toISOString(),
          ...(cancelled ? {} : { error: safeErrorMessage(error) }),
        };
      } finally {
        deps.refresh.state = current;
        deps.refresh.abort = undefined;
        deps.refresh.task = undefined;
      }
    });
  };

  // After a new install, role tags, booster lists and rulings were not in the installer:
  // fetch only what is missing in the one start-up refresh slot, without touching
  // the active snapshot. One attempt per start; offline or auto-updates off does nothing.
  const startDeckExtrasRefresh = (
    log: typeof app.log,
    missing: { cardsMissing: boolean; tags: boolean; boosters: boolean; rulings: boolean },
  ) => {
    const controller = new AbortController();
    let current: CatalogRefreshState = {
      state: "running",
      startedAt: deps.now().toISOString(),
      deckData: { state: "running" },
    };
    deps.refresh.abort = controller;
    deps.refresh.state = current;
    deps.refresh.task = Promise.resolve().then(async () => {
      try {
        const sources = await fetchDeckDataSources(log, controller.signal, {
          only: missing.cardsMissing ? undefined : missing.tags ? ["tags"] : [],
          boosters: missing.boosters,
          rulings: missing.rulings,
        });
        if (controller.signal.aborted) {
          current = {
            state: "cancelled",
            startedAt: current.startedAt,
            completedAt: deps.now().toISOString(),
          };
          return;
        }
        // Only a replaced cards.json changes the Commander card-file source; tags and
        // boosters leave its hash and meta dates alone.
        if (sources.some((row) => row.source === "cards" && row.status === "updated"))
          await deps.onCardDataReplaced?.();
        current = {
          state: "succeeded",
          startedAt: current.startedAt,
          completedAt: deps.now().toISOString(),
          deckData: { state: "done", sources },
        };
      } catch (error) {
        if (controller.signal.aborted) {
          current = {
            state: "cancelled",
            startedAt: current.startedAt,
            completedAt: deps.now().toISOString(),
          };
        } else {
          const message = "Deck-kit card cache refresh failed";
          if (log.level) log.warn({ err: error }, message);
          else console.warn(message, safeErrorMessage(error));
          current = {
            state: "succeeded",
            startedAt: current.startedAt,
            completedAt: deps.now().toISOString(),
            deckData: { state: "failed" },
          };
        }
      } finally {
        deps.refresh.state = current;
        deps.refresh.abort = undefined;
        deps.refresh.task = undefined;
      }
    });
  };

  const store = deps.maintenanceStore;
  if (store?.needsNormalizationRestage) {
    let closing = false;
    app.addHook("preClose", async () => {
      closing = true;
    });
    app.addHook("onListen", async () => {
      // shortcut: one attempt per start, add a retry policy if operators need automatic recovery in-session.
      void (async () => {
        if (!(await store.needsNormalizationRestage!()) || closing) return;
        await deps.waitForVerification?.();
        if (!closing && !deps.refresh.task && !busyRefusal()) startRefresh(app.log, true);
      })().catch((error: unknown) => {
        if (!closing) console.warn("Catalog normalization restage check failed", safeErrorMessage(error));
      });
    });
  }

  app.get("/api/catalog/auto-refresh", { config: { splitStore: "maintenance" } }, async () =>
    deps.autoRefresh
      ? { supported: true, enabled: await deps.autoRefresh.read() }
      : { supported: false, enabled: false },
  );
  app.post("/api/catalog/auto-refresh", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (!deps.autoRefresh) return reply.code(501).send({ error: "Automatic card-data refresh is unavailable." });
    const parsed = z.strictObject({ enabled: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose whether automatic refresh is on or off" });
    try {
      await deps.autoRefresh.write(parsed.data.enabled);
    } catch (error) {
      return reply.code(409).send({ error: safeErrorMessage(error) });
    }
    return { supported: true, enabled: parsed.data.enabled };
  });

  app.post("/api/catalog/refresh", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (!deps.catalog && !deps.maintenanceStore) return reply.code(503).send({ error: "Catalog unavailable" });
    if (deps.refresh.task) return reply.code(409).send({ error: "A card data update is already running" });
    const refused = busyRefusal();
    if (refused) return reply.code(409).send(refused);
    const status = deps.maintenanceStore
      ? await deps.maintenanceStore.status()
      : { active: activeCatalogSummary(deps.catalog!) };
    // Check again after async status; another start may have won the local writer slot.
    if (deps.refresh.task)
      return reply.code(409).send({ error: "Another update or backup is running. Try again when it finishes." });
    const refusedAfterStatus = busyRefusal();
    if (refusedAfterStatus) return reply.code(409).send(refusedAfterStatus);
    if ("availability" in status && status.availability !== "healthy" && status.availability !== "unavailable")
      return reply.code(503).send({ error: "Catalog verification or recovery required" });
    startRefresh(request.log);
    return reply.code(202).send({ ...status, refresh: deps.refresh.state });
  });

  app.post("/api/catalog/refresh/cancel", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (!deps.refresh.task || !deps.refresh.abort) {
      return reply.code(409).send({ error: "No catalog refresh is running" });
    }
    deps.refresh.abort.abort();
    return reply.code(202).send({ refresh: deps.refresh.state });
  });

  // The start-up refresh runs the same job as the button, never overlapping any
  // other job. Each guard is re-read after the last await, so a manual refresh
  // that won the slot meanwhile keeps it; the caller allows one attempt per start.
  const refreshAtStart = async (check: CatalogUpdateCheck, closing: () => boolean): Promise<boolean> => {
    if (check.result !== "update-available" || !deps.maintenanceStore || !deps.autoRefresh) return false;
    if (!(await deps.autoRefresh.read())) return false;
    await deps.waitForVerification?.();
    if ((await deps.maintenanceStore.status()).availability !== "healthy") return false;
    if (closing() || deps.refresh.task || busyRefusal()) return false;
    startRefresh(app.log);
    return true;
  };

  const refreshDeckExtrasAtStart = async (check: CatalogUpdateCheck, closing: () => boolean): Promise<boolean> => {
    if (check.result === "unknown" || !deps.maintenanceStore || !deps.autoRefresh || !deps.deckKitCardDataDir)
      return false;
    if (!(await deps.autoRefresh.read())) return false;
    const cardsMissing = !existsSync(join(deps.deckKitCardDataDir, "cards.json"));
    const tags = cardsMissing || !existsSync(join(deps.deckKitCardDataDir, ORACLE_TAGS_FILE));
    const boosters = Boolean(
      deps.boosterContentsPath && deps.fetchBoosterContents && !existsSync(deps.boosterContentsPath),
    );
    const rulings = Boolean(deps.rulingsPath && deps.fetchRulings && !existsSync(deps.rulingsPath));
    if (!cardsMissing && !tags && !boosters && !rulings) return false;
    await deps.waitForVerification?.();
    if ((await deps.maintenanceStore.status()).availability !== "healthy") return false;
    if (closing() || deps.refresh.task || busyRefusal()) return false;
    startDeckExtrasRefresh(app.log, { cardsMissing, tags, boosters, rulings });
    return true;
  };

  // The same metadata-only check and refusals the route uses, for the automatic daily check.
  return {
    checkCatalog,
    refreshAtStart,
    refreshDeckExtrasAtStart,
    waitForVerification: deps.waitForVerification,
    busy: () => !!deps.refresh.task || !!busyRefusal(),
  };
}
