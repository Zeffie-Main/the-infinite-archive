import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runtimeNodeFile } from "./runtime-bundle-integrity.mjs";
import { runtimeProductionCodeRoots, runtimeProofCodeAssets } from "./runtime-code-closure.mjs";
import { checkLicenses, placePackages, renderNotices, verifyPackageResolution } from "./stage-runtime-proof.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = resolve("fixture-bundle");
const modules = join(bundle, "node_modules");
function lockedSources(graph) {
  return new Map(
    Object.entries(graph).map(([source, dependencies]) => [
      source,
      { dependencies: new Map(Object.entries(dependencies)) },
    ]),
  );
}

test("a deep dependency hoists to the root alongside its requesters", () => {
  const roots = new Map([["app", "app@1"]]);
  const sources = lockedSources({
    "app@1": { middle: "middle@1" },
    "middle@1": { "@scope/leaf": "leaf@1" },
    "leaf@1": {},
  });
  const placed = placePackages(bundle, roots, sources);
  assert.deepEqual(
    [...placed.keys()],
    [join(modules, "app"), join(modules, "middle"), join(modules, "@scope", "leaf")],
  );
  verifyPackageResolution(bundle, placed, sources);
});

test("a conflicting version nests below packages that already use the hoisted version", () => {
  const roots = new Map([
    ["anchor", "anchor@1"],
    ["app", "app@1"],
  ]);
  const sources = lockedSources({
    "anchor@1": { middle: "middle@1", leaf: "leaf@1" },
    "app@1": { middle: "middle@2", leaf: "leaf@1" },
    "middle@1": {},
    "middle@2": { leaf: "leaf@2" },
    "leaf@1": {},
    "leaf@2": {},
  });
  const placed = placePackages(bundle, roots, sources);
  assert.equal(placed.get(join(modules, "leaf")).source, "leaf@1");
  assert.equal(placed.get(join(modules, "app", "node_modules", "middle", "node_modules", "leaf")).source, "leaf@2");
  assert.equal(placed.has(join(modules, "app", "node_modules", "leaf")), false);
  verifyPackageResolution(bundle, placed, sources);
});

test("verification reports the wrong nearer copy even when the locked copy is staged", () => {
  const sources = lockedSources({
    "app@1": { leaf: "locked/leaf@1" },
    "locked/leaf@1": {},
    "other/leaf@1": {},
  });
  const app = join(modules, "app");
  const wrong = join(app, "node_modules", "leaf");
  const staged = new Map([
    [app, { name: "app", source: "app@1" }],
    [join(modules, "leaf"), { name: "leaf", source: "locked/leaf@1" }],
    [wrong, { name: "leaf", source: "other/leaf@1" }],
  ]);
  assert.throws(
    () => verifyPackageResolution(bundle, staged, sources),
    (error) =>
      error.message.includes(`app at ${app} resolves leaf to other/leaf@1 via ${wrong}; expected locked/leaf@1`),
  );
  const manifests = new Set(staged.keys());
  staged.delete(wrong);
  assert.throws(
    () => verifyPackageResolution(bundle, staged, sources, manifests),
    (error) => error.message.includes(`resolves leaf to <unknown source> via ${wrong}; expected locked/leaf@1`),
  );
});

const allowlist = new Set(["MIT", "Apache-2.0"]);
const entry = (name, declaredLicense, path = `node_modules/${name}`) => ({
  name,
  version: "1.0.0",
  path,
  declaredLicense,
  rootNoticeFiles: [{ file: "LICENSE", sha256: name }],
});

test("the license gate handles SPDX alternatives, conjunctions and precedence", () => {
  for (const expression of [
    "MIT",
    "(MIT OR Apache-2.0)",
    "(GPL-3.0 OR MIT) AND Apache-2.0",
    "MIT OR GPL-3.0 AND Apache-2.0",
  ]) {
    assert.deepEqual(checkLicenses([entry("fixture", expression)], allowlist), []);
  }
  for (const expression of ["MIT AND GPL-3.0", "(MIT OR Apache-2.0) AND GPL-3.0", "MIT OR", "MIT OR ("]) {
    assert.equal(checkLicenses([entry("fixture", expression)], allowlist).length, 1, expression);
  }
});

test("the license gate reports every missing and unlisted declaration with its package and path", () => {
  assert.deepEqual(checkLicenses([entry("missing", null), entry("copyleft", "GPL-3.0")], allowlist), [
    "missing@1.0.0 (node_modules/missing): no license",
    'copyleft@1.0.0 (node_modules/copyleft): license "GPL-3.0" not in allowlist',
  ]);
});

