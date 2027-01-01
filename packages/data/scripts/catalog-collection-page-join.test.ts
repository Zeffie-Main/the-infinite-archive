import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CatalogReadLease } from "../src/catalog-read-store.js";
import { type CollectionReviewOptions, getCollectionReviewPage } from "../src/collection-store.js";
import type { DatabaseConnection } from "../src/database.js";
import { configureCollectionReaderFixture, createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { createWorkloadFixture, withHeldPrintingsPageJoin, workloadNamespace } from "./collection-page-workload.js";

// #1603: the page's lot join reads an indexed temp table of the held printings instead of the
// split `printings` view or a materialized held_printings CTE. withHeldPrintingsPageJoin re-creates the old statement as the oracle.
const namespace = "primary-collection";
const english = "20000000-0000-4000-8000-000000000002";
const japanese = "20000000-0000-4000-8000-000000000001";
let root: string;
const leases: CatalogReadLease[] = [];
const closers: Array<() => void> = [];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "mtg-collection-join-test-")); });
afterEach(async () => {
  for (const lease of leases.splice(0)) lease.release();
  for (const close of closers.splice(0)) close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-collection-join-test-"));
  await rm(root, { recursive: true, force: true });
});
async function acquire(fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>) {
  const lease = await createSyntheticCatalogReadStore(fixture.handle).acquire();
  leases.push(lease);
  closers.push(() => { if (fixture.db.open) fixture.db.close(); });
  return lease;
}

const sorts = ["name", "set", "collector-number", "rarity", "quantity", "price"] as const;
const directions = ["asc", "desc"] as const;
const optionSets = (total: number): CollectionReviewOptions[] => [
  {}, { query: "fixture" }, { query: "absent" }, { queryMode: "set", query: "test" }, { setCode: "tst" },
  { filters: [{ kind: "finish", value: "foil" }] },
  { filters: [{ kind: "finish", value: "nonfoil" }], query: "dawn", sort: "price", direction: "desc" },
  ...sorts.flatMap((sort) => directions.flatMap((direction) => [
    { sort, direction }, { sort, direction, offset: 1, limit: 2 },
    { sort, direction, offset: Math.max(0, total - 3), limit: 150 }, { sort, direction, offset: total + 5 },
  ])),
];
function expectSamePages(connection: DatabaseConnection, options: CollectionReviewOptions[], minimumRewrites = 1) {
  const rewrites = { count: 0 };
  const before = withHeldPrintingsPageJoin(connection, rewrites);
  for (const option of options) expect(getCollectionReviewPage(connection, namespace, option), JSON.stringify(option))
    .toEqual(getCollectionReviewPage(before, namespace, option));
  expect(rewrites.count).toBeGreaterThanOrEqual(minimumRewrites); // the oracle really ran the old statement
}

it("returns the held_printings pages for retained parents, current overlays and missing prices and images", async () => {
  const fixture = await createApplicationReaderFixture(join(root, "scenarios"), false, configureCollectionReaderFixture);
  // Baseline only: both printings come from the legacy component.
  expectSamePages((await acquire(fixture)).connection, optionSets(5));
  // The current component overlays english (new name and price); japanese stays a retained parent.
  const overlayGeneration = await fixture.candidate("overlay", (records) => records.filter((record) => record.id === english)
    .map((record) => ({ ...record, name: "Overlay Fixture", set_name: "Overlay Set", rarity: "mythic", prices: { usd: "9.5000", usd_foil: "1.0000" }, finishes: ["nonfoil", "foil"] })));
  await fixture.activate(overlayGeneration);
  const overlay = (await acquire(fixture)).connection;
  expectSamePages(overlay, optionSets(5));
  expect(getCollectionReviewPage(overlay, namespace).items.map((item) => item.cardName)).toContain("Overlay Fixture");
  expect(getCollectionReviewPage(overlay, namespace).items.find((item) => item.printingId === japanese)).toBeDefined();
  // Current component with no prices or images at all.
  await fixture.activate(await fixture.candidate("bare", (records) => records.map((record) => ({ ...record, prices: {}, image_uris: undefined,
    card_faces: Array.isArray(record.card_faces) ? record.card_faces.map((face) => ({ ...(face as Record<string, unknown>), image_uris: undefined })) : record.card_faces }))), [overlayGeneration]);
  expectSamePages((await acquire(fixture)).connection, optionSets(5));
}, 120_000);

it("pages a 400-printing binder identically and joins the held printings by index", async () => {
  const fixture = await createWorkloadFixture(root, 400);
  const lease = await acquire(fixture);
  const total = getCollectionReviewPage(lease.connection, workloadNamespace).totalLots;
  expect(total).toBeGreaterThan(400);
  const rewrites = { count: 0 };
  const before = withHeldPrintingsPageJoin(lease.connection, rewrites);
  const limits = [60, 150, 300];
  for (const sort of sorts) for (const direction of directions) for (const limit of limits) for (const offset of [0, 60, total - 7, total + 1]) {
    const option = { sort, direction, limit, offset } satisfies CollectionReviewOptions;
    expect(getCollectionReviewPage(lease.connection, workloadNamespace, option), JSON.stringify(option))
      .toEqual(getCollectionReviewPage(before, workloadNamespace, option));
  }
  for (const option of [{ query: "fixture", offset: 3 }, { setCode: "s7" }, { filters: [{ kind: "finish", value: "foil" }] }] satisfies CollectionReviewOptions[])
    expect(getCollectionReviewPage(lease.connection, workloadNamespace, option)).toEqual(getCollectionReviewPage(before, workloadNamespace, option));
  expect(rewrites.count).toBeGreaterThan(0);

  // Plan check, timing-free: neither the matching count nor the page scans the held printings per lot,
  // and neither reads the printings view, which a store with many components materializes in full.
  const plans: string[] = [];
  const planning = new Proxy(lease.connection.sqlite, {
    get(target, property) {
      if (property !== "prepare") { const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value; }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("JOIN held_printings printing")) return statement;
        return new Proxy(statement, { get(inner, name) {
          if (name !== "all" && name !== "get") { const value = Reflect.get(inner, name, inner); return typeof value === "function" ? value.bind(inner) : value; }
          return (...args: unknown[]) => {
            plans.push(...(target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail));
            return inner[name](...args);
          };
        } });
      };
    },
  });
  const connection = { ...lease.connection, sqlite: planning };
  Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  getCollectionReviewPage(connection, workloadNamespace, { sort: "name", direction: "asc" });
  expect(plans.length).toBeGreaterThan(0);
  expect(plans.filter((detail) => /^SCAN printing\b/u.test(detail))).toEqual([]);
  expect(plans.filter((detail) => /^(MATERIALIZE|CO-ROUTINE) printings\b/u.test(detail))).toEqual([]);
  // The matching count, the lot selection and the final page read each probe the temp table by key.
  expect(plans.filter((detail) => /^SEARCH printing USING INDEX held_printings_id \(printing_id=\?\)/u.test(detail)).length).toBe(3);
}, 180_000);
