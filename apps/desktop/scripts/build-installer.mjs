// Stage the #774 production bundle, verify it, and package one per-user NSIS
// installer (#777). The stager refuses an output inside the checkout, so the
// bundle lives beside the checkout; electron-builder receives it relative to
// apps/desktop so its file matcher resolves it under the project.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describeInstaller, verifyRuntimeBundle } from "../../../scripts/runtime-bundle-integrity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(here, "..");
const repoRoot = resolve(projectDir, "..", "..");
const require = createRequire(join(projectDir, "package.json"));
// Reserve room under MAX_PATH (260) for C:\Users\<name>\AppData\Local\Programs\The Infinite Archive\.
const maxShippedPathLength = 160;
// packages/data may not be built when this script starts, so read the source instead of importing dist.
const migrationsSource = await readFile(join(repoRoot, "packages", "data", "src", "migrations.ts"), "utf8");
const schemaVersionMatch = /export const CURRENT_SCHEMA_VERSION = (\d+);/u.exec(migrationsSource);
assert(schemaVersionMatch, "Could not read CURRENT_SCHEMA_VERSION from packages/data/src/migrations.ts");
const CURRENT_SCHEMA_VERSION = Number(schemaVersionMatch[1]);
const deckKitDataSource = await readFile(join(repoRoot, "packages", "deck-kit", "lib", "data.mjs"), "utf8");
const deckKitSchemaMatch = /export const CARD_SCHEMA_VERSION = (\d+);/u.exec(deckKitDataSource);
assert(deckKitSchemaMatch, "Could not read CARD_SCHEMA_VERSION from packages/deck-kit/lib/data.mjs");
const DECK_KIT_CARD_SCHEMA_VERSION = Number(deckKitSchemaMatch[1]);

/** The installer check builds a higher-version artifact without editing package.json. */
function requestedVersion() {
  const index = process.argv.indexOf("--version");
  const value = index > 0 ? process.argv[index + 1] : process.env.MTG_INSTALLER_VERSION;
  if (value === undefined) return undefined;
  assert(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u.test(value),
    `Invalid installer version: ${value}`,
  );
  return value;
}

function run(command, args, options) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { stdio: "inherit", windowsHide: true, ...options });
    child.once("error", reject);
    child.once("exit", (code) => done(code ?? 1));
  });
}

/**
 * electron-builder's directory walk hard-codes skipping .gitkeep and .DS_Store,
 * so an unpacked vendor tree cannot carry them. Move those already-inventoried
 * files out of the bundle and update the manifest to describe the shipped bytes.
 */
async function pruneUnpackable(bundle, quarantine) {
  const skipped = new Set([".gitkeep", ".DS_Store"]);
  const removed = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!skipped.has(entry.name)) continue;
      const path = relative(bundle, absolute).replaceAll("\\", "/");
      const keep = join(quarantine, path);
      await mkdir(dirname(keep), { recursive: true });
      await rename(absolute, keep);
      removed.push(path);
    }
  }
  await visit(bundle);
  if (removed.length === 0) return 0;
  const manifestPath = join(bundle, "runtime-proof.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const present = new Set(manifest.files.map((file) => file.path));
  for (const path of removed) assert(present.has(path), `Uninventoried unpackable file: ${path}`);
  manifest.files = manifest.files.filter((file) => !removed.includes(file.path));
  manifest.totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return removed.length;
}

/** #901: the installer ships the prebuilt card database; a missing or cut-off one fails here, not on a user's PC. */
export async function checkCatalogBundle(directory, expectedSchemaVersion) {
  const hint = `Run "pnpm bundled-catalog:build" first (or set MTG_BUNDLED_CATALOG to a built bundle folder).`;
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  } catch {
    assert.fail(`No bundled card database at ${directory}. ${hint}`);
  }
  assert.equal(manifest.format, "mtg-tool-bundled-catalog-v1", `Unrecognised bundled card database. ${hint}`);
  const bundledSchema = manifest.catalogSchemaVersion ?? "missing";
  assert.equal(
    manifest.catalogSchemaVersion,
    expectedSchemaVersion,
    `Bundled card database has schema ${bundledSchema} and this build needs ${expectedSchemaVersion}. ${hint}`,
  );
  let bytes = 0;
  for (const [key, file] of [["catalog", "legacy-catalog.sqlite.gz"], ["user", "user.sqlite.gz"]]) {
    const size = (await stat(join(directory, file)).catch(() => null))?.size;
    assert.equal(size, manifest.files?.[key]?.compressedSize, `Bundled card database file ${file} is missing or cut off. ${hint}`);
    bytes += size;
  }
  return bytes;
}

