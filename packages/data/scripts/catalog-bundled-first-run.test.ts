import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVerifiedBackup } from "../src/backup.js";
import { activateStagedCatalog } from "../src/catalog-activation.js";
import { legacyCatalogTables } from "../src/catalog-legacy-component.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import { openDatabase } from "../src/database.js";
import { migrateDatabase } from "../src/migrations.js";
import { bundledCatalogManifestFile, packBundledCatalog } from "./catalog-bundled-first-run.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import {
  createFirstRunApplicationStore,
  openProductionApplicationStores,
  readProductionApplicationHandle,
  readProductionRefreshConfiguration,
} from "./catalog-production-application.js";
import { prepareFirstRunConversion } from "./catalog-production-conversion.js";

// First-run initialization seals files with Windows ACLs and refuses other platforms.
const windowsOnly = process.platform === "win32" ? describe : describe.skip;

const roots: string[] = [];
let bundle = "";
let archiveSha256 = "";
const bulkItem = {
  id: "40000000-0000-4000-8000-000000000901",
  type: "all_cards" as const,
  name: "Authored bundled-catalog fixture",
  updated_at: "2026-12-01T00:00:00.000Z",
  compressed_size: 1,
  jsonl_download_uri: "https://data.scryfall.io/never-requested-bundled-fixture.gz",
};

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "mtg-bundled-catalog-"));
  roots.push(root);
  return root;
}

/** Builds a real bundle from the authored fixture archive, exactly as the build script does from Scryfall's. */
async function buildFixtureBundle() {
  const root = await temporaryRoot();
  const archive = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)));
  archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const archivePath = join(root, "fixture.jsonl.gz");
  await writeFile(archivePath, archive);
  const item = { ...bulkItem, compressed_size: archive.length };
  const staging = join(root, "staging.sqlite");
  await stageScryfallCatalog({
    compressedFilePath: archivePath,
    compressedSha256: archiveSha256,
    stagingDatabasePath: staging,
    bulkItem: item,
    retrievedAt: item.updated_at,
  });
  const main = openDatabase(join(root, "catalog.sqlite"));
  try {
    migrateDatabase(main);
    activateStagedCatalog(main, staging);
    const backup = await createVerifiedBackup(main, join(root, "source-backup.sqlite"));
    const conversionDirectory = join(root, "conversion");
    const conversion = await prepareFirstRunConversion(backup, conversionDirectory);
    const output = join(root, "bundle");
    await packBundledCatalog({ conversionDirectory, conversion, bulkItem: item, archiveSha256, output });
    return output;
  } finally {
    main.close();
  }
}

/** A private copy of the bundle a test may damage, plus a fresh data root to run first run in. */
async function scenario() {
  const root = await temporaryRoot();
  const bundleDirectory = join(root, "catalog-bundle");
  await cp(bundle, bundleDirectory, { recursive: true });
  const attempt = () => ({
    repoRoot: root,
    root: join(root, ".local", `first-run-${randomUUID()}`),
    bundleDirectory,
    retrievedAt: "2026-12-02T00:00:00.000Z",
  });
  return { root, bundleDirectory, options: attempt(), attempt };
}

const selectionPath = (root: string) => join(root, ".local", "application-selection.json");

async function expectNothingLeft(root: string, options: { root: string }) {
  await expect(readdir(options.root)).rejects.toThrow();
  await expect(lstat(selectionPath(root))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readdir(join(root, ".local")).catch(() => [])).filter((name) => name.startsWith("first-run-"))).toEqual(
    [],
  );
}

beforeAll(async () => {
  if (process.platform === "win32") bundle = await buildFixtureBundle();
}, 120_000);

