// Authored format experiment only; accepts no private input or destination path.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, openSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { beginArtifact, finishArtifact, maintainArtifacts, projectRoot } from "./artifacts.mjs";
import { iterateEvidence, migrateEvidence } from "./catalog-evidence-codec.mjs";

const args = process.argv.slice(2);
assert(!args.length || (args.length === 2 && args[0] === "--keys"), "Usage: benchmark:catalog-evidence [--keys 32768]");
const keys = Number(args[1] || 32768);
assert(Number.isSafeInteger(keys) && keys >= 256 && keys <= 100000, "Authored keys per set must be 256..100000");
const setCount = 5,
  byteBudget = 768 * 1024 ** 2;
const directory = join(
  projectRoot,
  ".local/managed-artifacts",
  `ia89-evidence-${Date.now()}-${randomUUID().slice(0, 8)}`,
);
const artifact = await beginArtifact({
  root: projectRoot,
  path: directory,
  kind: "runtime-proof",
  group: "IA89-evidence-benchmark",
  gates: [],
  lifecycle: {
    ownerTicket: "IA-89",
    producer: "catalog-evidence-benchmark",
    purpose: "Measure exact ordered evidence compaction on authored fixtures",
    byteBudget,
    releaseWhen: "producer-closed",
  },
});
const report = {
  format: "ia89-authored-evidence-benchmark-v1",
  checkedAt: new Date().toISOString(),
  ownerTicket: "IA-89",
  currentNeed: "Compare a bounded representation before versioned production migration",
  smallestForm: "This compact summary; all generated databases void after producer closes",
  byteBudget,
  releaseEvent: "benchmark/independent equality verification ends",
  artifactId: artifact.id,
  scenarios: [],
  limits:
    "Authored keys/evidence only. No production/native authority, live migration, portable whole-app restore, private-data size prediction or cold-disk timing is claimed. Decoder must be fully exhausted before publication. SQLite temporary sort space is not measured.",
  node: process.version,
  platform: process.platform,
  architecture: process.arch,
};
let passed = false;
try {
  for (const scenario of ["identical-sets", "changing-generations"]) {
    const source = join(directory, `${scenario}-source.sqlite`),
      target = join(directory, `${scenario}-compact.sqlite`);
    const start = performance.now();
    createSource(source, scenario);
    const createdMs = performance.now() - start,
      sourceHash = await hashFile(source);
    const migration = migrateEvidence(source, target);
    const baseline = new DatabaseSync(source, { readOnly: true }),
      compact = new DatabaseSync(target, { readOnly: true });
    const verificationStart = performance.now();
    let verifiedRows = 0;
    try {
      assert.equal(compact.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.equal(compact.prepare("PRAGMA foreign_key_check").all().length, 0);
      for (const set of baseline.prepare("SELECT * FROM catalog_dependency_sets ORDER BY set_id").iterate()) {
        const stored = compact.prepare("SELECT * FROM catalog_dependency_sets WHERE set_id=?").get(set.set_id);
        assert.equal(stored.mappings_count, set.mappings_count);
        assert.equal(stored.mappings_sha256, set.mappings_sha256);
        const expected = baseline
          .prepare(
            "SELECT family,key_json,evidence_json FROM catalog_dependency_mappings WHERE set_id=? ORDER BY rowid",
          )
          .iterate(set.set_id);
        let count = 0;
        for (const tuple of iterateEvidence(compact, set.set_id)) {
          const next = expected.next();
          assert.equal(next.done, false);
          assert.deepEqual(tuple, [next.value.family, next.value.key_json, next.value.evidence_json]);
          count++;
          verifiedRows++;
        }
        assert.equal(expected.next().done, true);
        assert.equal(count, set.mappings_count);
      }
    } finally {
      baseline.close();
      compact.close();
    }
    assert.equal(await hashFile(source), sourceHash, "Authored source bytes changed");
    const verificationMs = performance.now() - verificationStart;
    const result = {
      scenario,
      keysPerSet: keys,
      sets: setCount,
      createdMs,
      ...migration,
      verifiedRows,
      verificationMs,
      exactTuplesAndOrder: true,
      sourceUnchanged: true,
      savedBytes: migration.sourceBytes - migration.destinationBytes,
      reductionPercent: 100 * (1 - migration.destinationBytes / migration.sourceBytes),
    };
    report.scenarios.push(result);
    console.log(JSON.stringify(result));
  }
  report.outputBytes = (
    await Promise.all(
      [
        "identical-sets-source.sqlite",
        "identical-sets-compact.sqlite",
        "changing-generations-source.sqlite",
        "changing-generations-compact.sqlite",
      ].map(async (name) => (await stat(join(directory, name))).size),
    )
  ).reduce((a, b) => a + b, 0);
  assert(report.outputBytes <= byteBudget, "Authored benchmark exceeded declared byte budget");
  report.status = "passed";
  passed = true;
} catch (error) {
  report.status = "failed";
  report.error = error.message;
  throw error;
} finally {
  const audit = join(projectRoot, ".local/storage-audit/ia89");
  await mkdir(audit, { recursive: true });
  const receipt = join(audit, `benchmark-${artifact.id}.json`);
  await writeFile(receipt, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  await finishArtifact(projectRoot, artifact.id, passed ? "passed" : "failed");
  const cleanup = await maintainArtifacts(projectRoot);
  if (cleanup.error || cleanup.results.some((item) => item.id === artifact.id && item.action === "blocked"))
    process.exitCode = 1;
  console.log(`Compact benchmark receipt: ${receipt}`);
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
async function hashFile(path) {
  const h = createHash("sha256");
  for await (const data of createReadStream(path)) h.update(data);
  return h.digest("hex");
}
function uuid(label) {
  const value = hash(`IA89 authored ${label}`);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}
function mapping(index, generation) {
  // Approximate family frequencies from aggregate registry counts, no real keys.
  const position = index / keys;
  const family =
    index < 11
      ? "source"
      : position < 0.35
        ? "finish"
        : position < 0.565
          ? "image"
          : position < 0.58
            ? "oracle"
            : position < 0.79
              ? "printing"
              : "printing-oracle";
  const printing = uuid(`printing ${index}`),
    oracle = uuid(`oracle ${index}`);
  const key =
    family === "source"
      ? [uuid(`source ${index}`)]
      : family === "oracle"
        ? [oracle]
        : family === "finish"
          ? [printing, ["nonfoil", "foil", "etched"][index % 3]]
          : family === "image"
            ? [printing, index % 2]
            : family === "printing-oracle"
              ? [printing, oracle]
              : [printing];
  return {
    family,
    key,
    generationId: uuid(`generation ${generation}`),
    sourceSnapshotId: uuid(`snapshot ${generation}`),
    reason: "current",
  };
}
function createSource(path, scenario) {
  closeSync(openSync(path, "wx"));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=DELETE; CREATE TABLE catalog_dependency_sets(set_id TEXT PRIMARY KEY,mappings_count INTEGER NOT NULL,mappings_sha256 TEXT NOT NULL);
      CREATE TABLE catalog_dependency_mappings(set_id TEXT NOT NULL REFERENCES catalog_dependency_sets(set_id),family TEXT NOT NULL,key_json TEXT NOT NULL,evidence_json TEXT NOT NULL,PRIMARY KEY(set_id,family,key_json)); BEGIN IMMEDIATE;`);
    const addSet = db.prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?)"),
      add = db.prepare("INSERT INTO catalog_dependency_mappings VALUES(?,?,?,?)"),
      seal = db.prepare("UPDATE catalog_dependency_sets SET mappings_sha256=? WHERE set_id=?");
    for (let set = 0; set < setCount; set++) {
      const id = uuid(`set ${set}`),
        digest = createHash("sha256");
      digest.update("[");
      addSet.run(id, keys, "pending");
      for (let index = 0; index < keys; index++) {
        const evidence = mapping(index, scenario === "identical-sets" ? 0 : set),
          text = JSON.stringify(evidence);
        if (index) digest.update(",");
        digest.update(text);
        add.run(id, evidence.family, JSON.stringify(evidence.key), text);
      }
      digest.update("]");
      seal.run(digest.digest("hex"), id);
    }
    db.exec("COMMIT;");
  } finally {
    db.close();
  }
}
