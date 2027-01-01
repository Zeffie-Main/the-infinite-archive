import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { CatalogVerificationProgress } from "@mtg-tool/shared";
import { assertDatabaseIntegrity } from "./backup.js";
import { assertLegacyCatalogDeepChecks, type LegacyCatalogReceipt } from "./catalog-legacy-component.js";
import type { CatalogDeepJob } from "./catalog-deep-verify.js";
import { inspectProductionCandidate } from "./catalog-production-candidate-schema.js";
import type { ProductionCandidateManifest } from "./catalog-production-candidate.js";
import { immutableCatalogUri } from "./catalog-verified-files.js";
import { openDatabase } from "./database.js";
import { lowerCatalogVerificationPriority } from "./catalog-file-guard.js";

const { path, request, sha256 } = workerData as { path: string; request: CatalogDeepJob; sha256: string };
const report = (progress: CatalogVerificationProgress) => parentPort!.postMessage({ progress });
const checking = (completed: number) => report({ phase: "checking", counter: { completed, unit: "records" } });

try {
  lowerCatalogVerificationPriority();
  const totalBytes = statSync(path).size;
  const hash = createHash("sha256");
  let readBytes = 0;
  let reportedBytes = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
    readBytes += chunk.length;
    if (readBytes - reportedBytes >= 16 * 1024 * 1024) {
      reportedBytes = readBytes;
      report({ phase: "hashing", counter: { completed: readBytes, total: totalBytes, unit: "bytes" } });
    }
    await delay(1);
  }
  report({ phase: "hashing", counter: { completed: readBytes, total: totalBytes, unit: "bytes" } });
  assert.equal(hash.digest("hex"), sha256, "Catalog hash mismatch");
  // The integrity pragma itself reports no count, so this phase stays explicitly unknown.
  report({ phase: "checking" });
  // The parent holds the native guard for the whole job, so the bytes cannot change under this connection.
  const connection = openDatabase(immutableCatalogUri(path), { readonly: true, fileMustExist: true });
  try {
    if (request.job === "legacy-catalog")
      assertLegacyCatalogDeepChecks(connection, (request.data as { receipt: LegacyCatalogReceipt }).receipt, checking);
    else if (request.job === "candidate-catalog") {
      const manifest = (request.data as { manifest: ProductionCandidateManifest }).manifest;
      assert.deepEqual(
        inspectProductionCandidate(
          connection,
          manifest.inspection.records,
          manifest.source.snapshotId,
          false,
          checking,
        ),
        manifest.inspection,
      );
    } else assertDatabaseIntegrity(connection.sqlite);
  } finally {
    connection.close();
  }
  parentPort!.postMessage({ ok: true });
} catch (error) {
  parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
