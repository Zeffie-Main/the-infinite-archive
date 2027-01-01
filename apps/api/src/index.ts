import assert from "node:assert/strict";
import { buildApp } from "./app.js";
import { checkoutRootFromModule, entryBuildStatus } from "./build-status.js";
import { backupBeforePendingMigration } from "./pre-migration-backup.js";
import { createLocalAiSetting } from "./local-ai-setting.js";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = "127.0.0.1";
const port = /^\d+$/u.test(process.env.MTG_TOOL_PORT ?? "4310") ? Number(process.env.MTG_TOOL_PORT ?? "4310") : 0;
if (port < 1 || port > 65_535) {
  throw new Error(`MTG_TOOL_PORT must be an integer from 1 to 65535, got "${process.env.MTG_TOOL_PORT}"`);
}

const repoRoot = checkoutRootFromModule(import.meta.url);
// One data folder for generated application state: the checkout's .local unless
// an installed app sets MTG_TOOL_DATA_ROOT. An invalid value refuses here, before
// anything is created.
const dataRoot = (
  (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    dataDirectory(repoRoot: string, environment?: NodeJS.ProcessEnv): string;
  }
).dataDirectory(repoRoot, process.env);
const explicitDatabasePath = process.env.MTG_TOOL_DATABASE_PATH
  ? resolve(process.env.MTG_TOOL_DATABASE_PATH)
  : undefined;
if (explicitDatabasePath) await access(explicitDatabasePath);
// The default database (with its ingestion and backups siblings) and cached media
// follow the data folder; explicit paths still win.
const databasePath = explicitDatabasePath ?? join(dataRoot, "catalog", "catalog.sqlite");
const imageCacheDirectory = process.env.MTG_TOOL_MEDIA_PATH
  ? resolve(process.env.MTG_TOOL_MEDIA_PATH)
  : join(dataRoot, "media", "images");
const deckKitCardDataDirectory = process.env.MTG_TOOL_DECK_KIT_DATA
  ? resolve(process.env.MTG_TOOL_DECK_KIT_DATA)
  : join(dataRoot, "deck-kit");
// Source launches (dev and the selected TS server) serve live modules, so they
// have no built identity to compare; only the compiled production entry reports.
const buildStatus = await entryBuildStatus({
  repoRoot,
  enabled: !fileURLToPath(import.meta.url).endsWith(".ts"),
});
// The launcher sets this only when no selection and no explicit database path exist.
const firstRun = process.env.MTG_TOOL_FIRST_RUN === "1" && !explicitDatabasePath;
// The installed shell owns this process over IPC; a CLI launch has no owner.
const owner = process.env.MTG_RUNTIME_OWNER;
assert(
  owner === undefined ||
    (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(owner) && process.send && process.connected),
  "Owned runtime requires a UUID and connected parent IPC",
);
// The shell marks a version-record upgrade. A pending store migration first
// takes the existing verified backup; a failed backup stops before any migration.
if (process.env.MTG_TOOL_UPGRADE === "1") {
  try {
    const backup = await backupBeforePendingMigration({ databasePath, dataRoot, upgrade: true });
    if (backup) console.log(`[startup] pre-update backup ${backup}`);
  } catch (error) {
    console.error("The pre-update backup failed, so your data was not migrated.", error);
    process.exit(1);
  }
}
const app = await buildApp({
  localAiSetting: createLocalAiSetting(join(dataRoot, "local-ai.json")),
  ruleBookRoot: dataRoot,
  catalogDatabasePath: databasePath,
  imageCacheDirectory,
  deckKitCardDataDir: deckKitCardDataDirectory,
  ...(buildStatus ? { buildStatus } : {}),
  ...(firstRun
    ? {
        firstRun: {
          repoRoot,
          // The desktop shell points this at the installer's card-data folder.
          ...(process.env.MTG_TOOL_BUNDLED_CATALOG ? { bundleDirectory: process.env.MTG_TOOL_BUNDLED_CATALOG } : {}),
        },
      }
    : {}),
});
let closing: Promise<void> | undefined;
async function closeRuntime(): Promise<void> {
  // A renderer connection can stay active past the shell's drain window. The
  // shell would kill the process at 10s; close those connections at 6s instead
  // so an orderly close still wins and the last-good store stays.
  const force = setTimeout(() => {
    console.error("[runtime] close pending", process.getActiveResourcesInfo());
    app.server.closeAllConnections?.();
  }, 6_000);
  force.unref();
  try {
    await app.close();
    console.log("[runtime] closed");
  } finally {
    clearTimeout(force);
  }
}
function shutdown(): Promise<void> {
  closing ??= closeRuntime()
    .catch((error) => {
      process.exitCode = 1;
      console.error("Runtime close failed; clean shutdown is not confirmed", error);
    })
    .finally(() => {
      if (process.connected) process.disconnect();
    });
  return closing;
}
process.on("message", (message: unknown) => {
  if (
    owner &&
    typeof message === "object" &&
    message !== null &&
    "format" in message &&
    message.format === "archive-owned-runtime-control-v1" &&
    "owner" in message &&
    message.owner === owner &&
    "action" in message &&
    message.action === "close"
  ) {
    console.log("[runtime] close requested");
    void shutdown();
  }
});
if (owner) process.once("disconnect", () => void shutdown());
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.log(`[runtime] ${signal}`);
    void shutdown().then(() => process.exit(0));
  });
}

try {
  await app.listen({ host, port });
  console.log(`The Infinite Archive is listening on http://${host}:${port}`);
  if (owner && process.connected) {
    process.send?.({ format: "archive-owned-runtime-v1", owner, status: "ready", port });
  }
} catch (error) {
  // buildApp runs with logging off, so app.log would swallow a failed start.
  console.error("The API could not start", error);
  await app.close();
  process.exitCode = 1;
}
