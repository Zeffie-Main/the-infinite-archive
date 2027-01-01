import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const RECEIPT_FORMAT = "infinite-archive-build-receipt-v1";
export const MARKER_FORMAT = "infinite-archive-build-in-progress-v1";
// Keep in sync with apps/api/src/build-status.ts. Only source the normal build
// compiles and serves participates, so a docs-only commit stays quiet.
export const PRODUCT_PATHS = [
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
];

const REVISION = /^[a-f0-9]{64}$/u;

export function receiptPath(repoRoot) {
  return join(repoRoot, "apps", "api", "dist", "build-receipt.json");
}

export function markerPath(repoRoot) {
  return join(repoRoot, "apps", "api", "dist", "build-in-progress.json");
}

const GIT_OPTIONS = { windowsHide: true, timeout: 2_000, maxBuffer: 4 * 1024 * 1024 };

async function gitOutput(repoRoot, args) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], GIT_OPTIONS);
  return stdout;
}

export async function computeProductRevision(repoRoot) {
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

/** A complete file appears at its final path, or the old file remains. */
async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const pending = `${path}.${randomUUID()}.pending`;
  const bytes = Buffer.from(text, "utf8");
  try {
    const handle = await open(pending, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function readBuildMarker(repoRoot) {
  try {
    const value = JSON.parse(await readFile(markerPath(repoRoot), "utf8"));
    if (!value || typeof value !== "object" || value.format !== MARKER_FORMAT) return null;
    return typeof value.token === "string" && value.token.length > 0 ? { token: value.token } : null;
  } catch {
    return null;
  }
}

/**
 * Mark a build start and invalidate the prior completed receipt before any
 * output changes. A failed or overlapping build therefore cannot leave an old
 * receipt certifying partial output.
 */
export async function beginBuild({ repoRoot, now = () => new Date() }) {
  const token = randomUUID();
  await writeAtomic(
    markerPath(repoRoot),
    `${JSON.stringify({ format: MARKER_FORMAT, token, startedAt: now().toISOString() })}\n`,
  );
  await rm(receiptPath(repoRoot), { force: true });
  return token;
}

/**
 * Publish one complete receipt. With a token, the build must still own the
 * in-progress marker (a newer build supersedes it). `revision === null` only
 * clears the owned marker for a packaged copy without Git.
 */
export async function publishBuildReceipt({ repoRoot, revision, token, now = () => new Date() }) {
  if (token !== undefined) {
    const marker = await readBuildMarker(repoRoot);
    if (!marker || marker.token !== token) return false;
  }
  if (revision !== null) {
    if (typeof revision !== "string" || !REVISION.test(revision)) throw new Error("Invalid product revision");
    await writeAtomic(
      receiptPath(repoRoot),
      `${JSON.stringify({ format: RECEIPT_FORMAT, revision, builtAt: now().toISOString() })}\n`,
    );
  }
  if (token !== undefined) await rm(markerPath(repoRoot), { force: true });
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const revision = await computeProductRevision(repoRoot);
  if (!revision) {
    // Packaged copies without Git stay quiet rather than failing a good build.
    console.warn("Build receipt not published: no Git product revision is available.");
  } else {
    try {
      await publishBuildReceipt({ repoRoot, revision });
    } catch (error) {
      console.warn(`Build receipt not published: ${(error instanceof Error && error.message) || "unknown error"}`);
    }
  }
}
