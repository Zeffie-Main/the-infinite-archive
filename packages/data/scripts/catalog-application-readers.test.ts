import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CatalogExplorerFilter } from "@mtg-tool/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import type { CatalogReadLease } from "../src/catalog-read-store.js";
import { type CatalogCardDirectoryOptions, countCatalogCardNames, listCatalogCardNames, resolveCatalogReference, searchCatalog } from "../src/catalog-search.js";
import { openDatabase } from "../src/database.js";
import { getPrintingBrowser, getSetPrintingBrowserPage, listCatalogSets, searchCatalogSets } from "../src/printing-browser.js";
import { readSyntheticActivationState, resolveSyntheticActivationSmoke } from "./catalog-activation-coordinator.js";
import { configureDeckReaderFixture, createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";
import { getPrintingImageReference } from "../src/printing-image-reference.js";
import { readRetainedPriceHistory, reportPriceHistoryFootprint } from "../src/price-history-maintenance.js";
import { buildCollectionImageTargets } from "../src/media-hydration.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { createSyntheticCoordinatedBackup, loadRestoredSyntheticActivationStore, probeSyntheticRetirement, restoreSyntheticCoordinatedBundle } from "./catalog-coordinated-backup.js";

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
const leases: CatalogReadLease[] = [];
const printing = "20000000-0000-4000-8000-000000000001";
const english = "20000000-0000-4000-8000-000000000002";
const runHistoryCli = (...args: string[]) => promisify(execFile)(process.execPath, [
  createRequire(import.meta.url).resolve("tsx/cli"), fileURLToPath(new URL("./price-history-report.ts", import.meta.url)), ...args,
], { timeout: 30_000 });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-slice5-readers-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"));
});
afterEach(async () => {
  for (const lease of leases.splice(0)) lease.release();
  if (fixture?.db.open) fixture.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-readers-test-"));
  await rm(root, { recursive: true, force: true });
});
async function acquire(handle = fixture.handle) {
  const lease = await createSyntheticCatalogReadStore(handle).acquire();
  leases.push(lease);
  return lease;
}
const renamed = (records: Record<string, unknown>[]) => records.map(record => record.oracle_id
  === "10000000-0000-4000-8000-000000000001" ? { ...record, name: "Current Dawn // Current Dusk" } : record);

it("matches legacy search, directory, exact printing and set responses without changing files or heads", async () => {
  const before = readSyntheticActivationState(fixture.db);
  const baselinePath = join(fixture.origin, "components/legacy-catalog.sqlite");
  const hashes = await Promise.all([sha256File(fixture.source), sha256File(baselinePath)]);
  const legacy = openDatabase(fixture.source, { readonly: true, fileMustExist: true });
  const lease = await acquire();
  try {
    expect(lease.generationId).toBe("legacy-baseline");
    expect(searchCatalog(lease.connection, "Fixture")).toEqual(searchCatalog(legacy, "Fixture"));
    expect(listCatalogCardNames(lease.connection)).toEqual(listCatalogCardNames(legacy));
    expect(countCatalogCardNames(lease.connection)).toBe(countCatalogCardNames(legacy));
    expect(listCatalogSets(lease.connection)).toEqual(listCatalogSets(legacy));
    expect(searchCatalogSets(lease.connection, "tst")).toEqual(searchCatalogSets(legacy, "tst"));
    const options = { now: "2026-09-30T00:00:00.000Z", exactPrintingOnly: true };
    expect(getPrintingBrowser(lease.connection, { printingId: printing }, options)).toEqual(getPrintingBrowser(legacy, { printingId: printing }, options));
    expect(getSetPrintingBrowserPage(lease.connection, "tst", options)).toEqual(getSetPrintingBrowserPage(legacy, "tst", options));
  } finally { legacy.close(); }
  expect(readSyntheticActivationState(fixture.db)).toEqual(before);
  expect(await Promise.all([sha256File(fixture.source), sha256File(baselinePath)])).toEqual(hashes);
});