test("human-readable notices sort packages, group placements and include distinct notice texts", () => {
  const alpha = entry("alpha", "MIT");
  const bold = entry("bold", "Apache-2.0");
  const duplicate = { ...alpha, path: "node_modules/bold/node_modules/alpha" };
  const supplemental = {
    ...alpha,
    path: "runtime/notices/alpha",
    rootNoticeFiles: [{ file: "LICENSE", sha256: "supplement" }],
  };
  const texts = new Map([
    ["node_modules/alpha/LICENSE", "Alpha license\nSecond line"],
    ["runtime/notices/alpha/LICENSE", "Supplemental terms"],
    ["node_modules/bold/LICENSE", "Bold license"],
  ]);
  const result = renderNotices([bold, alpha, duplicate, supplemental], (path) => {
    assert(texts.has(path), path);
    return texts.get(path);
  });
  assert.deepEqual(result.match(/^Package: .+$/gmu), ["Package: alpha@1.0.0", "Package: bold@1.0.0"]);
  assert.match(
    result,
    /License: MIT\n--- LICENSE ---\nAlpha license\nSecond line\n--- LICENSE ---\nSupplemental terms/u,
  );
  assert.match(result, /License: Apache-2.0\n--- LICENSE ---\nBold license/u);
});

const deckKitJsonAssets = [
  "packages/deck-kit/lib/commander-cards.json",
  "packages/deck-kit/lib/reviewed-roles.json",
  "packages/deck-kit/lib/theme-playbooks.json",
  "packages/deck-kit/lib/reviewed-tutors.json",
  "packages/deck-kit/lib/reviewed-effects.json",
  "packages/deck-kit/lib/reviewed-social-flags.json",
  "packages/deck-kit/fixtures/research/speed-precon-goldfish-20261115.json",
  "packages/deck-kit/fixtures/research/ladder-ratings-20261115.json",
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function authored(repo, path, bytes) {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), bytes);
}

