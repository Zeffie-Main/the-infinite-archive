import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import type { CatalogReadLease } from "./catalog-read-store.js";
import { createCatalogReadView, isCatalogReadView } from "./catalog-read-view.js";
import { createSharedCatalogReader } from "./catalog-shared-reader.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { getPrintingBrowser } from "./printing-browser.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixturePath = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const directories: string[] = [];
const opened: DatabaseConnection[] = [];
let paths: { first: string; second: string };
let source: string;
let printingIds: string[];

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-shared-reader-"));
  directories.push(directory);
  const compressed = await gzipAsync(await readFile(fixturePath));
  const compressedPath = join(directory, "all-cards.jsonl.gz");
  const stagingPath = join(directory, "staging.sqlite");
  await writeFile(compressedPath, compressed);
  await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: bulkItem(compressed.length),
  });
  const main = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(main);
  activateStagedCatalog(main, stagingPath);
  paths = { first: join(directory, "first.sqlite"), second: join(directory, "second.sqlite") };
  await main.sqlite.backup(paths.first);
  source = main.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").pluck().get() as string;
  main.close();
  // The next composition differs by one name, so a stale read is visible.
  await copyFile(paths.first, paths.second);
  const second = openDatabase(paths.second);
  second.sqlite.prepare("UPDATE printings SET name = 'Switched Name'").run();
  second.close();
  const view = openDatabase(paths.first, { readonly: true });
  printingIds = view.sqlite.prepare("SELECT printing_id FROM printings ORDER BY printing_id").pluck().all() as string[];
  view.close();
});

afterEach(async () => {
  for (const connection of opened.splice(0)) if (connection.sqlite.open) connection.close();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

/** A lease like the production store's: read view over a component, with an open user snapshot. */
function lease(path: string, dependencySetId: string) {
  const main = openDatabase(path, { readonly: true });
  main.sqlite.exec("BEGIN");
  const connection = createCatalogReadView(main.sqlite, [{ generationId: dependencySetId, path }], source);
  opened.push(connection);
  const value: CatalogReadLease & { released: boolean } = {
    connection,
    released: false,
    storeId: "store",
    generationId: dependencySetId,
    dependencySetId,
    activationSequence: "1",
    referenceEpoch: "1",
    gateRevision: "1",
    sourceSnapshotId: source,
    retainedGenerationIds: [dependencySetId],
    release() {
      value.released = true;
      connection.close();
    },
  };
  return value;
}

function fakeStore(initial: "first" | "second") {
  const state = { current: initial, acquired: [] as (CatalogReadLease & { released: boolean })[] };
  return {
    state,
    acquire: async () => {
      const next = lease(paths[state.current], state.current);
      state.acquired.push(next);
      return next;
    },
  };
}

const read = (connection: DatabaseConnection) =>
  printingIds.map((printingId) =>
    JSON.stringify(
      getPrintingBrowser(connection, { printingId }, { exactPrintingOnly: true, now: "2026-12-15T12:00:00.000Z" }),
    ),
  );

describe("shared catalog reader", () => {
  it("returns exactly what a per-request connection returns, and reuses one planned connection", async () => {
    const store = fakeStore("first");
    const shared = createSharedCatalogReader(store);
    const request = lease(paths.first, "first");
    const expected = read(request.connection);
    const seen: DatabaseConnection[] = [];
    for (let run = 0; run < 3; run++)
      expect(
        await shared.use(lease(paths.first, "first"), (connection) => {
          seen.push(connection);
          return read(connection);
        }),
      ).toEqual(expected);
    expect(expected.join()).toContain("Fixture");
    expect(store.state.acquired).toHaveLength(1);
    expect(new Set(seen).size).toBe(1);
    expect(isCatalogReadView(seen[0]!)).toBe(true);
    expect(seen[0]!.sqlite.inTransaction).toBe(false);
    const sql = "SELECT 1";
    expect(seen[0]!.sqlite.prepare(sql)).toBe(seen[0]!.sqlite.prepare(sql));
    shared.close();
  });

  it("picks up a new composition with no stale reads and releases the old reader", async () => {
    const store = fakeStore("first");
    const shared = createSharedCatalogReader(store);
    const before = await shared.use(lease(paths.first, "first"), read);
    expect(before.join()).not.toContain("Switched Name");
    store.state.current = "second";
    const after = await shared.use(lease(paths.second, "second"), read);
    expect(after).toEqual(read(lease(paths.second, "second").connection));
    expect(after.join()).toContain("Switched Name");
    expect(store.state.acquired.map((entry) => entry.released)).toEqual([true, false]);
    // A request still on the old composition never sees the new one.
    const stale = await shared.use(lease(paths.first, "first"), read);
    expect(stale).toEqual(before);
    shared.close();
  });

  it("builds once for concurrent requests and answers each correctly", async () => {
    const store = fakeStore("second");
    const shared = createSharedCatalogReader(store);
    const results = await Promise.all(Array.from({ length: 8 }, () => shared.use(lease(paths.second, "second"), read)));
    expect(store.state.acquired).toHaveLength(1);
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]!.join()).toContain("Switched Name");
    shared.close();
  });

  it("closes its reader on shutdown and then serves from the request lease", async () => {
    const store = fakeStore("first");
    const shared = createSharedCatalogReader(store);
    await shared.warm();
    expect(store.state.acquired).toHaveLength(1);
    expect(store.state.acquired[0]!.connection.sqlite.open).toBe(true);
    shared.close();
    expect(store.state.acquired[0]!.released).toBe(true);
    expect(store.state.acquired[0]!.connection.sqlite.open).toBe(false);
    const request = lease(paths.first, "first");
    expect(await shared.use(request, read)).toEqual(read(request.connection));
    expect(store.state.acquired).toHaveLength(1);
  });

  it("falls back to the request lease when the store cannot acquire", async () => {
    const shared = createSharedCatalogReader({
      acquire: async () => {
        throw new Error("store unavailable");
      },
    });
    const request = lease(paths.first, "first");
    expect(await shared.use(request, read)).toEqual(read(request.connection));
    await expect(shared.warm()).rejects.toThrow("store unavailable");
    shared.close();
  });

  it("releases a failed shared view build and falls back to the request lease", async () => {
    const failed = lease(paths.first, "first");
    const buildView = vi.fn(() => {
      throw new Error("view unavailable");
    });
    Object.defineProperty(failed, "connection", { get: buildView });
    const shared = createSharedCatalogReader({ acquire: async () => failed });
    const request = lease(paths.first, "first");
    expect(await shared.use(request, read)).toEqual(read(request.connection));
    expect(buildView).toHaveBeenCalledOnce();
    expect(failed.released).toBe(true);
    shared.close();
  });

  it("warm adopts the current composition once and keeps it", async () => {
    const store = fakeStore("first");
    const shared = createSharedCatalogReader(store);
    await shared.warm();
    await shared.warm();
    expect(store.state.acquired.map((entry) => entry.released)).toEqual([false, true]);
    const request = lease(paths.first, "first");
    const readRequestConnection = vi.fn(() => request.connection);
    const response = await shared.use(
      {
        ...request,
        get connection() {
          return readRequestConnection();
        },
      },
      read,
    );
    expect(response).toEqual(read(request.connection));
    expect(readRequestConnection).not.toHaveBeenCalled();
    expect(store.state.acquired).toHaveLength(2);
    shared.close();
  });
});

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000009",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}
