import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import type { CatalogReadLease } from "../src/catalog-read-store.js";
import { searchCatalog } from "../src/catalog-search.js";
import { parseGenericCollectionCsv } from "../src/collection-csv.js";
import { exportCurrentCollectionCsv, exportCurrentCollectionText } from "../src/collection-export.js";
import {
  getCollectionCandidatePage, getCollectionHeadStatus, getCollectionReviewPage, getCollectionSetProgressPage, getCurrentCollectionLots,
} from "../src/collection-store.js";
import { resolveCommanderCatalogContext } from "../src/commander-catalog-filter.js";
import { getActiveCommanderRulesProfile, installCommanderRulesProfile } from "../src/commander-rules-profile-store.js";
import { openDatabase } from "../src/database.js";
import { configureCollectionReaderFixture, createApplicationReaderFixture } from "./catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "./catalog-application-readers.js";
import { readSyntheticActivationState } from "./catalog-activation-coordinator.js";

// D111 neutral export headers: other tools' spellings plus catalog-only columns.
const parseNeutralExport = (content: string) =>
  parseGenericCollectionCsv(content, {
    headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
    acceptedMetadataColumns: ["set_name", "rarity"],
  });

let root: string;
let fixture: Awaited<ReturnType<typeof createApplicationReaderFixture>>;
const leases: CatalogReadLease[] = [];
const namespace = "primary-collection";
const japanese = "20000000-0000-4000-8000-000000000001";
const english = "20000000-0000-4000-8000-000000000002";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-collection-readers-test-"));
  fixture = await createApplicationReaderFixture(join(root, "case"), false, configureCollectionReaderFixture);
});
afterEach(async () => {
  for (const lease of leases.splice(0)) lease.release();
  if (fixture?.db.open) fixture.db.close();
  const child = relative(resolve(tmpdir()), resolve(root));
  assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-collection-readers-test-"));
  await rm(root, { recursive: true, force: true });
});
async function acquire() {
  const lease = await createSyntheticCatalogReadStore(fixture.handle).acquire();
  leases.push(lease);
  return lease;
}

it("matches legacy lots, prices, paging, filters, completion and lossless export without writes", async () => {
  const before = readSyntheticActivationState(fixture.db);
  const baseline = join(fixture.origin, "components/legacy-catalog.sqlite");
  const hashes = await Promise.all([sha256File(fixture.source), sha256File(baseline)]);
  const legacy = openDatabase(fixture.source, { readonly: true });
  const lease = await acquire();
  try {
    expect(getCollectionHeadStatus(lease.connection, namespace)).toEqual(getCollectionHeadStatus(legacy, namespace));
    expect(getCurrentCollectionLots(lease.connection, namespace)).toEqual(getCurrentCollectionLots(legacy, namespace));
    for (const options of [
      {}, { offset: 1, limit: 2 }, { query: "fixture" }, { query: "absent" },
      { limit: 300 }, { limit: 150, offset: 2 },
      { lotId: "30000000-0000-4000-8000-000000000001" },
      { filters: [{ kind: "finish", value: "foil" } as const] },
      ...(["name", "set", "collector-number", "rarity", "quantity", "price"] as const).flatMap(sort => (["asc", "desc"] as const).map(direction => ({ sort, direction }))),
    ]) {
      expect(getCollectionReviewPage(lease.connection, namespace, options)).toEqual(getCollectionReviewPage(legacy, namespace, options));
    }
    expect(getCollectionSetProgressPage(lease.connection, namespace)).toEqual(getCollectionSetProgressPage(legacy, namespace));
    expect(exportCurrentCollectionCsv(lease.connection, namespace)).toEqual(exportCurrentCollectionCsv(legacy, namespace));
    const page = getCollectionReviewPage(lease.connection, namespace);
    expect(page).toMatchObject({ totalLots: 4, totalQuantity: 10, currentValue: { state: "known", amount: "74.70", pricedLots: 3, pricedQuantity: 9 } });
    expect(new Set(page.items.map(item => item.lotId)).size).toBe(4);
  } finally { legacy.close(); }
  expect(readSyntheticActivationState(fixture.db)).toEqual(before);
  expect(await Promise.all([sha256File(fixture.source), sha256File(baseline)])).toEqual(hashes);
});

