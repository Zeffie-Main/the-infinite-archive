import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/database.js";
import { activateStagedCatalog } from "../src/catalog-activation.js";
import { legacyCatalogTables } from "../src/catalog-legacy-component.js";
import { printingKindMigration } from "../src/catalog-production-candidate-schema.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import { migrateDatabase } from "../src/migrations.js";
import { hasRegisteredDeckFacet } from "../src/registered-decks-schema.js";
import { hasWishlistFacet } from "../src/wishlist-schema.js";
import {
  cleanupFirstRunApplicationStore,
  createFirstRunApplicationStore,
  firstRunFailureResult,
  isCorruptStoreError,
  openProductionApplicationStores,
  readProductionApplicationHandle,
  readProductionRefreshConfiguration,
  readProductionRulesDataConfiguration,
} from "./catalog-production-application.js";
import { blockProductionActivation } from "../src/catalog-production-activation.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

// Conversion seals files with Windows ACLs and refuses other platforms.
const windowsOnly = process.platform === "win32" ? describe : describe.skip;

const roots: string[] = [];
// Tests that configure MTG_TOOL_DATA_ROOT own these stores too.
const dataRoots: string[] = [];
async function releaseSealedFirstRunStores(directory: string) {
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!name.startsWith("first-run-")) continue;
    const attempt = join(directory, name);
    const conversion = join(attempt, "conversion");
    try {
      for (const file of ["legacy-catalog.sqlite", "user.sqlite", "conversion.json"])
        unsealOwnedWindowsFile(join(conversion, file));
      unsealOwnedWindowsDirectory(conversion);
    } catch {
      // No retained conversion.
    }
    const components = join(attempt, "store", "components");
    try {
      unsealOwnedWindowsFile(join(components, "legacy-catalog.sqlite"));
      unsealOwnedWindowsDirectory(components);
    } catch {
      // A failed or refused attempt left no store.
    }
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mtg-first-run-store-"));
  roots.push(root);
  const archive = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)));
  const archivePath = join(root, "fixture.jsonl.gz");
  await writeFile(archivePath, archive);
  const base = {
    repoRoot: root,
    archivePath,
    archiveSha256: createHash("sha256").update(archive).digest("hex"),
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000435",
      type: "all_cards" as const,
      name: "Authored first-run fixture",
      updated_at: "2026-11-06T00:00:00.000Z",
      compressed_size: archive.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-first-run-fixture.gz",
    },
    retrievedAt: "2026-11-06T00:00:00.000Z",
  };
  const nextAttempt = () => ({ ...base, root: join(root, ".local", `first-run-${randomUUID()}`) });
  return { root, options: nextAttempt(), nextAttempt };
}

async function activateFixtureCatalog(
  options: Awaited<ReturnType<typeof fixture>>["options"],
  path: string,
  historical = false,
) {
  const staging = historical ? path : path + ".staging";
  const staged = await stageScryfallCatalog({
    historicalSchema15Fixture: historical,
    compressedFilePath: options.archivePath,
    compressedSha256: options.archiveSha256,
    stagingDatabasePath: staging,
    bulkItem: options.bulkItem,
    retrievedAt: options.retrievedAt,
  });
  const source = openDatabase(path);
  try {
    if (historical)
      source.sqlite.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(staged.snapshotId);
    else {
      migrateDatabase(source);
      activateStagedCatalog(source, staging);
    }
    return staged.snapshotId;
  } finally {
    source.close();
  }
}

