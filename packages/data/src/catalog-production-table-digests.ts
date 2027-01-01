import { Worker } from "node:worker_threads";
import { catalogSequencesSha256, catalogTableDigest, type CatalogRowDigest } from "./catalog-legacy-component.js";
import { openDatabase } from "./database.js";

/** Biggest tables first so the longest digests start at once; other tables follow in the order given. */
const heaviestFirst = [
  "printing_finishes",
  "printing_face_facts",
  "printing_images",
  "printing_name_aliases",
  "printings",
];

/**
 * The same per-table digests and sequence digest as `catalogTableDigest`/`catalogSequencesSha256`, computed by a small
 * worker pool. Only for an immutable file (closed, or held by the native guard): every worker opens its own read-only handle.
 */
export async function catalogDigestsParallel(
  uri: string,
  tables: readonly string[],
  workerCount = 4,
): Promise<{ rows: CatalogRowDigest[]; sequencesSha256: string }> {
  const sourceRuntime = import.meta.url.endsWith(".ts");
  const queue: ({ table: string } | { sequences: true })[] = [
    ...[...heaviestFirst.filter((t) => tables.includes(t)), ...tables.filter((t) => !heaviestFirst.includes(t))].map(
      (table) => ({ table }),
    ),
    { sequences: true },
  ];
  const digests = new Map<string, CatalogRowDigest>();
  let sequencesSha256 = "";
  const workers: Worker[] = [];
  const start = () => {
    const worker = new Worker(
      `const {workerData}=require('node:worker_threads');
      ${sourceRuntime ? "import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);})" : "import(workerData.entry)"}.catch(error=>{throw error;});`,
      {
        eval: true,
        ...(sourceRuntime ? {} : { execArgv: [] }),
        workerData: {
          entry: new URL(`./catalog-production-table-digest-worker.${sourceRuntime ? "ts" : "js"}`, import.meta.url)
            .href,
          uri,
        },
      },
    );
    workers.push(worker);
    return worker;
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(workerCount, queue.length) }, () => {
        const worker = start();
        return new Promise<void>((resolve, reject) => {
          const next = () => {
            const job = queue.shift();
            if (job) worker.postMessage(job);
            else {
              worker.postMessage(null);
              resolve();
            }
          };
          worker.on("message", (message: { digest?: CatalogRowDigest; sequences?: string; error?: string }) => {
            if (message.error !== undefined) return reject(new Error(message.error));
            if (message.digest) digests.set(message.digest.table, message.digest);
            else sequencesSha256 = message.sequences!;
            next();
          });
          worker.on("error", reject);
          worker.on("exit", (code) => reject(new Error(`Digest worker exited (${code}) without a result`)));
          next();
        });
      }),
    );
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  return { rows: tables.map((table) => digests.get(table)!), sequencesSha256 };
}

/** Same result without threads; used below a size where worker start-up costs more than it saves. */
export function catalogDigestsSerial(uri: string, tables: readonly string[]) {
  const connection = openDatabase(uri, { readonly: true, fileMustExist: true });
  try {
    return {
      rows: tables.map((table) => catalogTableDigest(connection.sqlite, table)),
      sequencesSha256: catalogSequencesSha256(connection.sqlite),
    };
  } finally {
    connection.close();
  }
}
