import { link, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CatalogRefreshCounter, CatalogRefreshPhase, CatalogRefreshProgress } from "@mtg-tool/shared";
import { sha256File } from "./backup.js";
import { activateStagedCatalog, type CatalogActivationReport } from "./catalog-activation.js";
import { stageScryfallCatalog, type StagedCatalogReport } from "./catalog-staging.js";
import {
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
  knownNormalizationVersion,
} from "./catalog-source.js";
import { COMMANDER_CATALOG_FACT_SCHEMA_VERSION } from "./commander-catalog-store.js";
import type { DatabaseConnection } from "./database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from "./migrations.js";
import {
  capturePriceHistoryFromStaging,
  defaultPriceHistoryPath,
  openPriceHistory,
  type PriceCaptureReport,
} from "./price-history.js";
import { downloadBulkFile, ScryfallClient, type ScryfallBulkItem } from "./scryfall-client.js";

export interface RefreshScryfallCatalogOptions {
  main: DatabaseConnection;
  workingDirectory: string;
  client?: ScryfallClient;
  maximumDownloadBytes?: number;
  maximumLineBytes?: number;
  maximumUncompressedBytes?: number;
  minimumRecords?: number;
  batchSize?: number;
  signal?: AbortSignal;
  now?: () => Date;
  /**
   * Receives provider-neutral refresh progress. Values are measured from the
   * pipeline itself: a named phase, and a counter only where a real total or a
   * real running count exists. Callbacks are coalesced by the byte/record
   * intervals below; every phase change and every final value is delivered.
   */
  onProgress?: (progress: CatalogRefreshProgress) => void;
  progressByteInterval?: number;
  progressRecordInterval?: number;
  /** Price history file; defaults beside the main database, and is skipped for in-memory databases. */
  priceHistoryPath?: string;
}

export interface CatalogRefreshReport {
  outcome: "unchanged" | "cached-restage" | "network-refresh";
  bulkItem: ScryfallBulkItem;
  rawArchivePath: string | null;
  staging: StagedCatalogReport | null;
  activation: CatalogActivationReport;
  /** Absent when capture is off; `error` is set when it failed after a successful activation. */
  priceHistory?: PriceCaptureReport | { status: "failed"; error: string };
}

interface ActiveCatalogSnapshot {
  id: string;
  provider_updated_at: string | null;
  provider_updated_state: string;
  content_sha256: string;
  source_schema: string;
}

export async function refreshScryfallCatalog(options: RefreshScryfallCatalogOptions): Promise<CatalogRefreshReport> {
  try {
    return await runScryfallCatalogRefresh(options);
  } catch (error) {
    // The refresh status is this message: one plain sentence with the cause kept for logs.
    if (!isStorageFullError(error)) throw error;
    throw Object.assign(new Error("Your disk is full; nothing was changed"), { cause: error });
  }
}

function isStorageFullError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === "SQLITE_FULL" ||
    code === "ENOSPC" ||
    (typeof message === "string" && message.includes("database or disk is full"))
  );
}

