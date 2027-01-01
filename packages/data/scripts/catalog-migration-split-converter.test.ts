import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  convertSyntheticSchema15Fixture,
  readSplitConversionManifest,
  splitCatalogFileName,
  splitConversionManifestName,
  splitUserFileName,
  type SyntheticSchema15Fixture,
} from "./catalog-migration-split-converter.js";

const directories: string[] = [];

async function setup(): Promise<{ root: string; fixture: SyntheticSchema15Fixture; destination: string }> {
  const root = await mkdtemp(join(tmpdir(), "mtg-slice5-split-test-"));
  directories.push(root);
  const path = await createMigrationFixture(root);
  return {
    root,
    fixture: { path, kind: "newly-generated-synthetic-schema-15-fixture" },
    destination: join(root, "new-destination"),
  };
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-split-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});

it("converts the complete legacy baseline and preserves identities, provenance, history, unknowns and sequences", async () => {
  const { fixture, destination } = await setup();
  const sourceHash = await sha256File(fixture.path);
  const manifest = await convertSyntheticSchema15Fixture(fixture, destination);
  expect(await readSplitConversionManifest(destination)).toEqual(manifest);
  expect(await sha256File(fixture.path)).toBe(sourceHash);
  expect(manifest.reconciliation.catalogTables).toHaveLength(12);
  expect(manifest.reconciliation.userTables).toHaveLength(14);

  const catalog = new Database(join(destination, splitCatalogFileName), { readonly: true, fileMustExist: true });
  const user = new Database(join(destination, splitUserFileName), { readonly: true, fileMustExist: true });
  const source = new Database(fixture.path, { readonly: true, fileMustExist: true });
  try {
    expect(catalog.prepare("SELECT component_kind,origin_schema_version FROM catalog_components").get())
      .toEqual({ component_kind: "legacy-baseline", origin_schema_version: 15 });
    expect(catalog.prepare("SELECT count(*) AS count FROM catalog_component_sources").get())
      .toEqual(catalog.prepare("SELECT count(*) AS count FROM source_snapshots").get());
    expect(catalog.prepare("SELECT source_snapshot_id FROM legacy_catalog_heads").get())
      .toEqual(catalog.prepare("SELECT id AS source_snapshot_id FROM source_snapshots WHERE status='active'").get());
    expect(catalog.prepare("SELECT source_snapshot_id FROM printing_images WHERE face_index=1").get())
      .toEqual({ source_snapshot_id: "legacy-source" });
    expect(catalog.prepare("SELECT amount_state,amount_text,amount_reason,source_snapshot_id FROM price_observations WHERE amount_state='unknown'").get())
      .toEqual({ amount_state: "unknown", amount_text: null, amount_reason: "not-provided", source_snapshot_id: "legacy-source" });
    expect(catalog.prepare("SELECT seq FROM sqlite_sequence WHERE name='price_observations'").get())
      .toEqual(source.prepare("SELECT seq FROM sqlite_sequence WHERE name='price_observations'").get());

    expect(user.prepare("SELECT raw_values_json,resolution_state,resolved_oracle_id,resolved_printing_id FROM import_rows WHERE row_ordinal=2").get())
      .toEqual({ raw_values_json: '{"name":"unresolved fixture"}', resolution_state: "unresolved", resolved_oracle_id: null, resolved_printing_id: null });
    expect(user.prepare("SELECT id,quantity,purchase_price_amount,purchase_price_currency FROM inventory_lots ORDER BY id").all())
      .toEqual([
        { id: "new-lot", quantity: 3, purchase_price_amount: null, purchase_price_currency: null },
        { id: "old-lot", quantity: 2, purchase_price_amount: "4.5000", purchase_price_currency: "USD" },
      ]);
    expect(user.prepare("SELECT id,previous_snapshot_id FROM collection_snapshots ORDER BY id").all())
      .toEqual([{ id: "new-collection", previous_snapshot_id: "old-collection" }, { id: "old-collection", previous_snapshot_id: null }]);
    expect(user.prepare("SELECT id,revision,previous_version_id FROM deck_versions ORDER BY revision").all())
      .toEqual([{ id: "v1", revision: 1, previous_version_id: null }, { id: "v2", revision: 2, previous_version_id: "v1" }]);
    expect(user.prepare("SELECT artwork_printing_id,artwork_face_index FROM deck_presentations").get())
      .toEqual({ artwork_printing_id: "20000000-0000-4000-8000-000000000001", artwork_face_index: 1 });
    expect(user.prepare("SELECT catalog_source_snapshot_id FROM commander_rules_profiles").get())
      .toEqual({ catalog_source_snapshot_id: "legacy-source" });
    expect(user.prepare("SELECT value FROM experimental_conversion_metadata WHERE key='state'").get())
      .toEqual({ value: "reconciled" });
    expect(user.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='trigger'").get()).toEqual({ count: 6 });

    const targetCounts = new Map<string, number>();
    for (const table of ["import_rows", "inventory_lots", "deck_entries", "deck_presentations", "commander_rules_profiles"]) {
      for (const fk of user.prepare(`PRAGMA foreign_key_list("${table}")`).all() as { table: string; id: number }[]) {
        if (!fk.table.startsWith("catalog_")) continue;
        targetCounts.set(`${table}:${fk.id}:${fk.table}`, 1);
      }
    }
    expect([...targetCounts.keys()]).toHaveLength(12);
    expect([...targetCounts.keys()].some(value => value.endsWith(":catalog_sources"))).toBe(true);
    expect([...targetCounts.keys()].some(value => value.endsWith(":catalog_image_identities"))).toBe(true);
  } finally {
    source.close();
    catalog.close();
    user.close();
  }
});

it("retains equivalent local constraints and immutable-history protections", async () => {
  const { fixture, destination } = await setup();
  await convertSyntheticSchema15Fixture(fixture, destination);
  const user = new Database(join(destination, splitUserFileName));
  user.pragma("foreign_keys=ON");
  try {
    expect(() => user.prepare("UPDATE deck_versions SET title='changed' WHERE id='v1'").run()).toThrow("immutable");
    expect(() => user.prepare("DELETE FROM deck_entries WHERE version_id='v1'").run()).toThrow("immutable");
    expect(() => user.prepare("UPDATE commander_rules_profiles SET effective_date='2026-09-28'").run()).toThrow("immutable");
    expect(() => user.prepare(`INSERT INTO inventory_lots
      (id,oracle_id,printing_id,finish,condition,quantity,source_kind,source_namespace,created_at)
      VALUES ('invalid','missing','missing','foil','unknown',1,'manual','manual','2026-09-28')`).run()).toThrow("FOREIGN KEY");
  } finally { user.close(); }
});

it("refuses invalid source identities before creating a published manifest", async () => {
  const { fixture, destination } = await setup();
  const source = new Database(fixture.path);
  try {
    source.pragma("foreign_keys=OFF");
    source.prepare("UPDATE inventory_lots SET oracle_id='invalid-oracle' WHERE id='old-lot'").run();
  } finally { source.close(); }
  const sourceHash = await sha256File(fixture.path);
  await expect(convertSyntheticSchema15Fixture(fixture, destination)).rejects.toThrow(/foreign-key/i);
  expect(await sha256File(fixture.path)).toBe(sourceHash);
  await expect(readFile(join(destination, splitConversionManifestName))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses unsupported schema versions and non-synthetic handles", async () => {
  const { fixture, root } = await setup();
  await expect(convertSyntheticSchema15Fixture(
    { path: fixture.path, kind: "unsupported" } as unknown as SyntheticSchema15Fixture,
    join(root, "bad-handle"),
  )).rejects.toThrow("synthetic fixture handle");
  const source = new Database(fixture.path);
  try { source.prepare("UPDATE app_metadata SET value='16' WHERE key='schema_version'").run(); }
  finally { source.close(); }
  await expect(convertSyntheticSchema15Fixture(fixture, join(root, "bad-version"))).rejects.toThrow("schema 15");
});

it("refuses destination overwrite without changing source bytes", async () => {
  const { fixture, destination } = await setup();
  const sourceHash = await sha256File(fixture.path);
  await mkdir(destination);
  await expect(convertSyntheticSchema15Fixture(fixture, destination)).rejects.toThrow("overwrite refused");
  expect(await sha256File(fixture.path)).toBe(sourceHash);
});

it("leaves an interrupted destination unpublished and preserves the original recovery source", async () => {
  const { fixture, destination } = await setup();
  const sourceHash = await sha256File(fixture.path);
  await expect(convertSyntheticSchema15Fixture(fixture, destination, {
    afterCatalogCopy: () => { throw new Error("simulated interruption"); },
  })).rejects.toThrow("simulated interruption");
  expect(await sha256File(fixture.path)).toBe(sourceHash);
  expect(await readFile(join(destination, splitCatalogFileName))).toBeInstanceOf(Buffer);
  await expect(readFile(join(destination, splitUserFileName))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readSplitConversionManifest(destination)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(convertSyntheticSchema15Fixture(fixture, destination)).rejects.toThrow("overwrite refused");
});

it("quarantines reconciliation drift by withholding the manifest and leaves the source unchanged", async () => {
  const { fixture, destination } = await setup();
  const sourceHash = await sha256File(fixture.path);
  await expect(convertSyntheticSchema15Fixture(fixture, destination, {
    beforeReconciliation: ({ user }) => {
      user.prepare("UPDATE inventory_lots SET quantity=quantity+1 WHERE id='old-lot'").run();
    },
  })).rejects.toThrow("Reconciliation failed for inventory_lots");
  expect(await sha256File(fixture.path)).toBe(sourceHash);
  await expect(readSplitConversionManifest(destination)).rejects.toMatchObject({ code: "ENOENT" });
});

it("detects post-publication file drift through the destination manifest", async () => {
  const { fixture, destination } = await setup();
  await convertSyntheticSchema15Fixture(fixture, destination);
  const user = new Database(join(destination, splitUserFileName));
  try { user.prepare("UPDATE collection_sources SET updated_at='changed' WHERE namespace='fixture'").run(); }
  finally { user.close(); }
  await expect(readSplitConversionManifest(destination)).rejects.toThrow("User manifest hash mismatch");
});
