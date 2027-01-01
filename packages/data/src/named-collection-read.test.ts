import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { parseGenericCollectionCsv } from "./collection-csv.js";
import { getCollectionOverviewTotals, getCollectionReviewPage } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { parseManaBoxCollectionCsv } from "./manabox-csv.js";
import {
  exportNamedCollectionCsv,
  exportNamedCollectionText,
  getNamedCollectionHistory,
  getNamedCollectionLot,
  getNamedCollectionPage,
  getNamedCollectionSetProgressPage,
  listCollectionCandidates,
  listNamedCollectionDestinations,
  listNamedCollectionOverview,
  NamedCollectionReadIntegrityError,
  resolveNamedCollectionScope,
} from "./named-collection-read.js";

let connection: DatabaseConnection | undefined;
afterEach(() => connection?.close());

// A deliberately incomplete, validation-only harness. It cannot provide a
// production named reader/writer or establish successful HTTP coverage.
function malformedMetadataFixture() {
  connection = openDatabase(":memory:");
  connection.sqlite.exec(`CREATE TABLE collection_sources(namespace TEXT, source_kind TEXT);
    CREATE TABLE named_collections(id TEXT, source_namespace TEXT, display_name TEXT,
      name_key TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO named_collections VALUES(
      '10000000-0000-4000-8000-000000000001','validation-only-source','Binder','binder',
      '2026-10-10T12:00:00.000Z','2026-10-10T12:00:00.000Z');`);
  return connection;
}

it("distinguishes absent metadata from integrity failure", () => {
  connection = openDatabase(":memory:");
  expect(listNamedCollectionDestinations(connection)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  connection.sqlite.exec("CREATE VIEW named_collections AS SELECT 1");
  expect(() => listNamedCollectionDestinations(connection!)).toThrow(NamedCollectionReadIntegrityError);
});

it("refuses metadata whose mapped source is missing", () => {
  const fixture = malformedMetadataFixture();
  expect(() => listNamedCollectionDestinations(fixture)).toThrow("Named collection source is missing");
});

it("refuses an unknown persisted source kind", () => {
  const fixture = malformedMetadataFixture();
  fixture.sqlite.exec("INSERT INTO collection_sources VALUES('validation-only-source','unknown')");
  expect(() => listNamedCollectionDestinations(fixture)).toThrow("Named collection source kind is malformed");
});

it.each([
  ["id", "invalid"],
  ["display_name", " Binder "],
  ["source_namespace", " validation-only-source "],
  ["name_key", "incorrect"],
  ["created_at", "not-a-timestamp"],
] as const)("validates persisted %s instead of publishing malformed metadata", (column, value) => {
  const fixture = malformedMetadataFixture();
  fixture.sqlite.prepare(`UPDATE named_collections SET ${column}=?`).run(value);
  expect(() => listNamedCollectionDestinations(fixture)).toThrow("Named collection identity metadata is malformed");
});

// --- Scoped overview/detail/history reads -----------------------------------
//
// A deliberately partial in-memory catalog harness: it exercises the real read
// adapter and Main page SQL, not the split-store request lease or production
// composition. Real A/B split-store evidence lives in the API production fixture.

const idA = "10000000-0000-4000-8000-000000000001";
const idB = "10000000-0000-4000-8000-000000000002";
const idMain = "10000000-0000-4000-8000-000000000003";
const idManual = "10000000-0000-4000-8000-000000000004";
const lotA = "20000000-0000-4000-8000-000000000001";
const lotAOld = "20000000-0000-4000-8000-000000000005";
const lotB = "20000000-0000-4000-8000-000000000002";
const lotMain = "20000000-0000-4000-8000-000000000003";
const snapA = "50000000-0000-4000-8000-000000000001";
const snapAPrev = "50000000-0000-4000-8000-000000000002";
const snapB = "50000000-0000-4000-8000-000000000003";
const snapMain = "50000000-0000-4000-8000-000000000004";
const nsA = "collection-aaaa";
const nsB = "collection-bbbb";
const ts = "2026-10-10T12:00:00.000Z";

function scopedReadFixture(): DatabaseConnection {
  const conn = openDatabase(":memory:");
  connection = conn;
  conn.sqlite.exec(`
    CREATE TABLE app_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_metadata VALUES('schema_version','16');
    CREATE TABLE collection_sources(namespace TEXT PRIMARY KEY, source_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE collection_source_heads(source_namespace TEXT PRIMARY KEY, active_snapshot_id TEXT NOT NULL);
    CREATE TABLE collection_snapshots(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, previous_snapshot_id TEXT, import_batch_id TEXT, operation TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE collection_snapshot_lots(snapshot_id TEXT NOT NULL, inventory_lot_id TEXT NOT NULL);
    CREATE TABLE inventory_lots(id TEXT PRIMARY KEY, oracle_id TEXT, printing_id TEXT, finish TEXT, condition TEXT NOT NULL, language TEXT, quantity INTEGER NOT NULL, source_kind TEXT NOT NULL, source_namespace TEXT NOT NULL, import_batch_id TEXT, import_row_ordinal INTEGER, purchase_price_amount TEXT, purchase_price_currency TEXT, acquired_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE named_collections(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE source_snapshots(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE printings(printing_id TEXT PRIMARY KEY, oracle_id TEXT, name TEXT, set_code TEXT, set_name TEXT, collector_number TEXT, rarity TEXT, rarity_state TEXT);
    CREATE TABLE oracle_cards(oracle_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE printing_images(printing_id TEXT, face_index INTEGER, small_uri TEXT, small_uri_state TEXT, normal_uri TEXT, normal_uri_state TEXT);
    CREATE TABLE price_observations(id TEXT, printing_id TEXT, finish TEXT, currency TEXT, provider TEXT, basis TEXT, condition TEXT, observed_at TEXT, amount_text TEXT, amount_state TEXT, amount_reason TEXT, source_snapshot_id TEXT);
    CREATE TABLE import_batches(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, adapter_version TEXT, content_sha256 TEXT);
    CREATE TABLE import_rows(batch_id TEXT NOT NULL, row_ordinal INTEGER NOT NULL, raw_values_json TEXT);

    INSERT INTO source_snapshots VALUES('60000000-0000-4000-8000-000000000001','active');
    INSERT INTO oracle_cards VALUES('40000000-0000-4000-8000-000000000001','Shared Card');
    INSERT INTO printings VALUES('30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','Shared Card','tst','Test Set','001','rare','known');

    INSERT INTO collection_sources VALUES
      ('primary-collection','import','${ts}','${ts}'),
      ('${nsA}','import','${ts}','${ts}'),
      ('${nsB}','import','${ts}','${ts}'),
      ('authored-manual','manual','${ts}','${ts}');

    INSERT INTO collection_source_heads VALUES
      ('primary-collection','${snapMain}'),('${nsA}','${snapA}'),('${nsB}','${snapB}');

    INSERT INTO collection_snapshots VALUES
      ('${snapAPrev}','${nsA}',NULL,'batch-prev','import-replace','2026-10-09T12:00:00.000Z'),
      ('${snapA}','${nsA}','${snapAPrev}','batch-a','import-replace','${ts}'),
      ('${snapB}','${nsB}',NULL,'batch-b','import-replace','${ts}'),
      ('${snapMain}','primary-collection',NULL,'batch-main','import-replace','${ts}');

    INSERT INTO inventory_lots VALUES
      ('${lotA}','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','foil','near_mint','en',5,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('${lotAOld}','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','foil','near_mint','en',4,'import','${nsA}',NULL,1,NULL,NULL,NULL,'2026-10-09T12:00:00.000Z'),
      ('${lotB}','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','foil','near_mint','en',2,'import','${nsB}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('${lotMain}','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','nonfoil','near_mint','en',3,'import','primary-collection',NULL,1,NULL,NULL,NULL,'${ts}');

    INSERT INTO price_observations VALUES
      ('70000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','foil','USD','scryfall','daily-estimate',NULL,'${ts}','4.00','known',NULL,'60000000-0000-4000-8000-000000000001');

    INSERT INTO collection_snapshot_lots VALUES
      ('${snapAPrev}','${lotAOld}'),('${snapA}','${lotA}'),
      ('${snapB}','${lotB}'),
      ('${snapMain}','${lotMain}');

    INSERT INTO named_collections VALUES
      ('${idA}','${nsA}','Alpha','alpha','${ts}','${ts}'),
      ('${idB}','${nsB}','Bravo','bravo','${ts}','${ts}'),
      ('${idMain}','primary-collection','Main collection','main collection','${ts}','${ts}'),
      ('${idManual}','authored-manual','Manual collection 1','manual collection 1','${ts}','${ts}');
  `);
  return conn;
}

const groupedCardIds = {
  shared: "40000000-0000-4000-8000-000000000001",
  cheap: "40000000-0000-4000-8000-000000000002",
  priced: "40000000-0000-4000-8000-000000000003",
  zed: "40000000-0000-4000-8000-000000000004",
  betaPrinting: "30000000-0000-4000-8000-000000000002",
  cheapPrinting: "30000000-0000-4000-8000-000000000003",
  pricedPrinting: "30000000-0000-4000-8000-000000000004",
  zedPrinting: "30000000-0000-4000-8000-000000000005",
  l1b: "20000000-0000-4000-8000-00000000001b",
  l1c: "20000000-0000-4000-8000-00000000001c",
  l1d: "20000000-0000-4000-8000-00000000001d",
  l2a: "20000000-0000-4000-8000-00000000002a",
  l2b: "20000000-0000-4000-8000-00000000002b",
  l3: "20000000-0000-4000-8000-00000000003a",
  l4: "20000000-0000-4000-8000-00000000004a",
  l5: "20000000-0000-4000-8000-00000000005a",
  l6: "20000000-0000-4000-8000-00000000006a",
} as const;

function groupedHoldingsFixture(): DatabaseConnection {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec(`
    INSERT INTO oracle_cards VALUES
      ('${groupedCardIds.cheap}','Cheap Card'),
      ('${groupedCardIds.priced}','Priced Single'),
      ('${groupedCardIds.zed}','Zed Card');
    INSERT INTO printings VALUES
      ('${groupedCardIds.betaPrinting}','${groupedCardIds.shared}','Shared Card','bet','Beta Set','002','common','known'),
      ('${groupedCardIds.cheapPrinting}','${groupedCardIds.cheap}','Cheap Card','aaa','Alpha Set','001','rare','known'),
      ('${groupedCardIds.pricedPrinting}','${groupedCardIds.priced}','Priced Single','gam','Gamma Set','005','mythic','known'),
      ('${groupedCardIds.zedPrinting}','${groupedCardIds.zed}','Zed Card','del','Delta Set','010','uncommon','known');
    INSERT INTO inventory_lots
      (id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,import_batch_id,import_row_ordinal,purchase_price_amount,purchase_price_currency,acquired_at,created_at)
    VALUES
      ('${groupedCardIds.l1b}','${groupedCardIds.shared}','${groupedCardIds.betaPrinting}','nonfoil','near_mint','en',3,'import','${nsA}',NULL,2,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l1c}','${groupedCardIds.shared}','${groupedCardIds.betaPrinting}','foil','near_mint','en',2,'import','${nsA}',NULL,3,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l1d}','${groupedCardIds.shared}','${groupedCardIds.betaPrinting}','etched','near_mint','en',1,'import','${nsA}',NULL,4,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l2a}','${groupedCardIds.cheap}','${groupedCardIds.cheapPrinting}','nonfoil','near_mint','en',2,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l2b}','${groupedCardIds.cheap}','${groupedCardIds.cheapPrinting}','foil','near_mint','en',1,'import','${nsA}',NULL,2,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l3}','${groupedCardIds.priced}','${groupedCardIds.pricedPrinting}','nonfoil','near_mint','en',1,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l4}','${groupedCardIds.zed}','${groupedCardIds.zedPrinting}','nonfoil','near_mint','en',2,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l6}',NULL,NULL,NULL,'near_mint','en',1,'import','${nsA}',NULL,2,NULL,NULL,NULL,'${ts}'),
      ('${groupedCardIds.l5}',NULL,NULL,NULL,'near_mint','en',4,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshot_lots VALUES
      ('${snapA}','${groupedCardIds.l1b}'),('${snapA}','${groupedCardIds.l1c}'),
      ('${snapA}','${groupedCardIds.l1d}'),('${snapA}','${groupedCardIds.l2a}'),
      ('${snapA}','${groupedCardIds.l2b}'),('${snapA}','${groupedCardIds.l3}'),
      ('${snapA}','${groupedCardIds.l4}'),('${snapA}','${groupedCardIds.l6}'),
      ('${snapA}','${groupedCardIds.l5}');
    INSERT INTO price_observations VALUES
      ('70000000-0000-4000-8000-000000000010','${groupedCardIds.betaPrinting}','nonfoil','USD','scryfall','daily-estimate',NULL,'${ts}','2.50','known',NULL,'60000000-0000-4000-8000-000000000001'),
      ('70000000-0000-4000-8000-000000000011','${groupedCardIds.betaPrinting}','foil','USD','scryfall','daily-estimate',NULL,'${ts}','5.00','known',NULL,'60000000-0000-4000-8000-000000000001'),
      ('70000000-0000-4000-8000-000000000012','${groupedCardIds.pricedPrinting}','nonfoil','USD','scryfall','daily-estimate',NULL,'${ts}','1.25','known',NULL,'60000000-0000-4000-8000-000000000001');
  `);
  return fixture;
}

it("lists independent per-collection totals without leaking internal namespaces", () => {
  const fixture = scopedReadFixture();
  const listed = listNamedCollectionOverview(fixture);
  expect(listed.state).toBe("available");
  if (listed.state !== "available") return;
  const serial = JSON.stringify(listed);
  for (const namespace of ["primary-collection", nsA, nsB, "authored-manual"]) expect(serial).not.toContain(namespace);
  const byId = new Map(listed.collections.map((collection) => [collection.collectionId, collection]));
  expect(byId.get(idA)).toMatchObject({ displayName: "Alpha", kind: "import", totalLots: 1, totalQuantity: 5 });
  expect(byId.get(idB)).toMatchObject({ displayName: "Bravo", kind: "import", totalLots: 1, totalQuantity: 2 });
  expect(byId.get(idMain)).toMatchObject({ displayName: "Main collection", totalQuantity: 3 });
  expect(byId.get(idManual)).toMatchObject({
    kind: "manual",
    totalLots: 0,
    totalQuantity: 0,
    activeSnapshotId: null,
  });
});

it("aggregates distinct cards from every active binder and keeps an unresolved lot", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec(`
    INSERT INTO oracle_cards VALUES
      ('40000000-0000-4000-8000-00000000000a','Alpha Card'),
      ('40000000-0000-4000-8000-00000000000b','Bravo Card');
    INSERT INTO printings VALUES
      ('30000000-0000-4000-8000-00000000000a','40000000-0000-4000-8000-00000000000a','Alpha Card','tst','Test Set','002',NULL,'known'),
      ('30000000-0000-4000-8000-00000000000b','40000000-0000-4000-8000-00000000000b','Bravo Card','tst','Test Set','003',NULL,'known');
    INSERT INTO printing_images VALUES
      ('30000000-0000-4000-8000-000000000001',-1,'https://cards.scryfall.io/small/fixture.jpg','known',NULL,'unknown');
    INSERT INTO inventory_lots VALUES
      ('20000000-0000-4000-8000-00000000000a','40000000-0000-4000-8000-00000000000a','30000000-0000-4000-8000-00000000000a','nonfoil','near_mint','en',1,'import','${nsA}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('20000000-0000-4000-8000-00000000000b','40000000-0000-4000-8000-00000000000b','30000000-0000-4000-8000-00000000000b','nonfoil','near_mint','en',2,'import','${nsB}',NULL,1,NULL,NULL,NULL,'${ts}'),
      ('20000000-0000-4000-8000-00000000000c',NULL,NULL,NULL,'near_mint','en',1,'import','${nsB}',NULL,1,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshot_lots VALUES
      ('${snapA}','20000000-0000-4000-8000-00000000000a'),
      ('${snapB}','20000000-0000-4000-8000-00000000000b'),
      ('${snapB}','20000000-0000-4000-8000-00000000000c');
  `);
  const listed = listCollectionCandidates(fixture);
  expect(listed.truncated).toBe(false);
  expect(listed.candidates.map((candidate) => candidate.cardName)).toEqual([
    "Alpha Card",
    "Bravo Card",
    "Shared Card",
    "Unknown card",
  ]);
  const byName = new Map(listed.candidates.map((candidate) => [candidate.cardName, candidate]));
  // A holds one card, B holds another; both binders contribute to the list.
  expect(byName.get("Alpha Card")).toMatchObject({
    oracleId: "40000000-0000-4000-8000-00000000000a",
    printingId: "30000000-0000-4000-8000-00000000000a",
    quantity: 1,
  });
  expect(byName.get("Bravo Card")).toMatchObject({
    oracleId: "40000000-0000-4000-8000-00000000000b",
    quantity: 2,
  });
  // A, B and the main collection each hold the shared card; one row sums them.
  expect(byName.get("Shared Card")).toMatchObject({ quantity: 10, imageFace: -1, imageSize: "small" });
  // A candidate with no sourced scan keeps the size absent instead of inventing one.
  expect(byName.get("Alpha Card")?.imageSize).toBeUndefined();
  expect(byName.get("Bravo Card")?.imageSize).toBeUndefined();
  // An unresolved lot stays visible instead of being filtered out.
  expect(byName.get("Unknown card")).toMatchObject({ quantity: 1 });
  expect(byName.get("Unknown card")?.oracleId).toBeUndefined();
});