it("keeps absent exact printings and physical lots while selecting current facts and active-only set denominators", async () => {
  const candidate = await fixture.candidate("collection-current", records => records.filter(record => record.id === english)
    .map(record => ({ ...record, name: "Current Fixture", prices: { usd: "9.5000" } })));
  await fixture.activate(candidate);
  const lease = await acquire();
  const page = getCollectionReviewPage(lease.connection, namespace);
  expect(page).toMatchObject({ totalLots: 4, totalQuantity: 10, currentValue: { state: "known", amount: "38.00", pricedLots: 1, pricedQuantity: 4 } });
  expect(page.items.filter(item => item.printingId === japanese)).toHaveLength(3);
  expect(page.items.find(item => item.printingId === english)?.comparisonPrice).toMatchObject({ state: "known", amount: "9.5000" });
  expect(page.items.find(item => item.lotId === "old-lot")).toMatchObject({ printingId: japanese, finish: "foil", quantity: 2, purchasePriceAmount: "4.5000", purchasePriceCurrency: "USD", comparisonPrice: { state: "missing" } });
  expect(getCollectionSetProgressPage(lease.connection, namespace).sets).toMatchObject([{ totalCards: 1, ownedCards: 1, completionPercent: 100 }]);
  const exported = exportCurrentCollectionCsv(lease.connection, namespace);
  const parsed = parseNeutralExport(exported.content);
  expect(exported).toMatchObject({ rows: 4, quantity: 10 });
  expect(parsed.issues).toEqual([]);
  expect(parsed.rows[0]?.value).toMatchObject({ scryfallId: japanese, finish: "foil", purchasePrice: "4.5000", purchaseCurrency: "USD", quantity: 2 });
  expect(parsed.rows.find(row => row.value?.scryfallId === english)?.value).toMatchObject({ name: "Current Fixture", purchasePrice: "1.2500", purchaseCurrency: "EUR", addedAt: "2026-01-02T00:00:00.000Z" });
  expect(await sha256File(candidate.path)).toBe(candidate.sha256);
});

