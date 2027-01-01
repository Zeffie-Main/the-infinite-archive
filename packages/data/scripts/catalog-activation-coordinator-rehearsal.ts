import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { sha256File } from "../src/backup.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import { readReferenceToken } from "./catalog-reference-epochs.js";
import { activateSyntheticCatalog, cancelSyntheticActivationJob, createSyntheticActivationStore,
  openSyntheticActivationStore, prepareSyntheticActivation, readHealthySyntheticSelection, readSyntheticActivationState,
  resolveSyntheticActivationSmoke, startSyntheticActivationJob } from "./catalog-activation-coordinator.js";

assert.equal(process.argv.length, 2, "Synthetic-only activation rehearsal accepts no database paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-activation-rehearsal-"));
try {
  const sourcePath = await createMigrationFixture(root);
  const sourceHash = await sha256File(sourcePath);
  await convertSyntheticSchema15Fixture({ path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  const bundleDirectory = join(root, "bundle");
  const bundle = await createSyntheticSplitBundle(join(root, "split"), bundleDirectory);
  const handle = await createSyntheticActivationStore(bundleDirectory, join(root, "store"));
  const candidate = await createDependencyGenerationFixture(root, "candidate");
  const firstConnection = openSyntheticActivationStore(handle);
  let initialPending;
  let initialReady;
  try {
    const first = await prepareSyntheticActivation(firstConnection, startSyntheticActivationJob(firstConnection),
      { bundleDirectory, candidate, retained: [], historicalFallbackOrder: ["legacy-baseline"] }, join(root, "first-set"));
    initialReady = first.ready;
    initialPending = await activateSyntheticCatalog(firstConnection, first.ready);
    assert.throws(() => firstConnection.exec("UPDATE inventory_lots SET quantity=8"), /gated/u);
  } finally { firstConnection.close(); }
  const db = openSyntheticActivationStore(handle);
  let finalState;
  let finalReference;
  let retainedComponents;
  try {
    assert.deepEqual(readSyntheticActivationState(db), initialPending.expected.activation);
    assert.equal(cancelSyntheticActivationJob(db, initialReady).outcome, "committed-pending-smoke");
    assert.equal((await resolveSyntheticActivationSmoke(db, initialPending.expected)).outcome, "healthy");
    db.exec("UPDATE inventory_lots SET quantity=8");
    const next = await createDependencyGenerationFixture(root, "next");
    const second = await prepareSyntheticActivation(db, startSyntheticActivationJob(db),
      { bundleDirectory, candidate: next, retained: [candidate], historicalFallbackOrder: ["candidate", "legacy-baseline"] },
      join(root, "second-set"));
    retainedComponents = second.prepared.dependencies.retainedGenerationIds;
    const pending = await activateSyntheticCatalog(db, second.ready);
    await writeFile(next.path, "synthetic smoke failure");
    assert.equal((await resolveSyntheticActivationSmoke(db, pending.expected)).outcome, "rolled-back");
    assert.equal(readHealthySyntheticSelection(db).activation.activeGenerationId, "candidate");
    assert.deepEqual(db.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all(), [{ quantity: 8 }, { quantity: 8 }]);
    db.exec("INSERT INTO decks VALUES ('after-rollback','today',0)");
    const expected = readHealthySyntheticSelection(db);
    await writeFile(candidate.path, "synthetic unavailability after user writes");
    assert.equal((await resolveSyntheticActivationSmoke(db, expected)).outcome, "blocked");
    assert.deepEqual(db.prepare("SELECT id FROM decks WHERE id='after-rollback'").get(), { id: "after-rollback" });
    finalState = readSyntheticActivationState(db);
    finalReference = readReferenceToken(db);
  } finally { db.close(); }
  assert.equal(await sha256File(sourcePath), sourceHash);
  assert.deepEqual(await validateSyntheticSplitBundle(bundleDirectory), bundle);
  console.log(JSON.stringify({ experiment: "slice5-synthetic-activation-v1", runtime: process.version,
    outcome: "pending reopen, late cancellation, healthy activation, exact fallback and refusal after dependent writes verified",
    retainedComponents, finalState, finalReference,
    limits: "Temporary synthetic stores only; no production opener, immutable-file ACLs, online backup or power-loss claim",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-activation-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
