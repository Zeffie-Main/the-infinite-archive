import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { catalogRefreshProgressSchema, type CatalogRefreshProgress } from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshScryfallCatalog } from "./catalog-refresh.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { openDatabase } from "./database.js";
import { withFullDisk } from "./full-disk-fixture.js";
import { migrateDatabase } from "./migrations.js";
import { downloadBulkFile, ScryfallClient } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixtureDirectory = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/", import.meta.url));
const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-p1-11-f2-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function bulkItem(compressedSize: number) {
  return {
    id: "40000000-0000-4000-8000-000000000002",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}

function chunkStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function metadataBody(compressedSize: number): string {
  return JSON.stringify({
    data: [
      {
        id: "40000000-0000-4000-8000-000000000002",
        type: "all_cards",
        name: "Synthetic All Cards",
        updated_at: "2026-09-12T12:00:00.000Z",
        jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
        compressed_size: compressedSize,
      },
    ],
  });
}

function clientServing(body: BodyInit): ScryfallClient {
  return new ScryfallClient({
    maximumAttempts: 1,
    fetch: async () => new Response(body, { status: 200 }),
  });
}

function splitEvery(value: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < value.length; offset += size) {
    chunks.push(value.subarray(offset, offset + size));
  }
  return chunks;
}

/**
 * A client whose discovery metadata declares `compressedSize` and whose download
 * streams `chunks`. Both are synthetic; no network request leaves the process.
 */
function fixtureClient(compressedSize: number, chunks: () => ReadableStream<Uint8Array>) {
  return new ScryfallClient({
    maximumAttempts: 1,
    fetch: async (input) =>
      String(input).includes("/bulk-data")
        ? new Response(metadataBody(compressedSize), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(chunks(), { status: 200 }),
  });
}

describe("refresh failure status on a full disk (#821)", () => {
  it("reports the plain disk-full sentence and leaves other failure messages alone", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      // The page cap only fails a write that must grow the file, so remove the free pages first.
      main.sqlite.exec("VACUUM");
      const refresh = (minimumRecords: number) =>
        refreshScryfallCatalog({
          main,
          workingDirectory: join(directory, "catalog-work"),
          client: fixtureClient(compressed.length, () => chunkStream(splitEvery(compressed, 64))),
          minimumRecords,
        });

      await withFullDisk(main.sqlite, async () => {
        // Fill the snapshot page so the activation's first new head row must grow the file.
        const insert = main.sqlite.prepare(`INSERT INTO source_snapshots
          (id, provider, feed, provider_updated_at, provider_updated_state, retrieved_at, content_sha256, source_schema, status)
          VALUES (?, 'filler', 'all-cards', '2026-12-01T00:00:00.000Z', 'known', '2026-12-01T00:00:00.000Z', ?, 'fixture-v1', 'superseded')`);
        for (let index = 0; ; index += 1) {
          try {
            insert.run(`filler-${index}`, "a".repeat(64));
          } catch (error) {
            if ((error as { code?: unknown }).code !== "SQLITE_FULL") throw error;
            break;
          }
        }
        await expect(refresh(1)).rejects.toThrow("Your disk is full; nothing was changed");
      });

      // The failed refresh published no head and wrote no catalog rows.
      expect(main.sqlite.prepare("SELECT count(*) FROM source_snapshots WHERE status='active'").pluck().get()).toBe(0);
      expect(main.sqlite.prepare("SELECT count(*) FROM oracle_cards").pluck().get()).toBe(0);
      expect(main.sqlite.prepare("SELECT count(*) FROM printings").pluck().get()).toBe(0);

      // A non-disk failure keeps today's message.
      await expect(refresh(10)).rejects.toThrow(/expected at least 10/i);
    } finally {
      main.close();
    }
  });
});

describe("measured download progress", () => {
  it("coalesces byte reports by the injected interval and still delivers the exact final value", async () => {
    const directory = await temporaryDirectory();
    const chunks = Array.from({ length: 10 }, () => Buffer.alloc(100, 7));
    const total = chunks.length * 100;
    const reported: Array<[number, number]> = [];

    const downloaded = await downloadBulkFile(
      clientServing(chunkStream(chunks)),
      bulkItem(total),
      join(directory, "all-cards.jsonl.gz"),
      {
        progressByteInterval: 250,
        onProgress: (completed, totalBytes) => reported.push([completed, totalBytes]),
      },
    );

    expect(downloaded.compressedBytes).toBe(total);
    // Three chunks cross the 250-byte threshold; the exact final byte count is
    // always delivered even though the last chunk does not cross it.
    expect(reported).toEqual([
      [300, total],
      [600, total],
      [900, total],
      [1000, total],
    ]);
  });

  it("reports only the exact measured total when the download never crosses the interval", async () => {
    const directory = await temporaryDirectory();
    const chunks = Array.from({ length: 5 }, () => Buffer.alloc(100, 3));
    const total = chunks.length * 100;
    const reported: Array<[number, number]> = [];

    await downloadBulkFile(clientServing(chunkStream(chunks)), bulkItem(total), join(directory, "all-cards.jsonl.gz"), {
      progressByteInterval: 10_000,
      onProgress: (completed, totalBytes) => reported.push([completed, totalBytes]),
    });

    expect(reported).toEqual([[total, total]]);
  });

  it("writes an identical file when no progress observer is attached", async () => {
    const directory = await temporaryDirectory();
    const destination = join(directory, "all-cards.jsonl.gz");
    const body = Buffer.from("synthetic compressed bytes");

    const downloaded = await downloadBulkFile(clientServing(body), bulkItem(body.length), destination, {
      maximumBytes: body.length,
    });

    expect(downloaded.sha256).toBe(sha256(body));
    expect(await readFile(destination)).toEqual(body);
  });
});

