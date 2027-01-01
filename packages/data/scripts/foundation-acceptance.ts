import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, statfs, writeFile } from "node:fs/promises";
import { cpus, platform, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  applyCollectionImport, assertDatabaseIntegrity, auditEvaluationDecks,
  exportCurrentCollectionCsv, getCollectionReviewPage, getCurrentCollectionLots,
  getSchemaVersion, openDatabase, previewCollectionImport, restoreVerifiedBackup,
  searchCatalog, sha256File,
  type CollectionImportCorrection, type CurrentCollectionLot, type DatabaseConnection,
} from "../src/index.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const sourcePath = process.argv[2];
const backupPath = process.argv[3];
if (!sourcePath || !backupPath) {
  throw new Error("Usage: foundation:acceptance <original CSV path> <verified backup path>. Uses the saved catalog only; writes an isolated restore and report under .local.");
}
const local = join(root, ".local");
await mkdir(local, { recursive: true });
const disk = await statfs(local);
assert(disk.bavail * disk.bsize > 6 * 1024 ** 3, "At least 6 GiB free space is required for the isolated recovery check.");
if (!existsSync(join(local, "catalog", "catalog.sqlite"))) throw new Error("Legacy acceptance catalog is absent. Use an explicitly prepared authored fixture; do not recreate retired private development copies for routine checks.");
const directory = await mkdtemp(join(local, "p1-12-acceptance-"));
const lifecycle = existsSync(join(root, ".git")) ? await import("../../../scripts/artifacts.mjs") : null;
const artifact = lifecycle ? await lifecycle.beginArtifact({ root, path: directory, kind: "foundation-restore", group: "foundation-acceptance", gates: [], dependencies: [resolve(backupPath)], adoptEmpty: true }) : null;
let artifactPassed = false;
const connection = openDatabase(join(local, "catalog", "catalog.sqlite"), { readonly: true, fileMustExist: true });
const namespace = "primary-collection";
const hashText = (value: string) => createHash("sha256").update(value).digest("hex");
const durations = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => Number(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!.toFixed(3));
  return { samples: values.length, p50: percentile(0.5), p95: percentile(0.95), maximum: percentile(1) };
};
function provenance(db: DatabaseConnection) {
  return db.sqlite.prepare(`SELECT row.row_ordinal, row.raw_values_json, row.resolution_json
    FROM collection_source_heads head
    JOIN collection_snapshots snapshot ON snapshot.id = head.active_snapshot_id
    JOIN import_rows row ON row.batch_id = snapshot.import_batch_id
    WHERE head.source_namespace = ? ORDER BY row.row_ordinal`).all(namespace) as Array<{
      row_ordinal: number; raw_values_json: string; resolution_json: string;
    }>;
}
function facts(lots: CurrentCollectionLot[]) {
  return lots.map(lot => JSON.stringify([
    lot.oracleId, lot.printingId, lot.finish, lot.condition, lot.language, lot.quantity,
    lot.purchasePriceAmount, lot.purchasePriceCurrency, lot.acquiredAt,
  ])).sort();
}
try {
  console.log("Checking the saved catalog, source hash, and active collection...");
  assertDatabaseIntegrity(connection.sqlite);
  const sourceHash = await sha256File(resolve(sourcePath));
  const profile = JSON.parse(await readFile(join(local, "every-card-profile.json"), "utf8"));
  assert.equal(sourceHash, profile.sha256, "Source changed since the inspected baseline; re-review the new export before acceptance.");
  const csv = await readFile(resolve(sourcePath), "utf8");
  const current = getCollectionReviewPage(connection, namespace);
  const savedLots = getCurrentCollectionLots(connection, namespace);
  const savedProvenance = provenance(connection);
  const corrections = savedProvenance.flatMap(row => {
    const saved = JSON.parse(row.resolution_json) as { correction?: CollectionImportCorrection };
    return saved.correction ? [saved.correction] : [];
  });
  assert.equal(current.totalLots, profile.rows);
  assert.equal(current.totalQuantity, profile.Quantity_summary.total);
  assert.equal(savedProvenance.length, current.totalLots);
  const originalPreview = previewCollectionImport(connection, csv);
  const previewTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const preview = previewCollectionImport(connection, csv, { corrections });
    previewTimes.push(performance.now() - start);
    assert.equal(preview.summary.matchedRows, current.totalLots);
    assert.equal(preview.summary.matchedQuantity, current.totalQuantity);
    assert.equal(preview.issues.filter(issue => issue.severity === "error").length, 0);
  }
  const exported = exportCurrentCollectionCsv(connection, namespace);
  const exportPreview = previewCollectionImport(connection, exported.content);
  assert.equal(exportPreview.issues.length, 0);
  assert.equal(exportPreview.summary.matchedQuantity, current.totalQuantity);
  const pageTimes = Array.from({ length: 20 }, (_, index) => {
    const start = performance.now();
    getCollectionReviewPage(connection, namespace, { offset: index * 60 });
    return performance.now() - start;
  });
  console.log("Measuring a warm full-catalog search pass across all evaluation names...");
  const audit = await auditEvaluationDecks(connection, join(root, "data", "evaluation-decks", "index.json"));
  assert.equal(audit.resolved, audit.totalNames);
  for (const entry of audit.entries) searchCatalog(connection, entry.name);
  const searchTimes = audit.entries.map(entry => {
    const start = performance.now();
    searchCatalog(connection, entry.name);
    return performance.now() - start;
  });
  console.log("Restoring the existing verified backup to a new isolated database...");
  const restorePath = join(directory, "restored.sqlite");
  const restoreStart = performance.now();
  const manifest = await restoreVerifiedBackup(resolve(backupPath), restorePath);
  const restoreMs = performance.now() - restoreStart;
  const restored = openDatabase(restorePath, { fileMustExist: true });
  try {
    assert.deepEqual(getCurrentCollectionLots(restored, namespace), savedLots);
    assert.deepEqual(provenance(restored), savedProvenance);
    const repeated = applyCollectionImport(restored, csv, {
      sourceNamespace: namespace, corrections, acknowledgeWarnings: true,
      expectedActiveSnapshotId: current.activeSnapshotId,
    });
    assert.equal(repeated.state, "applied");
    assert.equal(repeated.quantity, current.totalQuantity);
    const repeatedLots = getCurrentCollectionLots(restored, namespace);
    assert.equal(repeatedLots.length, savedLots.length * 2);
    assert.equal(
      repeatedLots.reduce((total, lot) => total + lot.quantity, 0),
      current.totalQuantity * 2,
    );
    const imported = applyCollectionImport(restored, exported.content, {
      sourceNamespace: "acceptance-round-trip", expectedActiveSnapshotId: null,
    });
    assert.equal(imported.quantity, current.totalQuantity);
    assert.deepEqual(facts(getCurrentCollectionLots(restored, "acceptance-round-trip")), facts(savedLots));
    assertDatabaseIntegrity(restored.sqlite);
  } finally {
    restored.close();
  }
  assert.equal(await sha256File(resolve(sourcePath)), sourceHash);
  assert.deepEqual(getCurrentCollectionLots(connection, namespace), savedLots);
  const catalog = connection.sqlite.prepare(`SELECT id, provider, feed, provider_updated_at, retrieved_at, content_sha256, source_schema
    FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' AND feed = 'all_cards'`).get();
  const count = (table: string) => (connection.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  const report = {
    checkedAt: new Date().toISOString(),
    machine: { platform: platform(), release: release(), architecture: process.arch, cpu: cpus()[0]?.model, logicalProcessors: cpus().length, memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(2)), node: process.version },
    schemaVersion: getSchemaVersion(connection), catalog,
    catalogCounts: { printings: count("printings"), images: count("printing_images"), relatedParts: count("card_relations") },
    evaluation: { names: audit.totalNames, resolved: audit.resolved },
    collection: { rows: current.totalLots, copies: current.totalQuantity, sourceHashUnchanged: true, originalReviewRows: originalPreview.summary.invalidRows + originalPreview.summary.unresolvedRows + originalPreview.summary.ambiguousRows, savedCorrections: corrections.length, exportIssues: exportPreview.issues.length, exportHash: hashText(exported.content), provenanceHash: hashText(JSON.stringify(savedProvenance)), exactRepeatedImport: "adds-again", exportRoundTrip: "all supported lot facts equal" },
    timingsMs: { warmSearch: durations(searchTimes), correctedImportPreview: durations(previewTimes), collectionPage: durations(pageTimes), verifiedRestore: Number(restoreMs.toFixed(3)) },
    recovery: { sourceBackup: resolve(backupPath), restoredPath: restorePath, schemaVersion: manifest.schemaVersion, verifiedHash: manifest.databaseSha256, originalLotsAndProvenanceEqual: true },
    gates: { warmSearchUnder300ms: durations(searchTimes).p95 < 300, importPreviewUnder5Seconds: Math.max(...previewTimes) < 5000, mainCollectionUnchanged: true },
  };
  await writeFile(join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify(report, null, 2));
  assert(Object.values(report.gates).every(Boolean), "A performance acceptance gate failed; see the saved report.");
  artifactPassed = true;
} finally {
  connection.close();
  if (lifecycle && artifact) {
    await lifecycle.finishArtifact(root, artifact.id, artifactPassed ? "passed" : "failed");
    await lifecycle.maintainArtifacts(root);
  }
}