it("uses verified lot identity when the exact printing is absent from the active catalog", async () => {
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const token = "20000000-0000-4000-8000-000000000003";
  const alternate = await createApplicationReaderFixture(join(root, "identity"), false, connection => {
    configureCollectionReaderFixture(connection);
    connection.sqlite.exec(`
      UPDATE inventory_lots SET oracle_id=NULL;
      INSERT INTO collection_sources VALUES ('unknown-identity','manual','2026-09-28','2026-09-28');
      INSERT INTO collection_snapshots VALUES ('unknown-identity','unknown-identity',NULL,NULL,'manual-edit','2026-09-28');
      INSERT INTO inventory_lots(id,printing_id,condition,quantity,source_kind,source_namespace,created_at)
        VALUES ('unknown-registry','${token}','unknown',1,'manual','unknown-identity','2026-09-28');
      INSERT INTO collection_snapshot_lots VALUES ('unknown-identity','unknown-registry');
      INSERT INTO collection_source_heads VALUES ('unknown-identity','unknown-identity');
    `);
  });
  const legacy = openDatabase(alternate.source, { readonly: true });
  try {
    // A different active printing keeps the same set position as the retained English printing.
    const activePrinting = "20000000-0000-4000-8000-000000000004";
    const candidate = await alternate.candidate("identity-current", records => records
      .filter(record => record.id === english)
      .map(record => ({ ...record, id: activePrinting, name: "Active Oracle Name" })));
    await alternate.activate(candidate);
    const lease = await createSyntheticCatalogReadStore(alternate.handle).acquire();
    leases.push(lease);
    const connection = lease.connection;
    expect(connection.sqlite.prepare("SELECT printing_id FROM active_search_printings").all())
      .toEqual([{ printing_id: activePrinting }]);
    expect(connection.sqlite.prepare("SELECT oracle_id FROM catalog_printing_identities WHERE printing_id=?").get(token))
      .toEqual({ oracle_id: null });
    const rawLots = getCurrentCollectionLots(connection, namespace);
    expect(rawLots).toEqual(getCurrentCollectionLots(legacy, namespace));
    expect(rawLots.find(lot => lot.lotId === "old-lot")).toMatchObject({ printingId: japanese, quantity: 2 });
    expect(rawLots.every(lot => lot.oracleId === undefined)).toBe(true);
    const page = getCollectionReviewPage(connection, namespace, {
      query: "active oracle",
      filters: [
        { kind: "type-line", value: "creature" },
        { kind: "color-identity", mode: "exact", colors: ["W", "B"] },
        { kind: "finish", value: "foil" },
      ],
      offset: 1, limit: 1, sort: "quantity", direction: "desc",
    });
    expect(page).toMatchObject({
      totalLots: 4, totalQuantity: 10, matchingLots: 2, matchingQuantity: 5,
      items: [{ lotId: "old-lot", oracleId, printingId: japanese, cardName: "Active Oracle Name",
        finish: "foil", language: "ja", condition: "near-mint", quantity: 2, importBatchId: "batch", importRowOrdinal: 1,
        purchasePriceAmount: "4.5000", purchasePriceCurrency: "USD" }],
    });
    expect(getCollectionCandidatePage(connection, namespace, { limit: 1 }).items)
      .toMatchObject([{ oracleId, printingId: japanese }]);
    expect(getCollectionSetProgressPage(connection, namespace).sets).toMatchObject([{ totalCards: 1, ownedCards: 1 }]);
    expect(searchCatalog(connection, "active oracle", { collectionOnly: true })).toMatchObject([{ oracleId }]);

    expect(parseNeutralExport(exportCurrentCollectionCsv(connection, namespace).content).rows[0]?.value)
      .toMatchObject({ name: "Fixture Dawn // Fixture Dusk", scryfallId: japanese, setCode: "tst",
        collectorNumber: "001★", finish: "foil", language: "ja", quantity: 2 });
    expect(exportCurrentCollectionText(connection, namespace).content).toMatch(/^2 Fixture Dawn \/\/ Fixture Dusk\r?\n/u);
    expect(getCollectionCandidatePage(connection, "unknown-identity").items.map(item => item.oracleId)).toEqual([null]);
    expect(getCollectionReviewPage(connection, "unknown-identity", {
      filters: [{ kind: "type-line", value: "creature" }],
    }).matchingLots).toBe(0);
    expect(getCollectionCandidatePage(legacy, namespace).items.map(item => item.oracleId)).toEqual([null, null, null, null]);
    expect(getCollectionReviewPage(legacy, namespace, { filters: [{ kind: "type-line", value: "creature" }] }).items)
      .toEqual([]);
    expect(getCollectionSetProgressPage(legacy, namespace).sets[0]?.ownedCards).toBe(0);
  } finally { legacy.close(); alternate.db.close(); }
});

it("pages more than 300 physical lots without changing filtered order, images or totals", async () => {
  const alternate = await createApplicationReaderFixture(join(root, "large-collection"), false, connection => {
    configureCollectionReaderFixture(connection);
    const insert = connection.sqlite.prepare(`INSERT INTO inventory_lots
      (id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at)
      SELECT ?,oracle_id,printing_id,finish,condition,language,?,source_kind,source_namespace,created_at
      FROM inventory_lots WHERE id='30000000-0000-4000-8000-000000000001'`);
    const member = connection.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES ('reader-collection',?)");
    for (let index=0;index<320;index++) {
      const id=`40000000-0000-4000-8000-${String(index).padStart(12,'0')}`;
      insert.run(id,index%7+1); member.run(id);
    }
  });
  const legacy=openDatabase(alternate.source,{readonly:true});
  try {
    const lease=await createSyntheticCatalogReadStore(alternate.handle).acquire(); leases.push(lease);
    for (const limit of [30,60,150,300]) for (const sort of ['name','quantity','price'] as const) {
      const ids:string[]=[];
      for(let offset=0;offset<324;offset+=limit) {
        const options={limit,offset,sort,direction:'desc' as const};
        const page=getCollectionReviewPage(lease.connection,namespace,options);
        expect(page).toEqual(getCollectionReviewPage(legacy,namespace,options));
        expect(page.items).toHaveLength(Math.min(limit,324-offset));
        ids.push(...page.items.map(item=>item.lotId));
      }
      expect(new Set(ids).size).toBe(324);
    }
  } finally {legacy.close();alternate.db.close();}
});