describe("measured staging progress", () => {
  it("logs one timing line per staging step and a total", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    await writeFile(compressedPath, compressed);
    const logged: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.join(" "));
    });

    try {
      await stageScryfallCatalog({
        compressedFilePath: compressedPath,
        compressedSha256: sha256(compressed),
        stagingDatabasePath: join(directory, "staging.sqlite"),
        bulkItem: bulkItem(compressed.length),
      });
    } finally {
      log.mockRestore();
    }

    const lines = logged.filter((line) => line.startsWith("[catalog] staging:"));
    const steps = lines.map((line) => {
      const match = /^\[catalog\] staging:([a-z-]+) (\d+) ms$/.exec(line);
      expect(match, line).not.toBeNull();
      return match![1];
    });
    // Every measured segment plus the phase total: the sum of the segments is what
    // the run attributes, so the log can name the slow step without guessing.
    expect(steps).toEqual([
      "verify-archive",
      "open-schema",
      "read-normalize",
      "batch-inserts",
      "resolve-relations",
      "finalize-facts",
      "integrity-check",
      "counts-checkpoint",
      "total",
    ]);
  });

  it("coalesces record reports, delivers the exact final count, then signals validation", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    await writeFile(compressedPath, compressed);
    const events: Array<string | number> = [];

    const staged = await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: sha256(compressed),
      stagingDatabasePath: join(directory, "staging.sqlite"),
      bulkItem: bulkItem(compressed.length),
      progressRecordInterval: 2,
      onProgress: (records) => events.push(records),
      onValidating: () => events.push("validating"),
    });

    expect(staged.recordsRead).toBe(3);
    // Records 1 and 2 fall inside the interval; the read-complete count is always
    // delivered exactly once, and validation starts only after the count is final.
    expect(events).toEqual([2, 3, "validating"]);
  });

  it("never treats the minimum-record floor as a progress total", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    await writeFile(compressedPath, compressed);
    const events: Array<string | number> = [];

    await expect(
      stageScryfallCatalog({
        compressedFilePath: compressedPath,
        compressedSha256: sha256(compressed),
        stagingDatabasePath: join(directory, "staging.sqlite"),
        bulkItem: bulkItem(compressed.length),
        minimumRecords: 10,
        progressRecordInterval: 100,
        onProgress: (records) => events.push(records),
        onValidating: () => events.push("validating"),
      }),
    ).rejects.toThrow(/expected at least 10/i);

    // The published count is the measured 3, never the 10-record floor, and the
    // validation phase begins only because the read itself did complete.
    expect(events).toEqual([3, "validating"]);
  });
});

