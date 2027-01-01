// Explicit reviewed store selection; the ordinary schema-15 launch remains unchanged.
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { assertCurrentUserStoreFile } from "../../../packages/data/src/database.js";
import { PRICE_HISTORY_FILENAME } from "../../../packages/data/src/price-history.js";
import {
  assertCurrentStoreCheckpoint,
  openProductionApplicationStores,
  readProductionApplicationHandle,
  readProductionRefreshConfiguration,
  readProductionRulesDataConfiguration,
  retireSupersededUserStores,
  upgradeInstalledUserStore,
} from "../../../packages/data/scripts/catalog-production-application.js";
import { readManagedBackupStorageSummary } from "../../../packages/data/scripts/catalog-managed-backup-inventory-worker.js";
import { buildApp } from "../src/app.js";
import { createAutomaticBackupCheck } from "../src/automatic-backup-production.js";
import { createCatalogAutoRefreshSetting } from "../src/catalog-auto-refresh.js";
import { createLocalAiSetting } from "../src/local-ai-setting.js";
import { checkoutRootFromModule, entryBuildStatus } from "../src/build-status.js";
import { createManagedBackupContextResolver } from "../src/managed-backup-retirement.js";
import { createRuntimeLifecycle, type RuntimeStage } from "../src/runtime-lifecycle.js";
import {
  createManagedBackupEnrollmentService,
  createManagedStorageObservationProvider,
  managedStorageLayout,
  type SelectedBackupDirectorySetter,
} from "./managed-storage-provider.js";

const repoRoot = checkoutRootFromModule(import.meta.url);
const dataRoot = (
  (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    dataDirectory(repoRoot: string, environment?: NodeJS.ProcessEnv): string;
  }
).dataDirectory(repoRoot, process.env);
// The selected production launch serves the completed web build in this
// checkout. The watched dev launch passes "0" and stays quiet.
const buildStatus = await entryBuildStatus({
  repoRoot,
  enabled: process.env.MTG_TOOL_SELECTED_PRODUCTION === "1",
});

const [
  launchedCheckpoint,
  launchedSha256,
  backupDirectory,
  mediaDirectory,
  portText,
  refreshConfiguration,
  refreshSha256,
  rulesConfiguration,
  rulesSha256,
  ...extra
] = process.argv.slice(2);
const port = Number(portText);
assert(
  launchedCheckpoint &&
    launchedSha256 &&
    backupDirectory &&
    mediaDirectory &&
    extra.length === 0 &&
    Boolean(refreshConfiguration) === Boolean(refreshSha256) &&
    (refreshConfiguration === "-") === (refreshSha256 === "-") &&
    Boolean(rulesConfiguration) === Boolean(rulesSha256) &&
    Number.isSafeInteger(port) &&
    port > 0 &&
    port <= 65535,
  "Expected: <checkpoint.json> <reviewed-sha256> <backup-directory> <media-directory> <loopback-port> [<refresh-configuration.json> <reviewed-configuration-sha256> | - -] [<rules-configuration.json> <reviewed-rules-sha256>]",
);
// Before anything reads the selection: a newer app first updates an older store's saved data (#1919).
// It depends on the store alone, because the MTG_TOOL_UPGRADE flag can be lost after a crash.
const {
  checkpoint,
  checkpointSha256: reviewedSha256,
  notice: savedDataNotice,
} = await timed("saved-data-update", () =>
  upgradeInstalledUserStore({ checkpoint: launchedCheckpoint, checkpointSha256: launchedSha256, repoRoot }),
);
// Optional exact-selection persistence. Missing/foreign configuration leaves
// one-time reviewed folders available without mutating selection files.
type SelectionPersistence = {
  createApplicationSelectionBackupDirectorySetter: (options: {
    repoRoot: string;
    environment: NodeJS.ProcessEnv;
    checkpoint: string;
    checkpointSha256: string;
    initialBackupDirectory: string;
  }) => Promise<SelectedBackupDirectorySetter | undefined>;
};
const setBackupDirectory = await timed("selection-persistence", async () => {
  try {
    const selectionPersistence = (await import(
      "../../../scripts/application-selection.mjs" as string
    )) as SelectionPersistence;
    return await selectionPersistence.createApplicationSelectionBackupDirectorySetter({
      repoRoot,
      environment: process.env,
      checkpoint,
      checkpointSha256: reviewedSha256,
      initialBackupDirectory: resolve(backupDirectory!),
    });
  } catch {
    // Packaged/manual layouts without the source selection helper keep the
    // existing one-time reviewed-folder behavior.
    return undefined;
  }
});
// Bind only the exact launched selection. Resolve the Desktop lazily on the
// first explicit observation, so optional storage inspection adds no OS work
// to normal startup. It never creates, scans or repairs Trash contents.
let selectedBackupDirectory: string | null = null;
let resolvedStorageProvider: Awaited<ReturnType<typeof createManagedStorageObservationProvider>>;
const storageObservationProvider = setBackupDirectory?.getManagedBackupContext
  ? async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const provider = resolvedStorageProvider ?? await createManagedStorageObservationProvider(setBackupDirectory, {
        // The provider reads this folder for the job, so "other" can skip it.
        onSelectedBackupDirectory: directory => { selectedBackupDirectory = directory; },
      });
      signal.throwIfAborted();
      if (!provider) throw new Error("Managed storage observation is unavailable for this installation");
      resolvedStorageProvider = provider;
      return provider(signal);
    }
  : undefined;
