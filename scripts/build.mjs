import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beginBuild, computeProductRevision, publishBuildReceipt } from "./build-receipt.mjs";

/**
 * One build session: invalidate the old receipt, run the workspace builds, and
 * publish only when the same source revision produced a complete successful
 * build that still owns the session token.
 */
export async function runBuild({ repoRoot, run, now = () => new Date() }) {
  const token = await beginBuild({ repoRoot, now });
  const startRevision = await computeProductRevision(repoRoot);
  const code = await run();
  if (code !== 0) return { status: "failed", code };
  const endRevision = await computeProductRevision(repoRoot);
  if (startRevision !== endRevision) {
    // Output may mix revisions; the marker keeps every receipt untrusted.
    return { status: "source-changed", code: 0 };
  }
  const published = await publishBuildReceipt({ repoRoot, revision: startRevision, token, now });
  if (!published) return { status: "superseded", code: 0 };
  return { status: startRevision ? "published" : "published-without-receipt", code: 0 };
}

function runWorkspaceBuild(repoRoot) {
  return new Promise((resolvePromise, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? (process.env.ComSpec ?? "cmd.exe") : "pnpm",
      windows ? ["/d", "/s", "/c", "pnpm -r build"] : ["-r", "build"],
      {
        cwd: repoRoot,
        stdio: "inherit",
        windowsHide: true,
      },
    );
    child.once("error", reject);
    child.once("exit", (code) => resolvePromise(code ?? 1));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const result = await runBuild({ repoRoot, run: () => runWorkspaceBuild(repoRoot) });
    if (result.status === "failed") {
      process.exitCode = result.code;
    } else if (result.status === "source-changed") {
      console.warn("Product source changed during the build; no build receipt was published.");
    } else if (result.status === "superseded") {
      console.warn("A newer build started; this build did not publish a receipt.");
    } else if (result.status === "published-without-receipt") {
      console.warn("Build completed without a Git product revision; no build receipt was published.");
    }
  } catch (error) {
    console.error(`Build failed: ${(error instanceof Error && error.message) || "unknown error"}`);
    process.exitCode = 1;
  }
}
