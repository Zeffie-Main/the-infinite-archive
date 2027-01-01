import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type BuildState = "current" | "build-and-restart-pending" | "restart-pending";

export interface RunningBuild {
  revision: string;
}

export interface BuildStatusConfig {
  repoRoot: string;
  runningBuild: RunningBuild | null;
}

const RECEIPT_FORMAT = "infinite-archive-build-receipt-v1";
// Written beside the compiled API by the root build; ignored with the rest of dist.
const RECEIPT_SEGMENTS = ["apps", "api", "dist", "build-receipt.json"] as const;
const MARKER_SEGMENTS = ["apps", "api", "dist", "build-in-progress.json"] as const;
const REVISION = /^[a-f0-9]{64}$/u;
// Keep in sync with scripts/build-receipt.mjs. Only source the normal build
// compiles and serves participates, so a docs-only commit stays quiet.
const PRODUCT_PATHS = [
  "apps/api/package.json",
  "apps/api/scripts",
  "apps/api/src",
  "apps/api/tsconfig.json",
  "apps/web/index.html",
  "apps/web/package.json",
  "apps/web/src",
  "apps/web/tsconfig.json",
  "apps/web/vite.config.ts",
  "packages/data/package.json",
  "packages/data/scripts",
  "packages/data/src",
  "packages/data/tsconfig.json",
  "packages/shared/package.json",
  "packages/shared/src",
  "packages/shared/tsconfig.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
] as const;

export interface BuildReceipt {
  revision: string;
}

function receiptPath(repoRoot: string): string {
  return join(repoRoot, ...RECEIPT_SEGMENTS);
}

function markerPath(repoRoot: string): string {
  return join(repoRoot, ...MARKER_SEGMENTS);
}

/**
 * Both `apps/api/scripts` (tsx source) and `apps/api/dist` (compiled) sit three
 * levels below the checkout that supplies `apps/web/dist`.
 */
export function checkoutRootFromModule(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), "../../..");
}

/**
 * Common entrypoint seam: capture the completed build only when this launch owns
 * a built web surface. The watched dev launch passes `false` and stays quiet.
 */
export async function entryBuildStatus(options: {
  repoRoot: string;
  enabled: boolean;
}): Promise<BuildStatusConfig | undefined> {
  if (!options.enabled) return undefined;
  return { repoRoot: options.repoRoot, runningBuild: await captureRunningBuild(options.repoRoot) };
}

/** The only state the browser sees; missing metadata always falls back to quiet. */
export function decideBuildState(input: {
  sourceRevision?: string | null;
  runningRevision?: string | null;
  latestBuildRevision?: string | null;
}): BuildState {
  const sourceRevision = input.sourceRevision ?? null;
  const runningRevision = input.runningRevision ?? null;
  const latestBuildRevision = input.latestBuildRevision ?? null;
  if (!runningRevision) return "current";
  if (!sourceRevision) {
    // A packaged copy may have no Git. A different successful receipt is the
    // only safe newer-build evidence there.
    return latestBuildRevision && latestBuildRevision !== runningRevision ? "restart-pending" : "current";
  }
  if (sourceRevision === runningRevision) {
    // The on-disk build can still be another revision; restarting it alone
    // would not restore the source the app is running.
    return latestBuildRevision && latestBuildRevision !== runningRevision ? "build-and-restart-pending" : "current";
  }
  return latestBuildRevision === sourceRevision ? "restart-pending" : "build-and-restart-pending";
}

export function parseBuildReceipt(value: unknown): BuildReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const receipt = value as { format?: unknown; revision?: unknown };
  if (receipt.format !== RECEIPT_FORMAT || typeof receipt.revision !== "string" || !REVISION.test(receipt.revision)) {
    return null;
  }
  return { revision: receipt.revision };
}

/** Any in-progress marker invalidates every prior receipt until it is cleared. */
async function buildInProgress(repoRoot: string): Promise<boolean> {
  try {
    await access(markerPath(repoRoot));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** A missing, unreadable, invalid or in-progress receipt is unknown, never "built". */
export async function readLatestBuild(repoRoot: string): Promise<BuildReceipt | null> {
  if (await buildInProgress(repoRoot)) return null;
  try {
    return parseBuildReceipt(JSON.parse(await readFile(receiptPath(repoRoot), "utf8")));
  } catch {
    return null;
  }
}

const GIT_OPTIONS = { windowsHide: true, timeout: 2_000, maxBuffer: 4 * 1024 * 1024 } as const;

async function gitOutput(repoRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], GIT_OPTIONS);
  return stdout;
}

/**
 * Hash the checked-out product tree. The constant Git arguments read only the
 * local object database: no fetch, no environment values and no output paths.
 */
async function computeProductRevision(repoRoot: string): Promise<string | null> {
  try {
    const tree = await gitOutput(repoRoot, ["ls-tree", "-r", "--full-tree", "HEAD", "--", ...PRODUCT_PATHS]);
    if (!tree.trim()) return null;
    // The uncommitted product diff keeps a dirty checkout from looking current.
    const working = await gitOutput(repoRoot, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
      ...PRODUCT_PATHS,
    ]);
    return createHash("sha256").update(tree).update("\n").update(working).digest("hex");
  } catch {
    return null;
  }
}

/** Captured once at startup so a later successful build can be reported ready. */
async function captureRunningBuild(repoRoot: string): Promise<RunningBuild | null> {
  const receipt = await readLatestBuild(repoRoot);
  return receipt ? { revision: receipt.revision } : null;
}

export async function readBuildState(repoRoot: string, runningBuild: RunningBuild | null): Promise<BuildState> {
  const [sourceRevision, latestBuild] = await Promise.all([
    computeProductRevision(repoRoot),
    readLatestBuild(repoRoot),
  ]);
  return decideBuildState({
    sourceRevision,
    runningRevision: runningBuild?.revision ?? null,
    latestBuildRevision: latestBuild?.revision ?? null,
  });
}