it("uses the selected staging source as logical active provenance without rewriting that component", async () => {
  const candidate = await fixture.candidate("current", renamed);
  await fixture.activate(candidate);
  const lease = await acquire();
  expect(lease.generationId).toBe("current");
  expect(searchCatalog(lease.connection, "Current")[0]?.canonicalName).toBe("Current Dawn // Current Dusk");
  expect(listCatalogCardNames(lease.connection).totalCards).toBe(1);
  expect(listCatalogSets(lease.connection).sets.length).toBe(1);
  expect(lease.connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").all()).toEqual([{ id: lease.sourceSnapshotId }]);
  expect(await sha256File(candidate.path)).toBe(candidate.sha256);
  const stored = openDatabase(candidate.path, { readonly: true });
  try { expect(stored.sqlite.prepare("SELECT status FROM source_snapshots").get()).toEqual({ status: "staging" }); }
  finally { stored.close(); }
});

it("matches combined active-directory ordering, paging, filters and unknown prices with retained components", async () => {
  const candidate = await fixture.candidate("directory", records => renamed(records).map(record => ({
    ...record, image_uris: undefined,
    card_faces: (record.card_faces as Record<string, unknown>[] | undefined)?.map(face => ({ ...face, image_uris: undefined })),
    ...(record.id === english ? { prices: { usd: null, usd_foil: null, usd_etched: null } } : {}),
    ...(record.id === "20000000-0000-4000-8000-000000000003"
      ? { name: "A Directory Fixture", layout: "normal", type_line: "Creature — Fixture", rarity: "rare",
        prices: { usd: "2.00", usd_foil: null, usd_etched: null } } : {}),
  })));
  await fixture.activate(candidate);
  const lease = await acquire();
  // The fixture's candidate is sealed staging. Activate an independent copy
  // for a combined-schema oracle; never rewrite the retained component.
  const expectedPath = join(root, "directory-expected.sqlite");
  await copyFile(candidate.path, expectedPath);
  const expected = openDatabase(expectedPath);
  const filters: CatalogExplorerFilter[][] = [
    [], [{ kind: "language", value: "ja" }], [{ kind: "finish", value: "foil" }],
    [{ kind: "rarity", value: "rare" }], [{ kind: "set", value: "tst" }],
    [{ kind: "color-count", value: 2 }], [{ kind: "price", operator: "gt", value: "1.00" }],
    [{ kind: "type-line", value: "Creature" }], [{ kind: "oracle-text", value: "Synthetic" }],
    [{ kind: "mana-cost", value: "{W}" }], [{ kind: "set", value: "absent" }],
  ];
  try {
    expected.sqlite.exec("UPDATE source_snapshots SET status='active'");
    expect(listCatalogCardNames(expected).totalCards).toBe(2);
    for (const groupPrintings of [true, false]) {
      for (const sort of ["name", "rarity", "price"] as const) {
        for (const direction of ["asc", "desc"] as const) {
          for (const filter of filters) {
            for (const offset of [0, 1, 100]) {
              const options: CatalogCardDirectoryOptions = { groupPrintings, sort, direction, filters: filter, offset, limit: 1 };
              expect(listCatalogCardNames(lease.connection, options)).toEqual(listCatalogCardNames(expected, options));
            }
          }
        }
      }
      for (const query of ["Current", "Fixture Dawn", "absent", "!!!"]) {
        expect(listCatalogCardNames(lease.connection, { groupPrintings, query })).toEqual(listCatalogCardNames(expected, { groupPrintings, query }));
      }
    }
    expect(countCatalogCardNames(lease.connection)).toBe(countCatalogCardNames(expected));
    expect(listCatalogCardNames(lease.connection).cards.every(card => !card.imageUri)).toBe(true);
    const historical = lease.connection.sqlite.prepare("SELECT count(*) AS count FROM retained_price_observations").get() as { count: number };
    const active = lease.connection.sqlite.prepare("SELECT count(*) AS count FROM active_search_price_observations").get() as { count: number };
    expect(historical.count).toBeGreaterThan(active.count);
    const activePlan = lease.connection.sqlite.prepare("EXPLAIN QUERY PLAN SELECT * FROM active_search_price_observations WHERE printing_id=?").all(english);
    expect(activePlan).toHaveLength(1);
    expect(activePlan[0]).toMatchObject({ detail: expect.stringContaining("price_observations_lookup_idx") });
  } finally { expected.close(); }
  expect(await sha256File(candidate.path)).toBe(candidate.sha256);
});

it("preserves active aliases with historical canonical parents and exact image provenance", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "historical-preview"), false,
    connection => connection.sqlite.exec(`
      UPDATE oracle_cards SET source_snapshot_id='legacy-source';
      UPDATE printing_images SET source_snapshot_id='legacy-source';
    `));
  const legacy = openDatabase(fixture.source, { readonly: true });
  try {
    const expected = searchCatalog(legacy, "Fixture");
    expect(expected.some(match => match.preview)).toBe(true);
    const lease = await acquire();
    expect(searchCatalog(lease.connection, "Fixture")).toEqual(expected);
    expect(lease.connection.sqlite.prepare("SELECT DISTINCT source_snapshot_id FROM active_search_printing_images").all())
      .toContainEqual({ source_snapshot_id: "legacy-source" });
  } finally { legacy.close(); }
});

