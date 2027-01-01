// Synthetic-only fresh-process restore harness. It accepts only a validated
// split bundle and refuses to replace an existing destination.
import assert from "node:assert/strict";
import { restoreSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";

const [command, source, destination, ...extra] = process.argv.slice(2);
assert.equal(command, "restore", "Expected: restore <synthetic-bundle> <new-destination>");
assert(source && destination && extra.length === 0, "Expected exactly one source bundle and one new destination");

const manifest = await restoreSyntheticSplitBundle(source, destination);
process.stdout.write(`${JSON.stringify({
  outcome: "restored-and-validated",
  format: manifest.format,
  bundleId: manifest.bundleId,
  testedScope: manifest.testedScope,
})}\n`);
