// The independent second build that proves the staged one: it reads the guarded archive itself and never sees the
// builder's rows. It runs in its own worker thread beside staging, or in the caller's thread for small archives.
import { lstat, rm } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { SourceSnapshotRef } from "@mtg-tool/shared";
import { experimentalStagingPrimitives as staging, type StagedNormalizedScryfallCard } from "../src/catalog-staging.js";
import { normalizeScryfallCommanderCatalogFacts } from "../src/commander-catalog-normalize.js";
import { openDatabase } from "../src/database.js";
import { readGzipJsonLines } from "../src/gzip-jsonl.js";
import { normalizeScryfallCard } from "../src/scryfall-normalize.js";
import { plainPath } from "./catalog-conversion-safety.js";
import { installProductionCandidateSchema } from "./catalog-production-candidate-schema.js";

export interface ReplayInput {
  archive: string;
  replayPath: string;
  source: SourceSnapshotRef;
  limits: { batchSize: number; maximumLineBytes: number; maximumUncompressedBytes: number };
}
export interface ReplayResult {
  records: number;
  milliseconds: number;
}

export async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** Rebuilds `replayPath` from the archive and closes it; the caller owns the archive guard for the whole call. */
export async function replayProductionCandidate(
  { archive, replayPath, source, limits }: ReplayInput,
  signal?: AbortSignal,
  onRecords?: (records: number) => void,
): Promise<ReplayResult> {
  const started = performance.now();
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = `${replayPath}${suffix}`;
    if (!(await absent(path))) {
      await plainPath(path, "file");
      await rm(path);
    }
  }
  const replay = openDatabase(replayPath);
  try {
    // The replay file is a throwaway copy that is deleted after comparison, so it needs no durability:
    // skipping the WAL and fsyncs and keeping a large page cache is what makes the second full write fast.
    replay.sqlite.pragma("journal_mode=OFF");
    replay.sqlite.pragma("synchronous=OFF");
    replay.sqlite.pragma("cache_size=-1048576");
    installProductionCandidateSchema(replay, false);
    // Lookup indexes nobody reads here are not built. UNIQUE and primary keys stay, and so does the price lookup:
    // the writer deletes (and foreign-key checks) price rows by printing.
    for (const name of replay.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND sql LIKE 'CREATE INDEX%'
        AND name<>'price_observations_lookup_idx'`)
      .pluck()
      .all() as string[])
      replay.sqlite.exec(`DROP INDEX "${name}"`);
    staging.insertStagingSnapshot(replay, source);
    const write = staging.createBatchWriter(replay),
      batch: StagedNormalizedScryfallCard[] = [];
    let records = 0;
    for await (const line of readGzipJsonLines(archive, { ...limits, signal })) {
      const raw: unknown = JSON.parse(line.text);
      batch.push({
        ...normalizeScryfallCard(raw, source),
        commanderLegalityProjection: normalizeScryfallCommanderCatalogFacts(raw, source) ?? undefined,
      });
      records++;
      if (batch.length === limits.batchSize) {
        write(batch);
        batch.length = 0;
        onRecords?.(records);
      }
    }
    if (batch.length) {
      write(batch);
      onRecords?.(records);
    }
    staging.resolveRelatedParts(replay);
    staging.finalizeCommanderCatalogFacts(replay, source.snapshotId);
    return { records, milliseconds: performance.now() - started };
  } finally {
    replay.close();
  }
}

export function startReplayWorker(input: ReplayInput, onRecords?: (records: number) => void) {
  const sourceRuntime = import.meta.url.endsWith(".ts");
  const worker = new Worker(
    `const {workerData}=require('node:worker_threads');
    ${sourceRuntime ? "import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);})" : "import(workerData.entry)"}.catch(error=>{throw error;});`,
    {
      eval: true,
      ...(sourceRuntime ? {} : { execArgv: [] }),
      workerData: { entry: import.meta.url, candidateReplay: input },
    },
  );
  let latestRecords = 0;
  const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
  const done = new Promise<ReplayResult>((resolve, reject) => {
    worker.on("message", (message: { records?: number; result?: ReplayResult; error?: unknown }) => {
      if (typeof message.records === "number") {
        latestRecords = message.records;
        try { onRecords?.(latestRecords); } catch { /* Diagnostic only. */ }
      } else if (message.result) resolve(message.result);
      else reject(message.error);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Replay worker exited (${code}) without a result`)));
  });
  return {
    done,
    latestRecords: () => latestRecords,
    /** Asks a running replay to stop and waits until its thread, and so its database, is gone. */
    async stop() {
      // Not terminate(): interrupting better-sqlite3 mid-call can abort the whole process.
      worker.postMessage("stop");
      await exited;
    },
  };
}

// The key is unique: the builder itself already runs inside the application's maintenance worker.
if (!isMainThread && workerData?.candidateReplay) {
  const stop = new AbortController();
  parentPort!.once("message", () => stop.abort(new Error("Candidate replay stopped")));
  void replayProductionCandidate(workerData.candidateReplay as ReplayInput, stop.signal, (records) => {
    parentPort!.postMessage({ records });
  })
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    )
    .then((message) => {
      parentPort!.postMessage(message);
      parentPort!.close();
    });
}