it("retains an absent exact printing with its own image provenance while keeping it out of active search and set counts", async () => {
  const candidate = await fixture.candidate("current", records => renamed(records.filter(record => record.id !== printing)));
  await fixture.activate(candidate);
  const lease = await acquire();
  expect(resolveCatalogReference(lease.connection, { printingId: printing }).state).toBe("resolved");
  const browser = getPrintingBrowser(lease.connection, { printingId: printing }, { exactPrintingOnly: true });
  expect(browser.state).toBe("resolved");
  if (browser.state === "resolved") {
    expect(browser.variants.every(variant => variant.printingId === printing)).toBe(true);
    expect(browser.variants[0]?.images.find(image => image.faceIndex === 1)?.sourceSnapshotId).toBe("legacy-source");
  }
  expect(listCatalogCardNames(lease.connection).cards.every(card => card.canonicalName === "Current Dawn // Current Dusk")).toBe(true);
  expect(getSetPrintingBrowserPage(lease.connection, "tst").state).toBe("resolved");
});

it("does not fill a missing current child from an older printing", async () => {
  const candidate = await fixture.candidate("current", records => records.map(record => record.id === english
    ? { ...record, finishes: ["nonfoil"], image_uris: undefined, card_faces: undefined } : record));
  await fixture.activate(candidate);
  const lease = await acquire();
  expect(lease.connection.sqlite.prepare("SELECT finish FROM printing_finishes WHERE printing_id=?").all(english)).toEqual([{ finish: "nonfoil" }]);
  const image = lease.connection.sqlite.prepare("SELECT normal_uri_state,normal_uri FROM printing_images WHERE printing_id=?").get(english);
  expect(image).toMatchObject({ normal_uri_state: "unknown", normal_uri: null });
  expect(getPrintingImageReference(lease.connection, english, 0, "normal").state).toBe("missing");
});

it("uses verified original art only for a saved exact face when current URIs disappear", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "art"), false, configureDeckReaderFixture);
  const original = getPrintingImageReference((await acquire()).connection, english, 0, "normal");
  expect(original.state).toBe("known");
  const candidate = await fixture.candidate("no-art", records => records.map(record => ({ ...record, image_uris: undefined,
    card_faces: (record.card_faces as Record<string, unknown>[] | undefined)?.map(face => ({ ...face, image_uris: undefined })) })));
  await fixture.activate(candidate);
  const lease = await acquire();
  expect(getPrintingImageReference(lease.connection, english, 0, "normal")).toEqual(original);
  expect(getPrintingImageReference(lease.connection, english, 0, "small")).toMatchObject({ state: "known", sourceSnapshotId: original.state === "known" ? original.sourceSnapshotId : "" });
  expect(getPrintingImageReference(lease.connection, printing, 1, "normal")).toMatchObject({ state: "known", sourceSnapshotId: "legacy-source" });
  expect(getPrintingImageReference(lease.connection, english, 1, "normal").state).toBe("unknown");
  expect(lease.connection.sqlite.prepare("SELECT normal_uri_state FROM printing_images WHERE printing_id=? AND face_index=0").get(english)).toEqual({ normal_uri_state: "unknown" });
});