// Enrollment persists only the user's explicit choice for the current
// selected folder. Creation is cheap; the Desktop/volume Trash path is
// resolved and created only when the user explicitly enrolls.
// The store checkpoint, backup folder and media folder are the only places that
// know the app-owned layout; the observation controller receives it as data.
let appStorageLayout: ReturnType<typeof managedStorageLayout> | undefined;
const managedBackupEnrollment = createManagedBackupEnrollmentService(setBackupDirectory);
// One resolver for status, both starts and this scheduler gate. A stale record
// for another folder no longer blocks the configured folder; a refused record
// skips with its own reason instead of starting a second retention path.
const managedBackupContextResolver = managedBackupEnrollment
  ? createManagedBackupContextResolver(managedBackupEnrollment, setBackupDirectory)
  : undefined;
const automaticBackup =
  managedBackupEnrollment && managedBackupContextResolver
    ? {
        check: createAutomaticBackupCheck({
          autoBackupStatus: () => managedBackupEnrollment.autoBackupStatus(),
          status: () => managedBackupEnrollment.status(),
          resolveContext: managedBackupContextResolver,
          destinationDirectory: resolve(backupDirectory!),
          readSummary: (context, options) => readManagedBackupStorageSummary(context, options),
        }),
      }
    : undefined;
