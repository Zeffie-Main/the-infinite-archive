// Conservative code selection for the internal runtime proof, not read/write authority.
import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const runtimeProofCodeRoots = [
  "apps/api/scripts/catalog-production-server.ts",
  "apps/api/scripts/runtime-proof-server.ts",
  "packages/data/scripts/catalog-production-maintenance-worker.ts",
  "packages/data/scripts/catalog-production-store-cli.ts",
  // First run: the compiled API entry, its builder and the workers it starts by file URL.
  "apps/api/src/index.ts",
  "apps/api/src/maintenance-worker.ts",
  "apps/api/src/comparison-worker.ts",
  "apps/api/src/deck-kit/build-worker.ts",
  "apps/api/src/deck-kit/commander-ideas-worker.ts",
  "apps/api/src/deck-kit/draw-worker.ts",
  "packages/data/src/catalog-deep-verify-worker.ts",
  "packages/data/src/catalog-production-table-digest-worker.ts",
  "packages/data/scripts/catalog-production-application.ts",
];

// Production release graph: the same roots without the retained IPC proof server.
export const runtimeProductionCodeRoots = runtimeProofCodeRoots.filter(
  (entry) => !entry.endsWith("/runtime-proof-server.ts"),
);

// Read by file URL at run time, so the static graph cannot see it. Only files whose reading module is in the
// closure: reviewed-removal.json and reviewed-interactions.json are omitted because removal-coverage.mjs and
// effect-report.mjs are not in the production closure.
export const runtimeProofCodeAssets = [
  "data/rules-profiles/commander-2026-09-25-v2.json",
  "data/rules-profiles/modern-2026-09-25-v1.json",
  "data/precons/precons.json",
  "packages/deck-kit/lib/commander-cards.json",
  "packages/deck-kit/lib/reviewed-roles.json",
  "packages/deck-kit/lib/theme-playbooks.json",
  "packages/deck-kit/lib/reviewed-tutors.json",
  "packages/deck-kit/lib/reviewed-effects.json",
  "packages/deck-kit/lib/reviewed-social-flags.json",
  "packages/deck-kit/fixtures/research/speed-precon-goldfish-20261115.json",
  "packages/deck-kit/fixtures/research/ladder-ratings-20261115.json",
];

// The result also carries `vendor`: the package names the graph imports (not Node built-ins).
export async function collectRuntimeProofCode(root, esbuild, roots = runtimeProofCodeRoots) {
  const canonicalRoot = await realpath(root);
  const result = await esbuild.build({
    absWorkingDir: canonicalRoot,
    entryPoints: roots,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outdir: ".local/unused-code-closure",
    write: false,
    metafile: true,
    logLevel: "silent",
    plugins: [
      {
        name: "external-vendor",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) =>
            args.path.startsWith("@mtg-tool/") ? undefined : { path: args.path, external: true },
          );
        },
      },
    ],
  });
  const inputs = [];
  for (const input of Object.keys(result.metafile.inputs)) {
    const path = resolve(canonicalRoot, input),
      actual = await realpath(path),
      rel = relative(canonicalRoot, actual);
    assert(rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`), "Code input escaped the workspace");
    const stat = await lstat(path);
    assert(stat.isFile() && !stat.isSymbolicLink(), "Code input must be a regular file");
    const name = relative(canonicalRoot, path).replaceAll("\\", "/");
    assert(!name.startsWith(".local/") && !name.includes(".test."), "Private or test input refused");
    inputs.push(name);
  }
  for (const entry of roots) assert(inputs.includes(entry), "Declared runtime entry missing from graph");
  assert(!inputs.includes("apps/api/scripts/named-collection-acceptance-server.ts"));
  assert(!inputs.includes("packages/data/scripts/runtime-proof-fixture.ts"));
  const vendor = new Set();
  for (const input of Object.values(result.metafile.inputs))
    for (const { path, external } of input.imports ?? [])
      if (external && !isBuiltin(path) && !path.startsWith("#"))
        vendor.add(path.split("/", path.startsWith("@") ? 2 : 1).join("/"));
  return Object.assign(inputs.sort(), { vendor });
}
