import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { sha256File } from "../src/backup.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  createSyntheticSplitBundle,
  restoreSyntheticSplitBundle,
  splitBundleCatalogPath,
  splitBundleUserPath,
  validateSyntheticSplitBundle,
} from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

assert.equal(process.argv.length, 2, "Synthetic-only bundle rehearsal accepts no database paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-bundle-rehearsal-"));
try {
  const sourcePath = await createMigrationFixture(root);
  const sourceHash = await sha256File(sourcePath);
  const splitDirectory = join(root, "split");
  await convertSyntheticSchema15Fixture(
    { path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" },
    splitDirectory,
  );
  const bundleDirectory = join(root, "bundle");
  const bundle = await createSyntheticSplitBundle(splitDirectory, bundleDirectory);
  assert.deepEqual(await validateSyntheticSplitBundle(bundleDirectory), bundle);
  const restoredDirectory = join(root, "restored");
  const restored = await restoreSyntheticSplitBundle(bundleDirectory, restoredDirectory);
  assert.deepEqual(restored, bundle);
  assert.equal(await sha256File(sourcePath), sourceHash);
  assert.equal(
    await sha256File(join(restoredDirectory, ...splitBundleUserPath.split("/"))),
    bundle.user.sha256,
  );
  assert.equal(
    await sha256File(join(restoredDirectory, ...splitBundleCatalogPath.split("/"))),
    bundle.catalogComponents[0]!.sha256,
  );
  console.log(JSON.stringify({
    experiment: "slice5-synthetic-split-bundle-v1",
    runtime: process.version,
    outcome: "manifest-last multi-file bundle created, restored into a new destination, and reconciled",
    components: 2,
    dependencySources: bundle.dependencyClosure.sourceSnapshotIds.length,
    referenceEpoch: bundle.controlState.referenceEpoch.state,
    activationSequence: bundle.controlState.activationSequence.state,
    limits: "Synthetic fixture only; simulated interruption/disk-full/lock coverage is not a production power-loss claim",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-bundle-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