it("reads candidates from a real split catalog view without borrowing historical art", async () => {
  const root = await mkdtemp(join(tmpdir(), "candidates-split-"));
  const activeDirectory = join(root, "active");
  await mkdir(activeDirectory);
  const activePath = await createMigrationFixture(activeDirectory);
  const historicalPath = join(root, "historical.sqlite");
  await copyFile(activePath, historicalPath);
  const userPath = join(root, "user.sqlite");
  await copyFile(activePath, userPath);

  const active = new Database(activePath);
  const historical = new Database(historicalPath);
  let userRead: DatabaseConnection | undefined;
  let view: DatabaseConnection | undefined;
  try {
    const activeSource = active
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const oracle = "10000000-0000-4000-8000-000000000001";
    const printing = "20000000-0000-4000-8000-000000000001";
    active.prepare("UPDATE oracle_cards SET name='Active Candidate' WHERE oracle_id=?").run(oracle);
    active.prepare("UPDATE printings SET name='Active Candidate' WHERE printing_id=?").run(printing);
    active
      .prepare(`UPDATE printing_images SET small_uri=NULL, small_uri_state='unknown',
        small_uri_reason='not-in-source', normal_uri=NULL, normal_uri_state='unknown',
        normal_uri_reason='not-in-source' WHERE printing_id=?`)
      .run(printing);
    historical.prepare("UPDATE oracle_cards SET name='Historical Candidate' WHERE oracle_id=?").run(oracle);
    historical.prepare("UPDATE printings SET name='Historical Candidate' WHERE printing_id=?").run(printing);
    historical.prepare("DELETE FROM printing_images WHERE printing_id=? AND face_index=0").run(printing);
    historical
      .prepare(`INSERT INTO printing_images (
        printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
        normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
      ) VALUES (?, 0, 'highres_scan', 'https://cards.scryfall.io/small/historical.jpg', 'known', NULL,
        'https://cards.scryfall.io/normal/historical.jpg', 'known', NULL, 'legacy-source')`)
      .run(printing);

    const user = new Database(userPath);
    try {
      user.exec(`
        INSERT INTO collection_sources VALUES ('primary-collection', 'manual', '${ts}', '${ts}');
        INSERT INTO collection_snapshots VALUES (
          'primary-snapshot', 'primary-collection', NULL, NULL, 'manual-edit', '${ts}'
        );
        INSERT INTO collection_source_heads VALUES ('primary-collection', 'primary-snapshot');
        INSERT INTO inventory_lots(
          id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
          source_namespace, created_at
        ) VALUES (
          'primary-lot', '${oracle}', '${printing}', 'nonfoil', 'near_mint', 'en', 1, 'manual',
          'primary-collection', '${ts}'
        );
        INSERT INTO collection_snapshot_lots VALUES ('primary-snapshot', 'primary-lot');
      `);
    } finally {
      user.close();
    }

    userRead = openDatabase(userPath, { readonly: true, fileMustExist: true });
    view = createCatalogReadView(
      userRead.sqlite,
      [
        { generationId: "active", path: activePath, sourceSnapshotIds: [activeSource] },
        { generationId: "historical", path: historicalPath, sourceSnapshotIds: ["legacy-source"] },
      ],
      activeSource,
      [],
      2,
    );
    const listed = listCollectionCandidates(view);
    expect(listed.candidates).toHaveLength(1);
    expect(listed.candidates[0]).toMatchObject({
      cardName: "Active Candidate",
      oracleId: oracle,
      printingId: printing,
    });
    // The active printing has no image; the historical image for the same
    // printing must stay shadowed instead of lending its face to current art.
    expect(listed.candidates[0]?.imageFace).toBeUndefined();
    expect(listed.truncated).toBe(false);
  } finally {
    if (view) view.close();
    else userRead?.close();
    active.close();
    historical.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("shares the candidate lot cap across binders and reports real truncation", () => {
  const fixture = scopedReadFixture();
  // Alpha alone exceeds the 3,000-lot cap. Four binders are active, so a
  // first-binder-wins read would leave Bravo out entirely.
  fixture.sqlite.exec(`
    INSERT INTO oracle_cards VALUES ('40000000-0000-4000-8000-00000000000b', 'Bravo Card');
    INSERT INTO printings VALUES ('30000000-0000-4000-8000-00000000000b', '40000000-0000-4000-8000-00000000000b', 'Bravo Card', 'tst', 'Test Set', '003', NULL, 'known');
    INSERT INTO inventory_lots VALUES
      ('20000000-0000-4000-8000-0000000000b2', '40000000-0000-4000-8000-00000000000b', '30000000-0000-4000-8000-00000000000b', 'nonfoil', 'near_mint', 'en', 1, 'import', '${nsB}', NULL, 1, NULL, NULL, NULL, '${ts}');
    INSERT INTO collection_snapshot_lots VALUES ('${snapB}', '20000000-0000-4000-8000-0000000000b2');
    WITH RECURSIVE extra(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM extra WHERE n < 3000)
    INSERT INTO inventory_lots
      (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
       import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at)
    SELECT printf('20000000-0000-4000-8000-%012d', n + 1000),
      '40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
      'foil', 'near_mint', 'en', 1, 'import', '${nsA}', NULL, 1, NULL, NULL, NULL, '${ts}'
    FROM extra;
    WITH RECURSIVE extra(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM extra WHERE n < 3000)
    INSERT INTO collection_snapshot_lots(snapshot_id, inventory_lot_id)
    SELECT '${snapA}', printf('20000000-0000-4000-8000-%012d', n + 1000) FROM extra;
  `);
  const listed = listCollectionCandidates(fixture);
  const names = listed.candidates.map((candidate) => candidate.cardName);
  expect(names).toContain("Shared Card");
  expect(names).toContain("Bravo Card");
  expect(listed.truncated).toBe(true);
});

function addCandidateCards(
  fixture: DatabaseConnection,
  namespace: string,
  snapshotId: string,
  start: number,
  count: number,
) {
  const end = start + count - 1;
  const sequence = `WITH RECURSIVE seq(n) AS (SELECT ${start} UNION ALL SELECT n + 1 FROM seq WHERE n < ${end})`;
  fixture.sqlite.exec(`
    ${sequence}
    INSERT INTO oracle_cards (oracle_id, name)
    SELECT printf('40000000-0000-4000-8000-%012d', n), printf('Candidate Card %05d', n) FROM seq;
    ${sequence}
    INSERT INTO printings (printing_id, oracle_id, name, set_code, set_name, collector_number, rarity, rarity_state)
    SELECT printf('30000000-0000-4000-8000-%012d', n), printf('40000000-0000-4000-8000-%012d', n),
      printf('Candidate Card %05d', n), 'tst', 'Test Set', printf('%05d', n), 'rare', 'known' FROM seq;
    ${sequence}
    INSERT INTO inventory_lots
      (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
       import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at)
    SELECT printf('20000000-0000-4000-8000-%012d', n), printf('40000000-0000-4000-8000-%012d', n),
      printf('30000000-0000-4000-8000-%012d', n), 'nonfoil', 'near_mint', 'en', 1, 'import',
      '${namespace}', NULL, 1, NULL, NULL, NULL, '${ts}' FROM seq;
    ${sequence}
    INSERT INTO collection_snapshot_lots(snapshot_id, inventory_lot_id)
    SELECT '${snapshotId}', printf('20000000-0000-4000-8000-%012d', n) FROM seq;
  `);
}

it("keeps the truncation flag honest at exactly the candidate cap", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec("DELETE FROM collection_snapshot_lots; DELETE FROM inventory_lots;");
  addCandidateCards(fixture, nsA, snapA, 1000, 3000);
  const exact = listCollectionCandidates(fixture);
  expect(exact.candidates).toHaveLength(3000);
  expect(exact.truncated).toBe(false);

  addCandidateCards(fixture, nsB, snapB, 5000, 1);
  const over = listCollectionCandidates(fixture);
  expect(over.candidates).toHaveLength(3000);
  expect(over.truncated).toBe(true);
});

it("does not report truncation when the only unread binder is empty", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec("DELETE FROM collection_snapshot_lots; DELETE FROM inventory_lots;");
  // 3,000 one-lot binders fill the cap exactly; the 3,001st binder is empty and
  // sorts last, so it is never visited by the cap loop.
  const binders = 3001;
  const b = `WITH RECURSIVE b(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM b WHERE n < ${binders})`;
  fixture.sqlite.exec(`
    ${b} INSERT INTO collection_sources SELECT printf('one-%04d', n), 'import', '${ts}', '${ts}' FROM b;
    ${b} INSERT INTO collection_snapshots
      SELECT printf('80000000-0000-4000-8000-%012d', n), printf('one-%04d', n), NULL,
        printf('one-batch-%04d', n), 'import-replace', '${ts}' FROM b;
    ${b} INSERT INTO collection_source_heads
      SELECT printf('one-%04d', n), printf('80000000-0000-4000-8000-%012d', n) FROM b;
    ${b} INSERT INTO named_collections
      SELECT printf('70000000-0000-4000-8000-%012d', n), printf('one-%04d', n),
        printf('Binder %04d', n), printf('binder %04d', n), '${ts}', '${ts}' FROM b;
    ${b} INSERT INTO inventory_lots
      (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
       import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at)
      SELECT printf('90000000-0000-4000-8000-%012d', n),
        '40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
        'foil', 'near_mint', 'en', 1, 'import', printf('one-%04d', n), NULL, 1, NULL, NULL, NULL, '${ts}'
      FROM b WHERE n <= 3000;
    ${b} INSERT INTO collection_snapshot_lots
      SELECT printf('80000000-0000-4000-8000-%012d', n), printf('90000000-0000-4000-8000-%012d', n)
      FROM b WHERE n <= 3000;
  `);
  const listed = listCollectionCandidates(fixture);
  expect(listed.candidates).toHaveLength(1);
  expect(listed.truncated).toBe(false);
});

it("keeps every small binder represented when many binders share the cap", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec("DELETE FROM collection_snapshot_lots; DELETE FROM inventory_lots;");
  const binders = 40;
  const perBinder = 100;
  const oneBinder = `WITH RECURSIVE b(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM b WHERE n < ${binders})`;
  const binderAndCard = `WITH RECURSIVE b(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM b WHERE n < ${binders}),
    c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${perBinder})`;
  fixture.sqlite.exec(`
    ${oneBinder} INSERT INTO collection_sources SELECT printf('many-%02d', n), 'import', '${ts}', '${ts}' FROM b;
    ${oneBinder} INSERT INTO collection_snapshots
      SELECT printf('50000000-0000-4000-8000-%012d', n + 100), printf('many-%02d', n), NULL,
        printf('batch-many-%02d', n), 'import-replace', '${ts}' FROM b;
    ${oneBinder} INSERT INTO collection_source_heads
      SELECT printf('many-%02d', n), printf('50000000-0000-4000-8000-%012d', n + 100) FROM b;
    ${oneBinder} INSERT INTO named_collections
      SELECT printf('10000000-0000-4000-8000-%012d', n + 100), printf('many-%02d', n),
        printf('Binder %02d', n), printf('binder %02d', n), '${ts}', '${ts}' FROM b;
    ${binderAndCard} INSERT INTO oracle_cards (oracle_id, name)
      SELECT printf('40000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        printf('Binder %02d Card %03d', b.n, c.n) FROM b, c;
    ${binderAndCard} INSERT INTO printings (printing_id, oracle_id, name, set_code, set_name, collector_number, rarity, rarity_state)
      SELECT printf('30000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        printf('40000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        printf('Binder %02d Card %03d', b.n, c.n), 'tst', 'Test Set', printf('%05d', c.n), 'rare', 'known' FROM b, c;
    ${binderAndCard} INSERT INTO inventory_lots
      (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
       import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at)
      SELECT printf('20000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        printf('40000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        printf('30000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000),
        'nonfoil', 'near_mint', 'en', 1, 'import', printf('many-%02d', b.n), NULL, 1, NULL, NULL, NULL, '${ts}'
      FROM b, c;
    ${binderAndCard} INSERT INTO collection_snapshot_lots
      SELECT printf('50000000-0000-4000-8000-%012d', b.n + 100),
        printf('20000000-0000-4000-8000-%012d', (b.n - 1) * ${perBinder} + c.n + 10000) FROM b, c;
  `);
  const listed = listCollectionCandidates(fixture);
  expect(listed.candidates).toHaveLength(3000);
  expect(listed.truncated).toBe(true);
  const prefixes = new Set(listed.candidates.map((candidate) => candidate.cardName.slice(0, 9)));
  for (let binder = 1; binder <= binders; binder += 1) {
    expect(prefixes).toContain(`Binder ${String(binder).padStart(2, "0")}`);
  }
});

