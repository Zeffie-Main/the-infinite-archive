import { parentPort, workerData } from "node:worker_threads";
import type { SyntheticMaintenanceJob } from "./catalog-application-maintenance.js";
import { refreshSyntheticApplicationCatalog } from "./catalog-application-refresh.js";
import { createSyntheticCoordinatedBackup } from "./catalog-coordinated-backup.js";

const job = workerData.job as SyntheticMaintenanceJob;
const abort = new AbortController();
parentPort!.on("message", message => { if (message === "cancel") abort.abort(); });
try {
  if (job.kind === "refresh") {
    const result = await refreshSyntheticApplicationCatalog(job.handle, job.configuration, {
      signal: abort.signal, onProgress: progress => parentPort!.postMessage({ kind: "progress", progress }),
    });
    parentPort!.postMessage({ kind: "result", result });
  } else if (job.kind === "backup") {
    const manifest = await createSyntheticCoordinatedBackup(job.handle, job.destination);
    const user = manifest.components.find(component => component.path === "user.sqlite")!;
    parentPort!.postMessage({ kind: "result", result: { backupPath: job.destination, databaseSha256: user.sha256,
      bundleFormat: manifest.format, bundleId: manifest.bundleId } });
  } else throw new Error("Unsupported coordinated worker job");
} catch (error) {
  parentPort!.postMessage({ kind: "error", error: error instanceof Error ? error.message : "Coordinated worker failed",
    activationCommitted: !!(error && typeof error === "object" && "activationCommitted" in error && error.activationCommitted) });
} finally { parentPort!.close(); }
