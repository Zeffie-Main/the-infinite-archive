// Authored offline full-schema performance/recovery evidence; no user input paths.
import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { searchCatalog } from "../src/catalog-search.js";
import { openDatabase } from "../src/database.js";
import { createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { activateSyntheticCatalog, prepareSyntheticActivation, readHealthySyntheticSelection, resolveSyntheticActivationSmoke, startSyntheticActivationJob } from "./catalog-activation-coordinator.js";
import { buildSyntheticCandidate, type CandidateBuildOptions } from "./catalog-candidate-builder.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { convertVerifiedCatalogBackup, productionConversionManifest, restoreProductionConversion } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { completeProductionLegacySmoke, prepareProductionLegacyActivation, productionActivationExtension, switchProductionActivation } from "../src/catalog-production-activation.js";
import { openProductionLegacyReadStore } from "../src/catalog-production-read-store.js";

const args = process.argv.slice(2);
assert(args.length <= 1 && (!args[0] || /^--records=\d+$/u.test(args[0])), "Only --records=<count> is accepted; no paths or network inputs");
const count = args[0] ? Number(args[0].split("=")[1]) : 550_000;
assert(Number.isSafeInteger(count) && count >= 100 && count <= 1_000_000);
const parent = fileURLToPath(new URL("../../../.local/full-acceptance-tests/", import.meta.url));
await mkdir(parent, {recursive: true});
const root = await mkdtemp(join(parent, "fixture-"));
const metrics: Record<string, number> = {};
const evidence: Record<string, unknown> = {};
const report = (stage: string, value?: unknown) => process.stderr.write(`${JSON.stringify({ stage, ...(value === undefined ? {} : { value }) })}\n`);
const timed = async <T>(name: string, run: () => Promise<T>) => {
  report(name); const start = performance.now(); const result = await run();
  metrics[name] = Number((performance.now() - start).toFixed(3)); report(`${name}:complete`, metrics[name]); return result;
};
const uuid = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${(index + 1000).toString(16).padStart(12, "0")}`;
const summary = (values: number[]) => { const sorted = values.toSorted((a, b) => a - b); return {
  samples: sorted.length, median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], min: sorted[0], max: sorted.at(-1),
}; };
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>> | undefined;
try {
  fixture = await createApplicationReaderFixture(join(root, "application"));
  const initial = readHealthySyntheticSelection(fixture.db);
  evidence.bootstrap = initial.activation;
  const candidates: Awaited<ReturnType<typeof buildSyntheticCandidate>>[] = [];
  for (const generation of [1, 2]) {
    const timestamp = `2026-09-${generation === 1 ? "28" : "29"}T00:00:00.000Z`;
    const archive = join(root, `archive-${generation}.gz`);
    function* records() {
      for (let i = 1; i <= count; i++) {
        const oracleIndex = Math.ceil(i / 10); const id = uuid(2, i); const name = `Authored Catalog Card ${oracleIndex.toString().padStart(6, "0")}`;
        yield `${JSON.stringify({ object: "card", id, oracle_id: uuid(1, oracleIndex), name, layout: "normal",
          mana_cost: "{1}{W}", type_line: "Creature — Fixture", oracle_text: "Authored offline benchmark text.", colors: ["W"], color_identity: ["W"],
          cmc: 2, power: "2", toughness: "2", keywords: [], legalities: { commander: "legal" }, reserved: false,
          set: "tst", set_name: "Authored Benchmark Set", collector_number: String(i), lang: "en", released_at: "2026-01-01",
          finishes: ["nonfoil", "foil"], games: ["paper"], image_status: "highres_scan",
          image_uris: { small: `https://cards.scryfall.io/small/front/${id}.jpg`, normal: `https://cards.scryfall.io/normal/front/${id}.jpg` },
          prices: { usd: generation === 1 ? "1.25" : "1.50", usd_foil: "2.50", usd_etched: null, eur: null, eur_foil: null }, all_parts: [],
        })}\n`;
      }
    }
    await timed(`g${generation}.archiveMs`, () => pipeline(Readable.from(records()), createGzip({ level: 1 }), createWriteStream(archive, { flags: "wx" })));
    const options: CandidateBuildOptions = { kind: "authored-offline-synthetic-archive", directory: join(root, `candidate-${generation}`),
      generationId: `full-${generation}`, compressedFilePath: archive, compressedSha256: await sha256File(archive),
      retrievedAt: timestamp, batchSize: 1000, minimumRecords: count,
      bulkItem: { id: uuid(4, 1), type: "all_cards", name: "Authored offline full acceptance", updated_at: timestamp,
        compressed_size: (await stat(archive)).size, jsonl_download_uri: "https://data.scryfall.io/never-requested-full-acceptance.gz" } };
    if (generation === 2) {
      const cancellationPrefix = Math.min(10_000, count);
      const old = readHealthySyntheticSelection(fixture.db); const controller = new AbortController();
      await timed("g2.cancelledPrefixMs", () => assert.rejects(buildSyntheticCandidate({ ...options, signal: controller.signal,
        fault: (point, records) => { if (point === "after-batch-commit" && records >= cancellationPrefix) controller.abort(Error("benchmark cancellation")); } }), /benchmark cancellation/u));
      assert.deepEqual(readHealthySyntheticSelection(fixture.db), old, "Cancellation changed active catalog");
      const unpublished = new Database(join(options.directory, "builder.sqlite"), { readonly: true });
      try { assert.equal((unpublished.prepare("SELECT records FROM candidate_build_journal").get() as { records: number }).records, cancellationPrefix); }
      finally { unpublished.close(); }
      evidence.cancellation = { committedPrefix: cancellationPrefix, activeHeadUnchanged: true, publicationAbsent: !(await readdir(options.directory)).includes("candidate.json") };
    }
    const built = await timed(`g${generation}.build${generation === 2 ? "Resume" : "Cold"}Ms`, () => buildSyntheticCandidate({ ...options,
      fault: (point, records) => { if (point === "after-batch-commit" && records % 100_000 === 0) report(`g${generation}.records`, records); } }));
    const db = new Database(built.generation.path, { readonly: true });
    try {
      const rows = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
      assert.equal(rows("printings"), count); assert.equal(rows("price_observations"), count * 2);
      evidence[`g${generation}`] = { manifest: built.manifest, printings: count, oracles: rows("oracle_cards"), prices: rows("price_observations") };
    } finally { db.close(); }
    const ready = await timed(`g${generation}.prepareMs`, () => prepareSyntheticActivation(fixture!.db, startSyntheticActivationJob(fixture!.db), {
      bundleDirectory: fixture!.origin, candidate: built.generation, retained: candidates.map(c => c.generation),
      historicalFallbackOrder: [...candidates.map(c => c.generation.generationId).reverse(), "legacy-baseline"],
    }, join(root, `prepared-${generation}`)));
    let switchedAt = 0;
    const switched = await timed(`g${generation}.validatedSwitchTotalMs`, () => activateSyntheticCatalog(fixture!.db, ready.ready, stage => {
      if (stage === "after-validation") switchedAt = performance.now();
      if (stage === "after-switch-commit") metrics[`g${generation}.boundedSwitchCommitMs`] = Number((performance.now() - switchedAt).toFixed(3));
    }));
    const smoke = await timed(`g${generation}.smokeMs`, () => resolveSyntheticActivationSmoke(fixture!.db, switched.expected));
    assert.equal(smoke.outcome, "healthy"); candidates.push(built);
    const lease = await timed(`g${generation}.verifiedReadLeaseMs`, () => createSyntheticCatalogReadStore(fixture!.handle).acquire());
    try {
      assert.equal(lease.sourceSnapshotId, built.manifest.snapshotId);
      const queryTimes: number[] = [];
      searchCatalog(lease.connection, "Authored Catalog Card 000001");
      for (let i = 0; i < 7; i++) {
        const start = performance.now(); assert(searchCatalog(lease.connection, "Authored Catalog Card 000001").length > 0);
        queryTimes.push(Number((performance.now() - start).toFixed(3)));
      }
      evidence[`g${generation}.warmSearchQueryMs`] = summary(queryTimes);
      const origins = lease.connection.sqlite.prepare("SELECT generation_id,COUNT(*) n FROM retained_price_origins GROUP BY generation_id ORDER BY generation_id").all() as { generation_id: string; n: number }[];
      for (const candidate of candidates) assert.equal(origins.find(r => r.generation_id === candidate.generation.generationId)?.n, count * 2);
      evidence[`g${generation}.retainedHistory`] = origins;
    } finally { lease.release(); }
  }
  // Convert a disposable schema-15 copy of our own authored candidate; remove
  // only the declared candidate sealing extension, never alter the sealed input.
  const ownedSource = join(root, "conversion-source.sqlite"); await copyFile(candidates[0]!.generation.path, ownedSource); await chmod(ownedSource, 0o600);
  const source = openDatabase(ownedSource);
  try {
    const triggers = source.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'candidate_sealed_*'").all() as { name: string }[];
    for (const trigger of triggers) { assert(/^candidate_sealed_[a-z_]+$/u.test(trigger.name)); source.sqlite.exec(`DROP TRIGGER "${trigger.name}"`); }
    // The authored combined-store baseline declares its one original head explicitly.
    source.sqlite.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(candidates[0]!.manifest.snapshotId);
    await timed("conversion.verifiedBackupMs", () => createVerifiedBackup(source, join(root, "verified.sqlite")));
  } finally { source.close(); }
  const converted = await timed("conversion.completeMs", () => convertVerifiedCatalogBackup({ verifiedBackupPath: join(root, "verified.sqlite"), destinationDirectory: join(root, "converted"), batchSize: 1000 }));
  assert.equal(converted.reconciliation.find(r => r.table === "printings")?.rows, count);
  assert.equal(converted.reconciliation.find(r => r.table === "price_observations")?.rows, count * 2);
  const restored = await timed("conversion.independentRestoreMs", () => restoreProductionConversion(join(root, "converted"), join(root, "restored")));
  assert.equal(restored.catalog.sha256, converted.catalog.sha256);
  evidence.conversion = { inputSha256: converted.input.databaseSha256, sourceBytes: converted.capacity.sourceBytes,
    catalogBytes: converted.catalog.sizeBytes, userBytes: converted.user.sizeBytes, fullRowsReconciled: true, nativeAclEnforced: true, restoredHashIdentical: true };
  const initialized = await timed("productionLegacy.initializeMs", () => initializeProductionCatalogStore({conversionDirectory: join(root, "converted"),
    destinationDirectory: join(root, "production-store")}));
  const receipt = {...initialized.legacy, identity: {...initialized.legacy.identity, path: join(root, "production-store/components/legacy-catalog.sqlite")}};
  const cache = createLegacyCatalogCache(receipt), proof = await timed("productionLegacy.coldVerificationMs", () => cache.acquire(receipt.identity));
  const userPath = join(root, "production-store/user.sqlite"), user = new Database(userPath);
  try {
    validateCatalogReferenceControl(user, initialized.controls, productionActivationExtension);
    const sourceId = proof.evidence.heads.find(head => head.source_snapshot_id === candidates[0]!.manifest.snapshotId)?.source_snapshot_id;
    assert(sourceId, "Expected full catalog legacy source head");
    const ticket = await timed("productionLegacy.prepareMs", async () => prepareProductionLegacyActivation(user, receipt, proof, sourceId));
    const pending = await timed("productionLegacy.boundedSwitchMs", async () => switchProductionActivation(user, ticket));
    await timed("productionLegacy.smokeMs", async () => completeProductionLegacySmoke(user, pending, receipt, proof));
    let inventories = 0;
    const reader = await timed("productionLegacy.readerColdStartupMs", () => openProductionLegacyReadStore({userPath,
      controls: initialized.controls, legacy: receipt, onInventoryValidation: () => inventories++}));
    try {
      const first = await timed("productionLegacy.firstReadAcquireMs", () => reader.acquire());
      assert.equal(first.connection.sqlite.prepare("SELECT count(*) FROM printings").pluck().get(), count);
      assert.equal(first.connection.sqlite.prepare("SELECT count(*) FROM retained_price_observations").pluck().get(), count*2);
      searchCatalog(first.connection, "Authored Catalog Card 000001"); first.release();
      const acquisition: number[] = [], queries: number[] = [], total: number[] = [];
      for (let i = 0; i < 15; i++) {
        const start = performance.now(), lease = await reader.acquire(), acquired = performance.now();
        try { assert(searchCatalog(lease.connection, "Authored Catalog Card 000001").length>0); }
        finally { lease.release(); }
        const end = performance.now(); acquisition.push(acquired-start); queries.push(end-acquired); total.push(end-start);
      }
      assert.equal(inventories, 1, "Warm requests must reuse the verified user-reference epoch");
      evidence.productionLegacy = {scope: "one converted 550k legacy component; production candidate/multi-component acceptance remains open",
        inventoryValidations: inventories, warmSamples: 15, acquisitionMs: summary(acquisition), queryAndReleaseMs: summary(queries),
        acquisitionQueryReleaseMs: summary(total), warmSearchTargetMs: 300, warmSearchTargetPassed: summary(total).p95!<300};
    } finally { reader.close(); }
  } finally { user.close(); proof.release(); cache.close(); }
  process.stdout.write(`${JSON.stringify({ format: "mtg-tool-full-synthetic-acceptance-v1", fullSize: count >= 550_000,
    runtime: { node: process.version, platform: process.platform, arch: process.arch, os: release(), cpu: cpus()[0]?.model,
      logicalCpus: cpus().length, totalMemoryBytes: totalmem(), peakRssBytes: process.resourceUsage().maxRSS * 1024 },
    method: { recordsPerGeneration: count, fullCatalogGenerations: 2, oraclePrintingsRatio: 10, priceRowsPerPrinting: 2, batchSize: 1000,
      cache: "fresh SQLite files; warm OS cache; no cache flush", samplesPerBuild: 1, warmSearchSamples: 7,
      excludes: ["network", "browser render", "private collection scale", "production app selection", "physical power loss"] }, metrics, evidence }, null, 2)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({format: "mtg-tool-full-synthetic-acceptance-v1", outcome: "failed", recordsPerGeneration: count,
    metrics, evidence, error: error instanceof Error ? error.message : String(error)}, null, 2)}\n`);
  throw error;
} finally {
  fixture?.db.close();
  const child = relative(resolve(parent), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("fixture-"));
  async function writable(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(e => e.name === "conversion-input.json" || e.name === productionConversionManifest || e.name === "legacy-catalog.sqlite")) unsealOwnedWindowsDirectory(directory);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await writable(path);
      else { if (entry.name === "legacy-catalog.sqlite" || entry.name === "user.sqlite") unsealOwnedWindowsFile(path); await chmod(path, 0o600); }
    }
  }
  await writable(root); await rm(root, { recursive: true, force: true });
}
