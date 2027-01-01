import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, stat, writeFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectRuntimeProofCode,
  runtimeProductionCodeRoots,
  runtimeProofCodeAssets,
  runtimeProofCodeRoots,
} from "./runtime-code-closure.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url),
  esbuild = createRequire(require.resolve("tsx/package.json"))("esbuild");

test("actual internal graph includes recovery/worker roots and excludes unrelated fixture entry points", async () => {
  const inputs = await collectRuntimeProofCode(root, esbuild);
  for (const entry of runtimeProofCodeRoots) assert(inputs.includes(entry));
  assert(inputs.includes("packages/data/scripts/catalog-production-composition-backup.ts"));
  // First run needs the compiled API entry and builder; assets loaded by URL are declared, not traced.
  for (const entry of ["apps/api/src/index.ts", "packages/data/scripts/catalog-production-application.ts"])
    assert(inputs.includes(entry));
  assert(inputs.includes("scripts/application-selection.mjs"));
  // The deck builder is reached only through the build worker, which starts by file URL (#612).
  assert(inputs.includes("packages/deck-kit/lib/deck-builder.mjs"));
  assert(!inputs.includes("packages/deck-kit/lib/sources/archidekt.mjs"));
  assert(runtimeProofCodeAssets.length > 0 && !runtimeProofCodeAssets.some((asset) => inputs.includes(asset)));
  assert(!inputs.some((path) => path.includes("named-collection-api-fixture") || path.includes(".test.")));
});

test("physical path escape and a missing declared entry are refused", async () => {
  const temp = await mkdtemp(join(tmpdir(), "archive-code-closure-")),
    workspace = join(temp, "workspace"),
    foreign = join(temp, "foreign");
  try {
    await mkdir(workspace);
    await mkdir(foreign);
    await writeFile(join(foreign, "module.js"), "export const value=1;");
    await symlink(foreign, join(workspace, "alias"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(
      collectRuntimeProofCode(workspace, { build: async () => ({ metafile: { inputs: { "alias/module.js": {} } } }) }),
      /escaped/,
    );
    await assert.rejects(
      collectRuntimeProofCode(workspace, { build: async () => ({ metafile: { inputs: {} } }) }),
      /Declared runtime entry/,
    );
  } finally {
    const owned = relative(resolve(tmpdir()), resolve(temp));
    assert(owned && owned !== ".." && !owned.startsWith(`..${sep}`));
    await rm(temp, { recursive: true, force: true });
  }
});

test("production graph keeps the production server and excludes proof, acceptance and fixture entries", async () => {
  const inputs = await collectRuntimeProofCode(root, esbuild, runtimeProductionCodeRoots);
  assert(runtimeProductionCodeRoots.includes("apps/api/scripts/catalog-production-server.ts"));
  assert(inputs.includes("apps/api/scripts/catalog-production-server.ts"));
  assert(inputs.includes("packages/deck-kit/lib/fetch.mjs"));
  for (const name of [
    "runtime-proof-server",
    "named-collection-acceptance-server",
    "runtime-proof-fixture",
    "named-collection-api-fixture",
  ])
    assert(!inputs.some((path) => path.includes(name)), name);
  for (const name of ["fastify", "zod", "better-sqlite3", "drizzle-orm", "@fastify/static"])
    assert(inputs.vendor.has(name), name);
});

test("every JSON file the production closure reads by URL is a declared, existing, tracked asset", async () => {
  const inputs = await collectRuntimeProofCode(root, esbuild, runtimeProductionCodeRoots);
  const reads = new Set();
  for (const input of inputs) {
    const source = await readFile(join(root, input), "utf8");
    for (const match of source.matchAll(/new\s+URL\(\s*(['"])([^'"]+\.json)\1\s*,\s*import\.meta\.url\s*\)/gu)) {
      const path = relative(root, resolve(root, dirname(input), match[2])).replaceAll("\\", "/");
      assert(path && path !== ".." && !path.startsWith("../"), `JSON URL escaped the repository: ${input}`);
      reads.add(path);
    }
  }
  for (const required of [
    "packages/deck-kit/lib/commander-cards.json",
    "packages/deck-kit/lib/reviewed-roles.json",
    "packages/deck-kit/lib/theme-playbooks.json",
  ])
    assert(reads.has(required), `Closure scan missed ${required}`);
  for (const path of reads) {
    assert(
      runtimeProofCodeAssets.includes(path),
      `${path} is read by URL from the production closure but missing from runtimeProofCodeAssets`,
    );
    assert((await stat(join(root, path))).isFile(), `${path} is not a file`);
    assert.doesNotThrow(
      () => execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: root, stdio: "ignore" }),
      `${path} is not tracked by git`,
    );
  }
});