it("keeps the same card representative when a binder is renamed", () => {
  const fixture = scopedReadFixture();
  // Alpha and Bravo hold the same Oracle with different printings. Alpha sorts
  // first by name and by immutable id; renaming it must not change the list.
  fixture.sqlite.exec(`
    INSERT INTO printings VALUES
      ('30000000-0000-4000-8000-0000000000b2', '40000000-0000-4000-8000-000000000001', 'Shared Card', 'tst', 'Test Set', '002', 'rare', 'known');
    UPDATE inventory_lots SET printing_id = '30000000-0000-4000-8000-0000000000b2', finish = 'nonfoil' WHERE id = '${lotB}';
  `);
  const shared = (listed: ReturnType<typeof listCollectionCandidates>) =>
    listed.candidates.find((candidate) => candidate.oracleId === "40000000-0000-4000-8000-000000000001");
  expect(shared(listCollectionCandidates(fixture))).toMatchObject({
    printingId: "30000000-0000-4000-8000-000000000001",
    finish: "foil",
  });
  fixture.sqlite.exec(`UPDATE named_collections SET display_name = 'Zulu', name_key = 'zulu' WHERE id = '${idA}'`);
  expect(shared(listCollectionCandidates(fixture))).toMatchObject({
    printingId: "30000000-0000-4000-8000-000000000001",
    finish: "foil",
  });
});

