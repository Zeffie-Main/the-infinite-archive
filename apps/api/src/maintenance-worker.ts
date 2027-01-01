import { parentPort, workerData } from "node:worker_threads";
import { createVerifiedBackup, openDatabase, refreshScryfallCatalog, refreshCommanderFacts } from "@mtg-tool/data";
import type { MaintenanceWorkerMessage } from "./maintenance-protocol.js";
import type { MaintenanceJob } from "./maintenance.js";

const job = workerData as MaintenanceJob;
const abort = new AbortController();
// The API process sends exactly one message to a running job: the cancel request
// (`MAINTENANCE_CANCEL_MESSAGE` in maintenance-protocol.ts). It is recognized by
// its arrival rather than by importing the constant, because Node loads this
// worker as plain JavaScript and it must not depend on the API module graph.
// The types below are erased at runtime, so nothing else is imported either.
parentPort!.on("message", () => abort.abort());

const connection = openDatabase(job.databasePath, { fileMustExist: true });
try {
  const result =
    job.kind === "backup"
      ? await createVerifiedBackup(connection, job.backupPath)
      : await (job.kind === "rules-data" ? refreshCommanderFacts : refreshScryfallCatalog)({
          main: connection,
          workingDirectory: job.workingDirectory,
          signal: abort.signal,
          // Measured in the data pipeline, re-validated by the API process, and
          // reported to the browser only as the phases and counters it actually has.
          onProgress: (progress) => {
            const message: MaintenanceWorkerMessage = { kind: "progress", progress };
            parentPort!.postMessage(message);
          },
        });
  const message: MaintenanceWorkerMessage = { kind: "result", result };
  parentPort!.postMessage(message);
} catch (error) {
  const message: MaintenanceWorkerMessage = {
    kind: "error",
    error: error instanceof Error ? error.message : "Background operation failed.",
  };
  parentPort!.postMessage(message);
} finally {
  connection.close();
  parentPort!.close();
}
