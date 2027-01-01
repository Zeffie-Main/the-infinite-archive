import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { type CatalogRefreshReport, type ScryfallBulkItem, sha256File } from "@mtg-tool/data";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";
import {
  createMaintenanceJobOutcome,
  MAINTENANCE_CANCEL_MESSAGE,
  type MaintenanceJobResult,
} from "./maintenance-protocol.js";

export type MaintenanceJob =
  | { kind: "refresh"; databasePath: string; workingDirectory: string }
  | { kind: "rules-data"; databasePath: string; workingDirectory: string }
  | { kind: "backup"; databasePath: string; backupPath: string };

export interface RunMaintenanceJobOptions {
  signal?: AbortSignal;
  /**
   * Receives validated catalog-refresh progress as the worker reports it. The
   * callback only ever sees measurements that survived the shared wire contract.
   */
  onProgress?: (progress: CatalogRefreshProgress) => void;
  /** Overrides the worker entry point; used by the isolated worker-protocol test. */
  workerScript?: URL;
}

export function runMaintenanceJob(
  job: MaintenanceJob,
  options: RunMaintenanceJobOptions = {},
): Promise<MaintenanceJobResult> {
  const { signal, onProgress, workerScript } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const worker = new Worker(workerScript ?? new URL(`./maintenance-worker.${extension}`, import.meta.url), {
      workerData: job,
    });
    const outcome = createMaintenanceJobOutcome(onProgress);
    const cancel = () => worker.postMessage(MAINTENANCE_CANCEL_MESSAGE);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.on("message", (message) => outcome.accept(message));
    worker.on("error", (error) => outcome.fail(error));
    worker.on("exit", (code) => {
      signal?.removeEventListener("abort", cancel);
      const settled = outcome.settle(code);
      if (settled.ok) resolve(settled.result);
      else reject(settled.error);
    });
  });
}

// ---- first run (no application selection) ----
// The builder lives in the operator scripts because the conversion/bootstrap
// chain is a Node/tsx entry point, not part of the API's runtime package API.
type FirstRunStoreSource =
  | { archivePath: string; archiveSha256: string; bulkItem: ScryfallBulkItem }
  /** The installer's prebuilt card data (#901) in place of a downloaded archive. */
  | { bundleDirectory: string };

export type FirstRunStoreRequest = {
  repoRoot: string;
  root: string;
  legacyCatalogPath?: string;
  retrievedAt: string;
} & FirstRunStoreSource;

export interface FirstRunStoreBuild {
  checkpoint: string;
  checkpointSha256: string;
  timings?: Record<string, number>;
  /** Set when a rejected activating store was discarded before this fresh build. */
  discardedUnhealthyStore?: string;
}

export type FirstRunStoreBuilder = (request: FirstRunStoreRequest, signal?: AbortSignal) => Promise<FirstRunStoreBuild>;

type FirstRunSelectionModule = {
  readApplicationSelection(repoRoot: string): Promise<unknown>;
  dataDirectory(repoRoot: string, environment?: NodeJS.ProcessEnv): string;
};

let selectionModule: Promise<FirstRunSelectionModule> | undefined;
function loadSelectionModule(): Promise<FirstRunSelectionModule> {
  selectionModule ??= import(
    new URL("../../../scripts/application-selection.mjs", import.meta.url).href
  ) as Promise<FirstRunSelectionModule>;
  return selectionModule;
}

/**
 * Command for the data-owned script: the checkout runs the TS source through tsx;
 * a packaged bundle has no tsx, so its own node runs the transpiled sibling.
 */
function applicationScriptCommand(toolchainRoot: string): string[] {
  const tsx = join(toolchainRoot, "node_modules", "tsx", "dist", "loader.mjs");
  const scripts = join(toolchainRoot, "packages", "data", "scripts");
  return existsSync(tsx)
    ? ["--import", pathToFileURL(tsx).href, join(scripts, "catalog-production-application.ts")]
    : [join(scripts, "catalog-production-application.js")];
}

function logTail(log: string): string {
  const lines = log
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.trim() && !/^\s+at /u.test(line));
  return lines.slice(-6).join("\n").slice(0, 800);
}

function insideRoot(root: string, path: string): boolean {
  const normalizedRoot = resolve(root).toLowerCase();
  const normalized = resolve(path).toLowerCase();
  return (
    normalized === normalizedRoot ||
    normalized.startsWith(`${normalizedRoot}\\`) ||
    normalized.startsWith(`${normalizedRoot}/`)
  );
}

/**
 * Removes one abandoned attempt after a kill or crash. The selected store is
 * never deleted: a selection that points inside this root is a completed first run.
 */
