import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, link } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogRefreshProgress, CatalogRefreshPhase, CatalogRefreshCounter } from "@mtg-tool/shared";
import { sourceSnapshotRefSchema } from "@mtg-tool/shared";
import { sha256File, assertDatabaseIntegrity } from "./backup.js";
import { knownNormalizationVersion } from "./catalog-source.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { readGzipJsonLines } from "./gzip-jsonl.js";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";
import { ScryfallClient, downloadBulkFile, scryfallBulkItemSchema, type ScryfallBulkItem } from "./scryfall-client.js";
import {
  COMMANDER_FACTS_SOURCE_SCHEMA,
  activeCommanderFactsRow,
  independentCommanderFactsSnapshot,
  hasCommanderFactsSchema,
  parseIndependentCommanderFact,
} from "./commander-facts-store.js";

export interface RefreshCommanderFactsOptions {
  main: DatabaseConnection;
  workingDirectory: string;
  client?: ScryfallClient;
  signal?: AbortSignal;
  minimumRecords?: number;
  maximumDownloadBytes?: number;
  maximumLineBytes?: number;
  maximumUncompressedBytes?: number;
  now?: () => Date;
  onProgress?: (progress: CatalogRefreshProgress) => void;
  /** Explicit reviewed local input, used by production composition owners and offline rehearsals. */
  archive?: { path: string; sha256: string; bulkItem: ScryfallBulkItem };
  /** Production owner rechecks its healthy selection inside the activation transaction. */
  beforeActivation?: () => void;
}
export interface CommanderFactsRefreshReport {
  snapshotId: string;
  reusedActiveSnapshot: boolean;
  factCount: number;
  outcome: "unchanged" | "cached-restage" | "network-refresh";
}

