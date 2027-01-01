import {
  productionCandidateManifestSchema,
  productionCandidateIdentity,
  productionCandidateRuntimeVersion,
  productionCandidateSourceRow,
  createProductionCandidateCache,
  type ProductionCandidateManifest,
} from "../src/catalog-production-candidate.js";
export {
  createProductionCandidateCache,
  assertProductionCandidateLease,
  type ProductionCandidateManifest,
} from "../src/catalog-production-candidate.js";
// Production-format construction from an already authorized archive; no provider requests or application selection.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, statfs } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { fullCatalogVerificationStamps, immutableCatalogUri, type VerifiedCatalogFileLease } from "../src/catalog-verified-files.js";
import { legacyCatalogTables } from "../src/catalog-legacy-component.js";
import { catalogDigestsParallel, catalogDigestsSerial } from "../src/catalog-production-table-digests.js";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { sha256File } from "../src/backup.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { experimentalStagingPrimitives as staging, type StagedNormalizedScryfallCard } from "../src/catalog-staging.js";
import {
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
} from "../src/catalog-source.js";
import { normalizeScryfallCommanderCatalogFacts } from "../src/commander-catalog-normalize.js";
import { openDatabase, type DatabaseConnection } from "../src/database.js";
import { readGzipJsonLines } from "../src/gzip-jsonl.js";
import { normalizeScryfallCard } from "../src/scryfall-normalize.js";
import { flush, localConversionPath, plainPath } from "./catalog-conversion-safety.js";
import type { CandidateBuildOptions } from "./catalog-candidate-builder.js";
import {
  assertProductionCandidateSchema,
  checkProductionCandidate,
  installProductionCandidateSchema,
  productionCandidateFileVersion,
  productionCandidateFormat,
  productionCandidateJournalSql,
  productionCandidateNormalization,
  productionCandidateSchemaVersion,
} from "./catalog-production-candidate-schema.js";
import {
  absent,
  replayProductionCandidate,
  startReplayWorker,
  type ReplayResult,
} from "./catalog-production-candidate-replay.js";

const manifestFile = "production-candidate.json",
  fileName = "catalog.sqlite";
const hash = catalogEvidenceSha256;
export interface ProductionCandidateOptions extends Omit<CandidateBuildOptions, "kind"> {
  kind: "authored-offline-archive" | "permitted-scryfall-archive";
}
async function implementationHash(): Promise<string> {
  const entries: [string, string][] = [];
  async function tree(url: URL, prefix: string) {
    for (const name of (await readdir(url)).sort()) {
      const child = new URL(name, url),
        info = await lstat(child);
      assert(!info.isSymbolicLink(), "Candidate implementation traverses a link");
      if (info.isDirectory()) await tree(new URL(`${name}/`, url), `${prefix}${name}/`);
      else {
        assert(info.isFile());
        entries.push([`${prefix}${name}`, await sha256File(fileURLToPath(child))]);
      }
    }
  }
  await tree(new URL("../src/", import.meta.url), "data/src/");
  await tree(new URL("../drizzle/", import.meta.url), "data/drizzle/");
  await tree(new URL("../../shared/src/", import.meta.url), "shared/src/");
  for (const name of [
    "catalog-production-candidate.ts",
    "catalog-production-candidate-replay.ts",
    "catalog-production-candidate-schema.ts",
    "catalog-conversion-safety.ts",
  ])
    entries.push([name, await sha256File(fileURLToPath(new URL(name, import.meta.url)))]);
  entries.push(["lockfile", await sha256File(fileURLToPath(new URL("../../../pnpm-lock.yaml", import.meta.url)))]);
  return hash(entries);
}
async function acquirePublishedCandidate(directoryInput: string) {
  const directory = localConversionPath(directoryInput),
    path = join(directory, manifestFile);
  await plainPath(path, "file");
  const guard = openCatalogFileGuard(path);
  try {
    const manifest = productionCandidateManifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
    const cache = createProductionCandidateCache(manifest, {
      stamps: fullCatalogVerificationStamps(join(directory, fileName)),
    });
    let lease: VerifiedCatalogFileLease<object> | undefined;
    try {
      lease = await cache.acquire(productionCandidateIdentity(directory, manifest));
      guard.assertHeld();
      return { manifest, lease };
    } catch (error) {
      lease?.release();
      throw error;
    } finally {
      cache.close();
    }
  } finally {
    guard.close();
  }
}

