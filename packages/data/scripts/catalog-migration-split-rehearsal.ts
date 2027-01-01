import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertSyntheticSchema15Fixture, readSplitConversionManifest } from "./catalog-migration-split-converter.js";

assert.equal(process.argv.length, 2, "Synthetic-only split rehearsal accepts no database paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-split-rehearsal-"));
try {
  const sourcePath = await createMigrationFixture(root);
  const destination = join(root, "new-destination");
  const manifest = await convertSyntheticSchema15Fixture(
    { path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" },
    destination,
  );
  assert.deepEqual(await readSplitConversionManifest(destination), manifest);
  console.log(JSON.stringify({
    experiment: "slice5-synthetic-split-conversion-v1",
    runtime: process.version,
    outcome: "destination-only legacy catalog and user stores reconciled; source bytes unchanged",
    catalogTables: manifest.reconciliation.catalogTables.length,
    userTables: manifest.reconciliation.userTables.length,
    immutableTriggers: manifest.reconciliation.immutableTriggerCount,
    limits: "Synthetic fixture only; no production migration, app connection, live conversion, cutover, or power-loss claim",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-split-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