/** #2286: the deck builder's data rides inside the bundled-catalog folder; a missing or stale one fails here. */
export async function checkDeckKitBundle(directory, expectedSchemaVersion) {
  const kitDirectory = join(directory, "deck-kit");
  const hint = `Run "pnpm bundled-deck-kit:build" (or "pnpm bundled-catalog:build") first.`;
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(kitDirectory, "manifest.json"), "utf8"));
  } catch {
    assert.fail(`No bundled deck-builder data at ${kitDirectory}. ${hint}`);
  }
  assert.equal(manifest.format, "mtg-tool-bundled-deck-kit-v1", `Unrecognised bundled deck-builder data. ${hint}`);
  const bundledSchema = manifest.cardSchemaVersion ?? "missing";
  assert.equal(
    manifest.cardSchemaVersion,
    expectedSchemaVersion,
    `Bundled deck-builder data has card schema ${bundledSchema} and this build needs ${expectedSchemaVersion}. ${hint}`,
  );
  let bytes = 0;
  for (const [key, file] of [
    ["cards", "cards.json.gz"],
    ["refs", "refs.json.gz"],
    ["meta", "meta.json"],
  ]) {
    const size = (await stat(join(kitDirectory, file)).catch(() => null))?.size;
    assert.equal(size, manifest.files?.[key]?.compressedSize, `Bundled deck-builder file ${file} is missing or cut off. ${hint}`);
    bytes += size;
  }
  return bytes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const catalogBundle = resolve(process.env.MTG_BUNDLED_CATALOG ?? join(repoRoot, ".local", "bundled-catalog"));
  // Keep NSIS build paths short even when the checkout is deeply nested.
  const output = resolve(process.env.MTG_INSTALLER_OUTPUT_DIR ?? join(dirname(repoRoot), "..", "o"));
  const windows = process.platform === "win32";
  const artifactName = (version) =>
    windows ? `The-Infinite-Archive-Setup-${version}.exe` : `The-Infinite-Archive-${version}-linux-x64.AppImage`;
  // The artifact policy accepts external runtime bundles only as archive-* direct
  // siblings of the checkout; both are build scratch, removed after the build.
  const bundle = join(dirname(repoRoot), `archive-installer-bundle-${stamp}`);
  const quarantine = join(dirname(repoRoot), `archive-installer-unpackable-${stamp}`);
  try {
    const catalogBytes = await checkCatalogBundle(catalogBundle, CURRENT_SCHEMA_VERSION);
    const deckKitBytes = await checkDeckKitBundle(catalogBundle, DECK_KIT_CARD_SCHEMA_VERSION);
    const staged = await run(process.execPath, [join(repoRoot, "scripts", "stage-runtime-proof.mjs"), bundle, "--production"], {
      cwd: repoRoot,
    });
    assert.equal(staged, 0, "The production bundle did not stage");
    await verifyRuntimeBundle(bundle);
    const pruned = await pruneUnpackable(bundle, quarantine);
    const verified = await verifyRuntimeBundle(bundle);

    const builder = require.resolve("electron-builder/cli.js");
    const override = requestedVersion();
    const built = await run(
      process.execPath,
      [
        builder,
        ...(windows ? ["--win"] : ["--linux", "AppImage"]),
        "--x64",
        "--publish",
        "never",
        ...(override
          ? [
              `--config.extraMetadata.version=${override}`,
              `--config.${windows ? "nsis" : "linux"}.artifactName=${artifactName(override)}`,
            ]
          : []),
      ],
      {
        cwd: projectDir,
        env: {
          ...process.env,
          MTG_INSTALLER_BUNDLE: relative(projectDir, bundle),
          MTG_INSTALLER_CATALOG: relative(projectDir, catalogBundle),
          MTG_INSTALLER_OUTPUT: output,
        },
      },
    );
    assert.equal(built, 0, "electron-builder did not build the installer");

    const unpacked = join(output, windows ? "win-unpacked" : "linux-unpacked");
    const shippedCatalog = (await stat(join(unpacked, "resources", "catalog-bundle", "manifest.json")).catch(() => null))?.size;
    assert(shippedCatalog, "The prebuilt card database is not in the installer's resources");
    await checkDeckKitBundle(join(unpacked, "resources", "catalog-bundle"), DECK_KIT_CARD_SCHEMA_VERSION);
    let deepest = "";
    for (const entry of await readdir(unpacked, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = relative(unpacked, join(entry.parentPath, entry.name));
      if (path.length > deepest.length) deepest = path;
    }
    assert(
      deepest.length <= maxShippedPathLength,
      `Shipped path is ${deepest.length} characters (limit ${maxShippedPathLength}): ${deepest}`,
    );

    const version = override ?? JSON.parse(await readFile(join(projectDir, "package.json"), "utf8")).version;
    const installerName = artifactName(version);
    assert((await readdir(output)).includes(installerName), `Expected ${installerName} in ${output}`);
    const installer = await describeInstaller(join(output, installerName));
    await mkdir(join(repoRoot, ".local", "installer"), { recursive: true });
    await writeFile(
      join(repoRoot, ".local", "installer", "latest.json"),
      `${JSON.stringify({ ...installer, version, bundle: verified, catalogBundleBytes: catalogBytes, deckKitBundleBytes: deckKitBytes }, null, 2)}\n`,
    );
    console.log(
      `installer ${installer.path} (${installer.size} bytes, sha256 ${installer.sha256}); card database ${catalogBytes} bytes; deck-builder data ${deckKitBytes} bytes; pruned ${pruned} unpackable files; deepest ${deepest.length} chars`,
    );
  } finally {
    // Remove the staged bundle and quarantine after electron-builder exits, on
    // success and failure alike, so a build never leaks several gigabytes.
    await Promise.all([
      rm(bundle, { recursive: true, force: true }),
      rm(quarantine, { recursive: true, force: true }),
    ]);
  }
}