async function cleanupFirstRunAttempt(
  repoRoot: string,
  toolchainRoot: string,
  root: string,
  ownerPid: number | undefined,
): Promise<string | undefined> {
  // The child might have failed at the exclusive mkdir. Only clean a root it claimed.
  if (!ownerPid || (await readFile(join(root, ".first-run-owner"), "utf8").catch(() => "")) !== `${ownerPid}\n`)
    return undefined;
  // Activation is completion: a completed or activating store is never removed.
  for (const marker of [".first-run-complete", ".first-run-activating"])
    try {
      await stat(join(root, marker));
      return undefined;
    } catch {
      // Try the next marker.
    }
  const selection = await loadSelectionModule();
  const selected = (await selection.readApplicationSelection(repoRoot).catch(() => undefined)) as
    | { checkpoint?: { path?: unknown } }
    | undefined;
  if (typeof selected?.checkpoint?.path === "string" && insideRoot(root, selected.checkpoint.path)) return undefined;
  return new Promise<string | undefined>((done) => {
    const child = spawn(process.execPath, [...applicationScriptCommand(toolchainRoot), "cleanup", repoRoot, root], {
      cwd: toolchainRoot,
      env: { ...process.env, SQLITE_USE_URI: "1" },
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", (error) => done(error.message));
    child.once("exit", (code) => done(code === 0 ? undefined : `cleanup exited with code ${code ?? "unknown"}`));
  });
}

/** Runs the data-owned builder out of process so the API's compiled output never imports scripts. */
export function createFirstRunStoreBuilder({
  repoRoot,
  toolchainRoot = repoRoot,
}: {
  repoRoot: string;
  /** Checkout that owns tsx and the data scripts; tests point this at the real checkout. */
  toolchainRoot?: string;
}): FirstRunStoreBuilder {
  return async (request, signal) => {
    signal?.throwIfAborted();
    const directory = join((await loadSelectionModule()).dataDirectory(repoRoot), `.first-run-build-${randomUUID()}`);
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    const requestPath = join(directory, "request.json");
    const resultPath = join(directory, "result.json");
    const logPath = join(directory, "build.log");
    const log = await open(logPath, "w");
    try {
      await writeFile(requestPath, `${JSON.stringify(request)}\n`);
      const child = spawn(
        process.execPath,
        [...applicationScriptCommand(toolchainRoot), "first-run", requestPath, resultPath],
        {
          cwd: toolchainRoot,
          env: { ...process.env, SQLITE_USE_URI: "1", NO_COLOR: "1" },
          // A file descriptor keeps the sandbox's no-pipe rule and still records the cause.
          stdio: ["ignore", log.fd, log.fd],
          windowsHide: true,
        },
      );
      const kill = () => child.kill();
      signal?.addEventListener("abort", kill, { once: true });
      let code: number | null;
      try {
        code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (exitCode) => resolve(exitCode));
        });
      } finally {
        signal?.removeEventListener("abort", kill);
      }
      // A Windows kill does not run the child's own cleanup. Remove this attempt's
      // exact root after any abort or crash; a selected store is left alone.
      const cleanupError =
        signal?.aborted || code !== 0
          ? await cleanupFirstRunAttempt(repoRoot, toolchainRoot, request.root, child.pid)
          : undefined;
      // Read the result on every exit path: a failed build can still carry the
      // discarded-store cause from the fresh-build attempt.
      const published = await readFile(resultPath, "utf8").then(
        (text) =>
          JSON.parse(text) as {
            checkpoint?: unknown;
            checkpointSha256?: unknown;
            timings?: Record<string, number>;
            error?: unknown;
            discardedUnhealthyStore?: unknown;
          },
        () => undefined,
      );
      const errorText = typeof published?.error === "string" ? published.error : "";
      const discardCause =
        typeof published?.discardedUnhealthyStore === "string" ? published.discardedUnhealthyStore : "";
      // The child's error already embeds the discard cause; append it only if absent.
      const discarded = discardCause && !errorText.includes(discardCause) ? `; ${discardCause}` : "";
      const reported = errorText ? `: ${errorText}` : "";
      if (signal?.aborted)
        throw new Error(`First-run store creation was cancelled${cleanupError ? `: ${cleanupError}` : ""}${discarded}`);
      if (code !== 0)
        throw new Error(
          `First-run store creation exited with code ${code ?? "unknown"}${cleanupError ? `; cleanup: ${cleanupError}` : ""}${reported}${discarded}`,
        );
      if (errorText) throw new Error(`${errorText}${discarded}`);
      if (typeof published?.checkpoint !== "string" || typeof published.checkpointSha256 !== "string")
        throw new Error("The first-run store builder published no checkpoint");
      return {
        checkpoint: published.checkpoint,
        checkpointSha256: published.checkpointSha256,
        timings: published.timings,
        ...(discardCause ? { discardedUnhealthyStore: discardCause } : {}),
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      const logText = await readFile(logPath, "utf8").catch(() => "");
      const cause = error instanceof Error ? error.message : String(error);
      throw new Error(logText ? `${cause}\n${logTail(logText)}` : cause, { cause: error });
    } finally {
      await log.close().catch(() => undefined);
      // The request/result/log are diagnostics only; a finished attempt keeps none.
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

export interface FirstRunRefreshCompletionOptions {
  repoRoot: string;
  legacyCatalogPath?: string;
  /** Test seam: replaces the out-of-process builder. */
  build?: FirstRunStoreBuilder;
}

/**
 * Builds and selects the store for one request. An existing selection is never
 * replaced; a concurrent first run's selection is used as-is. Each attempt owns a
 * unique root, so concurrent first runs cannot delete each other and the
 * exclusive selection publish chooses the winner.
 */
async function buildAndSelectFirstRunStore(
  builder: FirstRunStoreBuilder,
  repoRoot: string,
  source: FirstRunStoreSource & { legacyCatalogPath?: string },
  signal?: AbortSignal,
): Promise<void> {
  const selection = await loadSelectionModule();
  if (await selection.readApplicationSelection(repoRoot)) return;
  const root = join(selection.dataDirectory(repoRoot), `first-run-${randomUUID()}`);
  let discardedUnhealthyStore: string | undefined;
  try {
    const built = await builder({ ...source, repoRoot, root, retrievedAt: new Date().toISOString() }, signal);
    console.info(`first-run timings ${JSON.stringify(built.timings ?? {})}`);
    discardedUnhealthyStore = built.discardedUnhealthyStore;
  } catch (error) {
    // A concurrent first run may have published its selection after our check.
    // The winner's store is the app's store; the loser only cleaned its attempt.
    if (await selection.readApplicationSelection(repoRoot).catch(() => undefined)) return;
    throw error;
  }
  // The builder publishes the store and then the selection; verify the switch
  // exists so a crash before publication cannot report a finished first run.
  if (!(await selection.readApplicationSelection(repoRoot)))
    throw new Error(
      `The first-run store builder published no application selection${discardedUnhealthyStore ? `. ${discardedUnhealthyStore}` : ""}`,
    );
}

export interface BundledFirstRunOptions {
  repoRoot: string;
  /** The installer's card-data bundle folder (manifest plus compressed files). */
  bundleDirectory: string;
  /** Test seam: replaces the out-of-process builder. */
  build?: FirstRunStoreBuilder;
}

/**
 * First run from the installer's prebuilt card data: no download, no ingest. Any
 * failure leaves no selection and no attempt root, so the caller falls back to the
 * download path.
 */
export function createBundledFirstRun({ repoRoot, bundleDirectory, build }: BundledFirstRunOptions) {
  const builder = build ?? createFirstRunStoreBuilder({ repoRoot });
  return (signal?: AbortSignal): Promise<void> =>
    buildAndSelectFirstRunStore(builder, repoRoot, { bundleDirectory }, signal);
}

/** Creates and selects the current store once, after the legacy store's first completed download. */
export function createFirstRunRefreshCompletion({
  repoRoot,
  legacyCatalogPath,
  build,
}: FirstRunRefreshCompletionOptions) {
  const builder = build ?? createFirstRunStoreBuilder({ repoRoot });
  return async (report: CatalogRefreshReport, workingDirectory: string, signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    const selection = await loadSelectionModule();
    // An existing selection is never replaced; a concurrent one is used as-is.
    if (await selection.readApplicationSelection(repoRoot)) return;
    const contentSha256 = report.activation.contentSha256;
    const archivePath = report.rawArchivePath ?? join(workingDirectory, "raw", `${contentSha256}.jsonl.gz`);
    const info = await stat(archivePath);
    if (!info.isFile()) throw new Error("The downloaded card-data archive is missing");
    const archiveSha256 = await sha256File(archivePath);
    if (archiveSha256 !== contentSha256)
      throw new Error("The downloaded card-data archive changed before the first-run store could use it");
    await buildAndSelectFirstRunStore(
      builder,
      repoRoot,
      { archivePath, archiveSha256, legacyCatalogPath, bulkItem: report.bulkItem },
      signal,
    );
  };
}