export async function verifyProductionCandidate(directoryInput: string): Promise<ProductionCandidateManifest> {
  const published = await acquirePublishedCandidate(directoryInput);
  try { return published.manifest; } finally { published.lease.release(); }
}

/** Hashes the guarded archive and exact construction inputs; callers own the guard. */
export async function openProductionCandidateInput(input: ProductionCandidateOptions) {
  const options = {
    ...structuredClone({ ...input, signal: undefined, fault: undefined }),
    signal: input.signal,
    fault: input.fault,
  };
  assert(
    ["authored-offline-archive", "permitted-scryfall-archive"].includes(options.kind),
    "Archive authorization must be explicit",
  );
  assert(
    /^[a-z][a-z0-9-]{0,63}$/u.test(options.generationId) && options.generationId !== "legacy-baseline",
    "Invalid candidate ID",
  );
  const directory = localConversionPath(options.directory),
    archive = localConversionPath(options.compressedFilePath);
  const limits = {
    batchSize: options.batchSize ?? 5000,
    minimumRecords: options.minimumRecords ?? 1,
    maximumLineBytes: options.maximumLineBytes ?? 4 * 1024 * 1024,
    maximumUncompressedBytes: options.maximumUncompressedBytes ?? 8 * 1024 * 1024 * 1024,
  };
  for (const limit of Object.values(limits))
    assert(Number.isSafeInteger(limit) && limit > 0, "Invalid candidate limit");
  assert(limits.batchSize <= 10_000, "Candidate batch exceeds bound");
  options.signal?.throwIfAborted();
  await plainPath(archive, "file");
  const archiveGuard = openCatalogFileGuard(archive);
  try {
    assert.equal(options.bulkItem.type, "all_cards");
    assert.equal((await lstat(archive)).size, options.bulkItem.compressed_size, "Archive size changed");
    assert.equal(await sha256File(archive), options.compressedSha256, "Archive hash changed");
    const runtime = productionCandidateRuntimeVersion(),
      fingerprint = hash({
        format: productionCandidateFormat,
        implementation: await implementationHash(),
        runtime,
        generationId: options.generationId,
        archive: options.compressedSha256,
        bulkItem: options.bulkItem,
        retrievedAt: options.retrievedAt,
        limits,
      });
    const hex = fingerprint.slice(0, 32),
      snapshotId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
    const source = sourceSnapshotRefSchema.parse({
      schemaVersion: 1,
      snapshotId,
      provider: SCRYFALL_CATALOG_PROVIDER,
      feed: SCRYFALL_ALL_CARDS_FEED,
      providerUpdatedAt: { state: "known", value: options.bulkItem.updated_at },
      retrievedAt: options.retrievedAt,
      contentSha256: options.compressedSha256,
      sourceSchema: SCRYFALL_CATALOG_SOURCE_SCHEMA,
    });
    archiveGuard.assertHeld();
    options.signal?.throwIfAborted();
    return { options, directory, archive, limits, runtime, fingerprint, snapshotId, source, archiveGuard };
  } catch (error) { archiveGuard.close(); throw error; }
}

/**
 * Durability stays synchronous=FULL (every batch commit fsyncs the WAL, so the resume cursor is exact).
 * A 1 GB page cache, a ~1 GB WAL checkpoint threshold (SQLite's default checkpoints every 4 MB) and 5,000-record
 * batches stop hot index pages being rewritten constantly; on the real archive staging went from 405 s to ~150 s (#1581).
 */
export function tuneCandidateBuilder(db: Database.Database): void {
  db.pragma("synchronous=FULL");
  db.pragma("cache_size=-1048576");
  db.pragma("wal_autocheckpoint=250000");
}

