// Authored offline production-composition fixture only; no private path or network input.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile, stat } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { buildApp } from "../../../apps/api/src/app.js";
import { deckDocumentResponseSchema } from "@mtg-tool/shared";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { openProductionCompositionReadStore, openProductionCompositionWriteStore } from "../src/catalog-production-composition-read-store.js";
import type { ProductionLegacyReadStoreOptions } from "../src/catalog-production-read-store.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { activateInitialProductionComposition, readProductionApplicationHandle } from "./catalog-production-application.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

async function unsealTree(path: string): Promise<void> {
  unsealOwnedWindowsDirectory(path);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await unsealTree(child);
    else unsealOwnedWindowsFile(child);
  }
}

const args = process.argv.slice(2);
assert(args.length <= 2 && args.every((arg) => /^--(?:records|samples)=\d+$/u.test(arg)), "Only --records and --samples accepted; no paths or live input");
assert.equal(new Set(args.map((arg) => arg.split("=")[0])).size, args.length);
const records = Number(args.find((arg) => arg.startsWith("--records="))?.split("=")[1] ?? 50_000);
const samples = Number(args.find((arg) => arg.startsWith("--samples="))?.split("=")[1] ?? 5);
assert(Number.isSafeInteger(records) && records >= 100 && records <= 550_000);
assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 15);
const parent = fileURLToPath(new URL("../../../.local/deck-edit-latency/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  const stages: { operation: string; stage: string; milliseconds: number }[] = [];
  let operation = "fixture";
  const record = (stage: string, milliseconds: number) => stages.push({ operation, stage, milliseconds });
  const measured = async <T>(stage: string, run: () => Promise<T>) => {
    const started = performance.now();
    try { return await run(); } finally { record(stage, performance.now() - started); }
  };
  const progress = (stage: string) => process.stderr.write(JSON.stringify({ stage }) + "\n");
  const summary = (values: number[]) => {
    const sorted = values.toSorted((a, b) => a - b);
    return { samples: sorted.length, median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], min: sorted[0], max: sorted.at(-1) };
  };
  const printing = "20000000-0000-4000-8000-000000000001";
  const oracle = "10000000-0000-4000-8000-000000000001";
  progress("create authored fixture");
  const fixture = await createMigrationFixture(root, true);
  const original = openDatabase(fixture);
  try {
    // Full schema and immutable provenance are retained. Duplicate exact printings
    // share one authored Oracle; this scales reference cost, not catalog diversity.
    const tables = ["printings", "printing_finishes", "printing_images", "printing_face_facts", "printing_name_aliases"];
    const inserts = tables.map((table) => {
      const columns = (original.sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
      const rows = original.sqlite.prepare(`SELECT * FROM ${table} WHERE printing_id=?`).all(printing) as Record<string, unknown>[];
      return { columns, rows, put: original.sqlite.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`) };
    });
    original.sqlite.transaction(() => {
      for (let index = 0; index < records; index++) {
        const id = `90000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`;
        for (const { columns, rows, put } of inserts)
          for (const row of rows) put.run(...columns.map((column) => column === "printing_id" ? id : row[column]));
      }
    })();
    await createVerifiedBackup(original, join(root, "verified.sqlite"));
  } finally { original.close(); }
  progress("convert and activate isolated production store");
  const converted = join(root, "converted");
  const destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: join(root, "verified.sqlite"), destinationDirectory: converted });
  await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: destination, composition: true });
  const checkpoint = join(destination, "initialization.json");
  const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
  await activateInitialProductionComposition(handle);
  const fixtureSha256 = await sha256File(join(root, "verified.sqlite"));
  let inventoryValidations = 0;
  const options: ProductionLegacyReadStoreOptions = { ...handle, onPerformanceStage: (stage, ms) => record(stage, ms), onInventoryValidation: () => inventoryValidations++ };
  operation = "cold-start";
  progress(operation);
  const reader = await measured("reader-open", () => openProductionCompositionReadStore(options));
  const writer = openProductionCompositionWriteStore(options);
  const app = await buildApp({
    catalogReadStore: { acquire: () => measured("admission", () => reader.acquire()) },
    catalogWriteStore: { apply: (lease, plan) => measured("guarded-write", () => writer.apply(lease, plan)) },
    catalogDatabasePath: false,
    imageCacheDirectory: false,
  });
  try {
    operation = "create-deck";
    const health = await app.inject({ url: "/api/health" });
    assert.equal(health.statusCode, 200);
    const headers = { origin: "http://127.0.0.1:4310", "content-type": "application/json", "x-mtg-tool-write-token": health.json().writeToken as string };
    const lease = await reader.acquire();
    const { catalogReviewBinding } = await import("../src/catalog-read-store.js");
    const review = catalogReviewBinding(lease);
    lease.release();
    const created = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Authored edit latency", expectedCatalogReview: review } });
    assert.equal(created.statusCode, 201, created.body);
    // A read adds the stored checks; a freshly saved version has none yet (#1510).
    const readBack = (response: { json(): unknown }) => {
      const { checks, ...document } = deckDocumentResponseSchema.parse(response.json()).document;
      assert.deepEqual(checks, { validation: { state: "not-validated" }, bracket: null });
      return { ...deckDocumentResponseSchema.parse(response.json()), document };
    };
    let current = deckDocumentResponseSchema.parse(created.json());
    const deckId = current.document.deckId;
    const unchangedHistory: string[] = [];
    for (let index = 0; index < samples; index++) {
      operation = `edit-${index + 1}`;
      progress(operation);
      const prior = current;
      unchangedHistory.push(JSON.stringify(prior.document));
      const payload = { expectedActiveVersionId: prior.document.version.versionId, expectedCatalogReview: prior.catalogReview, document: {
        ...prior.document, version: { ...prior.document.version, entries: [{ entryId: "80000000-0000-4000-8000-000000000001", board: "mainboard", quantity: index + 2, name: "Fixture Dawn // Fixture Dusk", identity: { state: "known", oracleId: oracle }, printing: { state: "printing", printingId: printing, finish: { state: "exact", value: "foil" } } }] },
      } };
      const saved = await measured("http-save", () => app.inject({ method: "POST", url: `/api/decks/${deckId}/versions`, headers, payload }));
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(saved.headers["cache-control"], "no-store");
      current = deckDocumentResponseSchema.parse(saved.json());
      assert.equal(current.document.version.entries[0]!.quantity, index + 2);
      assert.notEqual(current.catalogReview?.referenceEpoch, prior.catalogReview?.referenceEpoch);
      assert.equal(current.document.version.previousVersionId, prior.document.version.versionId);
      operation = `read-${index + 1}`;
      const read = await measured("http-detail", () => app.inject({ url: `/api/decks/${deckId}` }));
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(readBack(read), current);
      const directory = await measured("http-directory", () => app.inject({ url: "/api/decks" }));
      assert.equal(directory.statusCode, 200, directory.body);
      const history = await app.inject({ url: `/api/decks/${deckId}/versions/${prior.document.version.versionId}` });
      assert.equal(history.statusCode, 200, history.body);
      assert.equal(JSON.stringify(deckDocumentResponseSchema.parse(history.json()).document), unchangedHistory[index]);
      const stale = await app.inject({ method: "POST", url: `/api/decks/${deckId}/versions`, headers, payload });
      assert.equal(stale.statusCode, 409, stale.body);
    }
    operation = "stale-head";
    const staleHead = await app.inject({ method: "POST", url: `/api/decks/${deckId}/versions`, headers, payload: { document: current.document, expectedCatalogReview: current.catalogReview, expectedActiveVersionId: created.json().document.version.versionId } });
    assert.equal(staleHead.statusCode, 409, staleHead.body);
    const unchanged = await app.inject({ url: `/api/decks/${deckId}` });
    assert.deepEqual(readBack(unchanged), current);
    assert.equal(inventoryValidations, 1, "Core deck edits must reuse exactly the startup inventory proof");
    operation = "independent-full-reconciliation";
    const independent = await openProductionCompositionReadStore(handle);
    const independentApp = await buildApp({ catalogReadStore: independent, catalogDatabasePath: false, imageCacheDirectory: false });
    try {
      const detail = await independentApp.inject({ url: `/api/decks/${deckId}` });
      assert.equal(detail.statusCode, 200, detail.body);
      assert.deepEqual(readBack(detail), current);
      for (const prior of unchangedHistory) {
        const document = JSON.parse(prior) as typeof current.document;
        const history = await independentApp.inject({ url: `/api/decks/${deckId}/versions/${document.version.versionId}` });
        assert.equal(history.statusCode, 200, history.body);
        assert.equal(JSON.stringify(deckDocumentResponseSchema.parse(history.json()).document), prior);
      }
    } finally { await independentApp.close(); independent.close(); }
    operation = "delete-deck";
    const deleted = await measured("http-delete", () => app.inject({ method: "DELETE", url: `/api/decks/${deckId}`, headers,
      payload: { expectedActiveVersionId: current.document.version.versionId, expectedCatalogReview: current.catalogReview } }));
    assert.equal(deleted.statusCode, 204, deleted.body);
    const remaining = await measured("http-directory-after-delete", () => app.inject({ url: "/api/decks" }));
    assert.equal(remaining.statusCode, 200);
    assert(!remaining.json().decks.some((deck: { deckId: string }) => deck.deckId === deckId));
    assert.equal((await app.inject({ url: `/api/decks/${deckId}` })).statusCode, 404);
    assert.equal(inventoryValidations, 1, "Core deletion must retain the predecessor inventory proof");
    const grouped: Record<string, ReturnType<typeof summary>> = {};
    for (const stage of new Set(stages.filter((row) => row.operation.startsWith("edit-")).map((row) => row.stage)))
      grouped[stage] = summary(stages.filter((row) => row.operation.startsWith("edit-") && row.stage === stage).map((row) => row.milliseconds));
    const runtimeProbe = new Database(":memory:");
    const sqliteVersion = runtimeProbe.prepare("SELECT sqlite_version()").pluck().get();
    runtimeProbe.close();
    const report = {
      format: "mtg-tool-deck-edit-latency-v1", privateInputUsed: false, networkUsed: false, applicationSelectionChanged: false,
      runtime: { node: process.version, platform: process.platform, arch: process.arch, os: release(), cpu: cpus()[0]?.model, ramBytes: totalmem(), sqlite: sqliteVersion },
      fixture: { addedPrintings: records, sha256: fixtureSha256, bytes: (await stat(join(root, "verified.sqlite"))).size, legacySha256: handle.legacy.identity.sha256 },
      samples, grouped, stages, rssBytes: process.memoryUsage().rss,
      inventoryValidations,
      preserved: { historicalVersions: unchangedHistory.length, exactPrinting: true, staleReview: true, staleHead: true, noStore: true, independentFullValidation: true },
      sourceSha256: createHash("sha256").update(await (await import("node:fs/promises")).readFile(new URL("../src/catalog-reference-snapshot.ts", import.meta.url))).digest("hex"),
      writeSourceSha256: createHash("sha256").update(await (await import("node:fs/promises")).readFile(new URL("../src/catalog-production-composition-read-store.ts", import.meta.url))).digest("hex"),
      method: "Serial in-process Fastify HTTP injection, including admission and complete JSON; warm OS cache, process-cold reader separately. One legacy component; authored full-schema duplicate printings, not private catalog diversity. The fixture directory is removed after the run.",
    };
    await writeFile(join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
    process.stdout.write(JSON.stringify({ ...report, reportPath: join(root, "report.json") }) + "\n");
  } finally { await app.close(); writer.close(); reader.close(); }
} finally {
  // The conversion seals converted/ and store/components/ with explicit ACLs; unseal them so rm can retire the fixture.
  if (process.platform === "win32") await unsealTree(root).catch(() => {});
  await rm(root, { recursive: true, force: true });
}