test("production staging emits the deck kit JSON assets byte-for-byte without duplicates or private paths", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async () => {
  const base = await mkdtemp(join(tmpdir(), "archive-stage-production-")),
    repo = join(base, "repo"),
    destination = join(base, "archive-fixture"),
    links = [];
  try {
    // A synthetic repository keeps production staging under 5 MB without the built web, native or vendor inputs.
    for (const file of ["stage-runtime-proof.mjs", "runtime-code-closure.mjs", "runtime-bundle-integrity.mjs"])
      await authored(repo, `scripts/${file}`, await readFile(join(root, "scripts", file)));
    await authored(repo, "scripts/node_modules/tsx/package.json", '{"name":"tsx","version":"0.0.0"}\n');
    const projectRequire = createRequire(import.meta.url);
    const esbuildPkg = createRequire(projectRequire.resolve("tsx/package.json")).resolve("esbuild/package.json");
    const platformName = `@esbuild/${process.platform}-${process.arch}`;
    const platformPkg = createRequire(esbuildPkg).resolve(`${platformName}/package.json`);
    const esbuildDir = await realpath(esbuildPkg.replace(/package\.json$/u, ""));
    const platformDir = await realpath(platformPkg.replace(/package\.json$/u, ""));
    const esbuildLink = join(repo, "scripts/node_modules/esbuild");
    const platformLink = join(repo, "scripts/node_modules", ...platformName.split("/"));
    await symlink(esbuildDir, esbuildLink, "junction");
    links.push(esbuildLink);
    await mkdir(dirname(platformLink), { recursive: true });
    await symlink(platformDir, platformLink, "junction");
    links.push(platformLink);

    for (const entry of runtimeProductionCodeRoots)
      await authored(
        repo,
        entry,
        entry === "apps/api/src/index.ts"
          ? 'import { sql } from "drizzle-orm";\nexport const value = typeof sql === "function";\n'
          : "export const value = 1;\n",
      );
    for (const [workspace, manifest] of [
      ["apps/api", { name: "@mtg-tool/api", private: true, type: "module" }],
      ["packages/shared", { name: "@mtg-tool/shared", private: true, type: "module" }],
      [
        "packages/data",
        { name: "@mtg-tool/data", private: true, type: "module", dependencies: { "drizzle-orm": "0.45.2" } },
      ],
    ]) {
      await authored(repo, `${workspace}/package.json`, `${JSON.stringify(manifest)}\n`);
    }
    await authored(repo, "packages/shared/src/index.ts", "export {};\n");
    await authored(repo, "packages/data/drizzle/meta/_journal.json", '{"entries":[]}\n');
    await authored(repo, "packages/data/dist/native/guard.txt", "authored native\n");
    await authored(repo, "apps/web/dist/index.html", "<!doctype html>\n");
    await authored(
      repo,
      "scripts/runtime-bundle-integrity.mjs",
      await readFile(join(root, "scripts/runtime-bundle-integrity.mjs")),
    );
    for (const name of [
      "catalog-production-bootstrap.ts",
      "catalog-production-candidate.ts",
      "catalog-production-candidate-replay.ts",
      "catalog-production-candidate-schema.ts",
      "catalog-production-conversion.ts",
      "catalog-conversion-safety.ts",
      "catalog-migration-audit.ts",
      "catalog-migration-split-converter.ts",
    ]) {
      await authored(repo, `packages/data/scripts/${name}`, `// authored ${name}\n`);
    }
    await authored(repo, "packages/data/native/catalog-file-guard.cc", "// authored guard\n");
    await authored(repo, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    for (const asset of runtimeProofCodeAssets) {
      assert(deckKitJsonAssets.includes(asset) || asset.startsWith("data/"), `unexpected asset in fixture: ${asset}`);
      await authored(
        repo,
        asset,
        deckKitJsonAssets.includes(asset) ? await readFile(join(root, asset)) : Buffer.from("{}\n"),
      );
    }
    const fixtureNode = Buffer.from("authored node bytes\n");
    const nodeLicense = Buffer.from("authored node license\n");
    await authored(repo, "fixture-node", fixtureNode);
    await authored(repo, "third-party/node-v24.21.0/LICENSE", nodeLicense);
    await authored(
      repo,
      "third-party/node-v24.21.0/provenance.json",
      `${JSON.stringify({
        format: "archive-node-provenance-v1",
        version: process.version,
        nodeSha256: sha256(fixtureNode),
        nodeSha256Linux: sha256(fixtureNode),
        licenseSha256: sha256(nodeLicense),
      })}\n`,
    );
    for (const file of ["provenance.json", "LICENSE"]) {
      await authored(
        repo,
        `third-party/drizzle-orm-0.45.2/${file}`,
        await readFile(join(root, "third-party/drizzle-orm-0.45.2", file)),
      );
    }
    for (const file of ["MTGJSON.txt", "pfirpfel-commander-decks.txt", "cEDH-Decklist-Database.txt"]) {
      await authored(
        repo,
        `third-party/data-sources/${file}`,
        await readFile(join(root, "third-party/data-sources", file)),
      );
    }
    await authored(
      repo,
      "node_modules/drizzle-orm/package.json",
      '{"name":"drizzle-orm","version":"0.45.2","license":"Apache-2.0"}\n',
    );
    await authored(repo, "packages/deck-kit/data/precons/pins/private.json", "{}\n");
    await authored(repo, "my-games/games.jsonl", "{}\n");
    const preload = join(base, "set-execpath.mjs");
    await writeFile(
      preload,
      "if (process.env.STAGE_FIXTURE_NODE) process.execPath = process.env.STAGE_FIXTURE_NODE;\n",
    );

    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(preload).href,
        join(repo, "scripts/stage-runtime-proof.mjs"),
        destination,
        "--production",
      ],
      {
        cwd: repo,
        env: { ...process.env, STAGE_FIXTURE_NODE: join(repo, "fixture-node") },
        windowsHide: true,
        timeout: 120000,
      },
    );
    const receipt = JSON.parse(await readFile(join(destination, "runtime-proof.json"), "utf8"));
    const notices = await readFile(join(destination, "THIRD-PARTY-NOTICES.txt"), "utf8");
    assert.match(notices, /MTGJSON[\s\S]*MIT/u);
    assert.match(notices, /Michael Kuenzli[\s\S]*CC BY 4\.0/u);
    assert.match(notices, /AverageDragon[\s\S]*MIT/u);
    assert.equal(receipt.platform, process.platform);
    assert.equal(receipt.arch, process.arch);
    const paths = receipt.files.map((file) => file.path);
    assert(paths.includes(runtimeNodeFile()), "the runtime node file is not in the staging receipt");
    assert.equal(new Set(paths).size, paths.length, "an output destination was emitted twice");
    for (const asset of runtimeProofCodeAssets) {
      const record = receipt.files.find((file) => file.path === asset);
      assert(record, `${asset} missing from the staging receipt`);
      const staged = await readFile(join(destination, asset));
      const source = await readFile(join(root, asset));
      if (deckKitJsonAssets.includes(asset)) assert(staged.equals(source), `${asset} differs from its tracked source`);
      else assert(staged.equals(await readFile(join(repo, asset))), `${asset} differs from its fixture source`);
      assert.equal(record.size, staged.length, asset);
      assert.equal(record.sha256, sha256(staged), asset);
    }
    for (const prefix of ["packages/deck-kit/data/", "my-games/"])
      assert(!paths.some((path) => path.startsWith(prefix)), `${prefix} was staged`);
    for (const path of ["packages/deck-kit/data/precons/pins/private.json", "my-games/games.jsonl"])
      await assert.rejects(stat(join(destination, path)));
  } finally {
    for (const link of links.reverse()) {
      try {
        await unlink(link);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    assert.equal(dirname(resolve(base)), resolve(tmpdir()));
    assert(base.startsWith(join(tmpdir(), "archive-stage-production-")));
    await rm(base, { recursive: true, force: true });
  }
});
