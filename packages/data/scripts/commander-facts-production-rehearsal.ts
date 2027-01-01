import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { commanderFactsStatus, readIndependentCommanderFacts } from "../src/commander-facts-store.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { readProductionApplicationHandle, activateInitialProductionComposition, openProductionApplicationStores, readProductionRulesDataConfiguration } from "./catalog-production-application.js";
import { createProductionCompositionBackup, restoreProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(new URL("../../../.local/commander-facts-production/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  const original = openDatabase(await createMigrationFixture(root));
  const backup = join(root, "original.sqlite");
  try { await createVerifiedBackup(original, backup); } finally { original.close(); }
  const converted = join(root, "converted"), destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({ conversionDirectory: converted, destinationDirectory: destination, composition: true, commanderFacts: true, evidenceLayout: "legacy" });
  assert.equal(initial.controlFormat, "composition-facts-v1");
  const checkpoint = join(destination, "initialization.json");
  const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
  await activateInitialProductionComposition(handle);
  const rows = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const facts = [...new Map(rows.filter(row => row.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(row.layout)).map(row => [row.oracle_id, row])).values()];
  const archivePath = join(root, "oracle.gz"), bytes = gzipSync(facts.map(row => JSON.stringify(row)).join("\n") + "\n");
  await writeFile(archivePath, bytes);
  const configurationPath = join(root, "rules.json");
  await writeFile(configurationPath, JSON.stringify({ format: "mtg-tool-rules-data-configuration-v1", minimumRecords: 1, archive: { path: archivePath, sha256: await sha256File(archivePath), bulkItem: { id: "40000000-0000-4000-8000-000000000002", type: "oracle_cards", name: "Offline Oracle facts", updated_at: "2026-10-03T00:00:00Z", jsonl_download_uri: "https://data.scryfall.io/never-requested-oracle.gz", compressed_size: bytes.length } } }));
  await assert.rejects(readProductionRulesDataConfiguration(configurationPath, "0".repeat(64), handle), /hash changed/u);
  const configuration = await readProductionRulesDataConfiguration(configurationPath, await sha256File(configurationPath), handle);
  const stores = await openProductionApplicationStores(handle, undefined, configuration);
  let sourceSnapshotId: string, factSnapshotId: string;
  try {
    const before = await stores.maintenance.status();
    sourceSnapshotId = before.active!.snapshotId;
    assert.equal((await stores.maintenance.rulesStatus!()).supported, true);
    const result = await stores.maintenance.refreshRulesData!({});
    factSnapshotId = result.snapshotId;
    assert.equal(result.reusedActiveSnapshot, false);
    assert.equal((await stores.maintenance.refreshRulesData!({})).reusedActiveSnapshot, true);
    assert.equal((await stores.maintenance.status()).active!.snapshotId, sourceSnapshotId);
    const lease = await stores.reader.acquire();
    try {
      assert.equal(commanderFactsStatus(lease.connection).active!.snapshotId, factSnapshotId);
      assert.equal(readIndependentCommanderFacts(lease.connection, [facts[0].oracle_id]).state, "available");
    } finally { lease.release(); }
  } finally { stores.close(); }
  const bundle = join(root, "bundle"), restored = join(root, "restored");
  await createProductionCompositionBackup({ ...handle, destinationDirectory: bundle });
  await restoreProductionCompositionBackup({ ...handle, backupDirectory: bundle, destinationDirectory: restored });
  const restoreCheckpoint = join(restored, "restoration.json");
  assert.equal(JSON.parse(await readFile(restoreCheckpoint, "utf8")).controlFormat, "composition-facts-v1");
  const recovered = await openProductionApplicationStores(await readProductionApplicationHandle(restoreCheckpoint, await sha256File(restoreCheckpoint)));
  try {
    assert.equal((await recovered.maintenance.status()).active!.snapshotId, sourceSnapshotId!);
    assert.equal((await recovered.maintenance.rulesStatus!()).active!.snapshotId, factSnapshotId!);
    // A recovered store remains readable without silently configuring provider writes.
    assert.equal((await recovered.maintenance.rulesStatus!()).supported, false);
  } finally { recovered.close(); }
  console.log(JSON.stringify({ privateInputUsed: false, selectable: false, workerRefresh: true, immutableCatalogPreserved: true, independentBackupRestore: true }));
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  async function unseal(path: string) {
    unsealOwnedWindowsDirectory(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await unseal(child); else unsealOwnedWindowsFile(child);
    }
  }
  await unseal(root);
  await rm(root, { recursive: true, force: true });
}