it("uses a known replacement URI without relabeling historical art or an older lease", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "replacement"), false, configureDeckReaderFixture);
  const old = await acquire();
  const original = getPrintingImageReference(old.connection, english, 0, "normal");
  const uri = "https://cards.scryfall.io/normal/front/2/0/replacement.jpg";
  await fixture.activate(await fixture.candidate("replaced-art", records => records.map(record => record.id === english
    ? { ...record, card_faces: (record.card_faces as Record<string, unknown>[]).map((face, index) => index === 0
      ? { ...face, image_uris: { ...(face.image_uris as object), normal: uri } } : face) } : record)));
  const current = await acquire();
  expect(getPrintingImageReference(current.connection, english, 0, "normal")).toMatchObject({ state: "known",
    sourceSnapshotId: current.sourceSnapshotId, request: { printingId: english, faceIndex: 0, sourceUri: uri } });
  expect(getPrintingImageReference(old.connection, english, 0, "normal")).toEqual(original);
});

it("reads every retained price with stable evidence keys and component-local origins across activation", async () => {
  const old = await acquire();
  const baseline = reportPriceHistoryFootprint(old.connection);
  expect(baseline.totals.rows).toBe(4);
  const first = await fixture.candidate("prices-first");
  await fixture.activate(first);
  const middle = await acquire();
  expect(reportPriceHistoryFootprint(middle.connection).totals.rows).toBe(7);
  // A copied retained component deliberately overlaps all observations from first.
  const overlap = { ...first, generationId: "prices-overlap", path: join(root, "overlap.sqlite") };
  await copyFile(first.path, overlap.path);
  await fixture.activate(overlap, [first]);
  const current = await acquire();
  const report = reportPriceHistoryFootprint(current.connection);
  expect(report.totals.rows).toBe(7);
  expect(report.retainedHistory).toMatchObject({ physicalRows: 10, duplicateRows: 3,
    components: [{ generationId: "legacy-baseline", rows: 4 }, { generationId: "prices-first", rows: 3 }, { generationId: "prices-overlap", rows: 3 }] });
  expect(report.snapshotReferences.find(snapshot => snapshot.sourceSnapshotId === "legacy-source")?.nonPriceReferenceRows).toBeGreaterThan(0);
  const page = readRetainedPriceHistory(current.connection);
  expect(new Set(page.map(row => row.observationKey)).size).toBe(7);
  expect(page.filter(row => row.origins.length === 2)).toHaveLength(3);
  expect(page.some(row => row.origins.some(origin => origin.generationId === "legacy-baseline" && origin.rowId === 1))).toBe(true);
  expect(page.some(row => row.origins.some(origin => origin.generationId === "prices-first" && origin.rowId === 1))).toBe(true);
  expect(readRetainedPriceHistory(current.connection, { limit: 2, offset: 2 })).toEqual(page.slice(2, 4));
  expect(readRetainedPriceHistory(current.connection, { offset: 1000 })).toEqual([]);
  expect(() => readRetainedPriceHistory(current.connection, { limit: 0 })).toThrow(/Invalid/u);
  expect(reportPriceHistoryFootprint(old.connection)).toEqual(baseline);
  expect(reportPriceHistoryFootprint(middle.connection).totals.rows).toBe(7);
  expect(await sha256File(first.path)).toBe(first.sha256);
});

it("builds read-only collection media targets under the verified lease without starting hydration", async () => {
  const legacy = openDatabase(fixture.source, { readonly: true });
  try {
    const targets = buildCollectionImageTargets((await acquire()).connection, "fixture");
    expect(targets.targets.length).toBeGreaterThan(0);
    expect(targets).toEqual(buildCollectionImageTargets(legacy, "fixture"));
  } finally { legacy.close(); }
});