it("returns each collection's own lots and strips the internal namespace", () => {
  const fixture = scopedReadFixture();
  const a = getNamedCollectionPage(fixture, idA);
  expect(a.state).toBe("available");
  if (a.state !== "available") return;
  expect(a.page).toMatchObject({ collectionId: idA, kind: "import", totalLots: 1, totalQuantity: 5 });
  expect(a.page.items).toHaveLength(1);
  expect(a.page.items[0]).toMatchObject({
    collectionId: idA,
    lotId: lotA,
    cardName: "Shared Card",
    quantity: 5,
    signed: null,
    altered: null,
    misprint: null,
  });
  const serial = JSON.stringify(a.page);
  expect(serial).not.toContain(nsA);
  expect(serial).not.toContain("sourceNamespace");

  const b = getNamedCollectionPage(fixture, idB);
  expect(b.state).toBe("available");
  if (b.state !== "available") return;
  expect(b.page.totalQuantity).toBe(2);
  expect(b.page.items[0]!.lotId).toBe(lotB);
  // Same printing, distinct physical lot: A/B must never share or duplicate one.
  expect(b.page.items[0]!.lotId).not.toBe(a.page.items[0]!.lotId);
});

it("reports each lot's current Signed/Altered/Misprint, null when the columns are absent", () => {
  const fixture = scopedReadFixture();
  const missing = getNamedCollectionPage(fixture, idA);
  expect(missing.state).toBe("available");
  if (missing.state !== "available") return;
  expect(missing.page.items[0]).toMatchObject({ signed: null, altered: null, misprint: null });

  fixture.sqlite.exec(`
    ALTER TABLE inventory_lots ADD COLUMN signed INTEGER;
    ALTER TABLE inventory_lots ADD COLUMN altered INTEGER;
    ALTER TABLE inventory_lots ADD COLUMN misprint INTEGER;
  `);
  fixture.sqlite.prepare("UPDATE inventory_lots SET signed=1, altered=0 WHERE id=?").run(lotA);

  const page = getNamedCollectionPage(fixture, idA);
  expect(page.state).toBe("available");
  if (page.state !== "available") return;
  expect(page.page.items[0]).toMatchObject({ signed: true, altered: false, misprint: null });

  const lot = getNamedCollectionLot(fixture, idA, lotA);
  expect(lot).toMatchObject({ state: "available", item: { signed: true, altered: false, misprint: null } });
});

it("sends each lot's proxy state to the web, null when unknown", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec("ALTER TABLE inventory_lots ADD COLUMN merged_proxy_state TEXT;");
  fixture.sqlite.prepare("UPDATE inventory_lots SET merged_proxy_state='true' WHERE id=?").run(lotA);
  fixture.sqlite.prepare("UPDATE inventory_lots SET merged_proxy_state='false' WHERE id=?").run(lotB);
  fixture.sqlite.prepare("UPDATE inventory_lots SET merged_proxy_state='malformed' WHERE id=?").run(lotMain);

  const a = getNamedCollectionPage(fixture, idA);
  const b = getNamedCollectionPage(fixture, idB);
  const main = getNamedCollectionPage(fixture, idMain);
  if (a.state !== "available" || b.state !== "available" || main.state !== "available") {
    throw new Error("Scoped pages must be available");
  }
  expect(a.page.items[0]!.proxy).toBe(true);
  expect(b.page.items[0]!.proxy).toBe(false);
  expect(main.page.items[0]!.proxy).toBeNull();
  expect(getNamedCollectionLot(fixture, idA, lotA)).toMatchObject({
    state: "available",
    item: { proxy: true },
  });
});

it("returns an explicit empty page for a collection with no active head", () => {
  const fixture = scopedReadFixture();
  const manual = getNamedCollectionPage(fixture, idManual);
  expect(manual).toMatchObject({
    state: "available",
    page: { collectionId: idManual, kind: "manual", activeSnapshotId: null, totalLots: 0, totalQuantity: 0, items: [] },
  });
});

it("fails cross-collection and unknown lot lookups explicitly", () => {
  const fixture = scopedReadFixture();
  expect(getNamedCollectionLot(fixture, idA, lotB)).toEqual({ state: "not-found" });
  expect(getNamedCollectionLot(fixture, idB, lotA)).toEqual({ state: "not-found" });
  expect(getNamedCollectionLot(fixture, idA, "20000000-0000-4000-8000-00000000dead")).toEqual({
    state: "not-found",
  });
  expect(getNamedCollectionLot(fixture, idA, lotA)).toMatchObject({
    state: "available",
    collectionId: idA,
    item: { lotId: lotA, quantity: 5 },
  });
});

it("reports unknown and malformed public IDs without falling back to Main", () => {
  const fixture = scopedReadFixture();
  const unknown = "10000000-0000-4000-8000-00000000ffff";
  expect(resolveNamedCollectionScope(fixture, unknown)).toEqual({ state: "not-found" });
  expect(getNamedCollectionPage(fixture, unknown)).toEqual({ state: "not-found" });
  expect(getNamedCollectionHistory(fixture, "not-a-uuid")).toEqual({ state: "not-found" });
  expect(getNamedCollectionLot(fixture, unknown, lotMain)).toEqual({ state: "not-found" });
  expect(getNamedCollectionSetProgressPage(fixture, unknown)).toEqual({ state: "not-found" });
});

it("reads only the selected collection's snapshot history", () => {
  const fixture = scopedReadFixture();
  const history = getNamedCollectionHistory(fixture, idA);
  expect(history.state).toBe("available");
  if (history.state !== "available") return;
  expect(history).toMatchObject({ collectionId: idA, total: 2 });
  expect(history.entries.map((entry) => entry.snapshotId)).toEqual([snapA, snapAPrev]);
  expect(history.entries[0]).toMatchObject({
    isActive: true,
    operation: "import-replace",
    previousSnapshotId: snapAPrev,
  });
  expect(history.entries[1]).toMatchObject({ isActive: false, previousSnapshotId: null });
  expect(JSON.stringify(history)).not.toContain(nsA);
});