it("does not join another printing's observation when component-local price IDs overlap", async () => {
  const alternate = await createApplicationReaderFixture(join(root, "collision"), false, connection => {
    configureCollectionReaderFixture(connection);
    connection.sqlite.prepare("UPDATE price_observations SET source_snapshot_id=NULL WHERE printing_id=?").run(japanese);
  });
  try {
    await alternate.activate(await alternate.candidate("collision-current", records => records.filter(record => record.id === english)));
    const lease = await createSyntheticCatalogReadStore(alternate.handle).acquire();
    leases.push(lease);
    const duplicates = lease.connection.sqlite.prepare("SELECT id FROM price_observations GROUP BY id HAVING count(*)>1").all();
    expect(duplicates.length).toBeGreaterThan(0);
    const page = getCollectionReviewPage(lease.connection, namespace, { sort: "price" });
    expect(page.items).toHaveLength(4);
    expect(new Set(page.items.map(item => item.lotId)).size).toBe(4);
    expect(page.items.find(item => item.printingId === english)?.comparisonPrice).toMatchObject({ state: "known", amount: "3.25" });
    expect(page.items.filter(item => item.finish === "foil").map(item => item.comparisonPrice)).toEqual([
      expect.objectContaining({ state: "known", amount: "12.3400" }), expect.objectContaining({ state: "known", amount: "12.3400" }),
    ]);
    expect(page.currentValue).toMatchObject({ state: "known", amount: "74.70", pricedLots: 3 });
  } finally { alternate.db.close(); }
});

it("selects eligible latest split prices including unknown, zero and equal-time IDs", async () => {
  for (const zero of [false, true]) {
    const alternate = await createApplicationReaderFixture(join(root, zero ? "zero" : "unknown"), false, connection => {
      configureCollectionReaderFixture(connection);
      const insert = connection.sqlite.prepare(`INSERT INTO price_observations
        (printing_id,finish,condition,currency,amount_text,amount_state,amount_reason,provider,basis,
         availability_state,availability_reason,observed_at,source_snapshot_id)
        VALUES (?,'foil',?,?,?, ?,? ,?,?,'unknown','not-in-source',?,NULL)`);
      insert.run(japanese, null, "USD", null, "unknown", "not-in-source", "scryfall", "daily-estimate", "2099-01-01T00:00:00.000Z");
      if (zero) insert.run(japanese, null, "USD", "0.00", "known", null, "Scryfall", "daily-estimate", "2099-01-01T00:00:00.000Z");
      for (const [condition, currency, provider, basis] of [
        ["near_mint", "USD", "scryfall", "daily-estimate"], [null, "EUR", "scryfall", "daily-estimate"],
        [null, "USD", "other", "daily-estimate"], [null, "USD", "scryfall", "other"],
      ]) insert.run(japanese, condition, currency, "999.00", "known", null, provider, basis, "2100-01-01T00:00:00.000Z");
    });
    const legacy = openDatabase(alternate.source, { readonly: true });
    try {
      const lease = await createSyntheticCatalogReadStore(alternate.handle).acquire();
      leases.push(lease);
      const page = getCollectionReviewPage(lease.connection, namespace, { sort: "price", direction: "desc" });
      expect(page).toEqual(getCollectionReviewPage(legacy, namespace, { sort: "price", direction: "desc" }));
      expect(page.items.filter(item => item.printingId === japanese && item.finish === "foil").map(item => item.comparisonPrice))
        .toEqual([expect.objectContaining(zero ? { state: "known", amount: "0.00" } : { state: "unknown", reason: "not-in-source" }),
          expect.objectContaining(zero ? { state: "known", amount: "0.00" } : { state: "unknown", reason: "not-in-source" })]);
    } finally {legacy.close(); alternate.db.close();}
  }
// Two complete split fixtures share disk with the production rehearsals in the full suite.
}, 30_000);

