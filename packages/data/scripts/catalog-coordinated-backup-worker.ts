// Test-only native child-process failure witness; no production command registration.

import { openSyntheticActivationStore, type SyntheticActivationStore } from "./catalog-activation-coordinator.js";
import { acquireSyntheticCatalogLease, createSyntheticCoordinatedBackup, restoreSyntheticCoordinatedBundle } from "./catalog-coordinated-backup.js";

const [mode, input, destination, stage] = process.argv.slice(2);
if (mode === "lease") {
  const handle = JSON.parse(input!) as SyntheticActivationStore;
  openSyntheticActivationStore(handle, true).close();
  const lease = acquireSyntheticCatalogLease(handle);
  process.stdout.write("LEASE_READY\n");
  process.on("SIGTERM", () => { lease.release(); process.exit(0); });
  setInterval(() => {}, 1000);
} else if (mode === "backup") {
  await createSyntheticCoordinatedBackup(JSON.parse(input!) as SyntheticActivationStore, destination!, point => {
    if (point === stage) process.exit(86);
  });
} else if (mode === "restore") {
  await restoreSyntheticCoordinatedBundle(input!, destination!, point => {
    if (point === stage) process.exit(86);
  });
} else throw new Error("Expected a synthetic test witness mode");
