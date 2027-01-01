import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = process.argv[2] ?? "origin/main";
const supported =
  /^(?:apps\/[^/]+\/src\/.*\.(?:tsx?|css)|packages\/[^/]+\/src\/.*\.ts|scripts\/.*\.mjs|tests\/.*\.ts|[^/]+\.(?:json|mjs|ts))$/;

// The tree is not formatted yet, so the gate covers what a change touches instead of everything.
const diff = spawnSync("git", ["diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`], {
  cwd: root,
  encoding: "utf8",
});
if (diff.status !== 0) {
  console.error(diff.stderr.trim() || `git diff against ${base} failed`);
  process.exit(diff.status ?? 1);
}
const files = diff.stdout.split("\n").filter((file) => supported.test(file));
if (!files.length) {
  console.log(`No changed source files against ${base}.`);
  process.exit(0);
}
const biome = spawnSync("pnpm", ["exec", "biome", "format", "--config-path", "biome.source.json", ...files], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(biome.status ?? 1);
