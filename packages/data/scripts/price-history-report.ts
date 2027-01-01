import { resolve } from "node:path";
import { openDatabase } from "../src/database.js";
import { reportPriceHistoryFootprint } from "../src/price-history-maintenance.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { loadRestoredSyntheticActivationStore } from "./catalog-coordinated-backup.js";

const databaseArgument = process.argv[2];
if (!databaseArgument) {
  throw new Error(
    "Usage: pnpm --filter @mtg-tool/data price-history:report <database.sqlite> | --synthetic-store <restored-store-directory>",
  );
}

if (databaseArgument === "--synthetic-store") {
  const directory = process.argv[3];
  if (!directory || process.argv.length !== 4) throw new Error("Expected one restored synthetic store directory");
  const handle = await loadRestoredSyntheticActivationStore(resolve(directory));
  const lease = await createSyntheticCatalogReadStore(handle).acquire();
  try {
    const { generationId, dependencySetId, activationSequence, referenceEpoch, sourceSnapshotId, retainedGenerationIds } = lease;
    console.log(JSON.stringify({ context: { generationId, dependencySetId, activationSequence, referenceEpoch,
      sourceSnapshotId, retainedGenerationIds }, report: reportPriceHistoryFootprint(lease.connection) }, null, 2));
  } finally { lease.release(); }
} else {
  if (process.argv.length !== 3) throw new Error("Expected one legacy database pathname");
  const connection = openDatabase(resolve(databaseArgument), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    console.log(JSON.stringify(reportPriceHistoryFootprint(connection), null, 2));
  } finally { connection.close(); }
}