it("reports metadata absence for every scoped read", () => {
  connection = openDatabase(":memory:");
  expect(listNamedCollectionOverview(connection)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  expect(getNamedCollectionPage(connection, idA)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  expect(getNamedCollectionHistory(connection, idA)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  expect(getNamedCollectionLot(connection, idA, lotA)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  expect(getNamedCollectionSetProgressPage(connection, idA)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
});

it("refuses a scoped read when persisted metadata or its source is malformed", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.prepare("UPDATE named_collections SET name_key='not-canonical' WHERE id=?").run(idA);
  expect(() => getNamedCollectionPage(fixture, idA)).toThrow(NamedCollectionReadIntegrityError);
  expect(() => listNamedCollectionOverview(fixture)).toThrow(NamedCollectionReadIntegrityError);
});

it("refuses a scoped read when the mapped collection source is missing", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.prepare("DELETE FROM collection_sources WHERE namespace=?").run(nsA);
  expect(() => getNamedCollectionPage(fixture, idA)).toThrow("Named collection source is missing");
  expect(() => getNamedCollectionHistory(fixture, idA)).toThrow("Named collection source is missing");
});

it("keeps known and unknown current-value coverage independent per collection", () => {
  const fixture = scopedReadFixture();
  const listed = listNamedCollectionOverview(fixture);
  expect(listed.state).toBe("available");
  if (listed.state !== "available") return;
  const byId = new Map(listed.collections.map((collection) => [collection.collectionId, collection]));
  expect(byId.get(idA)?.currentValue).toEqual({
    state: "known",
    amount: "20.00",
    currency: "USD",
    pricedLots: 1,
    pricedQuantity: 5,
  });
  expect(byId.get(idB)?.currentValue).toEqual({
    state: "known",
    amount: "8.00",
    currency: "USD",
    pricedLots: 1,
    pricedQuantity: 2,
  });
  expect(byId.get(idMain)?.currentValue).toMatchObject({ state: "unknown", pricedLots: 0, pricedQuantity: 0 });
  expect(byId.get(idManual)?.currentValue).toMatchObject({ state: "unknown", pricedLots: 0, pricedQuantity: 0 });
});

it("computes overview totals in a constant number of statements as collections grow", () => {
  const fixture = scopedReadFixture();
  const namespaces = ["primary-collection", nsA, nsB, "authored-manual"];
  const countStatements = () => {
    let prepared = 0;
    const sqlite = new Proxy(fixture.sqlite, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            prepared += 1;
            return target.prepare(sql);
          };
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    getCollectionOverviewTotals({ ...fixture, sqlite } as DatabaseConnection, namespaces);
    return prepared;
  };
  const small = countStatements();
  for (let index = 0; index < 10; index++) {
    const suffix = String(index + 1).padStart(2, "0");
    fixture.sqlite.exec(`
      INSERT INTO collection_sources VALUES('budget-${suffix}','manual','${ts}','${ts}');
      INSERT INTO collection_snapshots VALUES('budget-snapshot-${suffix}','budget-${suffix}',NULL,NULL,'manual-edit','${ts}');
      INSERT INTO collection_source_heads VALUES('budget-${suffix}','budget-snapshot-${suffix}');
    `);
    namespaces.push(`budget-${suffix}`);
  }
  // One grouped totals read: adding binders must not add per-binder statements.
  expect(countStatements()).toBe(small);
});

// The marker readonly split-store readers carry. Real readers also create the
// active-search TEMP views; mirror them over the fixture's base tables so split
// mode exercises the same fast lookups as production.
function asCatalogReadView(conn: DatabaseConnection): DatabaseConnection {
  for (const table of [
    "printings",
    "oracle_cards",
    "source_snapshots",
    "oracle_name_aliases",
    "printing_name_aliases",
    "printing_finishes",
    "price_observations",
  ]) {
    if (
      conn.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
      !conn.sqlite
        .prepare("SELECT 1 FROM temp.sqlite_master WHERE type='view' AND name=?")
        .get(`active_search_${table}`)
    )
      conn.sqlite.exec(`CREATE TEMP VIEW active_search_${table} AS SELECT * FROM ${table}`);
  }
  Object.defineProperty(conn, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return conn;
}

it.each(["combined", "split"] as const)(
  "grouped overview totals equal each collection's own page totals in %s mode",
  (mode) => {
    const fixture = scopedReadFixture();
    const executed: string[] = [];
    const sqlite = new Proxy(fixture.sqlite, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            executed.push(sql);
            return target.prepare(sql);
          };
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const base = { ...fixture, sqlite } as DatabaseConnection;
    const catalog = mode === "split" ? asCatalogReadView(base) : base;
    const namespaces = ["primary-collection", nsA, nsB, "authored-manual"];
    const grouped = getCollectionOverviewTotals(catalog, namespaces);
    // Only the grouped call is inspected here; the page loop below prepares its own SQL.
    expect(executed.some((sql) => sql.includes("active_search_price_observations"))).toBe(mode === "split");
    const pageTotals = new Map(
      namespaces.map((namespace) => {
        const page = getCollectionReviewPage(catalog, namespace, { limit: 1 });
        return [
          namespace,
          {
            activeSnapshotId: page.activeSnapshotId,
            totalLots: page.totalLots,
            totalQuantity: page.totalQuantity,
            currentValue: page.currentValue,
          },
        ];
      }),
    );
    expect(grouped).toEqual(pageTotals);

    // Foil is priced; the nonfoil lot has no eligible observation and must stay unknown, not 0.
    expect(grouped.get(nsA)?.currentValue).toMatchObject({ state: "known", amount: "20.00", pricedQuantity: 5 });
    expect(grouped.get(nsB)?.currentValue).toMatchObject({ state: "known", amount: "8.00", pricedQuantity: 2 });
    expect(grouped.get("primary-collection")?.currentValue).toEqual({
      state: "unknown",
      reason: "no-known-prices",
      pricedLots: 0,
      pricedQuantity: 0,
    });
    // A bound collection with no head has zero lots and no snapshot.
    expect(grouped.get("authored-manual")).toEqual({
      activeSnapshotId: null,
      totalLots: 0,
      totalQuantity: 0,
      currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
    });
  },
);

it("resolves each overview price pair through the indexed lookup, not a correlated view scan", () => {
  const fixture = scopedReadFixture();
  // A nonfoil price that only retained history can answer: the active view below
  // is narrowed to foil, so the overview must use the same retained fallback as
  // the page instead of scanning the branch union.
  fixture.sqlite.exec(`
    INSERT INTO price_observations VALUES
      ('70000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000001','nonfoil','USD','scryfall',
       'daily-estimate',NULL,'2026-10-11T00:00:00.000Z','7.00','known',NULL,'60000000-0000-4000-8000-000000000001');
  `);
  const executed: string[] = [];
  const sqlite = new Proxy(fixture.sqlite, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          executed.push(sql);
          return target.prepare(sql);
        };
      const member = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const catalog = asCatalogReadView({ ...fixture, sqlite } as DatabaseConnection);
  catalog.sqlite.exec(`
    DROP VIEW temp.active_search_price_observations;
    CREATE TEMP VIEW active_search_price_observations AS
      SELECT * FROM price_observations WHERE finish='foil';
  `);
  const namespaces = ["primary-collection", nsA, nsB, "authored-manual"];
  const grouped = getCollectionOverviewTotals(catalog, namespaces);
  const pageTotals = new Map(
    namespaces.map((namespace) => {
      const page = getCollectionReviewPage(catalog, namespace, { limit: 1 });
      return [
        namespace,
        {
          activeSnapshotId: page.activeSnapshotId,
          totalLots: page.totalLots,
          totalQuantity: page.totalQuantity,
          currentValue: page.currentValue,
        },
      ];
    }),
  );
  expect(grouped).toEqual(pageTotals);
  // The main collection's nonfoil lot is priced from retained history alone.
  expect(grouped.get("primary-collection")?.currentValue).toMatchObject({
    state: "known",
    amount: "21.00",
    pricedQuantity: 3,
  });
  // Both pair lookups are prepared once; the fallback lives outside the grouped
  // query, so no overview statement correlates a price probe to a lot row.
  expect(executed.some((sql) => sql.includes("FROM active_search_price_observations"))).toBe(true);
  expect(executed.some((sql) => sql.includes("LEFT JOIN source_snapshots observation_source"))).toBe(true);
  expect(executed.some((sql) => /observation\.printing_id\s*=\s*lot\.printing_id/u.test(sql))).toBe(false);
});

it("treats a non-numeric known price as unpriced in both overview and page totals", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.prepare("UPDATE price_observations SET amount_text='not-a-number'").run();
  const overview = listNamedCollectionOverview(fixture);
  expect(overview.state).toBe("available");
  if (overview.state !== "available") return;
  const summary = overview.collections.find((collection) => collection.collectionId === idA);
  const page = getNamedCollectionPage(fixture, idA);
  expect(page.state).toBe("available");
  if (page.state !== "available") return;
  const unknown = { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 };
  expect(page.page.currentValue).toEqual(unknown);
  expect(summary?.currentValue).toEqual(page.page.currentValue);
});

it("keeps a retired primary out of the grouped overview", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec("ALTER TABLE named_collections ADD COLUMN retired_at TEXT");
  fixture.sqlite
    .prepare("UPDATE named_collections SET retired_at=? WHERE source_namespace='primary-collection'")
    .run(ts);
  // The page already reports the retired primary as empty; the grouped reader must agree.
  expect(getCollectionReviewPage(fixture, "primary-collection", { limit: 1 }).totalLots).toBe(0);
  const grouped = getCollectionOverviewTotals(fixture, ["primary-collection", nsA]);
  expect([...grouped.keys()]).toEqual([nsA]);
  expect(grouped.get(nsA)).toMatchObject({ totalLots: 1, totalQuantity: 5 });
});

it("orders history by created_at then insertion order, and paginates", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec(`
    INSERT INTO collection_snapshots VALUES('50000000-0000-4000-8000-0000000000a2','${nsA}','${snapA}','batch-a2','import-replace','2026-10-08T12:00:00.000Z');
    INSERT INTO collection_snapshots VALUES('50000000-0000-4000-8000-0000000000a3','${nsA}','${snapA}','batch-a3','import-replace','2026-10-09T12:00:00.000Z');
  `);
  const all = getNamedCollectionHistory(fixture, idA, { limit: 200 });
  expect(all.state).toBe("available");
  if (all.state !== "available") return;
  expect(all.total).toBe(4);
  // created_at DESC first; the equal-timestamp pair keeps insertion order DESC.
  expect(all.entries.map((entry) => entry.snapshotId)).toEqual([
    snapA,
    "50000000-0000-4000-8000-0000000000a3",
    snapAPrev,
    "50000000-0000-4000-8000-0000000000a2",
  ]);
  const page = getNamedCollectionHistory(fixture, idA, { offset: 1, limit: 2 });
  if (page.state !== "available") return;
  expect(page.entries.map((entry) => entry.snapshotId)).toEqual(["50000000-0000-4000-8000-0000000000a3", snapAPrev]);
  expect(page).toMatchObject({ offset: 1, limit: 2, total: 4 });
});

it("orders history by absolute time when timestamps use different offsets", () => {
  const fixture = scopedReadFixture();
  const later = "50000000-0000-4000-8000-0000000000a4";
  fixture.sqlite
    .prepare("INSERT INTO collection_snapshots VALUES(?,?,?,?,?,?)")
    .run(later, nsA, snapA, "batch-offset", "import-replace", "2026-10-10T01:00:00-12:00");
  const history = getNamedCollectionHistory(fixture, idA);
  if (history.state !== "available") throw new Error("Scoped history must be available");
  expect(history.entries.map((entry) => entry.snapshotId)).toEqual([later, snapA, snapAPrev]);
  expect(history.entries[1]!.isActive).toBe(true);
});

it("publishes manual-edit snapshots but refuses an unknown operation", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec(`
    INSERT INTO collection_snapshots VALUES('50000000-0000-4000-8000-0000000000b1','authored-manual',NULL,NULL,'manual-edit','2026-10-11T12:00:00.000Z');
    INSERT INTO collection_source_heads VALUES('authored-manual','50000000-0000-4000-8000-0000000000b1');
  `);
  const history = getNamedCollectionHistory(fixture, idManual);
  expect(history.state).toBe("available");
  if (history.state !== "available") return;
  expect(history.total).toBe(1);
  expect(history.entries[0]).toEqual({
    snapshotId: "50000000-0000-4000-8000-0000000000b1",
    previousSnapshotId: null,
    operation: "manual-edit",
    createdAt: "2026-10-11T12:00:00.000Z",
    isActive: true,
  });
  fixture.sqlite
    .prepare("UPDATE collection_snapshots SET operation='bogus' WHERE id=?")
    .run("50000000-0000-4000-8000-0000000000b1");
  expect(() => getNamedCollectionHistory(fixture, idManual)).toThrow(NamedCollectionReadIntegrityError);
});