async function runScryfallCatalogRefresh(options: RefreshScryfallCatalogOptions): Promise<CatalogRefreshReport> {
  const client = options.client ?? new ScryfallClient();
  const clock = options.now ?? (() => new Date());
  const report = options.onProgress;
  // A phase is announced exactly once when it begins, and each phase keeps its own
  // start time so the browser can show a truthful elapsed time for the current
  // step. Nothing here derives a percentage, a weight, or an estimate: the only
  // counter with a real total is download bytes, measured against the size the
  // provider declared during discovery.
  let phase: CatalogRefreshPhase | undefined;
  let phaseStartedAt = "";
  const publish = (next: CatalogRefreshPhase, counter?: CatalogRefreshCounter): void => {
    if (!report) return;
    const at = clock().toISOString();
    if (next !== phase) {
      phase = next;
      phaseStartedAt = at;
    }
    report({ phase: next, phaseStartedAt, lastProgressAt: at, ...(counter ? { counter } : {}) });
  };

  options.signal?.throwIfAborted();
  publish("discovering");
  const bulkItem = await client.discoverAllCards(options.signal);
  options.signal?.throwIfAborted();

  const active = readActiveSnapshot(options.main);
  if (
    active &&
    !knownNormalizationVersion(active.source_schema, "scryfall-card-object-v", SCRYFALL_CATALOG_SOURCE_SCHEMA)
  ) {
    throw new Error("Unsupported active catalog normalization version.");
  }
  const providerDataMatches =
    active?.provider_updated_state === "known" && active.provider_updated_at === bulkItem.updated_at;
  if (active && providerDataMatches && activeSnapshotIsReusable(options.main, active)) {
    return {
      outcome: "unchanged",
      bulkItem,
      rawArchivePath: null,
      staging: null,
      activation: activeActivationReport(options.main, active),
    };
  }

  let cachedArchive: { path: string; sha256: string } | undefined;
  if (active && providerDataMatches) {
    const candidate = join(options.workingDirectory, "raw", `${active.content_sha256}.jsonl.gz`);
    if (await archiveMatches(candidate, active.content_sha256, bulkItem.compressed_size, options.signal)) {
      cachedArchive = { path: candidate, sha256: active.content_sha256 };
    }
  }

  await mkdir(options.workingDirectory, { recursive: true });
  const runDirectory = await mkdtemp(join(options.workingDirectory, "refresh-"));
  try {
    let rawArchivePath: string;
    let compressedSha256: string;
    let outcome: CatalogRefreshReport["outcome"];
    if (cachedArchive) {
      rawArchivePath = cachedArchive.path;
      compressedSha256 = cachedArchive.sha256;
      outcome = "cached-restage";
    } else {
      publish("downloading");
      const downloaded = await downloadBulkFile(client, bulkItem, join(runDirectory, "all-cards.jsonl.gz"), {
        maximumBytes: options.maximumDownloadBytes,
        signal: options.signal,
        progressByteInterval: options.progressByteInterval,
        onProgress: (completed, total) =>
          publish("downloading", {
            completed,
            ...(completed <= total ? { total } : {}),
            unit: "bytes",
          }),
      });
      const rawArchiveDirectory = join(options.workingDirectory, "raw");
      publish("archiving");
      await mkdir(rawArchiveDirectory, { recursive: true });
      rawArchivePath = join(rawArchiveDirectory, `${downloaded.sha256}.jsonl.gz`);
      await archiveByHash(downloaded.path, rawArchivePath, downloaded.sha256);
      compressedSha256 = downloaded.sha256;
      outcome = "network-refresh";
    }

    publish("staging");
    const retrievedAt = clock().toISOString();
    const staging = await stageScryfallCatalog({
      compressedFilePath: rawArchivePath,
      compressedSha256,
      stagingDatabasePath: join(runDirectory, "catalog-staging.sqlite"),
      bulkItem,
      retrievedAt,
      minimumRecords: options.minimumRecords ?? 100_000,
      batchSize: options.batchSize,
      maximumLineBytes: options.maximumLineBytes,
      maximumUncompressedBytes: options.maximumUncompressedBytes,
      signal: options.signal,
      progressRecordInterval: options.progressRecordInterval,
      // The feed carries no record total, so this is a count without a total.
      onProgress: (records) => publish("staging", { completed: records, unit: "records" }),
      onValidating: () => publish("validating"),
    });
    options.signal?.throwIfAborted();
    publish("activating");
    const activation = activateStagedCatalog(options.main, staging.stagingDatabasePath, {
      signal: options.signal,
    });
    await retireSupersededArchives(rawArchivePath);
    const priceHistory = capturePrices(options.main, options.priceHistoryPath, {
      stagingDatabasePath: staging.stagingDatabasePath,
      day: bulkItem.updated_at.slice(0, 10),
      capturedAt: retrievedAt,
      sourceSnapshotId: activation.snapshotId,
    });
    return { outcome, bulkItem, rawArchivePath, staging, activation, ...(priceHistory ? { priceHistory } : {}) };
  } finally {
    await rm(runDirectory, { recursive: true, force: true });
  }
}

// Runs after activation, so a capture problem is reported and never fails a refresh that already succeeded.
function capturePrices(
  main: DatabaseConnection,
  path: string | undefined,
  input: { stagingDatabasePath: string; day: string; capturedAt: string; sourceSnapshotId: string },
): CatalogRefreshReport["priceHistory"] {
  const target = path ?? defaultPriceHistoryPath(main);
  if (!target) return undefined;
  try {
    const history = openPriceHistory(target);
    try {
      return capturePriceHistoryFromStaging(history, input.stagingDatabasePath, input);
    } finally {
      history.close();
    }
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : "Price history capture failed." };
  }
}

