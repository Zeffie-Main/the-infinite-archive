import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Whole files that only mean something on Windows (launcher service, Windows job objects, staging paths).
export const windowsOnly = new Set([
  "scripts/launcher-service.test.mjs",
  "scripts/runtime-job.test.mjs",
  "scripts/runtime-staging-path.test.mjs",
]);

// Every scripts/*.test.mjs is a tooling test unless it is Windows-only, so a new test file is picked up by default.
export function selectTests(files, platform = process.platform) {
  return files
    .filter((file) => /^scripts\/[^/]+\.test\.mjs$/.test(file))
    .filter((file) => platform === "win32" || !windowsOnly.has(file))
    .sort();
}

export async function discoverTests(platform = process.platform) {
  const names = await readdir(join(root, "scripts"));
  return selectTests(
    names.map((name) => `scripts/${name}`),
    platform,
  );
}

async function main() {
  const env = { ...process.env };
  let desktop;
  if (process.platform !== "win32" && !env.ARCHIVE_ARTIFACT_DESKTOP) {
    desktop = await mkdtemp(join(tmpdir(), "archive-desktop-"));
    env.ARCHIVE_ARTIFACT_DESKTOP = desktop;
  }
  try {
    const files = await discoverTests();
    const code = await new Promise((done, reject) => {
      const child = spawn(process.execPath, ["--test", ...files], { cwd: root, stdio: "inherit", env });
      child.once("error", reject);
      child.once("close", (value) => done(value ?? 1));
    });
    process.exitCode = code;
  } finally {
    if (desktop) await rm(desktop, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