it("reports an empty retained history without inventing prices", async () => {
  fixture.db.close();
  fixture = await createApplicationReaderFixture(join(root, "empty-history"), false,
    connection => connection.sqlite.exec("DELETE FROM price_observations"));
  const lease = await acquire();
  expect(readRetainedPriceHistory(lease.connection)).toEqual([]);
  expect(reportPriceHistoryFootprint(lease.connection)).toMatchObject({ totals: { rows: 0, knownAmountRows: 0 },
    retainedHistory: { physicalRows: 0, duplicateRows: 0, components: [] } });
  expect(() => readRetainedPriceHistory(lease.connection, { offset: -1 })).toThrow(/Invalid/u);
  expect(() => readRetainedPriceHistory(lease.connection, { limit: 1001 })).toThrow(/Invalid/u);
});

it("includes a retained component's prices even when it is excluded from display fallback", async () => {
  const first = await fixture.candidate("history-only", records => records.map(record => ({ ...record, name: "History-only name" })));
  await fixture.activate(first);
  const second = await fixture.candidate("display-current");
  await fixture.activate(second, [first], false, ["legacy-baseline"]);
  const lease = await acquire();
  expect(lease.retainedGenerationIds).toContain("history-only");
  expect(reportPriceHistoryFootprint(lease.connection).retainedHistory?.components)
    .toContainEqual({ generationId: "history-only", rows: 3 });
  expect(readRetainedPriceHistory(lease.connection).some(row => row.origins.some(origin => origin.generationId === "history-only"))).toBe(true);
  expect(searchCatalog(lease.connection, "History-only")).toEqual([]);
  expect(await sha256File(first.path)).toBe(first.sha256);
});

it("runs the legacy and verified portable-store report CLI and fails closed for incomplete input", async () => {
  const legacy = JSON.parse((await runHistoryCli(fixture.source)).stdout);
  expect(legacy.totals.rows).toBe(4);
  const candidate = await fixture.candidate("cli-current");
  await fixture.activate(candidate);
  const backup = join(root, "cli-backup");
  await createSyntheticCoordinatedBackup(fixture.handle, backup);
  const restored = join(root, "cli-restored");
  await restoreSyntheticCoordinatedBundle(backup, restored);
  const result = JSON.parse((await runHistoryCli("--synthetic-store", restored)).stdout);
  expect(result).toMatchObject({ context: { generationId: "cli-current", retainedGenerationIds: expect.arrayContaining(["legacy-baseline"]) },
    report: { totals: { rows: 7 }, retainedHistory: { physicalRows: 7, duplicateRows: 0 } } });
  await expect(runHistoryCli("--synthetic-store", fixture.directory)).rejects.toThrow();
  await expect(runHistoryCli("--synthetic-store")).rejects.toThrow();
  await expect(runHistoryCli(fixture.source, "extra")).rejects.toThrow();
  const restoredHandle = await loadRestoredSyntheticActivationStore(restored);
  const componentPath = restoredHandle.locations?.generations["cli-current"];
  assert(componentPath);
  await writeFile(componentPath, "altered");
  await expect(runHistoryCli("--synthetic-store", restored)).rejects.toMatchObject({ stdout: "" });
}, 30_000);

it("preserves unknown Oracle IDs, empty references and conflicts", async () => {
  const lease = await acquire();
  expect(resolveCatalogReference(lease.connection, {}).state).toBe("unresolved");
  const extra = resolveCatalogReference(lease.connection, { printingId: "20000000-0000-4000-8000-000000000003" });
  expect(extra).toMatchObject({ state: "resolved", oracleId: { state: "unknown" } });
  expect(resolveCatalogReference(lease.connection, { printingId: printing, oracleId: "missing" }).state).toBe("unresolved");
  expect(resolveCatalogReference(lease.connection, { printingId: printing, name: "Different Fixture" }).state).toBe("conflict");
});

it("opens both main and attached files natively readonly and also enforces query-only", async () => {
  const lease = await acquire();
  expect(() => lease.connection.sqlite.exec("UPDATE inventory_lots SET quantity=quantity")).toThrow(/readonly/iu);
  lease.connection.sqlite.pragma("query_only=OFF");
  expect(() => lease.connection.sqlite.exec("UPDATE main.inventory_lots SET quantity=quantity WHERE 0")).toThrow(/readonly/iu);
  expect(() => lease.connection.sqlite.exec("UPDATE catalog_0.source_snapshots SET status=status WHERE 0")).toThrow(/readonly/iu);
});