it("keeps missing current prices and images explicit rather than borrowing old children", async () => {
  const candidate = await fixture.candidate("missing-current", records => records.map(record => ({ ...record, prices: {}, card_faces: Array.isArray(record.card_faces)
    ? record.card_faces.map(face => ({ ...face as Record<string, unknown>, image_uris: undefined })) : record.card_faces, image_uris: undefined })));
  await fixture.activate(candidate);
  const page = getCollectionReviewPage((await acquire()).connection, namespace);
  expect(page.items).toHaveLength(4);
  expect(page.items.every(item => item.comparisonPrice.state === "missing" && item.imageUri === undefined)).toBe(true);
  expect(page.currentValue).toMatchObject({ state: "unknown", pricedLots: 0, pricedQuantity: 0 });
});

it("exports reversible formula-leading names and unknown purchase facts without inventing values", async () => {
  await fixture.activate(await fixture.candidate("formula-current", records => records.map(record => ({ ...record, name: "=Fixture, \"quoted\"\ncard" }))));
  const exported = exportCurrentCollectionCsv((await acquire()).connection, namespace);
  expect(exported.content).toContain("apostrophe-v1");
  expect(exported.content).toContain("'=Fixture");
  const parsed = parseNeutralExport(exported.content);
  expect(parsed.issues).toEqual([]);
  expect(parsed.rows.every(row => row.value?.name === "=Fixture, \"quoted\"\ncard")).toBe(true);
  expect(parsed.rows.find(row => row.value?.condition === "unknown")?.value?.purchasePrice).toBeUndefined();
});

it("returns an empty page and header-only export for an absent collection head", async () => {
  const lease = await acquire();
  expect(getCollectionHeadStatus(lease.connection, "absent").activeSnapshotId).toBeNull();
  expect(getCollectionReviewPage(lease.connection, "absent")).toMatchObject({ totalLots: 0, totalQuantity: 0, items: [], currentValue: { state: "unknown" } });
  expect(exportCurrentCollectionCsv(lease.connection, "absent")).toMatchObject({ rows: 0, quantity: 0, snapshotId: null });
});

it("keeps the installed Commander profile pinned and unavailable after catalog replacement", async () => {
  const alternate = await createApplicationReaderFixture(join(root, "profile"), false, connection => {
    configureCollectionReaderFixture(connection);
    const source = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get() as { id: string };
    installCommanderRulesProfile(connection, {
      artifact: {
        schemaVersion: 1, profileId: "collection-reader-profile", format: "commander-paper-multiplayer",
        effectiveDate: "2026-09-30", updatePolicy: "new-profile-on-source-change",
        sources: (["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"] as const)
          .map((kind, index) => ({ kind, url: `https://rules.example.test/${kind}`, retrievedAt: "2026-09-30T00:00:00.000Z",
            declaredEffectiveDate: "2026-09-30", contentSha256: String(index + 1).repeat(64) })),
        bannedEnglishNames: ["Fixture Dawn // Fixture Dusk"], conditionalRestrictions: [],
      },
      catalogSourceSnapshotId: source.id, installedAt: "2026-09-30T00:00:00.000Z",
    });
  });
  try {
    const first = await createSyntheticCatalogReadStore(alternate.handle).acquire();
    leases.push(first);
    const profile = getActiveCommanderRulesProfile(first.connection)!;
    const selection = { commanderOracleIds: ["10000000-0000-4000-8000-000000000001"] };
    const original = resolveCommanderCatalogContext(first.connection, selection);
    expect(original).toMatchObject({ state: "unavailable", profileId: "collection-reader-profile" });
    expect(original.state === "unavailable" && original.reason).not.toBe("profile-catalog-unavailable");
    await alternate.activate(await alternate.candidate("profile-current"));
    const next = await createSyntheticCatalogReadStore(alternate.handle).acquire();
    leases.push(next);
    expect(getActiveCommanderRulesProfile(next.connection)).toEqual(profile);
    expect(resolveCommanderCatalogContext(next.connection, selection)).toMatchObject({
      state: "unavailable", reason: "profile-catalog-unavailable", catalogSnapshotId: profile.catalogSourceSnapshotId,
    });
    expect(resolveCommanderCatalogContext(first.connection, selection)).toEqual(original);
    expect(getCollectionReviewPage(next.connection, namespace)).toMatchObject({ totalLots: 4, totalQuantity: 10 });
  } finally { alternate.db.close(); }
});