// Optional desktop ownership is process IPC, never a renderer/HTTP endpoint or
// authority to select, migrate or skip production validation. CLI launch remains valid.
const owner = process.env.MTG_RUNTIME_OWNER;
assert(owner === undefined || (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(owner) && process.send && process.connected), "Owned runtime requires a UUID and connected parent IPC");
const started = performance.now();
const notifications = new Set<Promise<void>>();
function report(stage: RuntimeStage) {
  if (owner && process.connected) {
    const sent = new Promise<void>((done, reject) => {
      process.send?.({ format: "archive-owned-runtime-v1", owner, status: stage, port, elapsedMs: performance.now() - started, runtime: { executable: process.execPath, node: process.version, abi: process.versions.modules, cwd: process.cwd() } }, error => {
        if (error) reject(error);
        else done();
      });
    }).catch(() => {
      // Covers callback errors and synchronous channel-closed throws alike.
      process.exitCode = 1;
      void shutdown();
    });
    notifications.add(sent);
    void sent.then(() => notifications.delete(sent));
  }
  if (stage === "ready") console.log(`The Infinite Archive is listening on http://127.0.0.1:${port}`);
}
async function timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await work(); } finally {
    try { console.log(`[catalog] ${stage} ${Math.round(performance.now() - start)} ms`); } catch { /* Diagnostic only. */ }
  }
}
let listening: { server: { closeAllConnections?(): void } } | undefined;
let activeUserPath: string | undefined;
const runtime = createRuntimeLifecycle({
  open: async () => {
    await timed("store-admission", () => assertCurrentStoreCheckpoint(checkpoint));
    const handle = await timed("checkpoint", () => readProductionApplicationHandle(checkpoint, reviewedSha256));
    activeUserPath = handle.userPath;
    appStorageLayout = managedStorageLayout({
      userStorePath: handle.userPath,
      mediaDirectory: resolve(mediaDirectory!),
      // Read at measurement time: the provider reports the folder it just read.
      currentBackupDirectory: () => selectedBackupDirectory,
    });
    // Refuse an old-format store before recovery or any writer opens; this read is read-only.
    assertCurrentUserStoreFile(handle.userPath);
    const configuration = refreshConfiguration && refreshSha256 && refreshConfiguration !== "-" && refreshSha256 !== "-"
      ? await timed("refresh-configuration", () => readProductionRefreshConfiguration(refreshConfiguration, refreshSha256, handle)) : undefined;
    const rules = rulesConfiguration && rulesSha256 ? await timed("rules-configuration", () => readProductionRulesDataConfiguration(rulesConfiguration, rulesSha256, handle)) : undefined;
    const stores = await openProductionApplicationStores(handle, configuration, rules, {
      // Per-request stages log only when slow (>= 50 ms); the desktop log appends every line (#1825).
      onPerformanceStage: (stage, milliseconds) => { if (milliseconds >= 50) console.log(`[catalog] ${stage} ${Math.round(milliseconds)} ms`); },
    });
    await retireSupersededUserStores({ checkpoint, checkpointSha256: reviewedSha256, repoRoot });
    return stores;
  },
  build: stores => timed("app-build", () => buildApp({
    localAiSetting: createLocalAiSetting(join(dataRoot, "local-ai.json")),
    ruleBookRoot: dataRoot,
    catalogReadStore: stores.reader,
    catalogWriteStore: stores.writer,
    ...(activeUserPath ? { priceHistoryPath: join(dirname(activeUserPath), PRICE_HISTORY_FILENAME) } : {}),
    catalogMaintenanceStore: stores.runtimeMaintenance,
    backupDirectory: resolve(backupDirectory),
    setBackupDirectory,
    managedBackupEnrollment,
    managedBackupContextResolver,
    automaticBackup,
    // Beside the reviewed refresh configuration; without one there is nothing to refresh.
    ...(refreshConfiguration && refreshConfiguration !== "-"
      ? { catalogAutoRefresh: createCatalogAutoRefreshSetting(join(dirname(resolve(refreshConfiguration)), "catalog-auto-refresh.json")) }
      : {}),
    // Vitest launches this real server too: a test build never reaches the provider.
    ...(process.env.VITEST ? {} : { automaticCatalogCheck: {} }),
    storageObservationProvider,
    storageObservationLayout: appStorageLayout,
    imageCacheDirectory: resolve(mediaDirectory),
    buildStatus,
    savedDataNotice,
    serveWeb: true,
  })),
  listen: app => { listening = app; return timed("listen", () => app.listen({ host: "127.0.0.1", port })); },
  report,
});
let closing: Promise<void> | undefined;
function shutdown() {
  if (closing) return closing;
  // #1757: a renderer socket left open by Electron's network service holds the drain past the shell's 10 s limit; close it at 6 s like the first-run server (src/index.ts).
  const force = setTimeout(() => {
    console.error("[runtime] close pending", process.getActiveResourcesInfo());
    listening?.server.closeAllConnections?.();
  }, 6_000);
  force.unref();
  closing = runtime.close().catch(error => {
    process.exitCode = 1;
    console.error("Runtime close failed; clean shutdown is not confirmed", error);
  }).finally(async () => {
    clearTimeout(force);
    await Promise.all(notifications);
    if (process.connected) process.disconnect();
  });
  return closing;
}
process.on("message", (message: unknown) => {
  if (owner && typeof message === "object" && message !== null && "format" in message && message.format === "archive-owned-runtime-control-v1" && "owner" in message && message.owner === owner && "action" in message && message.action === "close") void shutdown();
});
if (owner) process.once("disconnect", () => { void shutdown(); });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void shutdown(); });
try {
  await runtime.ready;
} catch (error) {
  process.exitCode = 1;
  console.error("Production runtime startup failed", error);
  await Promise.all(notifications);
  if (process.connected) process.disconnect();
}
