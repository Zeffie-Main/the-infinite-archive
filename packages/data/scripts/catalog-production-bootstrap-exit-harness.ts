// Authored offline process-exit instrumentation; no application selector or operator fault switch.
import assert from "node:assert/strict";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
const [conversionDirectory, destinationDirectory, boundary] = process.argv.slice(2);
assert(conversionDirectory && destinationDirectory && boundary);
await initializeProductionCatalogStore({ conversionDirectory, destinationDirectory,
  fault: point => { if (point === boundary) process.exit(73); } });
throw Error("Requested bootstrap process-exit boundary was never reached");
