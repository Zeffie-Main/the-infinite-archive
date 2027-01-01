import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import { publishSyntheticDependencies, validatePreparedSyntheticDependencies } from "./catalog-dependency-mapping.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

assert.equal(process.argv.length, 2, "Synthetic-only mapping rehearsal accepts no paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-mapping-rehearsal-"));
try {
  const path = await createMigrationFixture(root);
  await convertSyntheticSchema15Fixture({ path, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  await createSyntheticSplitBundle(join(root, "split"), join(root, "bundle"));
  const candidate = await createDependencyGenerationFixture(root, "candidate", records =>
    records.filter(record => record.id !== "20000000-0000-4000-8000-000000000001"));
  const previous = await createDependencyGenerationFixture(root, "previous");
  const inputs = { bundleDirectory: join(root, "bundle"), candidate, retained: [previous],
    historicalFallbackOrder: ["previous", "legacy-baseline"] };
  const prepared = await publishSyntheticDependencies(inputs, join(root, "prepared"));
  assert.deepEqual(await validatePreparedSyntheticDependencies(inputs, join(root, "prepared")), prepared);
  console.log(JSON.stringify({
    experiment: prepared.format, runtime: process.version, generations: prepared.retainedGenerationIds.length,
    mappings: prepared.mappings.length,
    current: prepared.mappings.filter(row => row.reason === "current").length,
    historical: prepared.mappings.filter(row => row.reason === "historical").length,
    originalArt: prepared.mappings.filter(row => row.reason === "original-art").length,
    profilePins: prepared.profilePins.length, nullableReferences: prepared.unresolvedReferences.length,
    activationEligible: prepared.activationEligible,
    limits: "Closed synthetic prepared set only; reference epochs, activation, leases and production generation construction remain later phases",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-mapping-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
