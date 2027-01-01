import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { activateStagedCatalog, type CatalogActivationTiming } from "../src/catalog-activation.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import { openDatabase } from "../src/database.js";
import { migrateDatabase } from "../src/migrations.js";
import type { ScryfallBulkItem } from "../src/scryfall-client.js";

const gzipAsync = promisify(gzip);
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fixturePath = join(projectRoot, "data", "fixtures", "scryfall-bulk", "all-cards.jsonl");
const directory = await mkdtemp(join(tmpdir(), "mtg-tool-catalog-refresh-benchmark-"));
const recordCount = 3_000;
const samples = 5;

try {
  const fixtureLines = (await readFile(fixturePath, "utf8")).trim().split(/\r?\n/u);
  const template = JSON.parse(fixtureLines[0]!) as Record<string, unknown>;
  const jsonl = Array.from({ length: recordCount }, (_, index) => syntheticCard(template, index + 1))
    .map(card => JSON.stringify(card)).join("\n") + "\n";
  const compressed = await gzipAsync(jsonl);
  const archivePath = join(directory, "synthetic.jsonl.gz");
  await writeFile(archivePath, compressed);
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  const bulkItem: ScryfallBulkItem = {
    id: "40000000-0000-4000-8000-000000000002",
    type: "all_cards",
    name: "Synthetic activation benchmark",
    updated_at: "2026-09-27T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/synthetic.jsonl.gz",
    compressed_size: compressed.length,
  };

  const stagingDurations: Record<string, number> = {};
  let selectedStagingPath = "";
  for (const batchSize of [250, 1_000, 5_000]) {
    const stagingPath = join(directory, `staging-${batchSize}.sqlite`);
    const startedAt = performance.now();
    await stageScryfallCatalog({
      compressedFilePath: archivePath,
      compressedSha256: sha256,
      stagingDatabasePath: stagingPath,
      bulkItem,
      minimumRecords: recordCount,
      batchSize,
    });
    stagingDurations[String(batchSize)] = round(performance.now() - startedAt);
    if (batchSize === 1_000) selectedStagingPath = stagingPath;
  }

  const selectedStaging = openDatabase(selectedStagingPath, { readonly: true, fileMustExist: true });
  const retainedPriceRows = (
    selectedStaging.sqlite.prepare("SELECT count(*) AS rows FROM price_observations").get() as {
      rows: number;
    }
  ).rows;
  selectedStaging.close();
  const priorPriceRows = recordCount * 5;

  const modes = ["full", "targeted"] as const;
  const results: Record<string, unknown> = {};
  for (const mode of modes) {
    const runs: CatalogActivationTiming[][] = [];
    for (let sample = 0; sample < samples; sample += 1) {
      const main = openDatabase(join(directory, `${mode}-${sample}.sqlite`));
      try {
        migrateDatabase(main);
        runs.push(activateStagedCatalog(main, selectedStagingPath, { validationMode: mode }).timings);
      } finally {
        main.close();
      }
    }
    const steps = summarizeSteps(runs);
    results[mode] = {
      medianTotalMilliseconds: round(median(runs.map(run => run.reduce((sum, timing) => sum + timing.durationMs, 0)))),
      dominantStep: steps.toSorted((left, right) => right.medianMilliseconds - left.medianMilliseconds)[0],
      steps,
    };
  }

  console.log(JSON.stringify({
    fixture: { source: "generated from committed offline fixture", recordCount, samples },
    priceHistoryGrowth: {
      priorEvidenceBlindRows: priorPriceRows,
      retainedEvidenceBearingRows: retainedPriceRows,
      avoidedRows: priorPriceRows - retainedPriceRows,
      avoidedPercent: round(((priorPriceRows - retainedPriceRows) / priorPriceRows) * 100),
    },
    stagingMillisecondsByBatchSize: stagingDurations,
    activation: results,
  }, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}

function syntheticCard(template: Record<string, unknown>, sequence: number): Record<string, unknown> {
  const suffix = sequence.toString(16).padStart(12, "0");
  const printingId = `20000000-0000-4000-8000-${suffix}`;
  const oracleId = `10000000-0000-4000-8000-${suffix}`;
  const serialized = JSON.stringify(template)
    .replaceAll("20000000-0000-4000-8000-000000000003", printingId)
    .replaceAll("10000000-0000-4000-8000-000000000003", oracleId)
    .replaceAll("20000000-0000-4000-8000-000000000001", printingId)
    .replaceAll("10000000-0000-4000-8000-000000000001", oracleId);
  return {
    ...(JSON.parse(serialized) as Record<string, unknown>),
    name: `Synthetic Fixture ${sequence}`,
    collector_number: String(sequence),
    all_parts: undefined,
  };
}

function summarizeSteps(runs: CatalogActivationTiming[][]): Array<{
  step: string;
  medianMilliseconds: number;
  medianRowsAffected: number;
}> {
  const stepNames = runs[0]!.map(timing => timing.step);
  return stepNames.map(step => ({
    step,
    medianMilliseconds: round(median(runs.map(run => run.find(timing => timing.step === step)!.durationMs))),
    medianRowsAffected: median(runs.map(run => run.find(timing => timing.step === step)?.rowsAffected ?? 0)),
  }));
}

function median(values: number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function round(value: number): number { return Number(value.toFixed(3)); }
