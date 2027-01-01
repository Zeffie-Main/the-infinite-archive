import { parentPort, workerData } from "node:worker_threads";
import { catalogSequencesSha256, catalogTableDigest } from "./catalog-legacy-component.js";
import { openDatabase } from "./database.js";

// Digest worker: owns one read-only handle on an immutable catalog file and answers table/sequence requests.
const connection = openDatabase(workerData.uri as string, { readonly: true, fileMustExist: true });
parentPort!.on("message", (message: { table: string } | { sequences: true } | null) => {
  if (message === null) {
    connection.close();
    parentPort!.close();
    return;
  }
  try {
    parentPort!.postMessage(
      "table" in message
        ? { digest: catalogTableDigest(connection.sqlite, message.table) }
        : { sequences: catalogSequencesSha256(connection.sqlite) },
    );
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});
