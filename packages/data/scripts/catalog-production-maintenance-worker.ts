import { parentPort, workerData } from "node:worker_threads";
import { conversionCapacityDetailsSchema } from "../src/conversion-capacity.js";
import {
  adoptCatalogStartupValidationProof,
  type CatalogStartupValidationProof,
} from "../src/catalog-reference-control.js";
import { executeProductionMaintenanceJob, type ProductionMaintenanceJob } from "./catalog-production-maintenance.js";

const abort = new AbortController();
parentPort!.on("message", (message) => {
  if (message === "cancel") abort.abort();
});
try {
  const job = workerData.job as ProductionMaintenanceJob;
  const startupValidation = adoptCatalogStartupValidationProof(
    workerData.startupValidation as CatalogStartupValidationProof | undefined,
  );
  if (startupValidation) job.handle.startupValidation = startupValidation;
  const result = await executeProductionMaintenanceJob(job, {
    signal: abort.signal,
    verifiedCatalogKeys: workerData.verifiedCatalogKeys as readonly string[] | undefined,
    onProgress: (progress) => parentPort!.postMessage({ kind: "progress", progress }),
    onPerformanceStage: (stage, milliseconds) => parentPort!.postMessage({ kind: "performance", stage, milliseconds }),
  });
  parentPort!.postMessage({ kind: "result", result });
} catch (error) {
  // Carry only validated capacity metadata, never arbitrary error objects.
  const capacity =
    error && typeof error === "object" && "capacity" in error
      ? conversionCapacityDetailsSchema.safeParse(error.capacity)
      : undefined;
  parentPort!.postMessage({
    kind: "error",
    error: error instanceof Error ? error.message : "Production worker failed",
    activationCommitted: !!(
      error &&
      typeof error === "object" &&
      "activationCommitted" in error &&
      error.activationCommitted
    ),
    ...(capacity?.success ? { capacity: capacity.data } : {}),
  });
} finally {
  parentPort!.close();
}
