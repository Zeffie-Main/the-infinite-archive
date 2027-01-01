// Offline test instrumentation only; the operator CLI has no fault switches.
import assert from "node:assert/strict";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
const [verifiedBackupPath, destinationDirectory, boundary] = process.argv.slice(2);
assert(verifiedBackupPath && destinationDirectory && boundary);
await convertVerifiedCatalogBackup({ verifiedBackupPath, destinationDirectory, batchSize: 1,
  fault: point => { if (point === boundary) process.exit(73); } });
throw Error("Requested process-exit boundary was never reached");
