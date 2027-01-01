import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { sha256File } from "../src/backup.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";
import { createSyntheticEpochStore, openSyntheticEpochStore, readReferenceToken, referenceWriterTables,
  transitionSyntheticWriterGate, withExpectedReferenceToken } from "./catalog-reference-epochs.js";

assert.equal(process.argv.length, 2, "Synthetic-only epoch rehearsal accepts no database paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-epochs-rehearsal-"));
try {
  const sourcePath = await createMigrationFixture(root);
  const sourceHash = await sha256File(sourcePath);
  await convertSyntheticSchema15Fixture({ path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  const bundleDirectory = join(root, "bundle");
  const bundle = await createSyntheticSplitBundle(join(root, "split"), bundleDirectory);
  const handle = await createSyntheticEpochStore(bundleDirectory, join(root, "epochs"));
  const observer = openSyntheticEpochStore(handle);
  const writer = openSyntheticEpochStore(handle);
  let finalToken;
  try {
    const initial = readReferenceToken(observer);
    observer.exec("BEGIN");
    assert.deepEqual(readReferenceToken(observer), initial);
    writer.exec("UPDATE inventory_lots SET quantity=quantity+1");
    assert.deepEqual(readReferenceToken(observer), initial);
    observer.exec("COMMIT");
    assert.throws(() => withExpectedReferenceToken(observer, initial, () => {}), /Stale reference or gate token/u);
    const beforeRollback = readReferenceToken(observer);
    assert.throws(() => withExpectedReferenceToken(observer, beforeRollback, () => {
      observer.exec("UPDATE inventory_lots SET quantity=9");
      throw new Error("rehearsal rollback");
    }), /rehearsal rollback/u);
    assert.deepEqual(readReferenceToken(observer), beforeRollback);
    const pending = transitionSyntheticWriterGate(observer, beforeRollback, "pending-smoke");
    assert.throws(() => writer.exec("UPDATE inventory_lots SET quantity=5"), /gated/u);
    const reopened = openSyntheticEpochStore(handle);
    try {
      assert.deepEqual(readReferenceToken(reopened), pending);
      const healthy = transitionSyntheticWriterGate(reopened, pending, "healthy");
      assert.throws(() => withExpectedReferenceToken(reopened, beforeRollback, () => {}), /Stale reference or gate token/u);
      withExpectedReferenceToken(reopened, healthy, () => reopened.exec("INSERT INTO decks VALUES ('rehearsal','today',0)"));
      finalToken = readReferenceToken(reopened);
      assert.equal(finalToken.referenceEpoch, "3");
      assert.equal(finalToken.gateRevision, "2");
    } finally { reopened.close(); }
  } finally { writer.close(); observer.close(); }
  assert.equal(await sha256File(sourcePath), sourceHash);
  assert.deepEqual(await validateSyntheticSplitBundle(bundleDirectory), bundle);
  console.log(JSON.stringify({ experiment: "slice5-synthetic-reference-epochs-v1", runtime: process.version,
    outcome: "WAL stale-token rejection, atomic rollback, persisted pending gate and controlled reopening verified",
    coveredTables: referenceWriterTables.length, originalHistoryGuards: 6, finalToken,
    activationSequence: { state: "unavailable" },
    limits: "Destination-only synthetic stores; no application migration, activation, smoke coordinator or power-loss claim",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-epochs-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
