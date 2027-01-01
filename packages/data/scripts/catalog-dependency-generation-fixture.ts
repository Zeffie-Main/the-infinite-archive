// Full schema-15 staging of authored offline records, not the production generation builder (5E).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import type { SyntheticGeneration } from "./catalog-dependency-mapping.js";

export async function createDependencyGenerationFixture(directory: string, generationId: string,
  transform: (records: Record<string, unknown>[]) => Record<string, unknown>[] = records => records,
): Promise<SyntheticGeneration> {
  assert(/^[a-z][a-z0-9-]{0,63}$/u.test(generationId), "Invalid fixture generation ID");
  const text = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8");
  const records = transform(text.trim().split(/\r?\n/u).map(line => JSON.parse(line) as Record<string, unknown>));
  const bytes = gzipSync(`${records.map(record => JSON.stringify(record)).join("\n")}\n`);
  const archive = join(directory, `${generationId}.gz`);
  const path = join(directory, `${generationId}.sqlite`);
  await writeFile(archive, bytes, { flag: "wx" });
  await stageScryfallCatalog({
    historicalSchema15Fixture: true,
    compressedFilePath: archive, compressedSha256: createHash("sha256").update(bytes).digest("hex"),
    stagingDatabasePath: path, minimumRecords: 1, batchSize: 2,
    retrievedAt: "2026-09-30T00:00:00.000Z",
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Offline dependency fixture",
      updated_at: "2026-09-30T00:00:00.000Z", compressed_size: bytes.length,
      jsonl_download_uri: "https://data.scryfall.io/never-requested-dependency-fixture.gz" },
  });
  const database = new Database(path);
  try { database.pragma("journal_mode=DELETE"); } finally { database.close(); }
  return { kind: "newly-generated-synthetic-staging", generationId, path, sha256: await sha256File(path) };
}