windowsOnly("bundled first-run catalog", () => {
  it("round-trips: verifies, adopts, selects and leaves a usable catalog without any archive", async () => {
    const { root, options } = await scenario();
    const result = await createFirstRunApplicationStore(options);
    expect(result.timings.unpack).toBeGreaterThanOrEqual(0);
    expect(result.timings.staging).toBeUndefined();
    expect(result.timings.backup).toBeUndefined();
    // No downloaded or placeholder archive was written, and nothing is left beside the store.
    expect((await readdir(options.root)).sort()).toEqual([
      ".first-run-complete",
      ".first-run-owner",
      "backups",
      "media",
      "refresh-configuration.json",
      "rules-data-configuration.json",
      "store",
    ]);
    const handle = await readProductionApplicationHandle(result.checkpoint, result.checkpointSha256);
    const stores = await openProductionApplicationStores(handle);
    try {
      expect((await stores.maintenance.status()).availability).toBe("healthy");
    } finally {
      stores.close();
    }
    const catalog = openDatabase(join(dirname(result.checkpoint), "components", "legacy-catalog.sqlite"), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const rows = legacyCatalogTables.map(
        (table) => catalog.sqlite.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number,
      );
      expect(Math.max(...rows)).toBeGreaterThan(0);
      // #2011: the bundled card list keeps each printing's kind.
      expect(catalog.sqlite.prepare("SELECT name FROM pragma_table_info('printings')").pluck().all()).toEqual(
        expect.arrayContaining(["promo", "promo_types_json", "full_art", "border_color", "frame_effects_json", "set_type", "variation"]),
      );
      expect(catalog.sqlite.prepare("SELECT count(*) FROM source_snapshots WHERE status='active'").pluck().get()).toBe(1);
    } finally {
      catalog.close();
    }
    // A later refresh still starts from raw Scryfall, seeded with the bundled archive's identity.
    const written = JSON.parse(await readFile(selectionPath(root), "utf8")) as {
      refreshConfiguration: { path: string; sha256: string };
    };
    const configuration = await readProductionRefreshConfiguration(
      written.refreshConfiguration.path,
      written.refreshConfiguration.sha256,
      handle,
    );
    expect(configuration.source).toBe("latest-scryfall");
    expect(configuration.candidate.compressedSha256).toBe(archiveSha256);
  });

  const damage: Record<string, (directory: string) => Promise<void>> = {
    "truncated catalog file": async (directory) => {
      const path = join(directory, "legacy-catalog.sqlite.gz");
      await writeFile(path, (await readFile(path)).subarray(0, 100));
    },
    "same-size corrupted catalog file": async (directory) => {
      const path = join(directory, "legacy-catalog.sqlite.gz");
      const bytes = await readFile(path);
      const middle = bytes.length >> 1;
      bytes[middle] = bytes[middle]! ^ 0xff;
      await writeFile(path, bytes);
    },
    "missing user file": (directory) => rm(join(directory, "user.sqlite.gz")),
    "wrong format id": async (directory) => {
      const path = join(directory, bundledCatalogManifestFile);
      await writeFile(path, (await readFile(path, "utf8")).replace("mtg-tool-bundled-catalog-v1", "mtg-tool-bundled-catalog-v0"));
    },
    "different catalog schema version": async (directory) => {
      const path = join(directory, bundledCatalogManifestFile);
      const manifest = JSON.parse(await readFile(path, "utf8")) as { catalogSchemaVersion: number };
      manifest.catalogSchemaVersion += 1;
      await writeFile(path, JSON.stringify(manifest));
    },
    "unreadable manifest": (directory) => writeFile(join(directory, bundledCatalogManifestFile), "{"),
    "missing bundle": (directory) => rm(directory, { recursive: true }),
  };
  it.each(Object.keys(damage))("refuses a bundle with a %s and leaves no half-built or selected store", async (kind) => {
    const { root, bundleDirectory, options } = await scenario();
    await damage[kind]!(bundleDirectory);
    await expect(createFirstRunApplicationStore(options)).rejects.toThrow();
    await expectNothingLeft(root, options);
  });

  it("retries after an interruption while adopting", async () => {
    const { root, options, attempt } = await scenario();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        fault: (point) => {
          if (point === "after-conversion") throw new Error("first-run interruption");
        },
      }),
    ).rejects.toThrow("first-run interruption");
    await expectNothingLeft(root, options);
    const result = await createFirstRunApplicationStore(attempt());
    expect(JSON.parse(await readFile(selectionPath(root), "utf8"))).toMatchObject({
      checkpoint: { path: result.checkpoint },
    });
  });

  it("completes an activation that was cut off after the bundle was adopted", async () => {
    const { root, options, attempt } = await scenario();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        fault: (point) => {
          if (point === "after-activating") throw new Error("killed before activation");
        },
      }),
    ).rejects.toThrow("killed before activation");
    await expect(lstat(selectionPath(root))).rejects.toMatchObject({ code: "ENOENT" });
    const adopted = await createFirstRunApplicationStore(attempt());
    expect(adopted.root).toBe(options.root);
    expect(JSON.parse(await readFile(selectionPath(root), "utf8"))).toMatchObject({
      checkpoint: { path: adopted.checkpoint },
    });
  });

  it("refuses a request that names both a bundle and an archive, or neither", async () => {
    const { options } = await scenario();
    const archive = { archivePath: join(options.root, "a.gz"), archiveSha256, bulkItem };
    await expect(createFirstRunApplicationStore({ ...options, ...archive })).rejects.toThrow(/either a bundled/u);
    const { bundleDirectory: _bundle, ...neither } = options;
    await expect(createFirstRunApplicationStore(neither)).rejects.toThrow(/either a bundled/u);
  });
});

afterAll(async () => {
  for (const root of roots.splice(0)) {
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert(owned && !owned.startsWith(`..${sep}`) && !owned.includes(sep) && owned.startsWith("mtg-bundled-catalog-"));
    // A successful store keeps its sealed legacy component; release it for removal.
    const local = join(root, ".local");
    for (const name of await readdir(local).catch(() => [] as string[])) {
      if (!name.startsWith("first-run-")) continue;
      const components = join(local, name, "store", "components");
      try {
        unsealOwnedWindowsFile(join(components, "legacy-catalog.sqlite"));
        unsealOwnedWindowsDirectory(components);
      } catch {
        // A failed or refused attempt left no store.
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});