export async function buildProductionCandidate(
  input: ProductionCandidateOptions,
  ownership: {
    retainProof?: boolean;
    onRecordsStaged?: (records: number, compressedBytesRead: number) => void;
    /** Measured construction steps; never affects the build. */
    onStep?: (step: "rebuilding" | "packing" | "inspecting", counter?: { completed: number; total: number }) => void;
    /** Diagnostic wall-clock per construction stage; never affects the build. */
    onStage?: (stage: string, milliseconds: number) => void;
    /** Below this many records the per-table digests run inline; worker start-up costs more than it saves. */
    parallelDigestMinimumRecords?: number;
    /**
     * Archives this large (compressed) replay in their own thread beside staging, when 4 GB of memory is free.
     * Setting it decides by size alone, so tests can force either path.
     */
    parallelReplayMinimumBytes?: number;
  } = {},
) {
  let lapStarted = performance.now();
  const report = (stage: string, milliseconds: number) => {
    try { ownership.onStage?.(stage, milliseconds); } catch { /* Diagnostic only. */ }
  };
  const step = (name: "rebuilding" | "packing" | "inspecting", counter?: { completed: number; total: number }) => {
    try { ownership.onStep?.(name, counter); } catch { /* Diagnostic only. */ }
  };
  const lap = (stage: string) => {
    const now = performance.now();
    report(stage, now - lapStarted);
    lapStarted = now;
  };
  const { options, directory, archive, limits, runtime, fingerprint, snapshotId, source, archiveGuard } =
    await openProductionCandidateInput(input);
  const removeOwnedFile = async (name: string) => {
    const path = join(directory, name);
    if (!(await absent(path))) {
      await plainPath(path, "file");
      await chmod(path, 0o600);
      await rm(path);
    }
  };
  let lock: Database.Database | undefined, connection: DatabaseConnection | undefined;
  let proof: VerifiedCatalogFileLease<object> | undefined;
  let returned = false;
  // A failed replay stops staging with its own error; a failed build stops the replay.
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let replay: ReturnType<typeof startReplayWorker> | undefined;
  let canonicalDigests: ReturnType<typeof catalogDigestsParallel> | undefined;
  let compressedBytesRead = 0;
  let waitingForReplay = false;
  let lastReplayRecords = 0;
  try {
    if (await absent(directory)) await mkdir(directory);
    await plainPath(directory, "directory");
    const allowed = new Set([
      "builder.sqlite",
      "builder.sqlite-wal",
      "builder.sqlite-shm",
      "builder.sqlite-journal",
      "lock.sqlite",
      "lock.sqlite-journal",
      "replay.sqlite",
      "replay.sqlite-wal",
      "replay.sqlite-shm",
      "replay.sqlite-journal",
      fileName,
      `${fileName}-wal`,
      `${fileName}-shm`,
      `${fileName}-journal`,
      `${fileName}.verified.json`,
      manifestFile,
      "production-candidate.pending",
    ]);
    for (const name of await readdir(directory)) {
      assert(allowed.has(name), "Unclassified candidate destination contents");
      await plainPath(join(directory, name), "file");
    }
    lock = new Database(join(directory, "lock.sqlite"), { timeout: 50 });
    lock.pragma("journal_mode=DELETE");
    lock.exec("BEGIN EXCLUSIVE");
    if (!(await absent(join(directory, manifestFile)))) {
      const published = await acquirePublishedCandidate(directory);
      const { manifest } = published;
      proof = published.lease;
      assert.equal(manifest.fingerprint, fingerprint, "Published candidate input/version mismatch");
      returned = true;
      return { outcome: "reused" as const, manifest, identity: productionCandidateIdentity(directory, manifest),
        ...(ownership.retainProof ? { proof } : {}) };
    }
    const volume = await statfs(directory, { bigint: true });
    const builderBytes = (await absent(join(directory, "builder.sqlite")))
      ? 0
      : (await lstat(join(directory, "builder.sqlite"))).size;
    const estimated =
      BigInt(options.bulkItem.compressed_size) * 32n > BigInt(builderBytes) * 8n
        ? BigInt(options.bulkItem.compressed_size) * 32n
        : BigInt(builderBytes) * 8n;
    assert(
      volume.bavail * volume.bsize >= estimated + 256n * 1024n * 1024n,
      "Insufficient candidate capacity headroom (estimate, not reservation)",
    );
    const builder = join(directory, "builder.sqlite"),
      fresh = await absent(builder);
    connection = openDatabase(builder, { fileMustExist: !fresh });
    const db = connection.sqlite;
    tuneCandidateBuilder(db);
    db.pragma("busy_timeout=100");
    if (fresh || db.prepare("SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").pluck().get() === 0) {
      db.transaction(() => {
        installProductionCandidateSchema(connection!, true);
        staging.insertStagingSnapshot(connection!, source);
        db.prepare("INSERT INTO catalog_candidate_build_journal VALUES (1,?,?,0,'reading')").run(
          fingerprint,
          JSON.stringify(source),
        );
      }).immediate();
    }
    assertProductionCandidateSchema(connection, true);
    assert.equal(productionCandidateFileVersion(connection), productionCandidateSchemaVersion, "Builder schema is stale");
    assert.equal(
      (
        db.prepare("SELECT sql FROM sqlite_master WHERE name='catalog_candidate_build_journal'").get() as {
          sql: string;
        }
      ).sql,
      productionCandidateJournalSql,
    );
    const journal = db.prepare("SELECT * FROM catalog_candidate_build_journal").all() as {
      fingerprint: string;
      source_json: string;
      records: number;
      phase: string;
    }[];
    assert.equal(journal.length, 1);
    const progress = journal[0]!;
    assert.equal(progress.fingerprint, fingerprint, "Resume input/version mismatch");
    assert.equal(progress.source_json, JSON.stringify(source), "Resume source changed");
    assert.deepEqual(
      db.prepare("SELECT * FROM source_snapshots").all(),
      [productionCandidateSourceRow(source)],
      "Resume source rows changed",
    );
    assert(Number.isSafeInteger(progress.records) && progress.records >= 0, "Invalid resume cursor");
    assert.equal(staging.catalogCounts(connection).printings, progress.records, "Resume row/cursor mismatch");
    let records = progress.records;
    const reportReplay = (completed: number) => {
      if (!waitingForReplay || completed <= lastReplayRecords) return;
      lastReplayRecords = completed;
      step("rebuilding", completed <= records ? { completed, total: records } : undefined);
    };
    // The closed replay file is immutable, so workers compute its digests. Only digests are taken from it: the sealed
    // file below gets every structural check and must equal them.
    const digestFile = (path: string, count: number) =>
      count >= (ownership.parallelDigestMinimumRecords ?? 20_000)
        ? catalogDigestsParallel(immutableCatalogUri(path), legacyCatalogTables)
        : Promise.resolve(catalogDigestsSerial(immutableCatalogUri(path), legacyCatalogTables));
    const replayPath = join(directory, "replay.sqlite"),
      replayInput = { archive, replayPath, source, limits };
    const digestReplay = (result: ReplayResult) => {
      signal.throwIfAborted();
      return digestFile(replayPath, result.records);
    };
    // Each build holds a page cache of up to 1 GB, so two at once need free memory.
    if (
      ownership.parallelReplayMinimumBytes === undefined
        ? options.bulkItem.compressed_size >= 16 * 1024 * 1024 && freemem() >= 4 * 1024 ** 3
        : options.bulkItem.compressed_size >= ownership.parallelReplayMinimumBytes
    ) {
      replay = startReplayWorker(replayInput, reportReplay);
      replay.done.catch((error: unknown) => stop.abort(error));
      canonicalDigests = replay.done.then(digestReplay);
      canonicalDigests.catch(() => undefined); // surfaced when awaited below; never an unhandled rejection
    }
    // The staged builder is only a scratch input to the canonical comparison below: its row digests are never read,
    // and the sealed file gets the one integrity check, so the staged checks are structural only.
    let stagedChecked = false;
    if (progress.phase === "reading") {
      const write = staging.createBatchWriter(connection),
        batch: StagedNormalizedScryfallCard[] = [];
      const commit = () => {
        signal.throwIfAborted();
        db.transaction(() => {
          write(batch);
          db.prepare("UPDATE catalog_candidate_build_journal SET records=? WHERE singleton=1").run(
            records + batch.length,
          );
          options.fault?.("before-batch-commit", records + batch.length);
          signal.throwIfAborted();
        }).immediate();
        records += batch.length;
        batch.length = 0;
        try { ownership.onRecordsStaged?.(records, compressedBytesRead); } catch { /* Diagnostic only. */ }
        options.fault?.("after-batch-commit", records);
      };
      let replayed = 0;
      for await (const line of readGzipJsonLines(archive, {
        ...limits,
        signal,
        onCompressedBytes: (bytesRead) => {
          compressedBytesRead = Math.min(bytesRead, options.bulkItem.compressed_size);
        },
      })) {
        if (replayed++ < progress.records) continue;
        const raw: unknown = JSON.parse(line.text);
        batch.push({
          ...normalizeScryfallCard(raw, source),
          commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(raw, source) ?? undefined,
        });
        if (batch.length === limits.batchSize) commit();
      }
      assert(replayed >= progress.records, "Archive shorter than resume cursor");
      if (batch.length) commit();
      assert(records >= limits.minimumRecords, "Candidate below minimum record threshold");
      db.transaction(() => {
        staging.resolveRelatedParts(connection!);
        staging.finalizeCommanderCatalogFacts(connection!, snapshotId);
        checkProductionCandidate(connection!, records, snapshotId, true, { integrity: false });
        db.prepare("UPDATE catalog_candidate_build_journal SET phase='validated' WHERE singleton=1").run();
      }).immediate();
      options.fault?.("after-validation", records);
      stagedChecked = true;
      lap("candidate-staging");
    } else assert.equal(progress.phase, "validated", "Unknown production candidate phase");
    step("rebuilding");
    waitingForReplay = true;
    if (replay) reportReplay(replay.latestRecords());
    signal.throwIfAborted();
    archiveGuard.assertHeld();
    assert.equal(await sha256File(archive), options.compressedSha256, "Archive changed during construction");
    lap("candidate-archive-rehash");
    // Checked in this run already (inside the validating transaction); only a resumed builder repeats it.
    if (!stagedChecked) checkProductionCandidate(connection, records, snapshotId, true, { integrity: false });
    lap("candidate-staged-inspection");
    // A journal in a mutable builder is not proof of source contents. The replay rebuilds the canonical closure from
    // the guarded archive; every retained row and sequence is compared below. This also detects coherent SQL edits
    // that preserve row counts.
    const rebuilt = await (replay?.done ?? replayProductionCandidate(replayInput, signal, reportReplay));
    waitingForReplay = false;
    assert.equal(rebuilt.records, records, "Canonical archive record count changed");
    report("candidate-replay-write", rebuilt.milliseconds);
    lapStarted = performance.now();
    canonicalDigests ??= digestReplay(rebuilt);
    canonicalDigests.catch(() => undefined);
    options.signal?.throwIfAborted();
    archiveGuard.assertHeld();
    // Only declared unpublished owned copies are replaceable. The journal remains the resume authority.
    for (const name of [
      fileName,
      `${fileName}-wal`,
      `${fileName}-shm`,
      `${fileName}-journal`,
      "production-candidate.pending",
    ]) {
      await removeOwnedFile(name);
    }
    const closedPath = join(directory, fileName);
    step("packing");
    db.prepare("VACUUM INTO ?").run(closedPath);
    const closed = openDatabase(closedPath, { fileMustExist: true });
    try {
      closed.sqlite.pragma("synchronous=FULL");
      closed.sqlite.exec("DROP TABLE catalog_candidate_build_journal");
      assert.equal(closed.sqlite.pragma("journal_mode=DELETE", { simple: true }), "delete");
    } finally {
      closed.close();
    }
    lap("candidate-vacuum");
    await flush(closedPath);
    await chmod(closedPath, 0o444);
    const guard = openCatalogFileGuard(closedPath);
    try {
      const sha256 = await sha256File(closedPath),
        sizeBytes = (await lstat(closedPath)).size;
      lap("candidate-seal-hash");
      // The one full inspection of the published bytes, taken under the native guard: integrity and foreign keys,
      // schema, counts, provenance and facts here while the table digests run in workers, then exact comparison
      // with the canonical replay (which also catches any edit to the staged builder or the vacuumed copy).
      step("inspecting");
      const sealedDigests = digestFile(closedPath, records);
      sealedDigests.catch(() => undefined);
      const sealed = openDatabase(immutableCatalogUri(closedPath), { readonly: true, fileMustExist: true });
      let structure: ReturnType<typeof checkProductionCandidate>;
      try {
        structure = checkProductionCandidate(sealed, records, snapshotId, false);
      } finally {
        sealed.close();
      }
      const actual = await sealedDigests,
        canonical = await canonicalDigests;
      assert.deepEqual(actual.rows, canonical.rows, "Candidate committed rows differ from canonical archive replay");
      assert.equal(
        actual.sequencesSha256,
        canonical.sequencesSha256,
        "Candidate sequences differ from canonical archive replay",
      );
      guard.assertHeld();
      const inspection = {
        schemaSha256: structure.schemaSha256,
        rows: actual.rows,
        sequencesSha256: actual.sequencesSha256,
        records,
        oracleCount: structure.oracleCount,
        sourceSnapshotId: snapshotId,
      };
      lap("candidate-sealed-inspect-and-compare");
      const manifest: ProductionCandidateManifest = {
        format: productionCandidateFormat,
        schemaVersion: productionCandidateSchemaVersion,
        normalizationVersion: productionCandidateNormalization,
        generationId: options.generationId,
        fingerprint,
        source,
        runtimeVersion: runtime,
        sha256,
        sizeBytes,
        inspection,
      };
      const cache = createProductionCandidateCache(manifest, {
        stamps: fullCatalogVerificationStamps(closedPath),
        inspectedUnderBuilderGuard: true,
      });
      try {
        proof = await cache.acquire(productionCandidateIdentity(directory, manifest));
      } finally {
        cache.close();
      }
      lap("candidate-seal-proof");
      options.fault?.("after-seal", records);
      options.signal?.throwIfAborted();
      const pending = await open(join(directory, "production-candidate.pending"), "wx");
      try {
        await pending.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
        await pending.sync();
      } finally {
        await pending.close();
      }
      options.fault?.("before-publication", records);
      options.signal?.throwIfAborted();
      guard.assertHeld();
      await rename(join(directory, "production-candidate.pending"), join(directory, manifestFile));
      options.fault?.("after-publication", records);
      // The sealed proof stays held through publication and coordinator handoff.
      // Re-reading publication checks its exact metadata without scanning the same bytes again.
      const publishedGuard = openCatalogFileGuard(join(directory, manifestFile));
      try {
        assert.deepEqual(productionCandidateManifestSchema.parse(JSON.parse(await readFile(join(directory, manifestFile), "utf8"))), manifest,
          "Published candidate manifest changed");
        proof.assertHeld();
        publishedGuard.assertHeld();
      } finally { publishedGuard.close(); }
      returned = true;
      return { outcome: "sealed" as const, manifest, identity: productionCandidateIdentity(directory, manifest),
        ...(ownership.retainProof ? { proof } : {}) };
    } finally {
      guard.close();
    }
  } finally {
    // The replay and its digest workers hold the archive and replay file; both end before the guard and lock do.
    stop.abort();
    await replay?.stop();
    await canonicalDigests?.catch(() => undefined);
    if (!returned || !ownership.retainProof) proof?.release();
    connection?.close();
    if (returned) {
      for (const name of [
        "builder.sqlite",
        "builder.sqlite-wal",
        "builder.sqlite-shm",
        "builder.sqlite-journal",
        "replay.sqlite",
        "replay.sqlite-wal",
        "replay.sqlite-shm",
        "replay.sqlite-journal",
      ]) {
        try {
          await removeOwnedFile(name);
        } catch {
          // A later reuse or retirement removes it; cleanup must not change a published refresh.
        }
      }
    }
    if (lock?.inTransaction) lock.exec("ROLLBACK");
    lock?.close();
    archiveGuard.close();
  }
}
