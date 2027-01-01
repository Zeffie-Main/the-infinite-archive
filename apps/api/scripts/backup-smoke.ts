import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Explicit local acceptance operation: creates one complete backup; never refreshes a provider.
const base = "http://127.0.0.1:4310";
const json = async (path: string) => {
  const response = await fetch(`${base}${path}`);
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
};
const before = await json("/api/collection");
const health = await json("/api/health");
const started = performance.now();
const response = await fetch(`${base}/api/system/backup`, {
  method: "POST", headers: { origin: base, "content-type": "application/json", "x-mtg-tool-write-token": health.writeToken }, body: "{}",
});
assert.equal(response.status, 202);
const acknowledgementMs = performance.now() - started;
console.log("Backup started; measuring local-service responses while verification runs...");
const latencies: number[] = [];
let backup;
do {
  const begin = performance.now();
  await json("/api/health");
  latencies.push(performance.now() - begin);
  backup = (await json("/api/system/backup/status")).backup;
  if (backup.state === "running") await setTimeout(500);
  assert(performance.now() - started < 120000, "Backup exceeded two-minute acceptance deadline.");
} while (backup.state === "running");
assert.equal(backup.state, "succeeded", backup.error);
const after = await json("/api/collection");
assert.equal(after.activeSnapshotId, before.activeSnapshotId);
assert.equal(after.totalLots, before.totalLots);
assert.equal(after.totalQuantity, before.totalQuantity);
latencies.sort((a, b) => a - b);
const report = {
  checkedAt: new Date().toISOString(), backup,
  acknowledgementMs: Number(acknowledgementMs.toFixed(3)),
  durationMs: Number((performance.now() - started).toFixed(3)),
  responseSamples: latencies.length,
  healthP95Ms: Number(latencies[Math.ceil(latencies.length * 0.95) - 1]!.toFixed(3)),
  healthMaximumMs: Number(latencies.at(-1)!.toFixed(3)),
  collectionUnchanged: true,
};
await writeFile(fileURLToPath(new URL("../../../.local/p1-12-backup-smoke.json", import.meta.url)), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
assert(report.healthMaximumMs < 1000, "Local service was unresponsive during backup.");