it("fails closed when the active head points at a missing snapshot", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite
    .prepare("UPDATE collection_source_heads SET active_snapshot_id=? WHERE source_namespace=?")
    .run("50000000-0000-4000-8000-00000000dead", nsA);
  expect(() => getNamedCollectionPage(fixture, idA)).toThrow("missing or belongs to another source");
  expect(() => getNamedCollectionHistory(fixture, idA)).toThrow(NamedCollectionReadIntegrityError);
  expect(() => listNamedCollectionOverview(fixture)).toThrow(NamedCollectionReadIntegrityError);
});

it("fails closed when the active head points at another source's snapshot", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite
    .prepare("UPDATE collection_source_heads SET active_snapshot_id=? WHERE source_namespace=?")
    .run(snapB, nsA);
  expect(() => getNamedCollectionPage(fixture, idA)).toThrow("missing or belongs to another source");
});

it("fails closed when retained history has no active head", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.prepare("DELETE FROM collection_source_heads WHERE source_namespace=?").run(nsA);
  expect(() => getNamedCollectionPage(fixture, idA)).toThrow("retains history without an active snapshot");
  expect(() => getNamedCollectionHistory(fixture, idA)).toThrow("retains history without an active snapshot");
  // A metadata-only collection with neither head nor history still reads empty.
  expect(getNamedCollectionHistory(fixture, idManual)).toMatchObject({ state: "available", total: 0, entries: [] });
});

it("refuses an inactive historical lot while keeping the active lot exact", () => {
  const fixture = scopedReadFixture();
  expect(getNamedCollectionLot(fixture, idA, lotAOld)).toEqual({ state: "not-found" });
  expect(getNamedCollectionLot(fixture, idA, lotA)).toMatchObject({
    state: "available",
    collectionId: idA,
    item: { lotId: lotA, quantity: 5 },
  });
});

it("sorts and pages distinct lots inside one collection", () => {
  const fixture = scopedReadFixture();
  const lotA2 = "20000000-0000-4000-8000-0000000000a2";
  fixture.sqlite.exec(`
    INSERT INTO oracle_cards VALUES('40000000-0000-4000-8000-000000000002','Alpha Card');
    INSERT INTO printings VALUES('30000000-0000-4000-8000-000000000002','40000000-0000-4000-8000-000000000002','Alpha Card','aaa','Alpha Set','002','common','known');
    INSERT INTO inventory_lots VALUES('${lotA2}','40000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000002','nonfoil','near_mint','en',1,'import','${nsA}',NULL,2,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapA}','${lotA2}');
  `);
  const nameDesc = getNamedCollectionPage(fixture, idA, { sort: "name", direction: "desc" });
  const nameAsc = getNamedCollectionPage(fixture, idA, { sort: "name", direction: "asc" });
  const quantityAsc = getNamedCollectionPage(fixture, idA, { sort: "quantity", direction: "asc" });
  if (nameDesc.state !== "available" || nameAsc.state !== "available" || quantityAsc.state !== "available") {
    throw new Error("Scoped pages must be available");
  }
  expect(nameDesc.page.items.map((item) => item.lotId)).toEqual([lotA, lotA2]);
  expect(nameAsc.page.items.map((item) => item.lotId)).toEqual([lotA2, lotA]);
  expect(quantityAsc.page.items.map((item) => item.lotId)).toEqual([lotA2, lotA]);
  expect(nameDesc.page).toMatchObject({ matchingLots: 2, totalLots: 2 });
  const secondPage = getNamedCollectionPage(fixture, idA, { sort: "name", direction: "desc", limit: 1, offset: 1 });
  if (secondPage.state !== "available") return;
  expect(secondPage.page.items.map((item) => item.lotId)).toEqual([lotA2]);
  expect(secondPage.page.items[0]!.collectionId).toBe(idA);
});

it("counts a second entry of the same printing and finish as a copy, not as another version", () => {
  const fixture = groupedHoldingsFixture();
  const played = "20000000-0000-4000-8000-0000000000f7";
  fixture.sqlite.exec(`
    INSERT INTO inventory_lots
      (id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,import_batch_id,import_row_ordinal,purchase_price_amount,purchase_price_currency,acquired_at,created_at)
    VALUES ('${played}','${groupedCardIds.priced}','${groupedCardIds.pricedPrinting}','nonfoil','played','en',1,'import','${nsA}',NULL,9,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapA}','${played}');
  `);
  const result = getNamedCollectionPage(fixture, idA, { groupBy: "card" });
  if (result.state !== "available") throw new Error("Grouped page must be available");
  const priced = result.page.items.find((item) => item.oracleId === groupedCardIds.priced);
  expect(priced?.group).toMatchObject({ lots: 2, versions: 1, quantity: 2 });
});

it("groups matching lots by card and sums values only from known prices across printings, finishes and lots", () => {
  const fixture = groupedHoldingsFixture();
  const result = getNamedCollectionPage(fixture, idA, { groupBy: "card" });
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  const page = result.page;
  expect(page).toMatchObject({
    offset: 0,
    limit: 60,
    matchingCards: 6,
    matchingLots: 10,
    matchingQuantity: 22,
    totalLots: 10,
    totalQuantity: 22,
  });
  expect(page.currentValue).toEqual({
    state: "known",
    amount: "38.75",
    currency: "USD",
    pricedLots: 4,
    pricedQuantity: 11,
  });
  expect(page.items).toHaveLength(6);
  const shared = page.items.find((item) => item.oracleId === groupedCardIds.shared);
  // Priced and unpriced lots of one card: value counts only the priced copies and pricedQuantity says so.
  expect(shared).toMatchObject({
    lotId: groupedCardIds.l1c,
    group: { lots: 4, versions: 4, quantity: 11, pricedQuantity: 10, value: "37.50" },
  });
  expect(shared?.group?.pricedQuantity).toBeLessThan(shared?.group?.quantity ?? 0);
  // A card with only unpriced lots reports null value, never zero.
  const cheap = page.items.find((item) => item.oracleId === groupedCardIds.cheap);
  expect(cheap?.group).toEqual({ lots: 2, versions: 2, quantity: 3, pricedQuantity: 0, value: null });
  const priced = page.items.find((item) => item.oracleId === groupedCardIds.priced);
  expect(priced?.group).toEqual({ lots: 1, versions: 1, quantity: 1, pricedQuantity: 1, value: "1.25" });
  // Each lot with no known card is its own entry.
  const unknown = page.items.filter((item) => item.oracleId === undefined);
  expect(unknown.map((item) => item.lotId).sort()).toEqual([groupedCardIds.l5, groupedCardIds.l6].sort());
  expect(unknown.map((item) => item.group)).toEqual(
    expect.arrayContaining([
      { lots: 1, versions: 1, quantity: 4, pricedQuantity: 0, value: null },
      { lots: 1, versions: 1, quantity: 1, pricedQuantity: 0, value: null },
    ]),
  );
});

it("picks the dearest known-price printing as the grouped representative lot", () => {
  const fixture = groupedHoldingsFixture();
  const result = getNamedCollectionPage(fixture, idA, { groupBy: "card" });
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  expect(result.page.items.find((item) => item.oracleId === groupedCardIds.shared)).toMatchObject({
    lotId: groupedCardIds.l1c,
    printingId: groupedCardIds.betaPrinting,
    finish: "foil",
    quantity: 2,
    setCode: "bet",
    collectorNumber: "002",
    rarity: "common",
  });
  // With no known price, the representative tie-break is the lowest lot id.
  expect(result.page.items.find((item) => item.oracleId === groupedCardIds.cheap)).toMatchObject({
    lotId: groupedCardIds.l2a,
    printingId: groupedCardIds.cheapPrinting,
    finish: "nonfoil",
  });
});

it("sums only the matching printings of a card when a filter or search narrows the group", () => {
  const fixture = groupedHoldingsFixture();
  const setFiltered = getNamedCollectionPage(fixture, idA, {
    groupBy: "card",
    setCode: "bet",
    query: "Shared",
  });
  expect(setFiltered.state).toBe("available");
  if (setFiltered.state !== "available") return;
  expect(setFiltered.page).toMatchObject({ matchingCards: 1, matchingLots: 3, matchingQuantity: 6 });
  expect(setFiltered.page.items).toMatchObject([
    {
      oracleId: groupedCardIds.shared,
      lotId: groupedCardIds.l1c,
      group: { lots: 3, quantity: 6, pricedQuantity: 5, value: "17.50" },
    },
  ]);

  const foilSearch = getNamedCollectionPage(fixture, idA, {
    groupBy: "card",
    query: "Shared",
    filters: [{ kind: "finish", value: "foil" }],
  });
  expect(foilSearch.state).toBe("available");
  if (foilSearch.state !== "available") return;
  expect(foilSearch.page).toMatchObject({ matchingCards: 1, matchingLots: 2, matchingQuantity: 7 });
  expect(foilSearch.page.items).toMatchObject([
    {
      oracleId: groupedCardIds.shared,
      lotId: groupedCardIds.l1c,
      group: { lots: 2, quantity: 7, pricedQuantity: 7, value: "30.00" },
    },
  ]);
});