windowsOnly("first-run application store", () => {
  it("builds a healthy registered-deck and wishlist store, selects it, and pins a refresh template", async () => {
    const { root, options } = await fixture();
    const result = await createFirstRunApplicationStore(options);
    assert.equal(result.checkpoint, join(options.root, "store", "initialization.json"));
    for (const stage of ["prepare", "staging", "backup", "conversion", "initialize", "verify", "activation", "selection", "total"])
      expect(result.timings[stage]).toBeGreaterThanOrEqual(0);
    const handle = await readProductionApplicationHandle(result.checkpoint, result.checkpointSha256);
    const user = openDatabase(handle.userPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(hasRegisteredDeckFacet(user.sqlite), true, "First-run store is missing registered decks");
      assert.equal(hasWishlistFacet(user.sqlite), true, "First-run store is missing the wishlist facet");
      assert(
        user.sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collection_presentations'")
          .get(),
        "First-run store is missing the binder presentation facet",
      );
    } finally {
      user.close();
    }
    const stores = await openProductionApplicationStores(handle);
    try {
      assert.equal((await stores.maintenance.status()).availability, "healthy");
    } finally {
      stores.close();
    }
    assert.deepEqual((await readdir(options.root)).sort(), [
      ".first-run-complete",
      ".first-run-owner",
      "backups",
      "media",
      "refresh-configuration.json",
      "rules-data-configuration.json",
      "store",
    ]);
    assert.deepEqual((await readdir(join(options.root, "store"))).sort(), [
      "components",
      "initialization-input.json",
      "initialization-owner.sqlite",
      "initialization.json",
      "user.sqlite",
    ]);
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{
        checkpoint: { path: string; sha256: string };
        backupDirectory: string;
        mediaDirectory: string;
        refreshConfiguration: { path: string; sha256: string };
        rulesConfiguration: { path: string; sha256: string };
      }>;
      selectedServerArguments(repoRoot: string, selection: unknown, port: number): string[];
    };
    const written = await selectionModule.readApplicationSelection(root);
    assert.equal(written.checkpoint.path, result.checkpoint);
    assert.equal(written.checkpoint.sha256, result.checkpointSha256);
    assert.equal(written.backupDirectory, join(options.root, "backups"));
    assert.equal(written.mediaDirectory, join(options.root, "media"));
    const configuration = await readProductionRefreshConfiguration(
      written.refreshConfiguration.path,
      written.refreshConfiguration.sha256,
      handle,
    );
    assert.equal(configuration.source, "latest-scryfall");
    assert.equal(configuration.candidate.kind, "permitted-scryfall-archive");
    assert.equal(configuration.candidate.compressedSha256, options.archiveSha256);
    assert.equal(configuration.candidate.bulkItem.id, options.bulkItem.id);
    const rules = await readProductionRulesDataConfiguration(written.rulesConfiguration.path, written.rulesConfiguration.sha256, handle);
    assert.equal("source" in rules && rules.source, "latest-scryfall");
    assert.deepEqual(selectionModule.selectedServerArguments(root, written, 4310).slice(-4), [
      written.refreshConfiguration.path,
      written.refreshConfiguration.sha256,
      written.rulesConfiguration.path,
      written.rulesConfiguration.sha256,
    ]);
  });

  it.each([15, 22])("reuses the active schema-%i snapshot and preserves the output schema and row counts", async (schema) => {
    const fresh = await fixture();
    const legacyCatalogPath = join(fresh.root, "catalog.sqlite");
    const snapshotId = await activateFixtureCatalog(fresh.options, legacyCatalogPath, schema === 15);
    const result = await createFirstRunApplicationStore({ ...fresh.options, legacyCatalogPath });
    expect(result.timings.reuse).toBeGreaterThanOrEqual(0);
    expect(result.timings.staging).toBeUndefined();
    const fallback = await createFirstRunApplicationStore((await fixture()).options);
    // Only a current source knows the printing kinds (#2011); everything else stays the frozen shape.
    const kindColumns = printingKindMigration()
      .filter((sql) => sql.trim().startsWith("ALTER TABLE `printings`"))
      .map((sql) => sql.trim().replace(/^.* ADD |;$/gu, ""));
    const kindNames = kindColumns.map((column) => column.split("`")[1]!);
    expect(kindNames).toHaveLength(7);
    for (const file of ["components/legacy-catalog.sqlite", "user.sqlite"]) {
      const inspect = async (checkpoint: string) => {
        const db = openDatabase(join(dirname(checkpoint), file), { readonly: true, fileMustExist: true });
        try {
          const schema = db.sqlite.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all() as {
            type: string; name: string; sql: string;
          }[];
          const kinds = schema.flatMap(({ name, sql }) => name === "printings" ? kindColumns.filter((column) => sql.includes(`, ${column}`)) : []);
          for (const entry of schema)
            if (entry.name === "printings") for (const column of kinds) entry.sql = entry.sql.replace(`, ${column}`, "");
          const counts = schema.filter(({ type }) => type === "table").map(({ name }) => db.sqlite
            .prepare(`SELECT count(*) FROM "${name.replaceAll('"', '""')}"`).pluck().get());
          const active = file.startsWith("components")
            ? db.sqlite.prepare("SELECT source_snapshot_id FROM legacy_catalog_heads").pluck().get() as string
            : undefined;
          const catalogRows = active && legacyCatalogTables.map(table => db.sqlite
            .prepare(`SELECT * FROM "${table}"`).all()
            .map(row => JSON.stringify(row, (key, value) => table === "printings" && kindNames.includes(key) ? undefined : value).replaceAll(active, "fixture-source-snapshot")).sort());
          return { schema, counts, active, catalogRows, kinds };
        } finally {
          db.close();
        }
      };
      const { active, kinds, ...actual } = await inspect(result.checkpoint);
      const { active: fallbackActive, kinds: fallbackKinds, ...expected } = await inspect(fallback.checkpoint);
      expect(actual).toEqual(expected);
      expect(kinds).toEqual(schema === 22 && fallbackActive ? kindColumns : []);
      expect(fallbackKinds).toEqual([]);
      if (fallbackActive) expect(active).toBe(snapshotId);
    }
  });

  it.each(["missing", "different hash"])("stages the archive when the catalog is %s", async (reason) => {
    const { root, options } = await fixture();
    const legacyCatalogPath = join(root, "catalog.sqlite");
    if (reason === "different hash") {
      await activateFixtureCatalog(options, legacyCatalogPath);
      const source = openDatabase(legacyCatalogPath);
      try {
        source.sqlite.prepare("UPDATE source_snapshots SET content_sha256=?").run("f".repeat(64));
      } finally {
        source.close();
      }
    }
    const result = await createFirstRunApplicationStore({ ...options, legacyCatalogPath });
    expect(result.timings.staging).toBeGreaterThanOrEqual(0);
    expect(result.timings.reuse).toBeUndefined();
  });

  it.each([
    "after-staging", "after-backup", "after-conversion", "after-initialize", "after-activating", "after-activation",
  ] as const)("recovers from %s when reusing the active legacy catalog", async (stop) => {
    const { root, options, nextAttempt } = await fixture();
    const legacyCatalogPath = join(root, "catalog.sqlite");
    await activateFixtureCatalog(options, legacyCatalogPath);
    await expect(createFirstRunApplicationStore({
      ...options,
      legacyCatalogPath,
      fault: (point) => {
        if (point === stop) throw new Error("first-run interruption");
      },
    })).rejects.toThrow("first-run interruption");
    await expect(lstat(join(root, ".local", "application-selection.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const retry = nextAttempt();
    const result = await createFirstRunApplicationStore({ ...retry, legacyCatalogPath });
    const reachedActivation = stop === "after-activating" || stop === "after-activation";
    expect(result.root).toBe(reachedActivation ? options.root : retry.root);
    if (!reachedActivation) await expect(lstat(options.root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(join(root, ".local", "application-selection.json"), "utf8"))).toMatchObject({
      checkpoint: { path: result.checkpoint, sha256: result.checkpointSha256 },
    });
    expect((await lstat(legacyCatalogPath)).isFile()).toBe(true);
  });

  it("removes every partial file and publishes neither checkpoint nor selection on an injected failure", async () => {
    const { root, options, nextAttempt } = await fixture();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        fault: (point) => {
          if (point === "after-initialize") throw new Error("injected first-run failure");
        },
      }),
    ).rejects.toThrow(/injected first-run failure/u);
    await expect(readdir(options.root)).rejects.toThrow();
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
    await expect(readFile(join(options.root, "refresh-configuration.json"))).rejects.toThrow();
    await expect(readFile(join(options.root, "rules-data-configuration.json"))).rejects.toThrow();
    // A retry from a new attempt root succeeds.
    const result = await createFirstRunApplicationStore(nextAttempt());
    assert.equal((await readFile(result.checkpoint, "utf8")).length > 0, true);
  });

  it("refuses an occupied attempt root and never deletes what it did not create", async () => {
    const { options } = await fixture();
    await mkdir(options.root, { recursive: true });
    await writeFile(join(options.root, "keep.txt"), "keep\n");
    await expect(createFirstRunApplicationStore(options)).rejects.toThrow(/EEXIST|already exists/u);
    assert.equal(await readFile(join(options.root, "keep.txt"), "utf8"), "keep\n");
  });

  it("keeps a completed store when a failure happens after activation", async () => {
    const { root, options, nextAttempt } = await fixture();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        fault: (point) => {
          if (point === "after-activation") throw new Error("injected post-activation failure");
        },
      }),
    ).rejects.toThrow(/injected post-activation failure/u);
    assert.equal((await readFile(join(options.root, ".first-run-complete"), "utf8")).length > 0, true);
    assert.equal((await readFile(join(options.root, "store", "user.sqlite"))).length > 0, true);
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
    // A later run adopts the completed store: it publishes the selection without
    // rebuilding, and recreates the refresh template the failed run never wrote.
    const adopted = await createFirstRunApplicationStore(nextAttempt());
    assert.equal(adopted.checkpoint, join(options.root, "store", "initialization.json"));
    assert.equal((await readFile(join(options.root, "store", "user.sqlite"))).length > 0, true);
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{
        checkpoint: { path: string };
        refreshConfiguration: { path: string; sha256: string };
        rulesConfiguration: { path: string; sha256: string };
      }>;
    };
    const written = await selectionModule.readApplicationSelection(root);
    assert.equal(written.checkpoint.path, adopted.checkpoint);
    const handle = await readProductionApplicationHandle(adopted.checkpoint, adopted.checkpointSha256);
    const configuration = await readProductionRefreshConfiguration(
      written.refreshConfiguration.path,
      written.refreshConfiguration.sha256,
      handle,
    );
    assert.equal(configuration.source, "latest-scryfall");
  });

  it("reclaims a stale pre-activation attempt once the owner bound expires", async () => {
    const { root, nextAttempt } = await fixture();
    const stranded = join(root, ".local", `first-run-${randomUUID()}`);
    await mkdir(join(stranded, "store"), { recursive: true });
    await writeFile(join(stranded, "store", "user.sqlite"), "partial");
    await writeFile(join(stranded, "staging.sqlite"), "partial");
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await utimes(stranded, old, old);
    const result = await createFirstRunApplicationStore(nextAttempt());
    await expect(readdir(stranded)).rejects.toThrow();
    assert.equal((await readFile(result.checkpoint, "utf8")).length > 0, true);
  });

  it("never reclaims a fresh attempt with no owner or a live owner", async () => {
    const { root, nextAttempt } = await fixture();
    const local = join(root, ".local");
    const noOwner = join(local, `first-run-${randomUUID()}`);
    await mkdir(join(noOwner, "store"), { recursive: true });
    await writeFile(join(noOwner, "store", "user.sqlite"), "fresh partial");
    const liveOwner = join(local, `first-run-${randomUUID()}`);
    await mkdir(join(liveOwner, "store"), { recursive: true });
    await writeFile(join(liveOwner, ".first-run-owner"), `${process.pid}\n`);
    await writeFile(join(liveOwner, "store", "user.sqlite"), "fresh partial");
    await createFirstRunApplicationStore(nextAttempt());
    assert.equal(await readFile(join(noOwner, "store", "user.sqlite"), "utf8"), "fresh partial");
    assert.equal(await readFile(join(liveOwner, "store", "user.sqlite"), "utf8"), "fresh partial");
  });

  it("keeps a live owner even after the stale interval", async () => {
    const { root, nextAttempt } = await fixture();
    const stranded = join(root, ".local", `first-run-${randomUUID()}`);
    await mkdir(join(stranded, "store"), { recursive: true });
    await writeFile(join(stranded, ".first-run-owner"), `${process.pid}\n`);
    await writeFile(join(stranded, "store", "user.sqlite"), "partial");
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await utimes(join(stranded, ".first-run-owner"), old, old);
    await createFirstRunApplicationStore(nextAttempt());
    assert.equal(await readFile(join(stranded, "store", "user.sqlite"), "utf8"), "partial");
  });

  it("reclaims a fresh orphan after its owner exits", async () => {
    const { root, nextAttempt } = await fixture();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Owner exited with ${code}`)));
      });
      assert(child.pid);
      const stranded = join(root, ".local", `first-run-${randomUUID()}`);
      await mkdir(stranded, { recursive: true });
      await writeFile(join(stranded, ".first-run-owner"), `${child.pid}\n`);
      await createFirstRunApplicationStore(nextAttempt());
      await expect(lstat(stranded)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  it("keeps the store and selection under MTG_TOOL_DATA_ROOT", async () => {
    const { root, options } = await fixture();
    const dataRoot = join(root, "custom-data");
    dataRoots.push(dataRoot);
    await mkdir(dataRoot);
    const previous = process.env.MTG_TOOL_DATA_ROOT;
    process.env.MTG_TOOL_DATA_ROOT = dataRoot;
    try {
      const attempt = { ...options, root: join(dataRoot, `first-run-${randomUUID()}`) };
      const result = await createFirstRunApplicationStore(attempt);
      const selectionModule = (await import(
        new URL("../../../scripts/application-selection.mjs", import.meta.url).href
      )) as {
        readApplicationSelection(repoRoot: string): Promise<{
          checkpoint: { path: string };
          backupDirectory: string;
          mediaDirectory: string;
        }>;
      };
      const written = await selectionModule.readApplicationSelection(root);
      assert.equal(written.checkpoint.path, result.checkpoint);
      assert.equal(written.backupDirectory, join(attempt.root, "backups"));
      assert.equal(written.mediaDirectory, join(attempt.root, "media"));
      assert.equal((await readFile(join(dataRoot, "application-selection.json"), "utf8")).length > 0, true);
      // The checkout's .local was never created for the store, selection or attempt roots.
      await expect(lstat(join(root, ".local"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.MTG_TOOL_DATA_ROOT;
      else process.env.MTG_TOOL_DATA_ROOT = previous;
    }
  });

  it("reclaims an abandoned attempt under MTG_TOOL_DATA_ROOT", async () => {
    const { root, nextAttempt } = await fixture();
    const dataRoot = join(root, "custom-data");
    dataRoots.push(dataRoot);
    await mkdir(dataRoot);
    const previous = process.env.MTG_TOOL_DATA_ROOT;
    process.env.MTG_TOOL_DATA_ROOT = dataRoot;
    try {
      const stranded = join(dataRoot, `first-run-${randomUUID()}`);
      await mkdir(join(stranded, "store"), { recursive: true });
      await writeFile(join(stranded, "store", "user.sqlite"), "partial");
      const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
      await utimes(stranded, old, old);
      const result = await createFirstRunApplicationStore({
        ...nextAttempt(),
        root: join(dataRoot, `first-run-${randomUUID()}`),
      });
      await expect(readdir(stranded)).rejects.toThrow();
      assert.equal((await readFile(result.checkpoint, "utf8")).length > 0, true);
    } finally {
      if (previous === undefined) delete process.env.MTG_TOOL_DATA_ROOT;
      else process.env.MTG_TOOL_DATA_ROOT = previous;
    }
  });

  it("refuses a relative MTG_TOOL_DATA_ROOT before writing anything", async () => {
    const { root, options } = await fixture();
    const previous = process.env.MTG_TOOL_DATA_ROOT;
    process.env.MTG_TOOL_DATA_ROOT = "relative-data";
    try {
      await expect(createFirstRunApplicationStore(options)).rejects.toThrow(
        /MTG_TOOL_DATA_ROOT must be an absolute path/u,
      );
    } finally {
      if (previous === undefined) delete process.env.MTG_TOOL_DATA_ROOT;
      else process.env.MTG_TOOL_DATA_ROOT = previous;
    }
    await expect(readdir(options.root)).rejects.toThrow();
    await expect(lstat(join(root, ".local"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps an activating store and adopts it by completing activation", async () => {
    const { root, options, nextAttempt } = await fixture();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        fault: (point) => {
          if (point === "after-activating") throw new Error("killed before activation");
        },
      }),
    ).rejects.toThrow(/killed before activation/u);
    assert.equal((await readFile(join(options.root, ".first-run-activating"), "utf8")).length > 0, true);
    await expect(readFile(join(root, ".local", "application-selection.json"))).rejects.toThrow();
    // Adoption completes the interrupted activation and selects the same store.
    const adopted = await createFirstRunApplicationStore(nextAttempt());
    assert.equal(adopted.checkpoint, join(options.root, "store", "initialization.json"));
    assert.equal((await readFile(join(options.root, ".first-run-complete"), "utf8")).length > 0, true);
    await expect(readFile(join(options.root, ".first-run-activating"))).rejects.toThrow();
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{ checkpoint: { path: string } }>;
    };
    assert.equal((await selectionModule.readApplicationSelection(root)).checkpoint.path, adopted.checkpoint);
  });

  it("treats both markers as complete and removes the stale activating marker", async () => {
    const { root, options, nextAttempt } = await fixture();
    const first = await createFirstRunApplicationStore(options);
    const completePath = join(options.root, ".first-run-complete");
    const completeBytes = await readFile(completePath);
    await rm(join(root, ".local", "application-selection.json"));
    await writeFile(join(options.root, ".first-run-activating"), "stale activating\n");
    const adopted = await createFirstRunApplicationStore(nextAttempt());
    assert.equal(adopted.checkpoint, first.checkpoint);
    // The completion marker is never rewritten, and the stale marker is gone.
    assert.deepEqual(await readFile(completePath), completeBytes);
    await expect(lstat(join(options.root, ".first-run-activating"))).rejects.toMatchObject({ code: "ENOENT" });
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{ checkpoint: { path: string } }>;
    };
    assert.equal((await selectionModule.readApplicationSelection(root)).checkpoint.path, adopted.checkpoint);
  });

  it("keeps an activating store when verification throws and adopts it on retry", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(root, ".local", "application-selection.json"));
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    const next = nextAttempt();
    await expect(
      createFirstRunApplicationStore({
        ...next,
        verifyActivatedStore: async () => {
          const error = new Error("database is locked") as NodeJS.ErrnoException;
          error.code = "SQLITE_BUSY";
          throw error;
        },
      }),
    ).rejects.toThrow(/database is locked/u);
    // A transient failure keeps the root, marker and store, and selects nothing.
    assert.equal(await readFile(join(options.root, ".first-run-activating"), "utf8"), "activating\n");
    assert.equal((await readFile(join(options.root, "store", "user.sqlite"))).length > 0, true);
    await expect(lstat(join(root, ".local", "application-selection.json"))).rejects.toMatchObject({ code: "ENOENT" });
    // The retry with the real verifier adopts the same store.
    const adopted = await createFirstRunApplicationStore(next);
    assert.equal(adopted.checkpoint, join(options.root, "store", "initialization.json"));
  });

  it("discards an activating store that fails verification and builds a fresh one", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(root, ".local", "application-selection.json"));
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    const fresh = nextAttempt();
    // A positive unhealthy report (not an exception) is the discard condition.
    const result = await createFirstRunApplicationStore(fresh);
    assert.equal(result.root, fresh.root);
    assert.equal(result.discardedUnhealthyStore?.includes("not fully activated"), true);
    await expect(readdir(options.root)).rejects.toThrow();
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{ checkpoint: { path: string } }>;
    };
    assert.equal((await selectionModule.readApplicationSelection(root)).checkpoint.path, result.checkpoint);
    assert.equal(result.checkpoint.startsWith(fresh.root), true);
  });

  it("never follows a junction when cleaning an attempt", async () => {
    const { root } = await fixture();
    const local = join(root, ".local");
    await mkdir(local, { recursive: true });
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep\n");
    const linkedRoot = join(local, `first-run-${randomUUID()}`);
    await symlink(outside, linkedRoot, process.platform === "win32" ? "junction" : "dir");
    await expect(cleanupFirstRunApplicationStore(root, linkedRoot)).rejects.toThrow(/not a real directory|Refusing/u);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep\n");
    const attempt = join(local, `first-run-${randomUUID()}`);
    await mkdir(attempt);
    await symlink(outside, join(attempt, "conversion"), process.platform === "win32" ? "junction" : "dir");
    await expect(cleanupFirstRunApplicationStore(root, attempt)).rejects.toThrow(/not a real directory|Refusing/u);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep\n");
    await rm(join(attempt, "conversion"), { force: true });
    await rm(attempt, { recursive: true, force: true });
  });

  it("names the discarded store when the fresh build then fails", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(root, ".local", "application-selection.json"));
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    const fresh = nextAttempt();
    await expect(
      createFirstRunApplicationStore({
        ...fresh,
        fault: (point) => {
          if (point === "after-staging") throw new Error("injected fresh failure");
        },
      }),
    ).rejects.toThrow(/injected fresh failure.*discarded/su);
    await expect(readdir(options.root)).rejects.toThrow();
    await expect(readdir(fresh.root)).rejects.toThrow();
  });

  it("refuses to discard an activating store that a selection references", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    await expect(
      createFirstRunApplicationStore(nextAttempt()),
    ).rejects.toThrow(/Refusing to discard.*points into/u);
    assert.equal(await readFile(join(options.root, ".first-run-activating"), "utf8"), "activating\n");
    assert.equal(await readFile(join(options.root, "store", "user.sqlite"), "utf8"), "corrupt");
  });

  it("refuses to discard when a selection exists despite the database override", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    const previous = process.env.MTG_TOOL_DATABASE_PATH;
    process.env.MTG_TOOL_DATABASE_PATH = join(root, "combined.sqlite");
    try {
      await expect(
        createFirstRunApplicationStore(nextAttempt()),
      ).rejects.toThrow(/Refusing to discard.*points into/u);
    } finally {
      if (previous === undefined) delete process.env.MTG_TOOL_DATABASE_PATH;
      else process.env.MTG_TOOL_DATABASE_PATH = previous;
    }
    assert.equal(await readFile(join(options.root, ".first-run-activating"), "utf8"), "activating\n");
    assert.equal(await readFile(join(options.root, "store", "user.sqlite"), "utf8"), "corrupt");
  });

  it("refuses to discard when the selection file cannot be parsed", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    await writeFile(join(root, ".local", "application-selection.json"), "not json\n");
    await expect(
      createFirstRunApplicationStore(nextAttempt()),
    ).rejects.toThrow(/cannot be parsed/u);
    assert.equal(await readFile(join(options.root, ".first-run-activating"), "utf8"), "activating\n");
  });

  it("discards a really blocked head and rebuilds", async () => {
    const { root, options, nextAttempt } = await fixture();
    await expect(
      createFirstRunApplicationStore({
        ...options,
        afterActivationSwitch: (db, expected) => {
          blockProductionActivation(db, expected, "injected blocked head");
        },
      }),
    ).rejects.toThrow();
    assert.equal((await readFile(join(options.root, ".first-run-activating"), "utf8")).length > 0, true);
    const fresh = nextAttempt();
    const result = await createFirstRunApplicationStore(fresh);
    assert.equal(result.root, fresh.root);
    assert.equal(result.discardedUnhealthyStore?.includes("not fully activated"), true);
    await expect(readdir(options.root)).rejects.toThrow();
  });

  it("forwards the discard cause into the CLI failure result", async () => {
    const { root, options, nextAttempt } = await fixture();
    await createFirstRunApplicationStore(options);
    await rm(join(root, ".local", "application-selection.json"));
    await rm(join(options.root, ".first-run-complete"));
    await writeFile(join(options.root, ".first-run-activating"), "activating\n");
    await writeFile(join(options.root, "store", "user.sqlite"), "corrupt");
    let failure: unknown;
    try {
      await createFirstRunApplicationStore({
        ...nextAttempt(),
        fault: (point) => {
          if (point === "after-staging") throw new Error("injected fresh failure");
        },
      });
    } catch (error) {
      failure = error;
    }
    assert(failure);
    const result = firstRunFailureResult(failure);
    assert.equal(result.error.includes("injected fresh failure"), true);
    assert.equal(result.discardedUnhealthyStore?.includes("not fully activated"), true);
  });

  it("never replaces a selection that already exists", async () => {
    const { root, options, nextAttempt } = await fixture();
    const first = await createFirstRunApplicationStore(options);
    const selectionPath = join(root, ".local", "application-selection.json");
    const selectionBytes = await readFile(selectionPath);
    const second = nextAttempt();
    await expect(createFirstRunApplicationStore(second)).rejects.toThrow(/already exists/u);
    assert.deepEqual(await readFile(selectionPath), selectionBytes);
    // The later run stopped before creating its own attempt.
    await expect(readdir(second.root)).rejects.toThrow();
    assert.equal((await readFile(first.checkpoint, "utf8")).length > 0, true);
  });

  it("adopts a completed store whose selection was deleted without rebuilding", async () => {
    const { root, options, nextAttempt } = await fixture();
    const first = await createFirstRunApplicationStore(options);
    const selectionPath = join(root, ".local", "application-selection.json");
    await rm(selectionPath);
    // Leftovers a crash or an older run could have retained next to the store.
    await mkdir(join(options.root, "conversion"));
    await writeFile(join(options.root, "conversion", "user.sqlite"), "stale");
    await writeFile(join(options.root, "source-backup.sqlite"), "stale");
    await writeFile(join(options.root, "source-backup.sqlite.manifest.json"), "stale");
    await writeFile(join(options.root, "staging.sqlite"), "stale");
    const second = nextAttempt();
    const adopted = await createFirstRunApplicationStore(second);
    assert.equal(adopted.checkpoint, first.checkpoint);
    assert.equal(adopted.root, options.root);
    // Adoption never creates the new attempt or a second store.
    await expect(readdir(second.root)).rejects.toThrow();
    for (const leftover of [
      "conversion",
      "source-backup.sqlite",
      "source-backup.sqlite.manifest.json",
      "staging.sqlite",
    ])
      await expect(lstat(join(options.root, leftover))).rejects.toMatchObject({ code: "ENOENT" });
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{ checkpoint: { path: string } }>;
    };
    const written = await selectionModule.readApplicationSelection(root);
    assert.equal(written.checkpoint.path, first.checkpoint);
    assert.equal((await readFile(join(first.root, "store", "user.sqlite"))).length > 0, true);
  });

  it("keeps exactly one selected store from two concurrent attempts and never removes either completed store", async () => {
    const { root, nextAttempt } = await fixture();
    const attempts = [nextAttempt(), nextAttempt()];
    const results = await Promise.allSettled(attempts.map((attempt) => createFirstRunApplicationStore(attempt)));
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter((result) => result.status === "rejected");
    assert.equal(winners.length, 1, "Exactly one concurrent attempt must publish the selection");
    assert.equal(losers.length, 1);
    assert.match(String((losers[0] as PromiseRejectedResult).reason), /already exists/u);
    const winner = (winners[0] as PromiseFulfilledResult<{ checkpoint: string; root: string }>).value;
    const selectionModule = (await import(
      new URL("../../../scripts/application-selection.mjs", import.meta.url).href
    )) as {
      readApplicationSelection(repoRoot: string): Promise<{ checkpoint: { path: string } }>;
    };
    const written = await selectionModule.readApplicationSelection(root);
    assert.equal(written.checkpoint.path, winner.checkpoint);
    // Both attempts completed their stores; only one is selected, and neither is removed.
    for (const attempt of attempts) {
      assert.equal((await readFile(join(attempt.root, "store", "user.sqlite"))).length > 0, true);
      assert.equal((await readFile(join(attempt.root, ".first-run-complete"), "utf8")).length > 0, true);
    }
    assert.equal((await readdir(join(root, ".local"))).filter((name) => name.startsWith("first-run-")).length, 2);
  });

});

it.each([
  "SQLITE_CORRUPT",
  "SQLITE_CORRUPT_INDEX",
  "SQLITE_CORRUPT_VTAB",
  "SQLITE_CORRUPT_SEQUENCE",
  "SQLITE_NOTADB",
])("classifies %s as store corruption", (code) => {
  expect(isCorruptStoreError(Object.assign(new Error("corrupt"), { code }))).toBe(true);
});

it.each(["SQLITE_BUSY", "SQLITE_LOCKED", "EBUSY", "EPERM", "EACCES", "EIO"])("keeps the store on %s", (code) => {
  expect(isCorruptStoreError(Object.assign(new Error("transient"), { code }))).toBe(false);
});

afterAll(async () => {
  for (const dataRoot of dataRoots.splice(0)) await releaseSealedFirstRunStores(dataRoot);
  for (const root of roots.splice(0)) {
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert(owned && !owned.startsWith(`..${sep}`) && !owned.includes(sep) && owned.startsWith("mtg-first-run-store-"));
    // A successful store keeps its sealed legacy component; release it for removal.
    await releaseSealedFirstRunStores(join(root, ".local"));
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