/** Printing- and price-independent refresh. Only a complete, validated feed may move the facts head. */
export async function refreshCommanderFacts(
  options: RefreshCommanderFactsOptions,
): Promise<CommanderFactsRefreshReport> {
  if (!hasCommanderFactsSchema(options.main))
    throw new Error("Independent rules-data storage requires the reviewed schema migration.");
  const client = options.client ?? new ScryfallClient();
  const clock = options.now ?? (() => new Date());
  let phase: CatalogRefreshPhase | undefined;
  let phaseStartedAt = "";
  const publish = (next: CatalogRefreshPhase, counter?: CatalogRefreshCounter) => {
    const at = clock().toISOString();
    if (next !== phase) {
      phase = next;
      phaseStartedAt = at;
    }
    options.onProgress?.({ phase: next, phaseStartedAt, lastProgressAt: at, ...(counter ? { counter } : {}) });
  };
  options.signal?.throwIfAborted();
  publish("discovering");
  const bulk = options.archive
    ? scryfallBulkItemSchema.parse(options.archive.bulkItem)
    : await client.discoverOracleCards(options.signal);
  if (bulk.type !== "oracle_cards") throw new Error("Independent Commander facts require the oracle_cards feed.");
  if (
    options.archive &&
    ((await stat(options.archive.path)).size !== bulk.compressed_size ||
      (await sha256File(options.archive.path)) !== options.archive.sha256)
  )
    throw new Error("Reviewed Oracle archive hash or size changed.");
  const active = activeCommanderFactsRow(options.main);
  if (
    active &&
    !knownNormalizationVersion(active.source_schema, "scryfall-oracle-cards-commander-v", COMMANDER_FACTS_SOURCE_SCHEMA)
  ) {
    throw new Error("Unsupported active Commander facts normalization version.");
  }
  const available = independentCommanderFactsSnapshot(options.main);
  if (
    active?.provider_updated_at === bulk.updated_at &&
    active.provider === "scryfall" &&
    active.feed === "oracle_cards" &&
    available.state === "available"
  ) {
    // Validate payloads too: a matching provider time cannot bless corrupt local facts.
    let valid = true;
    try {
      for (const row of options.main.sqlite
        .prepare("SELECT * FROM commander_facts WHERE source_snapshot_id=?")
        .iterate(active.id) as Iterable<{ oracle_id: string; facts_json: string }>) {
        options.signal?.throwIfAborted();
        parseIndependentCommanderFact(row, active.id);
      }
    } catch {
      options.signal?.throwIfAborted();
      valid = false;
    }
    if (valid && (!options.archive || options.archive.sha256 === active.content_sha256))
      return { snapshotId: active.id, reusedActiveSnapshot: true, factCount: active.fact_count, outcome: "unchanged" };
  }
  await mkdir(options.workingDirectory, { recursive: true });
  const run = await mkdtemp(join(options.workingDirectory, "commander-facts-"));
  let staged: DatabaseConnection | undefined;
  try {
    let archive: string | undefined = options.archive?.path;
    let hash = options.archive?.sha256 ?? active?.content_sha256;
    let outcome: CommanderFactsRefreshReport["outcome"] = options.archive ? "cached-restage" : "network-refresh";
    if (!archive && active?.provider_updated_at === bulk.updated_at && hash) {
      const path = join(options.workingDirectory, "rules-raw", `${hash}.jsonl.gz`);
      try {
        if ((await stat(path)).size === bulk.compressed_size && (await sha256File(path)) === hash) {
          archive = path;
          outcome = "cached-restage";
        }
      } catch {
        /* Missing cache requires a new verified download. */
      }
    }
    if (!archive) {
      publish("downloading");
      const downloaded = await downloadBulkFile(client, bulk, join(run, "oracle-cards.jsonl.gz"), {
        signal: options.signal,
        maximumBytes: options.maximumDownloadBytes,
        onProgress: (completed, total) => publish("downloading", { unit: "bytes", completed, total }),
      });
      hash = downloaded.sha256;
      await mkdir(join(options.workingDirectory, "rules-raw"), { recursive: true });
      archive = join(options.workingDirectory, "rules-raw", `${hash}.jsonl.gz`);
      try {
        await link(downloaded.path, archive);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await sha256File(archive)) !== hash) throw new Error("Rules archive cache hash differs.");
      }
    }
    if (!hash) throw new Error("Rules archive has no verified hash.");
    const snapshotId = randomUUID();
    const retrievedAt = clock().toISOString();
    const source = sourceSnapshotRefSchema.parse({
      schemaVersion: 1,
      snapshotId,
      provider: "scryfall",
      feed: "oracle_cards",
      providerUpdatedAt: { state: "known", value: bulk.updated_at },
      retrievedAt,
      contentSha256: hash,
      sourceSchema: COMMANDER_FACTS_SOURCE_SCHEMA,
    });
    staged = openDatabase(join(run, "facts.sqlite"));
    // Staging has no catalog, printing, price, or user tables.
    staged.sqlite.exec(
      "CREATE TABLE staged_facts(oracle_id TEXT PRIMARY KEY,english_name TEXT NOT NULL,facts_json TEXT NOT NULL)",
    );
    const insert = staged.sqlite.prepare("INSERT INTO staged_facts VALUES(?,?,?)");
    const batch: [string, string, string][] = [];
    const flush = staged.sqlite.transaction(() => {
      for (const row of batch) insert.run(...row);
      batch.length = 0;
    });
    let count = 0;
    publish("staging");
    for await (const line of readGzipJsonLines(archive, options)) {
      options.signal?.throwIfAborted();
      const input = JSON.parse(line.text);
      const facts = normalizeScryfallCommanderCatalogFacts(input, source);
      if (!facts && ["token", "double_faced_token", "emblem", "art_series"].includes(input.layout)) continue;
      if (!facts) throw new Error(`Oracle feed record ${line.lineNumber} has no Oracle identity.`);
      batch.push([facts.oracleId, facts.englishName, JSON.stringify(facts)]);
      count++;
      if (count % 5000 === 0) {
        flush();
        publish("staging", { unit: "records", completed: count });
      }
    }
    flush();
    if (count < (options.minimumRecords ?? 10_000)) throw new Error(`Oracle feed is incomplete: ${count} facts.`);
    publish("validating", { unit: "records", completed: count });
    assertDatabaseIntegrity(staged.sqlite);
    for (const row of staged.sqlite.prepare("SELECT * FROM staged_facts").iterate() as Iterable<{
      oracle_id: string;
      facts_json: string;
    }>)
      parseIndependentCommanderFact(row, snapshotId);
    if ((await sha256File(archive)) !== hash) throw new Error("Rules archive changed during staging.");
    options.signal?.throwIfAborted();
    publish("activating");
    const stage = staged;
    options.main.sqlite
      .transaction(() => {
        options.signal?.throwIfAborted();
        options.beforeActivation?.();
        // Refuse a concurrent external head change rather than overwrite its result.
        if (activeCommanderFactsRow(options.main)?.id !== active?.id)
          throw new Error("Rules facts changed during refresh; retry.");
        options.main.sqlite
          .prepare("UPDATE commander_fact_snapshots SET status='superseded' WHERE status='active'")
          .run();
        options.main.sqlite
          .prepare("INSERT INTO commander_fact_snapshots VALUES(?,?,?,?,?,?,?,1,?,'active')")
          .run(
            snapshotId,
            "scryfall",
            "oracle_cards",
            bulk.updated_at,
            retrievedAt,
            hash,
            COMMANDER_FACTS_SOURCE_SCHEMA,
            count,
          );
        const write = options.main.sqlite.prepare("INSERT INTO commander_facts VALUES(?,?,?,1,?)");
        for (const row of stage.sqlite.prepare("SELECT * FROM staged_facts ORDER BY oracle_id").iterate() as Iterable<{
          oracle_id: string;
          english_name: string;
          facts_json: string;
        }>) {
          options.signal?.throwIfAborted();
          write.run(snapshotId, row.oracle_id, row.english_name, row.facts_json);
        }
      })
      .immediate();
    return { snapshotId, reusedActiveSnapshot: false, factCount: count, outcome };
  } finally {
    staged?.close();
    await rm(run, { recursive: true, force: true });
  }
}