it("pages grouped card entries without repeating or skipping a card in either direction for every sort", () => {
  const fixture = groupedHoldingsFixture();
  const expectedKeys = [
    groupedCardIds.shared,
    groupedCardIds.cheap,
    groupedCardIds.priced,
    groupedCardIds.zed,
    groupedCardIds.l5,
    groupedCardIds.l6,
  ];
  for (const sort of ["name", "set", "collector-number", "rarity", "quantity", "price"] as const) {
    for (const direction of ["asc", "desc"] as const) {
      const seen: string[] = [];
      let offset = 0;
      for (;;) {
        const result = getNamedCollectionPage(fixture, idA, {
          groupBy: "card",
          sort,
          direction,
          limit: 2,
          offset,
        });
        expect(result.state).toBe("available");
        if (result.state !== "available") return;
        expect(result.page).toMatchObject({ matchingCards: 6, matchingLots: 10, matchingQuantity: 22 });
        for (const item of result.page.items) seen.push(item.oracleId ?? item.lotId);
        offset += result.page.items.length;
        if (offset >= 6 || result.page.items.length === 0) break;
      }
      expect(new Set(seen).size, `${sort} ${direction}`).toBe(6);
      expect([...seen].sort(), `${sort} ${direction}`).toEqual([...expectedKeys].sort());
    }
  }
  // Equal sort keys end on the representative's lot id ascending in both directions.
  const nameAsc = getNamedCollectionPage(fixture, idA, { groupBy: "card", sort: "name", direction: "asc" });
  const nameDesc = getNamedCollectionPage(fixture, idA, { groupBy: "card", sort: "name", direction: "desc" });
  if (nameAsc.state !== "available" || nameDesc.state !== "available") throw new Error("Pages must be available");
  expect(nameAsc.page.items.map((item) => item.oracleId ?? item.lotId)).toEqual([
    groupedCardIds.cheap,
    groupedCardIds.priced,
    groupedCardIds.shared,
    groupedCardIds.l5,
    groupedCardIds.l6,
    groupedCardIds.zed,
  ]);
  expect(nameDesc.page.items.map((item) => item.oracleId ?? item.lotId)).toEqual([
    groupedCardIds.zed,
    groupedCardIds.l5,
    groupedCardIds.l6,
    groupedCardIds.shared,
    groupedCardIds.priced,
    groupedCardIds.cheap,
  ]);
  const priceAsc = getNamedCollectionPage(fixture, idA, {
    groupBy: "card",
    sort: "price",
    direction: "asc",
    limit: 4,
  });
  const priceDesc = getNamedCollectionPage(fixture, idA, {
    groupBy: "card",
    sort: "price",
    direction: "desc",
    limit: 4,
  });
  if (priceAsc.state !== "available" || priceDesc.state !== "available") throw new Error("Pages must be available");
  expect(priceAsc.page.items.slice(0, 2).map((item) => item.oracleId)).toEqual([
    groupedCardIds.priced,
    groupedCardIds.shared,
  ]);
  expect(priceDesc.page.items.slice(0, 2).map((item) => item.oracleId)).toEqual([
    groupedCardIds.shared,
    groupedCardIds.priced,
  ]);
  // Unknown-value cards sort last in both directions.
  expect(priceAsc.page.items.slice(2).every((item) => item.group?.value === null)).toBe(true);
  expect(priceDesc.page.items.slice(2).every((item) => item.group?.value === null)).toBe(true);
  // 500 copies at $1.25 are worth more together, but the $5.00 printing still comes first.
  fixture.sqlite.prepare("UPDATE inventory_lots SET quantity=500 WHERE id=?").run(groupedCardIds.l3);
  const manyCheap = getNamedCollectionPage(fixture, idA, { groupBy: "card", sort: "price", direction: "desc" });
  if (manyCheap.state !== "available") throw new Error("Page must be available");
  expect(manyCheap.page.items.slice(0, 2)).toMatchObject([
    { oracleId: groupedCardIds.shared, comparisonPrice: { state: "known", amount: "5.00" }, group: { value: "37.50" } },
    {
      oracleId: groupedCardIds.priced,
      comparisonPrice: { state: "known", amount: "1.25" },
      group: { value: "625.00" },
    },
  ]);
});

it("orders grouped sort ties by representative lot id so paging never repeats or skips an entry", () => {
  const fixture = scopedReadFixture();
  const tieOracle = "40000000-0000-4000-8000-000000000000";
  const tiePrinting = "30000000-0000-4000-8000-0000000000f0";
  const tieLot = "20000000-0000-4000-8000-0000000000f0";
  fixture.sqlite.exec(`
    INSERT INTO oracle_cards VALUES('${tieOracle}','Shared Card');
    INSERT INTO printings VALUES('${tiePrinting}','${tieOracle}','Shared Card','tst','Test Set','001','rare','known');
    INSERT INTO inventory_lots VALUES('${tieLot}','${tieOracle}','${tiePrinting}','nonfoil','near_mint','en',1,'import','${nsA}',NULL,2,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapA}','${tieLot}');
  `);
  for (const direction of ["asc", "desc"] as const) {
    const first = getNamedCollectionPage(fixture, idA, {
      groupBy: "card",
      sort: "name",
      direction,
      limit: 1,
      offset: 0,
    });
    const second = getNamedCollectionPage(fixture, idA, {
      groupBy: "card",
      sort: "name",
      direction,
      limit: 1,
      offset: 1,
    });
    if (first.state !== "available" || second.state !== "available") throw new Error("Pages must be available");
    expect(first.page.matchingCards).toBe(2);
    // Both cards share name, set and collector number; tie-break is the representative lot id ascending.
    expect(first.page.items.map((item) => item.lotId)).toEqual([lotA]);
    expect(second.page.items.map((item) => item.lotId)).toEqual([tieLot]);
  }
});

it("filters lots by card identity so card= lists exactly the lots behind one grouped entry", () => {
  const fixture = groupedHoldingsFixture();
  const ungrouped = getNamedCollectionPage(fixture, idA, { oracleId: groupedCardIds.shared, limit: 300 });
  expect(ungrouped.state).toBe("available");
  if (ungrouped.state !== "available") return;
  expect(ungrouped.page).toMatchObject({ matchingLots: 4, matchingQuantity: 11 });
  expect("matchingCards" in ungrouped.page).toBe(false);
  expect(ungrouped.page.items.map((item) => item.lotId).sort()).toEqual(
    [lotA, groupedCardIds.l1b, groupedCardIds.l1c, groupedCardIds.l1d].sort(),
  );
  expect(ungrouped.page.items.reduce((total, item) => total + item.quantity, 0)).toBe(11);

  const grouped = getNamedCollectionPage(fixture, idA, { groupBy: "card", oracleId: groupedCardIds.shared });
  expect(grouped.state).toBe("available");
  if (grouped.state !== "available") return;
  expect(grouped.page).toMatchObject({ matchingCards: 1, matchingLots: 4, matchingQuantity: 11 });
  expect(grouped.page.items).toHaveLength(1);
  expect(grouped.page.items[0]).toMatchObject({
    lotId: groupedCardIds.l1c,
    group: { lots: 4, versions: 4, quantity: 11, pricedQuantity: 10, value: "37.50" },
  });

  const foil = getNamedCollectionPage(fixture, idA, {
    oracleId: groupedCardIds.shared,
    filters: [{ kind: "finish", value: "foil" }],
  });
  expect(foil.state).toBe("available");
  if (foil.state !== "available") return;
  expect(foil.page).toMatchObject({ matchingLots: 2, matchingQuantity: 7 });
  expect(foil.page.items.map((item) => item.lotId).sort()).toEqual([lotA, groupedCardIds.l1c].sort());
});

it("keeps ungrouped pages free of grouped fields and reports zero matching cards on an empty grouped page", () => {
  const fixture = groupedHoldingsFixture();
  const plain = getNamedCollectionPage(fixture, idA, { limit: 300 });
  expect(plain.state).toBe("available");
  if (plain.state !== "available") return;
  expect("matchingCards" in plain.page).toBe(false);
  expect(plain.page.items.every((item) => !("group" in item))).toBe(true);

  const empty = getNamedCollectionPage(fixture, idManual, { groupBy: "card" });
  expect(empty).toMatchObject({ state: "available", page: { matchingCards: 0, items: [] } });
});

// --- Scoped maintenance export ----------------------------------------------
//
// The export resolves the same public UUID to one internal source and reuses
// the Main exporter, so A/B stay physically distinct and the internal namespace
// never reaches the content or a public identity.

function grantImportedProvenance(conn: DatabaseConnection): void {
  conn.sqlite.prepare("INSERT INTO import_batches VALUES('batch-a',?,?,?)").run(nsA, "generic-v1", "a".repeat(64));
  conn.sqlite.prepare("INSERT INTO import_rows VALUES('batch-a',1,?)").run(
    JSON.stringify({
      set_name: "Test Set",
      rarity: "rare",
      manabox_id: "mb-a",
      misprint: "false",
      altered: "false",
      purchase_currency: "USD",
    }),
  );
  conn.sqlite
    .prepare(
      "UPDATE inventory_lots SET import_batch_id='batch-a', import_row_ordinal=1, purchase_price_amount='4.5000', purchase_price_currency='USD', acquired_at='2026-01-02T00:00:00.000Z' WHERE id=?",
    )
    .run(lotA);
}

