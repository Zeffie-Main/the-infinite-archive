import type { FastifyInstance } from "fastify";
import {
  commanderFactsStatus,
  type CatalogMaintenanceStore,
  type DatabaseConnection,
  type RefreshCommanderFactsOptions,
  type CommanderFactsRefreshReport,
} from "@mtg-tool/data";
import type { CatalogRefreshControls, CatalogRefreshState } from "./shared.js";
import { safeErrorMessage } from "./shared.js";

export function registerCommanderFactsRoutes(
  app: FastifyInstance,
  deps: {
    catalog?: DatabaseConnection;
    maintenanceStore?: CatalogMaintenanceStore;
    refresh: CatalogRefreshControls;
    now: () => Date;
    otherMaintenanceRunning: () => boolean;
    workingDirectory: string;
    runner: (options: RefreshCommanderFactsOptions) => Promise<CommanderFactsRefreshReport>;
  },
) {
  const status = async () =>
    deps.maintenanceStore
      ? ((await deps.maintenanceStore.rulesStatus?.()) ?? {
          supported: false,
          active: null,
          refresh: { state: "idle" },
        })
      : deps.catalog
        ? commanderFactsStatus(deps.catalog)
        : { supported: false, active: null, refresh: { state: "idle" } };
  app.get("/api/rules-data/status", { config: { splitStore: "maintenance" } }, async () => ({
    ...(await status()),
    refresh: deps.refresh.state,
  }));
  app.post("/api/rules-data/refresh", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (deps.refresh.task || deps.otherMaintenanceRunning())
      return reply.code(409).send({ error: "Another update or backup is running. Try again when it finishes." });
    const currentStatus = await status();
    if (!currentStatus.supported || (deps.maintenanceStore && !deps.maintenanceStore.refreshRulesData))
      return reply.code(503).send({ error: "Independent rules-data refresh is unavailable on this store" });
    if (deps.refresh.task || deps.otherMaintenanceRunning())
      return reply.code(409).send({ error: "Another update or backup is running. Try again when it finishes." });
    const abort = new AbortController();
    let current: CatalogRefreshState = { state: "running", startedAt: deps.now().toISOString() };
    deps.refresh.abort = abort;
    deps.refresh.state = current;
    deps.refresh.task = Promise.resolve().then(async () => {
      try {
        const onProgress: RefreshCommanderFactsOptions["onProgress"] = (progress) => {
          if (current.state !== "running" || deps.refresh.state !== current) return;
          current = { ...current, progress };
          deps.refresh.state = current;
        };
        const result = deps.maintenanceStore
          ? await deps.maintenanceStore.refreshRulesData!({ signal: abort.signal, onProgress })
          : await deps.runner({
              main: deps.catalog!,
              workingDirectory: deps.workingDirectory,
              signal: abort.signal,
              onProgress,
            });
        current = {
          state: "succeeded",
          startedAt: current.startedAt,
          completedAt: deps.now().toISOString(),
          snapshotId: result.snapshotId,
          reusedActiveSnapshot: result.reusedActiveSnapshot,
        };
      } catch (error) {
        current = {
          state: abort.signal.aborted ? "cancelled" : "failed",
          startedAt: current.startedAt,
          completedAt: deps.now().toISOString(),
          ...(abort.signal.aborted ? {} : { error: safeErrorMessage(error) }),
        };
      } finally {
        deps.refresh.state = current;
        deps.refresh.abort = undefined;
        deps.refresh.task = undefined;
      }
    });
    return reply.code(202).send({ ...currentStatus, refresh: deps.refresh.state });
  });
  app.post("/api/rules-data/refresh/cancel", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (!deps.refresh.abort || !deps.refresh.task)
      return reply.code(409).send({ error: "No rules-data refresh is running" });
    deps.refresh.abort.abort();
    return reply.code(202).send({ refresh: deps.refresh.state });
  });
}
