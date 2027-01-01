// Synthetic-fixture classification: authored data only, using genuine production upgrade/readers.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";

const output = process.argv[2];
assert(output && process.argv.length === 3, "Expected absent proof input path");
const lifecycle = await import("../../../scripts/artifacts.mjs");
let artifact: { id: string } | undefined;
let fixture: Awaited<ReturnType<typeof createNamedCollectionFixture>> | undefined;
try {
  fixture = await createNamedCollectionFixture({ commanderFacts: true,
    onCreated: async (root) => { artifact = await lifecycle.beginArtifact({ path: root, kind: "runtime-input", group: "runtime-authored-input", adoptEmpty: true }); },
  });
  const checkpoint = fixture.paths.namedCheckpoint;
  const before = await fixture.takeSnapshot();
  const components = await fixture.componentHashes();
  const pin = fixture.pins.namedCheckpoint;
  fixture.stores.close();
  await mkdir(resolve(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify({ format: "archive-authored-runtime-input-v1", root: fixture.root, checkpoint, pin, baseline: before, components }, null, 2) + "\n", { flag: "wx" });
  await writeFile(join(fixture.root, "artifact-producer.json"), JSON.stringify({ format: "archive-authored-runtime-fixture-v1", root: fixture.root }) + "\n", { flag: "wx" });
  await lifecycle.finishArtifact(lifecycle.projectRoot, artifact!.id, "passed");
  await lifecycle.maintainArtifacts();
  console.log("Prepared and closed authored v2 production fixture; retained for runtime proof.");
} catch (error) {
  fixture?.stores.close();
  if (artifact) {
    await lifecycle.finishArtifact(lifecycle.projectRoot, artifact.id, "failed");
    const entry = (await lifecycle.artifactStatus()).entries.find((entry: { id: string }) => entry.id === artifact!.id);
    if (entry?.state === "complete") await lifecycle.retireArtifact(lifecycle.projectRoot, artifact.id, "Failed authored input has no proof consumer; diagnostics are in its result");
    await lifecycle.maintainArtifacts();
  }
  throw error;
}