describe("refresh phase reporting", () => {
  it("announces each measured phase once and totals only what has a real total", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const chunks = splitEvery(compressed, 64);
    const published: CatalogRefreshProgress[] = [];
    const phasesSeen: string[] = [];

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const result = await refreshScryfallCatalog({
        main,
        workingDirectory: join(directory, "catalog-work"),
        client: fixtureClient(compressed.length, () => chunkStream(chunks)),
        minimumRecords: 1,
        progressByteInterval: 1,
        progressRecordInterval: 1,
        onProgress: (progress) => {
          published.push(progress);
          if (phasesSeen.at(-1) !== progress.phase) phasesSeen.push(progress.phase);
        },
      });

      expect(result.activation.printings).toBe(3);
      expect(phasesSeen).toEqual(["discovering", "downloading", "archiving", "staging", "validating", "activating"]);

      // Every published value is a valid wire progress record, so the worker and
      // API can forward it without inventing a shape of their own.
      for (const progress of published) catalogRefreshProgressSchema.parse(progress);

      const counters = new Map(published.filter((entry) => entry.counter).map((entry) => [entry.phase, entry.counter]));
      // Only the download has an authoritative total, and it is the size the
      // provider declared during discovery.
      expect(counters.get("downloading")).toEqual({
        completed: compressed.length,
        total: compressed.length,
        unit: "bytes",
      });
      // Staging has a real running count but no authoritative total.
      expect(counters.get("staging")).toEqual({ completed: 3, unit: "records" });
      expect(counters.has("discovering")).toBe(false);
      expect(counters.has("archiving")).toBe(false);
      expect(counters.has("validating")).toBe(false);
      expect(counters.has("activating")).toBe(false);

      // The last byte value is the measured final size, not a coalescing artefact.
      expect(published.filter((entry) => entry.phase === "downloading").at(-1)?.counter).toEqual({
        completed: compressed.length,
        total: compressed.length,
        unit: "bytes",
      });
      // A phase never predates its own start, and phases only move forward.
      const starts = published.map((entry) => Date.parse(entry.phaseStartedAt));
      for (const progress of published) {
        expect(Date.parse(progress.lastProgressAt)).toBeGreaterThanOrEqual(Date.parse(progress.phaseStartedAt));
      }
      for (let index = 1; index < starts.length; index += 1) {
        expect(starts[index]).toBeGreaterThanOrEqual(starts[index - 1]!);
      }
    } finally {
      main.close();
    }
  });

  it("takes phase timestamps from the injected clock and stays silent without an observer", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const published: CatalogRefreshProgress[] = [];
    const base = Date.UTC(2026, 8, 12, 12, 0, 0);
    let ticks = 0;

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      await refreshScryfallCatalog({
        main,
        workingDirectory: join(directory, "catalog-work"),
        client: fixtureClient(compressed.length, () => chunkStream(splitEvery(compressed, 64))),
        minimumRecords: 1,
        now: () => new Date(base + ticks++ * 1000),
        progressByteInterval: 1,
        progressRecordInterval: 1,
        onProgress: (progress) => published.push(progress),
      });
      expect(published.length).toBeGreaterThan(0);
      // Today is well past 2026-09-12, so a real-clock leak would fail this.
      for (const progress of published) {
        expect(progress.lastProgressAt).toMatch(/^2026-09-12T12:/);
      }

      // Without an observer the pipeline must not read the clock for progress.
      let observedTicks = 0;
      const silentMain = openDatabase(join(directory, "silent-main.sqlite"));
      try {
        migrateDatabase(silentMain);
        const silent = await refreshScryfallCatalog({
          main: silentMain,
          workingDirectory: join(directory, "silent-work"),
          client: fixtureClient(compressed.length, () => chunkStream(splitEvery(compressed, 64))),
          minimumRecords: 1,
          now: () => new Date(base + observedTicks++ * 1000),
        });
        expect(silent.activation.printings).toBe(3);
      } finally {
        silentMain.close();
      }
      // Exactly one clock read remains: the snapshot retrieval timestamp.
      expect(observedTicks).toBe(1);
    } finally {
      main.close();
    }
  });

  it("publishes no later phase when the refresh is cancelled before it starts", async () => {
    const directory = await temporaryDirectory();
    const published: CatalogRefreshProgress[] = [];
    const controller = new AbortController();
    controller.abort(new Error("cancelled by test"));

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      await expect(
        refreshScryfallCatalog({
          main,
          workingDirectory: join(directory, "catalog-work"),
          signal: controller.signal,
          onProgress: (progress) => published.push(progress),
        }),
      ).rejects.toThrow();
      expect(published).toEqual([]);
      expect(main.sqlite.prepare("SELECT count(*) AS count FROM source_snapshots").get()).toEqual({
        count: 0,
      });
    } finally {
      main.close();
    }
  });

  it("stops after the downloading phase when the download is cancelled mid-stream", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const published: CatalogRefreshProgress[] = [];
    const controller = new AbortController();

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      await expect(
        refreshScryfallCatalog({
          main,
          workingDirectory: join(directory, "catalog-work"),
          signal: controller.signal,
          // The stream never completes, so only the abort can end this download.
          client: fixtureClient(
            compressed.length,
            () =>
              new ReadableStream<Uint8Array>({
                start(streamController) {
                  streamController.enqueue(compressed.subarray(0, 32));
                },
              }),
          ),
          minimumRecords: 1,
          progressByteInterval: 1,
          onProgress: (progress) => {
            published.push(progress);
            if (progress.phase === "downloading" && progress.counter) {
              controller.abort(new Error("cancelled by test"));
            }
          },
        }),
      ).rejects.toThrow();

      const phases = published.map((entry) => entry.phase);
      expect(phases).toContain("downloading");
      expect(phases).not.toContain("archiving");
      expect(phases).not.toContain("staging");
      expect(phases).not.toContain("activating");
      // A cancelled download leaves no temporary or archived catalog behind.
      await expect(readFile(join(directory, "catalog-work", "raw", `${sha256(compressed)}.jsonl.gz`))).rejects.toThrow(
        /ENOENT/,
      );
    } finally {
      main.close();
    }
  });
});
