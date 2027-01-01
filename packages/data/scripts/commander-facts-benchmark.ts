import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { openDatabase } from "../src/database.js";
import { CURRENT_SCHEMA_VERSION, migrateDatabase } from "../src/migrations.js";
import { refreshScryfallCatalog } from "../src/catalog-refresh.js";
import { refreshCommanderFacts } from "../src/commander-facts-refresh.js";
import { ScryfallClient, type ScryfallBulkItem } from "../src/scryfall-client.js";

// Authored, offline comparison: identical initial databases and Oracle identities.
// Both measured paths include discovery/download, validation and activation.
const root = await mkdtemp(join(tmpdir(), "mtg-commander-facts-benchmark-"));
const oracleCount = 1_000;
const printingsPerOracle = 4;
const template = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8"))
  .trim().split(/\r?\n/u).map(line => JSON.parse(line)).find(card => card.oracle_id && card.layout !== "token");
const card = (index: number, printing: number) => ({
  ...template,
  id: `20000000-0000-4000-8000-${(index * printingsPerOracle + printing + 1).toString(16).padStart(12, "0")}`,
  oracle_id: `10000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
  name: `Benchmark Oracle ${index + 1}`,
  collector_number: String(index * printingsPerOracle + printing + 1),
  lang: "en",
  all_parts: undefined,
});
const full = gzipSync(Array.from({ length: oracleCount }, (_, index) =>
  Array.from({ length: printingsPerOracle }, (_, printing) => JSON.stringify(card(index, printing))))
  .flat().join("\n") + "\n");
const facts = gzipSync(Array.from({ length: oracleCount }, (_, index) => JSON.stringify(card(index, 0))).join("\n") + "\n");
function client(bytes: Buffer, type: "all_cards" | "oracle_cards", day: string) {
  const item: ScryfallBulkItem = {
    id: "40000000-0000-4000-8000-000000000002", type, name: "Authored offline comparison",
    updated_at: `${day}T00:00:00Z`, jsonl_download_uri: "https://data.scryfall.io/offline-benchmark.jsonl.gz",
    compressed_size: bytes.length,
  };
  return new ScryfallClient({ maximumAttempts: 1, fetch: async url =>
    String(url).includes("/bulk-data") ? new Response(JSON.stringify({ data: [item] })) : new Response(new Uint8Array(bytes)),
  });
}
const samples: { fullMilliseconds: number; factsMilliseconds: number; fullGrowthBytes: number; factsGrowthBytes: number }[] = [];
try {
  const seedPath = join(root, "seed.sqlite");
  const seed = openDatabase(seedPath);
  try {
    migrateDatabase(seed);
    await refreshScryfallCatalog({ main: seed, workingDirectory: join(root, "seed-work"), client: client(full, "all_cards", "2026-10-01"), minimumRecords: oracleCount * printingsPerOracle });
    seed.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    for (let sample = 0; sample < 3; sample++) {
      const paths = [join(root, `full-${sample}.sqlite`), join(root, `facts-${sample}.sqlite`)];
      for (const path of paths) await seed.sqlite.backup(path);
      const sizes = await Promise.all(paths.map(path => stat(path).then(file => file.size)));
      const baseline = openDatabase(paths[0]!);
      const independent = openDatabase(paths[1]!);
      let fullMilliseconds: number, factsMilliseconds: number;
      try {
        const head = independent.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get();
        const printingCount = independent.sqlite.prepare("SELECT count(*) count FROM printings").get();
        const priceCount = independent.sqlite.prepare("SELECT count(*) count FROM price_observations").get();
        let started = performance.now();
        await refreshScryfallCatalog({ main: baseline, workingDirectory: join(root, `full-work-${sample}`), client: client(full, "all_cards", "2026-10-02"), minimumRecords: oracleCount * printingsPerOracle });
        fullMilliseconds = performance.now() - started;
        started = performance.now();
        await refreshCommanderFacts({ main: independent, workingDirectory: join(root, `facts-work-${sample}`), client: client(facts, "oracle_cards", "2026-10-02"), minimumRecords: oracleCount });
        factsMilliseconds = performance.now() - started;
        assert.deepEqual(independent.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get(), head);
        assert.deepEqual(independent.sqlite.prepare("SELECT count(*) count FROM printings").get(), printingCount);
        assert.deepEqual(independent.sqlite.prepare("SELECT count(*) count FROM price_observations").get(), priceCount);
        assert.deepEqual(independent.sqlite.prepare("SELECT count(*) count FROM commander_facts").get(), { count: oracleCount });
        baseline.sqlite.pragma("wal_checkpoint(TRUNCATE)");
        independent.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      } finally { baseline.close(); independent.close(); }
      const finalSizes = await Promise.all(paths.map(path => stat(path).then(file => file.size)));
      samples.push({ fullMilliseconds: round(fullMilliseconds), factsMilliseconds: round(factsMilliseconds),
        fullGrowthBytes: finalSizes[0]! - sizes[0]!, factsGrowthBytes: finalSizes[1]! - sizes[1]! });
    }
  } finally { seed.close(); }
  const result = {
    kind: "authored-offline-comparison", schemaVersion: CURRENT_SCHEMA_VERSION, oracleCount, printingsPerOracle, samples,
    fullArchive: { bytes: full.length, sha256: createHash("sha256").update(full).digest("hex") },
    factsArchive: { bytes: facts.length, sha256: createHash("sha256").update(facts).digest("hex") },
    medianFullMilliseconds: median(samples.map(sample => sample.fullMilliseconds)),
    medianFactsMilliseconds: median(samples.map(sample => sample.factsMilliseconds)),
    fullCatalogHeadPrintingsAndPricesPreserved: true,
    limit: "Small synthetic fixture with mocked transport; no private-store or provider-scale timing claim.",
  };
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
} finally { await rm(root, { recursive: true, force: true }); }
function median(values: number[]) { return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!; }
function round(value: number) { return Number(value.toFixed(3)); }