function readActiveSnapshot(main: DatabaseConnection): ActiveCatalogSnapshot | undefined {
  return main.sqlite
    .prepare(`
    SELECT id, provider_updated_at, provider_updated_state, content_sha256, source_schema
    FROM source_snapshots
    WHERE provider=? AND feed=? AND status='active'
  `)
    .get(SCRYFALL_CATALOG_PROVIDER, SCRYFALL_ALL_CARDS_FEED) as ActiveCatalogSnapshot | undefined;
}

function activeSnapshotIsReusable(main: DatabaseConnection, active: ActiveCatalogSnapshot): boolean {
  if (getSchemaVersion(main) !== CURRENT_SCHEMA_VERSION || active.source_schema !== SCRYFALL_CATALOG_SOURCE_SCHEMA)
    return false;
  const row = main.sqlite
    .prepare(`
    SELECT manifest.schema_version schemaVersion, manifest.fact_count factCount,
      (SELECT count(*) FROM commander_catalog_facts facts WHERE facts.source_snapshot_id=manifest.source_snapshot_id) actualFacts,
      (SELECT count(*) FROM oracle_cards cards WHERE cards.source_snapshot_id=manifest.source_snapshot_id) oracleCards
    FROM commander_catalog_fact_snapshots manifest
    WHERE manifest.source_snapshot_id=?
  `)
    .get(active.id) as
    | {
        schemaVersion: number;
        factCount: number;
        actualFacts: number;
        oracleCards: number;
      }
    | undefined;
  return (
    row !== undefined &&
    row.schemaVersion === COMMANDER_CATALOG_FACT_SCHEMA_VERSION &&
    row.factCount > 0 &&
    row.factCount === row.actualFacts &&
    row.factCount === row.oracleCards
  );
}

function activeActivationReport(main: DatabaseConnection, active: ActiveCatalogSnapshot): CatalogActivationReport {
  const count = (table: string, predicate = "source_snapshot_id=?"): number =>
    (main.sqlite.prepare(`SELECT count(*) count FROM ${table} WHERE ${predicate}`).get(active.id) as { count: number })
      .count;
  return {
    snapshotId: active.id,
    contentSha256: active.content_sha256,
    oracleCards: count("oracle_cards"),
    printings: count("printings"),
    priceObservations: count("price_observations"),
    printingImages: count("printing_images"),
    printingTextFaces: count("printing_face_facts"),
    commanderLegalityFacts: count("commander_catalog_facts"),
    relatedParts: count("card_relations"),
    unresolvedRelatedParts: count("card_relations", "source_snapshot_id=? AND resolution_state='unresolved'"),
    reusedActiveSnapshot: true,
    timings: [],
    maintenance: { checkpoint: "not-run" },
  };
}

// The activated archive is the only one a rebuild needs; older hashes are regenerable downloads.
async function retireSupersededArchives(activeArchivePath: string): Promise<void> {
  const directory = dirname(activeArchivePath);
  try {
    for (const name of await readdir(directory)) {
      if (/^[0-9a-f]{64}\.jsonl\.gz$/.test(name) && join(directory, name) !== activeArchivePath) {
        await rm(join(directory, name), { force: true }).catch(() => undefined);
      }
    }
  } catch {
    // A failed cleanup must not fail a refresh that already activated; the next refresh retries.
  }
}

async function archiveMatches(
  path: string,
  expectedSha256: string,
  expectedBytes: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    signal?.throwIfAborted();
    if ((await stat(path)).size !== expectedBytes) return false;
    const actualSha256 = await sha256File(path);
    signal?.throwIfAborted();
    return actualSha256 === expectedSha256;
  } catch (error) {
    if (signal?.aborted) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return false;
  }
}

async function archiveByHash(sourcePath: string, archivePath: string, expectedSha256: string): Promise<void> {
  try {
    await link(sourcePath, archivePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await sha256File(archivePath)) !== expectedSha256) {
      await rm(archivePath, { force: true });
      await link(sourcePath, archivePath);
    }
  }
}
