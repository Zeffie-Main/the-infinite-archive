import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { readProductionActivationSnapshot } from "../src/catalog-production-activation.js";
import { SCRYFALL_BULK_ENDPOINT } from "../src/scryfall-client.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { activateInitialProductionComposition, readProductionApplicationHandle, readProductionRulesDataConfiguration } from "./catalog-production-application.js";
import { executeProductionMaintenanceJob } from "./catalog-production-maintenance.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

const latestInput = {
  format: "mtg-tool-rules-data-configuration-v1", source: "latest-scryfall",
  minimumRecords: 1, maximumDownloadBytes: 1024 * 1024,
  maximumLineBytes: 1024 * 1024, maximumUncompressedBytes: 16 * 1024 * 1024,
};

const supported = process.platform === "win32" && process.arch === "x64";
// URI initialization must happen before loading native SQLite, as in production startup.
it.skipIf(!supported || process.env.SQLITE_USE_URI === "1")("checks production source selection in a native URI-enabled process", () => {
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url)), "run",
    "scripts/catalog-production-rules-data.test.ts",
  ], { cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, SQLITE_USE_URI: "1" },
    windowsHide: true, encoding: "utf8", timeout: 90_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}, 95_000);

describe.skipIf(!supported || process.env.SQLITE_USE_URI !== "1")("production rules-data source selection", () => {
  const parent = fileURLToPath(new URL("../../../.local/production-rules-tests/", import.meta.url));
  let root: string;
  let handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>;
  let bytes: Buffer;
  let archive: { path: string; sha256: string; bulkItem: {
    id: string; type: string; name: string; updated_at: string; jsonl_download_uri: string; compressed_size: number;
  } };
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const original = openDatabase(await createMigrationFixture(root));
    const backup = join(root, "original.sqlite");
    try { await createVerifiedBackup(original, backup); } finally { original.close(); }
    const converted = join(root, "converted"), destination = join(root, "store");
    await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
    await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: destination, composition: true, commanderFacts: true });
    const checkpoint = join(destination, "initialization.json");
    handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    await activateInitialProductionComposition(handle);
    const rows = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const facts = [...new Map(rows.filter(row => row.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(row.layout)).map(row => [row.oracle_id, row])).values()];
    bytes = gzipSync(facts.map(row => JSON.stringify(row)).join("\n") + "\n");
    archive = { path: join(root, "oracle.gz"), sha256: createHash("sha256").update(bytes).digest("hex"), bulkItem: {
      id: "40000000-0000-4000-8000-000000000002", type: "oracle_cards", name: "Authored Oracle source",
      updated_at: "2026-10-08T00:00:00Z", jsonl_download_uri: "https://data.scryfall.io/authored-oracle.gz", compressed_size: bytes.length,
    } };
    await writeFile(archive.path, bytes);
  }, 60_000);
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    if (!root) return;
    expect(relative(parent, root)).toMatch(/^fixture-[^\\/]+$/u);
    async function unseal(path: string) {
      unsealOwnedWindowsDirectory(path);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await unseal(child); else unsealOwnedWindowsFile(child);
      }
    }
    await unseal(root);
    await rm(root, { recursive: true, force: true });
  }, 60_000);
  async function readConfiguration(input: unknown, expectedHash?: string) {
    const path = join(root, "rules.json");
    await writeFile(path, JSON.stringify(input));
    return readProductionRulesDataConfiguration(path, expectedHash ?? await sha256File(path), handle);
  }
  function mockSource(bulk = archive.bulkItem) {
    const fetch = vi.fn(async (url: string | URL) => {
      if (String(url) === SCRYFALL_BULK_ENDPOINT) return new Response(JSON.stringify({ data: [bulk] }));
      if (String(url) === bulk.jsonl_download_uri) return new Response(new Uint8Array(bytes));
      throw Error(`Unexpected authored request: ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  function snapshot() {
    const db = openDatabase(handle.userPath);
    try {
      return { composition: readProductionActivationSnapshot(db.sqlite),
        facts: db.sqlite.prepare("SELECT * FROM commander_fact_snapshots ORDER BY id").all(),
        factRows: db.sqlite.prepare("SELECT * FROM commander_facts ORDER BY source_snapshot_id,oracle_id").all() };
    } finally { db.close(); }
  }
  it("requires the reviewed hash and explicit bounded latest mode, preserving archive compatibility", async () => {
    const latest = await readConfiguration(latestInput);
    const { format: _format, ...expectedLatest } = latestInput;
    expect(latest).toEqual({ ...expectedLatest, workingDirectory: join(root, "store", "rules-data-staging") });
    const pinned = await readConfiguration({ format: latestInput.format, archive, minimumRecords: 1 });
    expect(pinned.archive).toEqual(archive);
    expect(pinned.source).toBeUndefined();
    await expect(readConfiguration(latestInput, "0".repeat(64))).rejects.toThrow("hash changed");
    for (const key of ["source", "minimumRecords", "maximumDownloadBytes", "maximumLineBytes", "maximumUncompressedBytes"] as const) {
      const missing = { ...latestInput };
      delete (missing as Partial<typeof latestInput>)[key];
      await expect(readConfiguration(missing)).rejects.toThrow();
    }
    for (const invalid of [
      { ...latestInput, archive }, { ...latestInput, source: "other-provider" },
      { ...latestInput, workingDirectory: root }, { ...latestInput, maximumDownloadBytes: 0 },
      { ...latestInput, maximumLineBytes: -1 }, { ...latestInput, maximumUncompressedBytes: 1.5 },
      { format: latestInput.format, archive: { ...archive, bulkItem: { ...archive.bulkItem, type: "all_cards" } } },
      { format: latestInput.format, archive: { ...archive, path: join(root, "missing.gz") } },
    ]) await expect(readConfiguration(invalid)).rejects.toThrow();
  });
  it("dispatches latest discovery/download and reuses current facts without moving the catalog", async () => {
    const fetch = mockSource();
    const configuration = await readConfiguration(latestInput);
    const before = snapshot();
    const result = await executeProductionMaintenanceJob({ kind: "rules-data", handle, configuration });
    expect(result).toMatchObject({ reusedActiveSnapshot: false });
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([SCRYFALL_BULK_ENDPOINT, archive.bulkItem.jsonl_download_uri]);
    expect(snapshot().composition).toEqual(before.composition);
    expect(snapshot().facts).toEqual([expect.objectContaining({ id: "snapshotId" in result ? result.snapshotId : "", content_sha256: archive.sha256, feed: "oracle_cards" })]);
    await expect(executeProductionMaintenanceJob({ kind: "rules-data", handle, configuration })).resolves.toEqual({ ...result, reusedActiveSnapshot: true });
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([SCRYFALL_BULK_ENDPOINT, archive.bulkItem.jsonl_download_uri, SCRYFALL_BULK_ENDPOINT]);
  });
  it("retains the last good facts and catalog when current discovery or configured limits fail", async () => {
    const configuration = await readConfiguration(latestInput);
    const before = snapshot();
    const advanced = { ...archive.bulkItem, updated_at: "2026-10-09T00:00:00Z" };
    const fetch = mockSource(advanced);
    await expect(executeProductionMaintenanceJob({ kind: "rules-data", handle,
      configuration: { ...configuration, maximumDownloadBytes: 1 } })).rejects.toThrow("byte limit");
    expect(snapshot()).toEqual(before);
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([SCRYFALL_BULK_ENDPOINT]);
    mockSource({ ...advanced, type: "all_cards" });
    await expect(executeProductionMaintenanceJob({ kind: "rules-data", handle, configuration })).rejects.toThrow("oracle_cards feed");
    expect(snapshot()).toEqual(before);
    const abort = new AbortController(); abort.abort(Error("Authored cancellation"));
    await expect(executeProductionMaintenanceJob({ kind: "rules-data", handle, configuration }, { signal: abort.signal })).rejects.toThrow("Authored cancellation");
    expect(snapshot()).toEqual(before);
  });
  it("refuses provider discovery while the production selection is not healthy", async () => {
    const destination = join(root, "unselected-store");
    await initializeProductionCatalogStore({ conversionDirectory: join(root, "converted"), destinationDirectory: destination, composition: true, commanderFacts: true });
    const checkpoint = join(destination, "initialization.json");
    const unselected = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    const configuration = await readConfiguration(latestInput);
    const fetch = mockSource();
    await expect(executeProductionMaintenanceJob({ kind: "rules-data", handle: unselected,
      configuration: { ...configuration, workingDirectory: join(destination, "rules-data-staging") } })).rejects.toThrow("healthy selection");
    expect(fetch).not.toHaveBeenCalled();
  }, 30_000);
});