it("holds conservative native retention for concurrent readers and releases idempotently", async () => {
  const first = await acquire();
  const second = await acquire();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
  first.release(); first.release();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("leased");
  second.release();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("keeps old user rows and head throughout a lease while new readers see subsequent commits", async () => {
  const store = createSyntheticCatalogReadStore(fixture.handle);
  const promise = store.acquire();
  fixture.db.exec("UPDATE inventory_lots SET quantity=9"); // Races async verification after the reader SELECT.
  const first = await promise; leases.push(first);
  expect(first.connection.sqlite.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 3 }, { quantity: 2 }]);
  const candidate = await fixture.candidate("next", renamed);
  await fixture.activate(candidate);
  const next = await acquire();
  expect(first.generationId).toBe("legacy-baseline");
  expect(next.generationId).toBe("next");
  expect(first.sourceSnapshotId).not.toBe(next.sourceSnapshotId);
  expect(searchCatalog(first.connection, "Fixture")[0]?.canonicalName).toContain("Fixture Dawn");
  expect(next.connection.sqlite.prepare("SELECT quantity FROM inventory_lots ORDER BY id").all()).toEqual([{ quantity: 9 }, { quantity: 9 }]);
});

it("refuses pending smoke without changing the head and permits the new head after coordinator smoke", async () => {
  const old = await acquire();
  const candidate = await fixture.candidate("next", renamed);
  const pending = await fixture.activate(candidate, [], true);
  await expect(createSyntheticCatalogReadStore(fixture.handle).acquire()).rejects.toThrow(/smoke\/recovery/iu);
  expect(readSyntheticActivationState(fixture.db)).toEqual(pending.expected.activation);
  expect(searchCatalog(old.connection, "Fixture").length).toBeGreaterThan(0);
  await resolveSyntheticActivationSmoke(fixture.db, pending.expected);
  expect((await acquire()).generationId).toBe("next");
});

it("opens a portable restored store against its current mutable state", async () => {
  const candidate = await fixture.candidate("current", renamed);
  await fixture.activate(candidate);
  const backup = join(root, "backup");
  await createSyntheticCoordinatedBackup(fixture.handle, backup);
  const restored = join(root, "restored");
  await restoreSyntheticCoordinatedBundle(backup, restored);
  const handle = await loadRestoredSyntheticActivationStore(restored);
  const lease = await acquire(handle);
  expect(lease.generationId).toBe("current");
  expect(searchCatalog(lease.connection, "Current").length).toBe(1);
});

it.each(["component", "artifact"])("refuses an altered %s and releases retention", async kind => {
  const candidate = await fixture.candidate("current");
  await fixture.activate(candidate);
  if (kind === "component") await writeFile(candidate.path, "altered");
  else {
    const artifact = join(fixture.directory, "prepared-current/activation-preparation.json");
    await writeFile(artifact, `${await readFile(artifact, "utf8")} `);
    // Whitespace is semantically harmless; alter the actual immutable value as well.
    const value = JSON.parse(await readFile(artifact, "utf8"));
    value.jobId = "altered";
    await writeFile(artifact, JSON.stringify(value));
  }
  await expect(createSyntheticCatalogReadStore(fixture.handle).acquire()).rejects.toThrow();
  expect(probeSyntheticRetirement(fixture.handle)).toBe("available");
});

it("refuses an unverified half-store and a missing active head", async () => {
  const fake = { ...fixture.handle, epochStore: { ...fixture.handle.epochStore, path: join(root, "half.sqlite") } };
  await copyFile(fixture.source, fake.epochStore.path);
  await expect(createSyntheticCatalogReadStore(fake).acquire()).rejects.toThrow();
  const empty = await createApplicationReaderFixture(join(root, "empty"), true);
  try { await expect(createSyntheticCatalogReadStore(empty.handle).acquire()).rejects.toThrow(/no active head/iu); }
  finally { empty.db.close(); }
});
