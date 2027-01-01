// Slice 5A: read-only reference inventory for a closed, verified synthetic bundle.
// inventory_lots/deck_entries coverage is shared with the production inventory owner.
// Not a prepared activation set, production reader, lease, or live-data command.
import assert from "node:assert/strict";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { join } from "node:path";
import Database from "better-sqlite3";
import { sha256File } from "../src/backup.js";
import { captureCatalogReferences } from "../src/catalog-dependency-inventory.js";
import { splitBundleManifestName, validateSyntheticSplitBundle } from "./catalog-migration-split-bundle.js";

export const dependencyInventoryFormat = "mtg-tool-synthetic-dependency-inventory-v1";
const hash = catalogEvidenceSha256;
export function readSyntheticReferences(user: Database.Database, controlTables: readonly string[] = []) {
  return captureCatalogReferences(user, ["experimental_conversion_metadata", ...controlTables]);
}

export async function inventorySyntheticDependencies(directory: string) {
  const manifest = await validateSyntheticSplitBundle(directory);
  const manifestSha256 = await sha256File(join(directory, splitBundleManifestName));
  const user = new Database(join(directory, ...manifest.user.path.split("/")), { readonly: true, fileMustExist: true });
  let references: ReturnType<typeof readSyntheticReferences>;
  try {
    user.pragma("query_only=ON");
    references = user.transaction(() => readSyntheticReferences(user))();
  } finally { user.close(); }
  // A closed bundle must stay identical throughout the scan. This is not an online snapshot protocol.
  assert.deepEqual(await validateSyntheticSplitBundle(directory), manifest, "Bundle changed during inventory");
  assert.equal(await sha256File(join(directory, splitBundleManifestName)), manifestSha256, "Manifest changed during inventory");
  const inventory = {
    format: dependencyInventoryFormat,
    scope: "closed-synthetic-bundle-only" as const,
    activationEligible: false as const,
    input: { manifestSha256, userSha256: manifest.user.sha256, catalogComponents: manifest.catalogComponents },
    controlState: manifest.controlState,
    copiedUserHeads: manifest.user.copiedHeads,
    retainedClosure: manifest.dependencyClosure,
    ...references,
  };
  return { ...inventory, inventorySha256: hash(inventory) };
}
