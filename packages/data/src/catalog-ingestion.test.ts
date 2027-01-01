import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import { refreshScryfallCatalog } from "./catalog-refresh.js";
import { readActiveCommanderCatalogFacts } from "./commander-catalog-store.js";
import { knownNormalizationVersion } from "./catalog-source.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { openDatabase } from "./database.js";
import { openPriceHistory } from "./price-history.js";
import { migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import {
  downloadBulkFile,
  SCRYFALL_ACCEPT,
  SCRYFALL_USER_AGENT,
  ScryfallClient,
  type FetchImplementation,
  type ScryfallBulkItem,
} from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixtureDirectory = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/", import.meta.url));
const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-p1-05-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Scryfall request behavior", () => {
  it("sends honest headers, honors Retry-After, and selects exactly all_cards", async () => {
    const metadata = await readFile(join(fixtureDirectory, "bulk-metadata.json"), "utf8");
    const calls: Array<{ url: string; headers: HeadersInit | undefined; at: number }> = [];
    const sleeps: number[] = [];
    let clock = 1_000;
    let attempt = 0;
    const fetchImplementation: FetchImplementation = async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers, at: clock });
      attempt += 1;
      if (attempt === 1) {
        return new Response("busy", { status: 429, headers: { "Retry-After": "0.25" } });
      }
      return new Response(metadata, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const client = new ScryfallClient({
      fetch: fetchImplementation,
      now: () => clock,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        clock += milliseconds;
      },
    });

    const item = await client.discoverAllCards();
    expect(item.type).toBe("all_cards");
    expect(item.jsonl_download_uri).toMatch(/^https:/);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([250]);
    for (const call of calls) {
      const headers = new Headers(call.headers);
      expect(headers.get("accept")).toBe(SCRYFALL_ACCEPT);
      expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
    }
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(200);
    const { version } = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
    expect(SCRYFALL_USER_AGENT).toBe(`TheInfiniteArchive/${version}`);
  });

  it("removes a partial file when a streamed download is interrupted", async () => {
    const directory = await temporaryDirectory();
    const destination = join(directory, "all-cards.jsonl.gz");
    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("partial"));
        controller.error(new Error("fixture interruption"));
      },
    });
    const client = new ScryfallClient({
      maximumAttempts: 1,
      fetch: async () => new Response(brokenBody, { status: 200 }),
    });
    const item = bulkItem(7);

    await expect(downloadBulkFile(client, item, destination)).rejects.toThrow(/fixture interruption/i);
    await expect(pathExists(destination)).resolves.toBe(false);
    expect((await readdir(directory)).filter((name) => name.includes(".partial-"))).toEqual([]);
  });

  it("streams a complete download to a hashed, final file", async () => {
    const directory = await temporaryDirectory();
    const destination = join(directory, "all-cards.jsonl.gz");
    const body = Buffer.from("synthetic compressed bytes");
    const client = new ScryfallClient({
      maximumAttempts: 1,
      fetch: async () => new Response(body, { status: 200 }),
    });

    const downloaded = await downloadBulkFile(client, bulkItem(body.length), destination, {
      maximumBytes: body.length,
    });
    expect(downloaded).toEqual({
      path: destination,
      compressedBytes: body.length,
      sha256: sha256(body),
    });
    expect(await readFile(destination)).toEqual(body);
    await expect(downloadBulkFile(client, bulkItem(body.length), destination)).rejects.toThrow(
      /refusing to overwrite/i,
    );
  });
});

