// Authored synthetic measurement of the startup verification stages; no user paths or network.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import Database from "better-sqlite3";
import { assertDatabaseIntegrity, sha256File } from "../src/backup.js";
import { catalogSchemaSha256 } from "../src/catalog-reference-control.js";
import { catalogSequencesSha256, catalogTableDigest, legacyCatalogTables } from "../src/catalog-legacy-component.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";

const arg = process.argv.find((a) => a.startsWith("--records="));
const count = arg ? Number(arg.split("=")[1]) : 100_000;
assert(Number.isSafeInteger(count) && count >= 10 && count <= 2_000_000);
const root = await mkdtemp(join(process.env.IA181_TMP ?? tmpdir(), "ia181-"));
const stages: Record<string, number> = {};
const timed = async <T>(name: string, run: () => T | Promise<T>) => {
  const start = performance.now(); const out = await run(); stages[name] = Number(((performance.now() - start) / 1000).toFixed(3)); return out;
};
try {
  const seed = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).split("\n")[0];
  const card = JSON.parse(seed!) as Record<string, unknown>;
  const archive = join(root, "bulk.gz"), path = join(root, "catalog.sqlite");
  function* records() {
    for (let i = 0; i < count; i++) {
      const oracle = `10000000-0000-4000-8000-${(Math.ceil((i + 1) / 6) + 1000).toString(16).padStart(12, "0")}`;
      yield `${JSON.stringify({ ...card, id: randomUUID(), oracle_id: oracle, name: `Synthetic ${Math.ceil((i + 1) / 6)} // Back`, collector_number: `m${i}` })}\n`;
    }
  }
  // Streamed so memory stays flat at any record count.
  await pipeline(Readable.from(records()), createGzip(), createWriteStream(archive));
  const compressedSha256 = await sha256File(archive), compressedSize = (await stat(archive)).size;
  await timed("build synthetic catalog (not startup)", () => stageScryfallCatalog({
    historicalSchema15Fixture: true, compressedFilePath: archive,
    compressedSha256, stagingDatabasePath: path,
    minimumRecords: 1, batchSize: 1000, retrievedAt: "2026-09-28T00:00:00.000Z",
    bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Synthetic", updated_at: "2026-09-28T00:00:00.000Z",
      compressed_size: compressedSize, jsonl_download_uri: "https://data.scryfall.io/never-requested.gz" },
  }));
  const size = (await stat(path)).size;
  await timed("1 sha256 of whole file", async () => { const h = createHash("sha256"); for await (const c of createReadStream(path)) h.update(c); return h.digest("hex"); });
  const db = new Database(path, { readonly: true });
  try {
    await timed("2 schema digest", () => catalogSchemaSha256(db));
    await timed("3a quick_check", () => db.pragma("quick_check"));
    await timed("3b foreign_key_check", () => db.pragma("foreign_key_check"));
    await timed("3 integrity_check + foreign_key_check", () => assertDatabaseIntegrity(db));
    const rows: Record<string, number> = {};
    for (const table of legacyCatalogTables) {
      const t0 = performance.now(); const d = catalogTableDigest(db, table);
      rows[`${table} (${d.rows} rows)`] = Number(((performance.now() - t0) / 1000).toFixed(3));
    }
    stages["4 row digests, all tables"] = Number(Object.values(rows).reduce((a, b) => a + b, 0).toFixed(3));
    await timed("5 sequences digest", () => catalogSequencesSha256(db));
    console.log(JSON.stringify({ count, sizeMB: Number((size / 1e6).toFixed(1)), stages, tableSeconds: rows }, null, 1));
  } finally { db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
