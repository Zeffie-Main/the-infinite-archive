import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { ScryfallClient, SCRYFALL_BULK_ENDPOINT } from "../src/scryfall-client.js";
import { deleteRetiredDownloads, prepareLatestProductionCandidate } from "./catalog-production-latest-source.js";
import type { ProductionCandidateOptions } from "./catalog-production-candidate.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const parent = fileURLToPath(new URL("../../../.local/latest-source-tests/", import.meta.url));
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "fixture-"));
  roots.push(root);
  const bytes = gzipSync(await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url)));
  const bulkItem = { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Authored latest source",
    updated_at: "2026-10-08T00:00:00.000Z", compressed_size: bytes.length,
    jsonl_download_uri: "https://data.scryfall.io/authored-latest.gz" };
  const template: ProductionCandidateOptions = { kind: "permitted-scryfall-archive", generationId: "pinned-old",
    directory: join(root, "components", "pinned-old"), compressedFilePath: join(root, "old.gz"),
    compressedSha256: "0".repeat(64), retrievedAt: "2026-10-03T00:00:00.000Z", bulkItem, minimumRecords: 1, batchSize: 2 };
  const requests: string[] = [];
  const client = new ScryfallClient({ minimumIntervalMs: 0, maximumAttempts: 1, fetch: async (url) => {
    requests.push(String(url));
    return String(url) === SCRYFALL_BULK_ENDPOINT
      ? new Response(JSON.stringify({ data: [bulkItem] })) : new Response(bytes);
  } });
  return { root, bytes, bulkItem, template, requests, client, userPath: join(root, "user.sqlite") };
}
const hash64 = (character: string) => character.repeat(64);
const receiptName = (directory: string) => `latest-${createHash("sha256").update(directory).digest("hex")}.json`;
interface RefreshEntry {
  hash: string;
  directory: string;
  receipt?: "valid" | "malformed" | "none";
  folder?: boolean;
  file?: boolean;
  extra?: string;
}
async function seedRefresh(f: Awaited<ReturnType<typeof fixture>>, entries: readonly RefreshEntry[]) {
  const working = join(f.root, "catalog-refresh");
  await mkdir(working, { recursive: true });
  new Database(join(working, "lock.sqlite")).close();
  for (const entry of entries) {
    if (entry.folder !== false) {
      await mkdir(join(working, entry.directory), { recursive: true });
      if (entry.file !== false) await writeFile(join(working, entry.directory, "all-cards.jsonl.gz"), "authored archive");
      if (entry.extra) await writeFile(join(working, entry.directory, entry.extra), "authored extra");
    }
    if (entry.receipt !== "none") {
      const body = entry.receipt === "malformed" ? "{" : JSON.stringify({
        bulkItem: f.bulkItem,
        archiveDirectory: entry.directory,
        compressedSha256: entry.hash,
        retrievedAt: "2026-10-08T12:00:00.000Z",
      });
      await writeFile(join(working, receiptName(entry.directory)), body);
    }
  }
  return working;
}
describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("latest production source", () => {
  it("discovers current metadata, verifies downloaded bytes and derives a new owned generation", async () => {
    const f = await fixture();
    const progress: {
      phase: string;
      counter?: { completed: number; total?: number; unit: string };
      step?: { current: number; total: number };
    }[] = [];
    const candidate = await prepareLatestProductionCandidate(f.userPath, f.template,
      { client: f.client, now: () => new Date("2026-10-08T12:00:00Z"), onProgress: value => progress.push(value) });
    expect(f.requests).toEqual([SCRYFALL_BULK_ENDPOINT, f.bulkItem.jsonl_download_uri]);
    expect(candidate.compressedSha256).toBe(createHash("sha256").update(f.bytes).digest("hex"));
    expect(candidate.generationId).toMatch(/^refresh-[a-f0-9]{56}$/u);
    expect(candidate.directory).toBe(join(f.root, "components", candidate.generationId));
    expect(candidate.retrievedAt).toBe("2026-10-08T12:00:00.000Z");
    expect(progress.map(p => p.phase)).toEqual(["discovering", "downloading", "downloading", "archiving", "validating"]);
    expect(progress[2]!.counter).toEqual({ completed: f.bytes.length, total: f.bytes.length, unit: "bytes" });
    expect(progress.map(p => p.step)).toEqual(progress.map(() => ({ current: 1, total: 7 })));
  });
  it("always discovers but reuses a guarded archive and exact destination on retry", async () => {
    const f = await fixture();
    const first = await prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client });
    const repeat = await prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client });
    expect(repeat).toEqual(first);
    expect(f.requests).toEqual([SCRYFALL_BULK_ENDPOINT, f.bulkItem.jsonl_download_uri, SCRYFALL_BULK_ENDPOINT]);
    const changed = await prepareLatestProductionCandidate(f.userPath, { ...f.template, batchSize: 3 }, { client: f.client });
    expect(changed.generationId).not.toBe(first.generationId);
    expect(changed.compressedFilePath).toBe(first.compressedFilePath);
  });
  it("selects a new source and generation when provider metadata advances", async () => {
    const f = await fixture();
    const first = await prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client });
    f.bulkItem.updated_at = "2026-10-09T00:00:00.000Z";
    const second = await prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client });
    expect(second.bulkItem.updated_at).toBe(f.bulkItem.updated_at);
    expect(second.generationId).not.toBe(first.generationId);
    expect(f.requests).toHaveLength(4);
  });
  it("refuses corrupted cached bytes instead of treating them as an unchanged snapshot", async () => {
    const f = await fixture();
    const first = await prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client });
    const corrupt = Buffer.from(f.bytes); corrupt[0] = corrupt[0]! ^ 1;
    await writeFile(first.compressedFilePath, corrupt);
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client })).rejects.toThrow("Archive hash changed");
  });
  it("cleans a failed download and succeeds on the next attempt", async () => {
    const f = await fixture();
    f.bulkItem.compressed_size++;
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client })).rejects.toThrow("size mismatch");
    expect(await readdir(join(f.root, "catalog-refresh"))).toEqual(["lock.sqlite"]);
    f.bulkItem.compressed_size--;
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client })).resolves.toBeDefined();
  });
  it("cancels before network work and during download without publishing a receipt", async () => {
    const f = await fixture();
    const abort = new AbortController(); abort.abort(Error("authored cancellation"));
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client, signal: abort.signal })).rejects.toThrow("authored cancellation");
    expect(f.requests).toEqual([]);
    const during = new AbortController();
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client, signal: during.signal,
      onProgress: value => { if (value.phase === "downloading") during.abort(Error("cancel download")); } })).rejects.toThrow("cancel download");
    expect(await readdir(join(f.root, "catalog-refresh"))).toEqual(["lock.sqlite"]);
  });
  it("refuses offline discovery, malformed metadata, unexpected feeds and unpermitted sources", async () => {
    const f = await fixture();
    for (const response of [null, "{", JSON.stringify({ data: [{ ...f.bulkItem, type: "oracle_cards" }] }), JSON.stringify({ data: [] })]) {
      const client = new ScryfallClient({ maximumAttempts: 1, fetch: async () => {
        if (response === null) throw Error("authored offline");
        return new Response(response);
      } });
      await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client })).rejects.toThrow();
    }
    await expect(prepareLatestProductionCandidate(f.userPath, { ...f.template, kind: "authored-offline-archive" }, { client: f.client })).rejects.toThrow("permitted Scryfall");
    await expect(prepareLatestProductionCandidate(f.userPath, { ...f.template, directory: f.root }, { client: f.client })).rejects.toThrow("outside the owned");
  });
  it("retains exact receipts when observer callbacks fail", async () => {
    const f = await fixture();
    await expect(prepareLatestProductionCandidate(f.userPath, f.template, { client: f.client,
      onProgress: () => { throw Error("observer failure"); } })).resolves.toBeDefined();
  });
  it("deletes retired downloads and keeps kept, unknown, malformed and unreceipted entries", async () => {
    const f = await fixture();
    const retired = hash64("a"), goneFolder = hash64("f"), goneFile = hash64("9");
    const kept = hash64("b"), unknown = hash64("c"), malformed = hash64("d"), orphan = hash64("e");
    const working = await seedRefresh(f, [
      { hash: retired, directory: "download-retired" },
      { hash: goneFolder, directory: "download-folderGone", folder: false },
      { hash: goneFile, directory: "download-fileGone", file: false },
      { hash: kept, directory: "download-kept" },
      { hash: unknown, directory: "download-unknown" },
      { hash: malformed, directory: "download-malformed", receipt: "malformed" },
      { hash: orphan, directory: "download-orphan", receipt: "none" },
    ]);
    const deleted = await deleteRetiredDownloads(f.userPath, new Set([retired, goneFolder, goneFile]), new Set([kept]));
    expect(deleted.sort()).toEqual(["download-retired", "download-folderGone", "download-fileGone"].sort());
    expect((await readdir(working)).sort()).toEqual([
      "lock.sqlite",
      "download-kept", "download-unknown", "download-malformed", "download-orphan",
      receiptName("download-kept"), receiptName("download-unknown"), receiptName("download-malformed"),
    ].sort());
    expect(await readFile(join(working, "download-kept", "all-cards.jsonl.gz"), "utf8")).toBe("authored archive");
    expect(await readFile(join(working, "download-orphan", "all-cards.jsonl.gz"), "utf8")).toBe("authored archive");
    expect(await readFile(join(working, receiptName("download-malformed")), "utf8")).toBe("{");
    expect(await readdir(join(working, "download-kept"))).toEqual(["all-cards.jsonl.gz"]);
  });
  it("keeps a download whose hash is both retired and kept", async () => {
    const f = await fixture();
    const both = hash64("1");
    const working = await seedRefresh(f, [{ hash: both, directory: "download-both" }]);
    expect(await deleteRetiredDownloads(f.userPath, new Set([both]), new Set([both]))).toEqual([]);
    expect((await readdir(working)).sort()).toEqual(["download-both", "lock.sqlite", receiptName("download-both")].sort());
    expect(await readdir(join(working, "download-both"))).toEqual(["all-cards.jsonl.gz"]);
  });
  it("keeps a held archive and an extra file until a later call can remove them", async () => {
    const f = await fixture();
    const held = hash64("2"), extra = hash64("3");
    const working = await seedRefresh(f, [
      { hash: held, directory: "download-held" },
      { hash: extra, directory: "download-extra", extra: "notes.txt" },
    ]);
    const guard = openCatalogFileGuard(join(working, "download-held", "all-cards.jsonl.gz"));
    try {
      expect(await deleteRetiredDownloads(f.userPath, new Set([held, extra]), new Set())).toEqual([]);
      expect(await readdir(working)).toContain(receiptName("download-held"));
      expect(await readdir(working)).toContain(receiptName("download-extra"));
    } finally {
      guard.close();
    }
    await unlink(join(working, "download-extra", "notes.txt"));
    const deleted = await deleteRetiredDownloads(f.userPath, new Set([held, extra]), new Set());
    expect(deleted.sort()).toEqual(["download-extra", "download-held"]);
    expect((await readdir(working)).sort()).toEqual(["lock.sqlite"]);
  });
  it("deletes nothing while the refresh lock is busy or missing", async () => {
    const f = await fixture();
    const hash = hash64("4");
    const working = await seedRefresh(f, [{ hash, directory: "download-busy" }]);
    const lockPath = join(working, "lock.sqlite");
    const lock = new Database(lockPath, { timeout: 50 });
    try {
      lock.pragma("journal_mode=DELETE");
      lock.exec("BEGIN EXCLUSIVE");
      expect(await deleteRetiredDownloads(f.userPath, new Set([hash]), new Set())).toEqual([]);
      expect(await readdir(working)).toEqual(
        expect.arrayContaining(["download-busy", "lock.sqlite", receiptName("download-busy")]),
      );
    } finally {
      if (lock.inTransaction) lock.exec("ROLLBACK");
      lock.close();
    }
    await unlink(lockPath);
    expect(await deleteRetiredDownloads(f.userPath, new Set([hash]), new Set())).toEqual([]);
    expect((await readdir(working)).sort()).toEqual(["download-busy", receiptName("download-busy")].sort());
    new Database(lockPath).close();
    expect(await deleteRetiredDownloads(f.userPath, new Set([hash]), new Set())).toEqual(["download-busy"]);
  });
});
