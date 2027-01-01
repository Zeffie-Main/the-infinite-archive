import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, expect, it as fixtureIt } from "vitest";
import { sha256File } from "../src/backup.js";
import { CatalogFixtureTasks } from "./catalog-fixture-tasks.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  createSyntheticSplitBundle,
  restoreSyntheticSplitBundle,
  type SyntheticSplitBundleManifest,
  splitBundleCatalogPath,
  splitBundleManifestName,
  splitBundleUserPath,
  validateSyntheticSplitBundle,
} from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
type FixtureCase = { directories: string[]; tasks: CatalogFixtureTasks };
const lifecycle = new AsyncLocalStorage<FixtureCase>();
let currentCase: FixtureCase | undefined;
// Keep every existing assertion/deadline, but retain the actual asynchronous
// body after a runner timeout. Async context keeps any late work on its own roots.
function withFixtureCase(work: () => void | Promise<void>) {
  const owned = { directories: [] as string[], tasks: new CatalogFixtureTasks() };
  currentCase = owned;
  return lifecycle.run(owned, () => owned.tasks.run(work));
}
function it(name: string, work: () => void | Promise<void>, deadline?: number) {
  fixtureIt(name, () => withFixtureCase(work), deadline);
}

interface SetupResult {
  root: string;
  sourcePath: string;
  sourceHash: string;
  splitDirectory: string;
  bundleDirectory: string;
}

