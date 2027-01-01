import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { inventorySyntheticDependencies } from "./catalog-dependency-inventory.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { createSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

assert.equal(process.argv.length, 2, "Synthetic-only inventory rehearsal accepts no paths or other arguments");
const root = await mkdtemp(join(tmpdir(), "mtg-slice5-inventory-rehearsal-"));
try {
  const path = await createMigrationFixture(root);
  await convertSyntheticSchema15Fixture({ path, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  await createSyntheticSplitBundle(join(root, "split"), join(root, "bundle"));
  const inventory = await inventorySyntheticDependencies(join(root, "bundle"));
  assert.deepEqual(await inventorySyntheticDependencies(join(root, "bundle")), inventory);
  console.log(JSON.stringify({
    experiment: inventory.format, runtime: process.version,
    tables: inventory.tableCoverage.length,
    requirements: inventory.requirements.length,
    nullableReferences: inventory.unconstrainedReferences.length,
    userCatalogForeignKeyGroups: inventory.tableCoverage.filter(row => !row.table.startsWith("catalog_"))
      .reduce((sum, row) => sum + row.catalogForeignKeyGroups, 0),
    activationEligible: inventory.activationEligible,
    limits: "Closed synthetic bundle inventory only; candidate mapping, epochs, leases and activation remain unimplemented",
  }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-inventory-rehearsal-"));
  await rm(root, { recursive: true, force: true });
}