describe("catalog staging and activation", () => {
  it("orchestrates discovery through activation and retains a content-addressed raw archive", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }

      override async get(): Promise<Response> {
        return new Response(compressed, { status: 200 });
      }
    }

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      const result = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
        now: () => new Date("2026-09-12T12:01:00.000Z"),
      });
      expect(result.outcome).toBe("network-refresh");
      expect(result.activation).toMatchObject({
        printings: 3,
        reusedActiveSnapshot: false,
      });
      expect(result.rawArchivePath).toBe(join(workingDirectory, "raw", `${sha256(compressed)}.jsonl.gz`));
      expect(await readFile(result.rawArchivePath)).toEqual(compressed);
      expect(result.priceHistory).toMatchObject({ status: "captured", day: "2026-09-12" });
      const history = openPriceHistory(join(directory, "price-history.sqlite"), { readonly: true });
      try {
        expect(history.sqlite.prepare("SELECT count(*) n FROM ph_price").get()).toEqual({
          n: (result.priceHistory as { observedSeries: number }).observedSeries,
        });
      } finally {
        history.close();
      }
      expect((await readdir(workingDirectory)).filter((name) => name.startsWith("refresh-"))).toEqual([]);
    } finally {
      main.close();
    }
  });

  it("returns immediately after discovery when the active provider version is healthy", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed, { status: 200 });
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      const first = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      const before = await readdir(workingDirectory);
      const second = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(first.outcome).toBe("network-refresh");
      expect(second).toMatchObject({
        outcome: "unchanged",
        rawArchivePath: null,
        staging: null,
        activation: { snapshotId: first.activation.snapshotId, reusedActiveSnapshot: true },
      });
      expect(downloads).toBe(1);
      expect(await readdir(workingDirectory)).toEqual(before);
    } finally {
      main.close();
    }
  });

  it("recognizes historical versions across digit boundaries and refuses unknown versions", () => {
    expect(knownNormalizationVersion("catalog-v10", "catalog-v", "catalog-v11", 9)).toBe(true);
    expect(knownNormalizationVersion("catalog-v8", "catalog-v", "catalog-v11", 9)).toBe(false);
    for (const version of [
      "catalog-v12",
      "catalog-v0",
      "catalog-v01",
      "other-v1",
      "catalog-v999999999999999999999999",
    ]) {
      expect(knownNormalizationVersion(version, "catalog-v", "catalog-v11")).toBe(false);
    }
  });

  it("restages a verified cached archive when the source schema needs rebuilding", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(
      (await readFile(join(fixtureDirectory, "all-cards.jsonl"), "utf8")).replaceAll(
        "Synthetic fixture text.",
        "Friends forever",
      ),
    );
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed, { status: 200 });
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 });
      main.sqlite
        .prepare("UPDATE source_snapshots SET source_schema='scryfall-card-object-v9' WHERE status='active'")
        .run();
      const id = "10000000-0000-4000-8000-000000000001";
      expect(readActiveCommanderCatalogFacts(main, [id]).state).toBe("unavailable");
      for (const schema of ["unknown", "scryfall-card-object-v12"]) {
        main.sqlite.prepare("UPDATE source_snapshots SET source_schema=? WHERE status='active'").run(schema);
        await expect(
          refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 }),
        ).rejects.toThrow(/Unsupported active catalog normalization/);
      }
      main.sqlite
        .prepare("UPDATE source_snapshots SET source_schema='scryfall-card-object-v9' WHERE status='active'")
        .run();
      const refreshed = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(refreshed.outcome).toBe("cached-restage");
      expect(refreshed.staging?.recordsRead).toBe(3);
      expect(downloads).toBe(1);
      const read = readActiveCommanderCatalogFacts(main, [id]);
      expect(read.state).toBe("available");
      if (read.state !== "available") throw new Error("Expected rebuilt facts");
      expect(read.projections[0]?.pairing).toEqual({ state: "known", value: [{ kind: "friends-forever" }] });
      expect(
        (await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 }))
          .outcome,
      ).toBe("unchanged");
    } finally {
      main.close();
    }
  });

  it("falls back to the network when the matching cached archive is invalid", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed, { status: 200 });
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      const first = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      main.sqlite
        .prepare("UPDATE source_snapshots SET source_schema='scryfall-card-object-v8' WHERE status='active'")
        .run();
      await writeFile(first.rawArchivePath!, Buffer.alloc(compressed.length, 1));
      const refreshed = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(refreshed.outcome).toBe("network-refresh");
      expect(downloads).toBe(2);
      expect(await readFile(refreshed.rawArchivePath!)).toEqual(compressed);
    } finally {
      main.close();
    }
  });

  it("falls back to the network when a rebuild needs a missing cached archive", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      const first = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      main.sqlite
        .prepare("UPDATE source_snapshots SET source_schema='scryfall-card-object-v8' WHERE status='active'")
        .run();
      await rm(first.rawArchivePath!);

      const refreshed = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(refreshed.outcome).toBe("network-refresh");
      expect(downloads).toBe(2);
      expect(await readFile(refreshed.rawArchivePath!)).toEqual(compressed);
    } finally {
      main.close();
    }
  });

  it("downloads a newly advertised provider version instead of reusing the active archive", async () => {
    const directory = await temporaryDirectory();
    const fixture = await readFile(join(fixtureDirectory, "all-cards.jsonl"), "utf8");
    const firstCompressed = await gzipAsync(fixture);
    const secondCompressed = await gzipAsync(fixture.replace("3.25", "3.26"));
    let version = 0;
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        const compressed = version === 0 ? firstCompressed : secondCompressed;
        return {
          ...bulkItem(compressed.length),
          updated_at: version === 0 ? "2026-09-12T12:00:00.000Z" : "2026-09-12T13:00:00.000Z",
        };
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(version === 0 ? firstCompressed : secondCompressed);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const client = new FixtureClient();
      const workingDirectory = join(directory, "catalog-work");
      const first = await refreshScryfallCatalog({ main, workingDirectory, client, minimumRecords: 1 });
      version = 1;
      const refreshed = await refreshScryfallCatalog({ main, workingDirectory, client, minimumRecords: 1 });
      expect(refreshed.outcome).toBe("network-refresh");
      expect(refreshed.activation.snapshotId).not.toBe(first.activation.snapshotId);
      expect(downloads).toBe(2);
    } finally {
      main.close();
    }
  });

  it("does not reuse an active snapshot with an unknown provider timestamp", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 });
      main.sqlite
        .prepare(`UPDATE source_snapshots SET provider_updated_at=NULL,
        provider_updated_state='unknown', provider_updated_reason='fixture unknown' WHERE status='active'`)
        .run();
      const refreshed = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(refreshed.outcome).toBe("network-refresh");
      expect(downloads).toBe(2);
    } finally {
      main.close();
    }
  });

  it("restages instead of no-op when the Commander fact manifest is inconsistent", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    let downloads = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return bulkItem(compressed.length);
      }
      override async get(): Promise<Response> {
        downloads += 1;
        return new Response(compressed);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 });
      main.sqlite.prepare("UPDATE commander_catalog_fact_snapshots SET fact_count=fact_count+1").run();
      const refreshed = await refreshScryfallCatalog({
        main,
        workingDirectory,
        client: new FixtureClient(),
        minimumRecords: 1,
      });
      expect(refreshed.outcome).toBe("cached-restage");
      expect(downloads).toBe(1);
    } finally {
      main.close();
    }
  });

  it("retires superseded raw archives only after the next activation succeeds", async () => {
    const directory = await temporaryDirectory();
    const rawJsonl = await readFile(join(fixtureDirectory, "all-cards.jsonl"));
    const versions = [await gzipAsync(rawJsonl, { level: 1 }), await gzipAsync(rawJsonl, { level: 9 })];
    let version = 0;
    class FixtureClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        return { ...bulkItem(versions[version]!.length), updated_at: `2026-09-1${version + 2}T12:00:00.000Z` };
      }
      override async get(): Promise<Response> {
        return new Response(versions[version]!);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const workingDirectory = join(directory, "catalog-work");
      const raw = join(workingDirectory, "raw");
      await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 });
      version = 1;
      await expect(
        refreshScryfallCatalog({
          main,
          workingDirectory,
          client: new FixtureClient(),
          minimumRecords: 1_000,
        }),
      ).rejects.toThrow();
      expect(await readdir(raw)).toHaveLength(2);
      await refreshScryfallCatalog({ main, workingDirectory, client: new FixtureClient(), minimumRecords: 1 });
      expect(await readdir(raw)).toEqual([`${sha256(versions[1]!)}.jsonl.gz`]);
    } finally {
      main.close();
    }
  });

  it("honors cancellation after discovery without creating refresh files", async () => {
    const directory = await temporaryDirectory();
    const workingDirectory = join(directory, "catalog-work");
    const controller = new AbortController();
    class CancelingClient extends ScryfallClient {
      override async discoverAllCards(): Promise<ScryfallBulkItem> {
        controller.abort();
        return bulkItem(1);
      }
    }
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      await expect(
        refreshScryfallCatalog({
          main,
          workingDirectory,
          client: new CancelingClient(),
          signal: controller.signal,
        }),
      ).rejects.toThrow(/aborted/i);
      await expect(pathExists(workingDirectory)).resolves.toBe(false);
    } finally {
      main.close();
    }
  });

  it("streams a validated snapshot into staging and activates repeat input only once", async () => {
    const directory = await temporaryDirectory();
    const rawJsonl = await readFile(join(fixtureDirectory, "all-cards.jsonl"));
    const compressed = await gzipAsync(rawJsonl);
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    const stagingPath = join(directory, "catalog-staging.sqlite");
    const mainPath = join(directory, "main.sqlite");
    await writeFile(compressedPath, compressed);
    const hash = sha256(compressed);

    const staged = await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: hash,
      stagingDatabasePath: stagingPath,
      bulkItem: bulkItem(compressed.length),
      retrievedAt: "2026-09-12T12:01:00.000Z",
      batchSize: 1,
    });
    expect(staged).toMatchObject({
      recordsRead: 3,
      oracleCards: 1,
      printings: 3,
      unresolvedOraclePrintings: 1,
      priceObservations: 3,
      printingImages: 5,
      relatedParts: 3,
      unresolvedRelatedParts: 1,
    });

    const main = openDatabase(mainPath);
    try {
      migrateDatabase(main);
      const first = activateStagedCatalog(main, stagingPath);
      expect(first.reusedActiveSnapshot).toBe(false);
      expect(
        main.sqlite.prepare("SELECT collector_number, language, set_name FROM printings ORDER BY printing_id").all(),
      ).toEqual([
        { collector_number: "001★", language: "ja", set_name: "Test Fixture Set" },
        { collector_number: "002a", language: "en", set_name: "Test Fixture Set" },
        { collector_number: "T1", language: "en", set_name: "Test Fixture Set" },
      ]);
      expect(
        main.sqlite
          .prepare(
            "SELECT amount_text FROM price_observations WHERE printing_id = ? AND finish = 'foil' AND currency = 'USD'",
          )
          .get("20000000-0000-4000-8000-000000000001"),
      ).toEqual({ amount_text: "12.3400" });
      expect(
        main.sqlite.prepare("SELECT count(*) AS count FROM price_observations WHERE amount_state = 'unknown'").get(),
      ).toEqual({ count: 0 });
      expect(
        main.sqlite
          .prepare("SELECT face_index, image_status FROM printing_images WHERE printing_id = ? ORDER BY face_index")
          .all("20000000-0000-4000-8000-000000000001"),
      ).toEqual([
        { face_index: 0, image_status: "highres_scan" },
        { face_index: 1, image_status: "highres_scan" },
      ]);

      const second = activateStagedCatalog(main, stagingPath);
      expect(second).toMatchObject({
        snapshotId: first.snapshotId,
        reusedActiveSnapshot: true,
      });
      expect(main.sqlite.prepare("SELECT count(*) AS count FROM price_observations").get()).toEqual({
        count: 3,
      });
      expect(
        main.sqlite.prepare("SELECT count(*) AS count FROM source_snapshots WHERE status = 'active'").get(),
      ).toEqual({ count: 1 });
    } finally {
      main.close();
    }
  });

  it("reports activation steps in order only after a successful commit", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    const stagingPath = join(directory, "catalog-staging.sqlite");
    await writeFile(compressedPath, compressed);
    await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: sha256(compressed),
      stagingDatabasePath: stagingPath,
      bulkItem: bulkItem(compressed.length),
    });
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      let tick = 0;
      const published: string[] = [];
      const activated = activateStagedCatalog(main, stagingPath, {
        monotonicNow: () => ++tick,
        onTiming: (timing) => published.push(timing.step),
      });
      expect(published).toEqual([
        "staged-preflight",
        "staged-counts-manifest",
        "snapshot-head",
        "oracle-faces-aliases",
        "printings-finishes",
        "images",
        "text",
        "aliases",
        "relations",
        "prices",
        "commander-facts",
        "main-database-integrity-check",
        "main-foreign-key-check",
        "commit",
        "checkpoint-cleanup",
      ]);
      expect(activated.timings.map((timing) => timing.step)).toEqual(published);
      expect(activated.timings.find((timing) => timing.step === "printings-finishes")?.rowsAffected).toBeGreaterThan(0);
    } finally {
      main.close();
    }
  });

  it("rolls back cancellation between activation groups without publishing timings", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    const stagingPath = join(directory, "catalog-staging.sqlite");
    await writeFile(compressedPath, compressed);
    await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: sha256(compressed),
      stagingDatabasePath: stagingPath,
      bulkItem: bulkItem(compressed.length),
    });
    const main = openDatabase(join(directory, "main.sqlite"));
    const controller = new AbortController();
    try {
      migrateDatabase(main);
      let tick = 0;
      const published: string[] = [];
      expect(() =>
        activateStagedCatalog(main, stagingPath, {
          signal: controller.signal,
          monotonicNow: () => {
            tick += 1;
            if (tick === 6) controller.abort();
            return tick;
          },
          onTiming: (timing) => published.push(timing.step),
        }),
      ).toThrow(/aborted/i);
      expect(published).toEqual([]);
      expect(main.sqlite.prepare("SELECT count(*) count FROM source_snapshots WHERE status='active'").get()).toEqual({
        count: 0,
      });
    } finally {
      main.close();
    }
  });

  it("keeps a committed catalog successful when post-commit checkpoint maintenance fails", async () => {
    const directory = await temporaryDirectory();
    const compressed = await gzipAsync(await readFile(join(fixtureDirectory, "all-cards.jsonl")));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    const stagingPath = join(directory, "catalog-staging.sqlite");
    await writeFile(compressedPath, compressed);
    await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: sha256(compressed),
      stagingDatabasePath: stagingPath,
      bulkItem: bulkItem(compressed.length),
    });
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const activated = activateStagedCatalog(main, stagingPath, {
        checkpoint: () => {
          throw new Error("fixture checkpoint contention");
        },
      });
      expect(activated.maintenance).toEqual({
        checkpoint: "failed",
        detail: "fixture checkpoint contention",
      });
      expect(activated.timings.at(-1)?.step).toBe("checkpoint-cleanup");
      expect(main.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get()).toEqual({
        id: activated.snapshotId,
      });
    } finally {
      main.close();
    }
  });

  it("activates across saved deck artwork without deleting referenced image identities", async () => {
    const directory = await temporaryDirectory();
    const fixture = await readFile(join(fixtureDirectory, "all-cards.jsonl"), "utf8");
    const firstCompressed = await gzipAsync(fixture);
    const firstCompressedPath = join(directory, "first.jsonl.gz");
    const firstStagingPath = join(directory, "first.sqlite");
    await writeFile(firstCompressedPath, firstCompressed);
    await stageScryfallCatalog({
      compressedFilePath: firstCompressedPath,
      compressedSha256: sha256(firstCompressed),
      stagingDatabasePath: firstStagingPath,
      bulkItem: bulkItem(firstCompressed.length),
    });

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const first = activateStagedCatalog(main, firstStagingPath);
      main.sqlite.exec(`
        INSERT INTO decks (id, created_at) VALUES
          ('70000000-0000-4000-8000-000000000001', '2026-09-22T12:00:00.000Z'),
          ('70000000-0000-4000-8000-000000000002', '2026-09-22T12:00:00.000Z');
        INSERT INTO deck_presentations (
          deck_id, artwork_printing_id, artwork_face_index
        ) VALUES
          ('70000000-0000-4000-8000-000000000001',
           '20000000-0000-4000-8000-000000000001', 0),
          ('70000000-0000-4000-8000-000000000002',
           '20000000-0000-4000-8000-000000000001', 1);
      `);

      // A binder cover is saved original art like a deck presentation. Use a
      // face that only the binder references so the next guard is observable.
      const binderArt = main.sqlite
        .prepare(
          `SELECT printing_id,face_index FROM printing_images
           WHERE (printing_id,face_index) NOT IN (VALUES
             ('20000000-0000-4000-8000-000000000001',0),
             ('20000000-0000-4000-8000-000000000001',1),
             ('20000000-0000-4000-8000-000000000002',1))
           ORDER BY printing_id,face_index LIMIT 1`,
        )
        .get() as { printing_id: string; face_index: number };
      expect(binderArt).toBeTruthy();
      const { printing_id: binderPrinting, face_index: binderFace } = binderArt;
      main.sqlite.exec(`
        CREATE TABLE catalog_image_identities(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,
          PRIMARY KEY(printing_id,face_index));
        INSERT INTO catalog_image_identities SELECT printing_id,face_index FROM printing_images;
        CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1,0,'healthy');
        PRAGMA recursive_triggers=ON;
      `);
      main.sqlite.transaction(() => installNamedCollectionSchema(main.sqlite)).immediate();
      const binderCollectionId = randomUUID();
      main.sqlite
        .transaction(() =>
          createEmptyNamedCollection(main.sqlite, {
            collectionId: binderCollectionId,
            sourceNamespace: `collection-${binderCollectionId}`,
            snapshotId: randomUUID(),
            displayName: "Saved art binder",
            createdAt: "2026-09-22T12:00:00.000Z",
            coverImage: `/api/images/${binderPrinting}/${binderFace}/normal`,
          }),
        )
        .immediate();
      const binderImageBefore = main.sqlite
        .prepare("SELECT normal_uri,source_snapshot_id FROM printing_images WHERE printing_id=? AND face_index=?")
        .get(binderPrinting, binderFace);

      const changedFixture = fixture.replace(
        "normal/front/2/0/20000000-0000-4000-8000-000000000001.jpg",
        "normal/front/2/0/20000000-0000-4000-8000-000000000001-updated.jpg",
      );
      const changedCompressed = await gzipAsync(changedFixture);
      const changedCompressedPath = join(directory, "changed.jsonl.gz");
      const changedStagingPath = join(directory, "changed.sqlite");
      await writeFile(changedCompressedPath, changedCompressed);
      await stageScryfallCatalog({
        compressedFilePath: changedCompressedPath,
        compressedSha256: sha256(changedCompressed),
        stagingDatabasePath: changedStagingPath,
        bulkItem: {
          ...bulkItem(changedCompressed.length),
          updated_at: "2026-09-22T13:00:00.000Z",
        },
      });
      const changed = openDatabase(changedStagingPath);
      try {
        changed.sqlite
          .prepare(`
          DELETE FROM printing_images
          WHERE face_index = 1 AND printing_id IN (?, ?)
        `)
          .run("20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002");
        // Drop the binder-only face from the next staged catalog.
        changed.sqlite
          .prepare("DELETE FROM printing_images WHERE printing_id=? AND face_index=?")
          .run(binderPrinting, binderFace);
        changed.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        changed.close();
      }

      const second = activateStagedCatalog(main, changedStagingPath);
      expect(second.reusedActiveSnapshot).toBe(false);
      expect(second.snapshotId).not.toBe(first.snapshotId);
      expect(
        main.sqlite
          .prepare(`
          SELECT deck_id, artwork_printing_id, artwork_face_index
          FROM deck_presentations ORDER BY deck_id
        `)
          .all(),
      ).toEqual([
        {
          deck_id: "70000000-0000-4000-8000-000000000001",
          artwork_printing_id: "20000000-0000-4000-8000-000000000001",
          artwork_face_index: 0,
        },
        {
          deck_id: "70000000-0000-4000-8000-000000000002",
          artwork_printing_id: "20000000-0000-4000-8000-000000000001",
          artwork_face_index: 1,
        },
      ]);
      expect(
        main.sqlite
          .prepare(`
          SELECT face_index, normal_uri, source_snapshot_id
          FROM printing_images
          WHERE printing_id = ? ORDER BY face_index
        `)
          .all("20000000-0000-4000-8000-000000000001"),
      ).toEqual([
        {
          face_index: 0,
          normal_uri: "https://cards.scryfall.io/normal/front/2/0/20000000-0000-4000-8000-000000000001-updated.jpg",
          source_snapshot_id: second.snapshotId,
        },
        {
          face_index: 1,
          normal_uri: "https://cards.scryfall.io/normal/back/2/0/20000000-0000-4000-8000-000000000001.jpg",
          source_snapshot_id: first.snapshotId,
        },
      ]);
      expect(
        main.sqlite
          .prepare(`
          SELECT 1 FROM printing_images
          WHERE printing_id = ? AND face_index = 1
        `)
          .get("20000000-0000-4000-8000-000000000002"),
      ).toBeUndefined();
      // The binder cover keeps its own historical face even though the next
      // staged catalog dropped it and no deck presentation references it.
      expect(
        main.sqlite
          .prepare("SELECT normal_uri,source_snapshot_id FROM printing_images WHERE printing_id=? AND face_index=?")
          .get(binderPrinting, binderFace),
      ).toEqual(binderImageBefore);
      expect(
        main.sqlite
          .prepare(
            "SELECT collection_id,cover_printing_id,cover_face_index FROM named_collection_presentations ORDER BY collection_id",
          )
          .all(),
      ).toEqual([
        {
          collection_id: binderCollectionId,
          cover_printing_id: binderPrinting,
          cover_face_index: binderFace,
        },
      ]);
      expect(main.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      main.close();
    }
  });

  describe("line quarantine", () => {
    async function stageLines(good: number, bad: number) {
      const directory = await temporaryDirectory();
      const template = (await readFile(join(fixtureDirectory, "all-cards.jsonl"), "utf8")).split("\n")[1]!;
      const lines = Array.from({ length: good }, (_, index) =>
        template
          .replaceAll(
            "20000000-0000-4000-8000-000000000002",
            `20000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
          )
          .replace('"collector_number":"002a"', `"collector_number":"${index}"`),
      );
      for (let index = 0; index < bad; index++)
        lines.splice(Math.floor(((index + 1) * lines.length) / (bad + 1)), 0, '{"object":"card"}');
      const compressed = await gzipAsync(`${lines.join("\n")}\n`);
      const compressedFilePath = join(directory, "cards.jsonl.gz");
      await writeFile(compressedFilePath, compressed);
      const stagingDatabasePath = join(directory, "staging.sqlite");
      return {
        stagingDatabasePath,
        run: () =>
          stageScryfallCatalog({
            compressedFilePath,
            compressedSha256: sha256(compressed),
            stagingDatabasePath,
            bulkItem: bulkItem(compressed.length),
          }),
      };
    }

    it("stages the good lines and reports one reject in a thousand", async () => {
      const staged = await (await stageLines(999, 1)).run();
      expect(staged).toMatchObject({ recordsRead: 999, rejectedLines: 1, printings: 999 });
      expect(staged.rejects).toHaveLength(1);
      expect(staged.rejects[0]!.reason).toMatch(/failed card validation/);
    });

    it("accepts exactly the configured share of rejects and refuses one more", async () => {
      await expect((await stageLines(990, 10)).run()).resolves.toMatchObject({ rejectedLines: 10 });
      await expect((await stageLines(989, 11)).run()).rejects.toThrow(/failed card validation/);
    });

    it("aborts without a staging database when a tenth of the lines are bad", async () => {
      const { run, stagingDatabasePath } = await stageLines(900, 100);
      await expect(run()).rejects.toThrow(/failed card validation/);
      await expect(pathExists(stagingDatabasePath)).resolves.toBe(false);
    });

    it("aborts when every line is bad", async () => {
      const { run, stagingDatabasePath } = await stageLines(0, 5);
      await expect(run()).rejects.toThrow(/failed card validation/);
      await expect(pathExists(stagingDatabasePath)).resolves.toBe(false);
    });
  });

  it("preserves the active snapshot when staging or activation is interrupted", async () => {
    const directory = await temporaryDirectory();
    const fixture = await readFile(join(fixtureDirectory, "all-cards.jsonl"), "utf8");
    const firstCompressed = await gzipAsync(fixture);
    const firstCompressedPath = join(directory, "first.jsonl.gz");
    const firstStagingPath = join(directory, "first.sqlite");
    await writeFile(firstCompressedPath, firstCompressed);
    await stageScryfallCatalog({
      compressedFilePath: firstCompressedPath,
      compressedSha256: sha256(firstCompressed),
      stagingDatabasePath: firstStagingPath,
      bulkItem: bulkItem(firstCompressed.length),
    });

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const first = activateStagedCatalog(main, firstStagingPath);

      const brokenCompressed = await gzipAsync(`${fixture}\n{not-json}\n`);
      const brokenPath = join(directory, "broken.jsonl.gz");
      const brokenStagingPath = join(directory, "broken.sqlite");
      await writeFile(brokenPath, brokenCompressed);
      await expect(
        stageScryfallCatalog({
          compressedFilePath: brokenPath,
          compressedSha256: sha256(brokenCompressed),
          stagingDatabasePath: brokenStagingPath,
          bulkItem: bulkItem(brokenCompressed.length),
        }),
      ).rejects.toThrow(/line 5 is not valid JSON/i);
      await expect(pathExists(brokenStagingPath)).resolves.toBe(false);

      const changedCompressed = await gzipAsync(fixture.replace("3.25", "3.26"));
      const changedPath = join(directory, "changed.jsonl.gz");
      const changedStagingPath = join(directory, "changed.sqlite");
      await writeFile(changedPath, changedCompressed);
      await stageScryfallCatalog({
        compressedFilePath: changedPath,
        compressedSha256: sha256(changedCompressed),
        stagingDatabasePath: changedStagingPath,
        bulkItem: {
          ...bulkItem(changedCompressed.length),
          updated_at: "2026-09-12T13:00:00.000Z",
        },
      });
      const changed = openDatabase(changedStagingPath);
      try {
        changed.sqlite.prepare("UPDATE source_snapshots SET id = ?").run(first.snapshotId);
        changed.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        changed.close();
      }

      expect(() => activateStagedCatalog(main, changedStagingPath)).toThrow(/do not match their storage keys/i);
      expect(
        main.sqlite.prepare("SELECT id, content_sha256 FROM source_snapshots WHERE status = 'active'").get(),
      ).toEqual({ id: first.snapshotId, content_sha256: first.contentSha256 });
      expect(main.sqlite.prepare("SELECT count(*) AS count FROM price_observations").get()).toEqual({
        count: 3,
      });
    } finally {
      main.close();
    }
  });
});

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000002",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