function grantManualHolding(conn: DatabaseConnection): void {
  conn.sqlite.exec(`
    INSERT INTO inventory_lots VALUES('30000000-0000-4000-8000-0000000000a1','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','nonfoil','near_mint','en',3,'manual','authored-manual',NULL,1,NULL,NULL,NULL,'${ts}');
    INSERT INTO collection_snapshots VALUES('50000000-0000-4000-8000-0000000000b2','authored-manual',NULL,NULL,'manual-edit','${ts}');
    INSERT INTO collection_snapshot_lots VALUES('50000000-0000-4000-8000-0000000000b2','30000000-0000-4000-8000-0000000000a1');
    INSERT INTO collection_source_heads VALUES('authored-manual','50000000-0000-4000-8000-0000000000b2');
  `);
}

it("exports exactly one collection's active lots and round-trips the parsed metadata", () => {
  const fixture = scopedReadFixture();
  grantImportedProvenance(fixture);

  const a = exportNamedCollectionCsv(fixture, idA);
  expect(a.state).toBe("available");
  if (a.state !== "available") return;
  expect(a.export.format).toBe("generic-collection-csv");
  expect(a.export.rows).toBe(1);
  expect(a.export.quantity).toBe(5);
  const aLines = a.export.content.trim().split(/\r?\n/u);
  expect(aLines).toHaveLength(2);
  expect(aLines[0]!.startsWith("Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,")).toBe(true);
  expect(aLines[1]!.split(",")[6]).toBe("5");
  expect(a.export.content).not.toContain(nsA);
  expect(a.export.content).not.toContain("sourceNamespace");
  const parsedA = parseGenericCollectionCsv(a.export.content, {
    headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
    acceptedMetadataColumns: ["set_name", "rarity"],
  });
  expect(parsedA.totalQuantity).toBe(5);
  expect(parsedA.rows[0]!.value).toMatchObject({
    quantity: 5,
    finish: "foil",
    scryfallId: "30000000-0000-4000-8000-000000000001",
    purchasePrice: "4.5000",
    purchaseCurrency: "USD",
  });

  // B is a separate physical lot on the same printing with a different head and
  // quantity. The historical A lot (quantity 4) must never appear.
  const b = exportNamedCollectionCsv(fixture, idB);
  expect(b.state).toBe("available");
  if (b.state !== "available") return;
  expect(b.export.quantity).toBe(2);
  expect(b.export.content).not.toBe(a.export.content);
  expect(b.export.content.trim().split(/\r?\n/u)).toHaveLength(2);
  expect(b.export.content.trim().split(/\r?\n/u)[1]!.split(",")[6]).toBe("2");
  expect(b.export.content).not.toContain(nsB);
});

it("round-trips ManaBox provenance and exports a valid manual holding", () => {
  const fixture = scopedReadFixture();
  grantImportedProvenance(fixture);
  grantManualHolding(fixture);

  const manabox = exportNamedCollectionCsv(fixture, idA, { format: "manabox-collection-csv" });
  expect(manabox.state).toBe("available");
  if (manabox.state !== "available") return;
  expect(manabox.export.format).toBe("manabox-collection-csv");
  expect(manabox.export.quantity).toBe(5);
  const parsed = parseManaBoxCollectionCsv(manabox.export.content);
  expect(parsed.state).toBe("ready");
  expect(parsed.rows).toHaveLength(1);
  expect(parsed.totalQuantity).toBe(5);

  const manual = exportNamedCollectionCsv(fixture, idManual);
  expect(manual.state).toBe("available");
  if (manual.state !== "available") return;
  expect(manual.export.rows).toBe(1);
  expect(manual.export.quantity).toBe(3);
  expect(manual.export.content).toContain("Shared Card");
  expect(manual.export.content).not.toContain("authored-manual");
});

it("exports scoped quantity and card-name text lines without publishing namespaces", () => {
  const fixture = scopedReadFixture();
  grantImportedProvenance(fixture);
  grantManualHolding(fixture);

  const a = exportNamedCollectionText(fixture, idA);
  expect(a.state).toBe("available");
  if (a.state !== "available") return;
  expect(a.export).toEqual({
    format: "collection-text",
    rows: 1,
    quantity: 5,
    content: "5 Shared Card\r\n",
  });

  const b = exportNamedCollectionText(fixture, idB);
  expect(b.state).toBe("available");
  if (b.state !== "available") return;
  expect(b.export).toEqual({ format: "collection-text", rows: 1, quantity: 2, content: "2 Shared Card\r\n" });

  const manual = exportNamedCollectionText(fixture, idManual);
  expect(manual.state).toBe("available");
  if (manual.state !== "available") return;
  expect(manual.export).toEqual({ format: "collection-text", rows: 1, quantity: 3, content: "3 Shared Card\r\n" });

  for (const content of [a.export.content, b.export.content, manual.export.content]) {
    for (const secret of [nsA, nsB, "authored-manual", "primary-collection", "sourceNamespace"])
      expect(content).not.toContain(secret);
  }
  expect(exportNamedCollectionText(fixture, "10000000-0000-4000-8000-00000000ffff")).toEqual({ state: "not-found" });
  expect(exportNamedCollectionText(fixture, "not-a-uuid")).toEqual({ state: "not-found" });
});

it("fails closed for unknown, malformed, absent and inconsistent export targets", () => {
  const fixture = scopedReadFixture();
  expect(exportNamedCollectionCsv(fixture, "10000000-0000-4000-8000-00000000ffff")).toEqual({ state: "not-found" });
  expect(exportNamedCollectionCsv(fixture, "not-a-uuid")).toEqual({ state: "not-found" });
  expect(exportNamedCollectionCsv(fixture, idA, { format: "generic-collection-csv" }).state).toBe("available");

  fixture.sqlite.prepare("UPDATE named_collections SET name_key='not-canonical' WHERE id=?").run(idA);
  expect(() => exportNamedCollectionCsv(fixture, idA)).toThrow(NamedCollectionReadIntegrityError);

  connection = openDatabase(":memory:");
  expect(exportNamedCollectionCsv(connection, idA)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
});

function binderCoverFixture() {
  const fixture = scopedReadFixture();
  const planeswalkerPrinting = "31000000-0000-4000-8000-000000000001";
  const doubleFacedPrinting = "31000000-0000-4000-8000-000000000002";
  const missingPrinting = "31000000-0000-4000-8000-000000000003";
  fixture.sqlite.exec(`
    CREATE TABLE card_faces(oracle_id TEXT, face_index INTEGER, facts_json TEXT);
    CREATE TABLE named_collection_presentations(collection_id TEXT PRIMARY KEY, accent_color TEXT, cover_printing_id TEXT, cover_face_index INTEGER, cover_size TEXT);
    INSERT INTO oracle_cards VALUES
      ('42000000-0000-4000-8000-000000000001','Fixture Walker'),
      ('42000000-0000-4000-8000-000000000002','Fixture Double');
    INSERT INTO printings VALUES
      ('${planeswalkerPrinting}','42000000-0000-4000-8000-000000000001','Fixture Walker','tst','Test Set','101','rare','known'),
      ('${doubleFacedPrinting}','42000000-0000-4000-8000-000000000002','Fixture Double','tst','Test Set','102','rare','known');
    INSERT INTO card_faces VALUES
      ('42000000-0000-4000-8000-000000000001',0,'{"typeLine":{"state":"known","value":"Legendary Planeswalker — Fixture"}}'),
      ('42000000-0000-4000-8000-000000000002',0,'{"typeLine":{"state":"known","value":"Legendary Creature — Front"}}'),
      ('42000000-0000-4000-8000-000000000002',1,'{"typeLine":{"state":"known","value":"Legendary Planeswalker — Back"}}');
    INSERT INTO named_collection_presentations VALUES
      ('${idA}', NULL, '${planeswalkerPrinting}', 0, 'normal'),
      ('${idB}', NULL, '${doubleFacedPrinting}', 1, 'normal'),
      ('${idMain}', NULL, '${missingPrinting}', 0, 'small');
  `);
  return fixture;
}

it("reads the shown cover face type line for the overview and binder page", () => {
  const fixture = binderCoverFixture();
  const listed = listNamedCollectionOverview(fixture);
  expect(listed.state).toBe("available");
  if (listed.state !== "available") return;
  const byId = new Map(listed.collections.map((collection) => [collection.collectionId, collection]));
  expect(byId.get(idA)?.coverTypeLine).toBe("Legendary Planeswalker — Fixture");
  expect(byId.get(idB)?.coverTypeLine).toBe("Legendary Planeswalker — Back");
  expect(byId.get(idMain)?.coverTypeLine).toBeNull();
  expect(byId.get(idManual)?.coverTypeLine).toBeNull();

  for (const [collectionId, coverTypeLine] of [
    [idA, "Legendary Planeswalker — Fixture"],
    [idB, "Legendary Planeswalker — Back"],
    [idMain, null],
  ] as const) {
    const page = getNamedCollectionPage(fixture, collectionId);
    expect(page.state).toBe("available");
    if (page.state !== "available") return;
    expect(page.page.coverTypeLine).toBe(coverTypeLine);
  }
});

it("runs no cover type lookup for a binder list without covers", () => {
  const fixture = scopedReadFixture();
  fixture.sqlite.exec(`
    CREATE TABLE card_faces(oracle_id TEXT, face_index INTEGER, facts_json TEXT);
    CREATE TABLE named_collection_presentations(collection_id TEXT PRIMARY KEY, accent_color TEXT, cover_printing_id TEXT, cover_face_index INTEGER, cover_size TEXT);
    INSERT INTO named_collection_presentations VALUES('${idA}', '#03A9F4', NULL, NULL, NULL);
  `);
  const statements: string[] = [];
  const sqlite = new Proxy(fixture.sqlite, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      const member = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  const listed = listNamedCollectionOverview({ ...fixture, sqlite } as DatabaseConnection);
  expect(listed.state).toBe("available");
  if (listed.state !== "available") return;
  expect(listed.collections.find((collection) => collection.collectionId === idA)?.coverTypeLine).toBeNull();
  expect(statements.some((sql) => sql.includes("FROM card_faces"))).toBe(false);
  expect(statements.some((sql) => sql.includes("FROM printings"))).toBe(false);
});