async function setup(createBundle = true): Promise<SetupResult> {
  const owned = lifecycle.getStore(); assert(owned, "Authored fixture lifecycle required");
  const root = await mkdtemp(join(tmpdir(), "mtg-slice5-bundle-test-"));
  owned.directories.push(root);
  const sourcePath = await createMigrationFixture(root);
  const sourceHash = await sha256File(sourcePath);
  const splitDirectory = join(root, "split");
  await convertSyntheticSchema15Fixture(
    { path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" },
    splitDirectory,
  );
  const bundleDirectory = join(root, "bundle");
  if (createBundle) await createSyntheticSplitBundle(splitDirectory, bundleDirectory);
  return { root, sourcePath, sourceHash, splitDirectory, bundleDirectory };
}

async function readManifest(directory: string): Promise<SyntheticSplitBundleManifest> {
  return JSON.parse(await readFile(join(directory, splitBundleManifestName), "utf8")) as SyntheticSplitBundleManifest;
}

async function writeManifest(directory: string, manifest: SyntheticSplitBundleManifest): Promise<void> {
  await writeFile(join(directory, splitBundleManifestName), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function expectNoManifest(directory: string): Promise<void> {
  await expect(readFile(join(directory, splitBundleManifestName))).rejects.toMatchObject({ code: "ENOENT" });
}

afterEach(async () => {
  const owned = currentCase;
  if (!owned) return;
  await owned.tasks.stopAndDrain(); // A failed drain retains all of this case's paths.
  for (const directory of owned.directories.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-bundle-test-"));
    await rm(directory, { recursive: true, force: true });
  }
}, 35000);

it("creates and restores the complete synthetic split closure without changing source bytes", async () => {
  const { root, sourcePath, sourceHash, bundleDirectory } = await setup();
  const bundle = await validateSyntheticSplitBundle(bundleDirectory);
  expect(bundle.dependencyClosure.complete).toBe(true);
  expect(bundle.controlState.referenceEpoch).toEqual({
    state: "unavailable",
    reason: "not-modeled-before-prepared-dependency-and-epoch-gate",
  });
  expect(bundle.controlState.activationSequence).toEqual(bundle.controlState.referenceEpoch);
  expect(bundle.catalogComponents[0]?.componentKind).toBe("legacy-baseline");
  expect(bundle.dependencyClosure.sourceSnapshotIds).toContain("legacy-source");
  expect(bundle.user.copiedHeads).toEqual({
    collectionSources: [{ sourceNamespace: "fixture", snapshotId: "new-collection" }],
    decks: [{ deckId: "deck", versionId: "v2" }],
    commanderRulesProfiles: [{ format: "commander-paper-multiplayer", profileId: "fixture-profile" }],
  });

  const restoredDirectory = join(root, "restored");
  expect(await restoreSyntheticSplitBundle(bundleDirectory, restoredDirectory)).toEqual(bundle);
  expect(await sha256File(sourcePath)).toBe(sourceHash);
  expect(await sha256File(join(restoredDirectory, ...splitBundleUserPath.split("/")))).toBe(bundle.user.sha256);
  expect(await sha256File(join(restoredDirectory, ...splitBundleCatalogPath.split("/")))).toBe(bundle.catalogComponents[0]?.sha256);

  const user = new Database(join(restoredDirectory, ...splitBundleUserPath.split("/")), { readonly: true, fileMustExist: true });
  const catalog = new Database(join(restoredDirectory, ...splitBundleCatalogPath.split("/")), { readonly: true, fileMustExist: true });
  try {
    expect(user.prepare("SELECT row_ordinal,raw_values_json,resolution_state FROM import_rows ORDER BY row_ordinal").all()).toEqual([
      { row_ordinal: 1, raw_values_json: '{"quantity":"2"}', resolution_state: "matched" },
      { row_ordinal: 2, raw_values_json: '{"name":"unresolved fixture"}', resolution_state: "unresolved" },
    ]);
    expect(user.prepare("SELECT id,previous_snapshot_id FROM collection_snapshots ORDER BY id").all()).toEqual([
      { id: "new-collection", previous_snapshot_id: "old-collection" },
      { id: "old-collection", previous_snapshot_id: null },
    ]);
    expect(user.prepare("SELECT id,quantity FROM inventory_lots ORDER BY id").all()).toEqual([
      { id: "new-lot", quantity: 3 }, { id: "old-lot", quantity: 2 },
    ]);
    expect(user.prepare("SELECT id,revision,previous_version_id FROM deck_versions ORDER BY revision").all()).toHaveLength(2);
    expect(user.prepare("SELECT artwork_printing_id,artwork_face_index FROM deck_presentations").get()).toEqual({
      artwork_printing_id: "20000000-0000-4000-8000-000000000001", artwork_face_index: 1,
    });
    expect(user.prepare("SELECT catalog_source_snapshot_id FROM commander_rules_profiles").get()).toEqual({ catalog_source_snapshot_id: "legacy-source" });
    expect(user.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='trigger'").get()).toEqual({ count: 6 });
    expect(catalog.prepare("SELECT amount_state,amount_reason FROM price_observations WHERE amount_state='unknown'").get()).toEqual({
      amount_state: "unknown", amount_reason: "not-provided",
    });
    expect(catalog.prepare("SELECT source_snapshot_id FROM printing_images WHERE face_index=1").get()).toEqual({ source_snapshot_id: "legacy-source" });
  } finally {
    user.close();
    catalog.close();
  }
  const writableUser = new Database(join(restoredDirectory, ...splitBundleUserPath.split("/")));
  writableUser.pragma("foreign_keys=ON");
  try {
    expect(() => writableUser.prepare("UPDATE deck_versions SET title='changed' WHERE id='v1'").run()).toThrow(/immutable/i);
    expect(() => writableUser.prepare(`INSERT INTO inventory_lots
      (id,oracle_id,printing_id,finish,condition,quantity,source_kind,source_namespace,created_at)
      VALUES ('invalid','missing','missing','foil','unknown',1,'manual','manual','2026-09-28')`).run()).toThrow(/foreign key/i);
  } finally { writableUser.close(); }
});

it("publishes the manifest only after both components are complete", async () => {
  const { root, splitDirectory } = await setup(false);
  const destination = join(root, "manifest-last");
  const copied: string[] = [];
  await createSyntheticSplitBundle(splitDirectory, destination, {
    hooks: {
      afterComponentCopy: async relativePath => {
        copied.push(relativePath);
        await expectNoManifest(destination);
      },
      beforeManifestWrite: async () => {
        expect(copied.sort()).toEqual([splitBundleCatalogPath, splitBundleUserPath].sort());
        await expectNoManifest(destination);
      },
    },
  });
  await expect(readFile(join(destination, splitBundleManifestName), "utf8")).resolves.toContain("synthetic-only-split-bundle");
});

it("rejects missing components before restore", async () => {
  const missing = await setup();
  await rm(join(missing.bundleDirectory, ...splitBundleCatalogPath.split("/")));
  await expect(validateSyntheticSplitBundle(missing.bundleDirectory)).rejects.toThrow(/missing or undeclared/i);
});

it("rejects altered components before restore", async () => {
  const altered = await setup();
  await writeFile(join(altered.bundleDirectory, ...splitBundleUserPath.split("/")), "not sqlite");
  await expect(validateSyntheticSplitBundle(altered.bundleDirectory)).rejects.toThrow(/size mismatch|hash mismatch/i);
});

it("rejects undeclared components before restore", async () => {
  const extra = await setup();
  await writeFile(join(extra.bundleDirectory, "undeclared.txt"), "extra");
  await expect(validateSyntheticSplitBundle(extra.bundleDirectory)).rejects.toThrow(/missing or undeclared/i);
});

fixtureIt.each([
  ["traversal", "../user.sqlite", /traversal|allowlisted/i],
  ["ADS", "components/user.sqlite:stream", /ADS|drive separator/i],
  ["drive absolute", "C:/temp/user.sqlite", /relative/i],
  ["UNC", "\\\\server\\share\\user.sqlite", /forward slashes|relative/i],
  ["device name", "components/CON", /device name/i],
])("rejects unsafe %s component paths", async (_label, unsafePath, expected) => {
  return withFixtureCase(async () => {
  const { bundleDirectory } = await setup();
  const manifest = await readManifest(bundleDirectory);
  manifest.user.path = unsafePath;
  await writeManifest(bundleDirectory, manifest);
  await expect(validateSyntheticSplitBundle(bundleDirectory)).rejects.toThrow(expected);
  });
});

// Each case migrates and copies a SQLite fixture. Keep their assertions independent
// and allow the same disk-contention budget as the other multi-store checks below.
it("rejects case-colliding component declarations", async () => {
  const collision = await setup();
  const manifest = await readManifest(collision.bundleDirectory);
  manifest.catalogComponents.push({
    ...manifest.catalogComponents[0]!,
    path: splitBundleCatalogPath.toLocaleUpperCase("en-US"),
  });
  await writeManifest(collision.bundleDirectory, manifest);
  await expect(validateSyntheticSplitBundle(collision.bundleDirectory)).rejects.toThrow(/collide by case/i);
}, 15_000);

it("rejects directory junctions before reading bundle components", async () => {
  const reparse = await setup();
  const components = join(reparse.bundleDirectory, "components");
  const external = join(reparse.root, "external-components");
  await rename(components, external);
  await symlink(external, components, "junction");
  await expect(validateSyntheticSplitBundle(reparse.bundleDirectory)).rejects.toThrow(/reparse point/i);
}, 15_000);

it("refuses unsupported manifests and destination overwrite", async () => {
  const unsupported = await setup();
  const manifest = await readManifest(unsupported.bundleDirectory) as unknown as { formatVersion: number };
  manifest.formatVersion = 2;
  await writeManifest(unsupported.bundleDirectory, manifest as SyntheticSplitBundleManifest);
  await expect(validateSyntheticSplitBundle(unsupported.bundleDirectory)).rejects.toThrow(/unsupported bundle manifest version/i);

  const createOverwrite = await setup(false);
  await writeFile(join(createOverwrite.root, "existing-create"), "owned");
  await expect(createSyntheticSplitBundle(createOverwrite.splitDirectory, join(createOverwrite.root, "existing-create"))).rejects.toThrow(/overwrite refused/i);

  const restoreOverwrite = await setup();
  await writeFile(join(restoreOverwrite.root, "existing-restore"), "owned");
  const before = await sha256File(join(restoreOverwrite.bundleDirectory, splitBundleManifestName));
  await expect(restoreSyntheticSplitBundle(restoreOverwrite.bundleDirectory, join(restoreOverwrite.root, "existing-restore"))).rejects.toThrow(/overwrite refused/i);
  expect(await sha256File(join(restoreOverwrite.bundleDirectory, splitBundleManifestName))).toBe(before);
}, 60_000); // Three independently migrated SQLite fixtures; allow full-suite disk contention.

it("leaves interrupted create and restore destinations unpublished", async () => {
  const create = await setup(false);
  const createDestination = join(create.root, "interrupted-create");
  await expect(createSyntheticSplitBundle(create.splitDirectory, createDestination, {
    hooks: { beforeManifestWrite: () => { throw new Error("simulated create interruption"); } },
  })).rejects.toThrow("simulated create interruption");
  await expectNoManifest(createDestination);
  await expect(createSyntheticSplitBundle(create.splitDirectory, createDestination)).rejects.toThrow(/overwrite refused/i);

  const restore = await setup();
  const restoreDestination = join(restore.root, "interrupted-restore");
  const sourceManifestHash = await sha256File(join(restore.bundleDirectory, splitBundleManifestName));
  await expect(restoreSyntheticSplitBundle(restore.bundleDirectory, restoreDestination, {
    beforeManifestWrite: () => { throw new Error("simulated restore interruption"); },
  })).rejects.toThrow("simulated restore interruption");
  await expectNoManifest(restoreDestination);
  expect(await sha256File(join(restore.bundleDirectory, splitBundleManifestName))).toBe(sourceManifestHash);
}, 15_000); // Two independent migrations plus backup/restore under full-suite disk contention.

fixtureIt.each(["ENOSPC", "EBUSY"])("withholds publication on simulated %s copy failure", async code => {
  return withFixtureCase(async () => {
  const { root, splitDirectory } = await setup(false);
  const destination = join(root, `failure-${code}`);
  await expect(createSyntheticSplitBundle(splitDirectory, destination, {
    hooks: {
      copyComponent: async () => {
        throw Object.assign(new Error(`simulated ${code}`), { code });
      },
    },
  })).rejects.toMatchObject({ code });
  await expectNoManifest(destination);
  });
});

it("quarantines cross-file identity drift even when component hashes are internally consistent", async () => {
  const { bundleDirectory } = await setup();
  const userPath = join(bundleDirectory, ...splitBundleUserPath.split("/"));
  const user = new Database(userPath);
  try {
    user.prepare("UPDATE catalog_sources SET provider='drifted' WHERE source_snapshot_id='legacy-source'").run();
  } finally { user.close(); }
  const manifest = await readManifest(bundleDirectory);
  manifest.user.sha256 = await sha256File(userPath);
  manifest.user.sizeBytes = (await stat(userPath)).size;
  await writeManifest(bundleDirectory, manifest);
  await expect(validateSyntheticSplitBundle(bundleDirectory)).rejects.toThrow(/source registry does not match/i);
});

it("restores and revalidates in a fresh process", async () => {
  const { root, bundleDirectory } = await setup();
  const destination = join(root, "fresh-process-restored");
  const tsxCli = require.resolve("tsx/cli");
  const cli = fileURLToPath(new URL("./catalog-migration-split-bundle-cli.ts", import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [tsxCli, cli, "restore", bundleDirectory, destination], {
    cwd: process.cwd(),
  });
  expect(JSON.parse(stdout)).toMatchObject({ outcome: "restored-and-validated", testedScope: "synthetic-only-split-bundle" });
  await expect(validateSyntheticSplitBundle(destination)).resolves.toMatchObject({ testedScope: "synthetic-only-split-bundle" });
});
