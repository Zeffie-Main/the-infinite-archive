import { afterEach, expect, it } from "vitest";
import { parseCsvRecords, parseGenericCollectionCsv } from "./collection-csv.js";
import { exportCurrentCollectionCsv, exportCurrentCollectionText } from "./collection-export.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import {
  manaboxCollectionCsvModernHeaders,
  manaboxCollectionCsvRequirements,
  parseManaBoxCollectionCsv,
} from "./manabox-csv.js";
import {
  exportAllNamedCollectionsCsv,
  exportNamedCollectionCsv,
  NamedCollectionExportRepresentabilityError,
  NamedCollectionReadIntegrityError,
} from "./named-collection-read.js";
import { installNamedCollectionRetirementSchema, retireNamedCollectionIdentity } from "./named-collection-schema.js";

const connections: DatabaseConnection[] = [];
afterEach(() => {
  for (const connection of connections) connection.close();
  connections.length = 0;
});

const ts = "2026-10-20T12:00:00.000Z";
const idA = "10000000-0000-4000-8000-000000000001";
const idB = "10000000-0000-4000-8000-000000000002";
const idMain = "10000000-0000-4000-8000-000000000003";
const idEmpty = "10000000-0000-4000-8000-000000000004";
const idRetired = "10000000-0000-4000-8000-000000000005";
const idLegacy = "10000000-0000-4000-8000-000000000006";
const lotA = [
  "20000000-0000-4000-8000-000000000001",
  "20000000-0000-4000-8000-000000000002",
  "20000000-0000-4000-8000-000000000003",
  "20000000-0000-4000-8000-000000000004",
];
const lotB = "20000000-0000-4000-8000-000000000005";
const lotMain = "20000000-0000-4000-8000-000000000006";
const lotRetired = "20000000-0000-4000-8000-000000000007";
const lotLegacy = "20000000-0000-4000-8000-000000000008";
const snapA = "50000000-0000-4000-8000-000000000001";
const snapB = "50000000-0000-4000-8000-000000000002";
const snapMain = "50000000-0000-4000-8000-000000000003";
const snapRetired = "50000000-0000-4000-8000-000000000004";
const snapLegacy = "50000000-0000-4000-8000-000000000005";
const p1 = "30000000-0000-4000-8000-000000000001";
const p2 = "30000000-0000-4000-8000-000000000002";
const p3 = "30000000-0000-4000-8000-000000000003";
const p4 = "30000000-0000-4000-8000-000000000004";
const p5 = "30000000-0000-4000-8000-000000000005";
const o1 = "40000000-0000-4000-8000-000000000001";
const o2 = "40000000-0000-4000-8000-000000000002";
const o3 = "40000000-0000-4000-8000-000000000003";
const o4 = "40000000-0000-4000-8000-000000000004";
const o5 = "40000000-0000-4000-8000-000000000005";
const nsA = "collection-aaaa";
const nsB = "collection-bbbb";
const nsPrimary = "primary-collection";
const nsRetired = "collection-retired";
const nsLegacy = "collection-legacy";
const headers = ["Binder Name", "Binder Type", ...manaboxCollectionCsvModernHeaders];

function track(connection: DatabaseConnection): DatabaseConnection {
  connections.push(connection);
  return connection;
}

function createSchema(): DatabaseConnection {
  const connection = track(openDatabase(":memory:"));
  connection.sqlite.pragma("recursive_triggers = ON");
  connection.sqlite.exec(`
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,0,'healthy');
    CREATE TABLE collection_sources(namespace TEXT PRIMARY KEY, source_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE collection_source_heads(source_namespace TEXT PRIMARY KEY, active_snapshot_id TEXT NOT NULL);
    CREATE TABLE collection_snapshots(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, previous_snapshot_id TEXT, import_batch_id TEXT, operation TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE collection_snapshot_lots(snapshot_id TEXT NOT NULL, inventory_lot_id TEXT NOT NULL);
    CREATE TABLE inventory_lots(id TEXT PRIMARY KEY, oracle_id TEXT, printing_id TEXT, finish TEXT, condition TEXT NOT NULL, language TEXT, quantity INTEGER NOT NULL, source_kind TEXT NOT NULL, source_namespace TEXT NOT NULL, import_batch_id TEXT, import_row_ordinal INTEGER, purchase_price_amount TEXT, purchase_price_currency TEXT, acquired_at TEXT, created_at TEXT NOT NULL, signed INTEGER, altered INTEGER, misprint INTEGER);
    CREATE TABLE printings(printing_id TEXT PRIMARY KEY, oracle_id TEXT, name TEXT, set_code TEXT, set_name TEXT, collector_number TEXT, rarity TEXT);
    CREATE TABLE oracle_cards(oracle_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE import_batches(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, adapter_version TEXT, content_sha256 TEXT);
    CREATE TABLE import_rows(batch_id TEXT NOT NULL, row_ordinal INTEGER NOT NULL, raw_values_json TEXT);
  `);
  connection.sqlite.transaction(() => installNamedCollectionRetirementSchema(connection.sqlite))();
  return connection;
}

function insertSource(connection: DatabaseConnection, namespace: string, kind: "import" | "manual"): void {
  connection.sqlite.prepare("INSERT INTO collection_sources VALUES(?,?,?,?)").run(namespace, kind, ts, ts);
}

function insertIdentity(
  connection: DatabaseConnection,
  id: string,
  namespace: string,
  displayName: string,
  retiredAt: string | null = null,
): void {
  connection.sqlite
    .prepare(
      `INSERT INTO named_collections
        (id,source_namespace,display_name,name_key,created_at,updated_at,retired_at)
        VALUES(?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      namespace,
      displayName,
      displayName.trim().normalize("NFC").toLowerCase().normalize("NFC"),
      ts,
      ts,
      retiredAt,
    );
}

function insertHead(connection: DatabaseConnection, namespace: string, snapshotId: string): void {
  connection.sqlite.prepare("INSERT INTO collection_source_heads VALUES(?,?)").run(namespace, snapshotId);
}

function insertSnapshot(
  connection: DatabaseConnection,
  snapshotId: string,
  namespace: string,
  operation: "import-replace" | "manual-edit",
  batchId: string | null,
): void {
  connection.sqlite
    .prepare("INSERT INTO collection_snapshots VALUES(?,?,?,?,?,?)")
    .run(snapshotId, namespace, null, batchId, operation, ts);
}

function insertLot(
  connection: DatabaseConnection,
  input: {
    id: string;
    oracleId: string;
    printingId: string;
    finish: "nonfoil" | "foil";
    quantity: number;
    namespace: string;
    batchId: string | null;
    ordinal: number | null;
    amount: string;
    acquiredAt: string;
  },
): void {
  connection.sqlite
    .prepare(
      `INSERT INTO inventory_lots
        (id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,
         import_batch_id,import_row_ordinal,purchase_price_amount,purchase_price_currency,acquired_at,created_at)
        VALUES(?,?,?,?,'near_mint','en',?,?,?,?,?,?,'USD',?,?)`,
    )
    .run(
      input.id,
      input.oracleId,
      input.printingId,
      input.finish,
      input.quantity,
      input.batchId ? "import" : "manual",
      input.namespace,
      input.batchId,
      input.ordinal,
      input.amount,
      input.acquiredAt,
      ts,
    );
}

function insertMembership(connection: DatabaseConnection, snapshotId: string, lotId: string): void {
  connection.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES(?,?)").run(snapshotId, lotId);
}

function metadata(overrides: Record<string, string | undefined> = {}): string {
  return JSON.stringify({
    set_name: "Masters 25",
    rarity: "common",
    manabox_id: "mb-arbor",
    misprint: "false",
    altered: "false",
    signed: "false",
    proxy: "false",
    purchase_currency: "USD",
    ...overrides,
  });
}

function insertImportRow(
  connection: DatabaseConnection,
  batchId: string,
  ordinal: number,
  rawValuesJson: string,
): void {
  connection.sqlite.prepare("INSERT INTO import_rows VALUES(?,?,?)").run(batchId, ordinal, rawValuesJson);
}

function overviewFixture(): DatabaseConnection {
  const connection = createSchema();
  connection.sqlite.exec(`
    INSERT INTO oracle_cards VALUES
      ('${o1}','Arbor Elf'),
      ('${o2}','Delver of Secrets // Insectile Aberration'),
      ('${o3}','Sol Ring'),
      ('${o4}','Retired Card'),
      ('${o5}','Legacy Card');
    INSERT INTO printings VALUES
      ('${p1}','${o1}','Arbor Elf','a25','Masters 25','160','common'),
      ('${p2}','${o2}','Delver of Secrets // Insectile Aberration','isd','Innistrad','51','rare'),
      ('${p3}','${o3}','Sol Ring','c21','Commander 2021','263','rare'),
      ('${p4}','${o4}','Retired Card','tst','Retired Set','999','common'),
      ('${p5}','${o5}','Legacy Card','tst','Legacy Set','998','common');
  `);

  insertSource(connection, nsA, "import");
  insertSource(connection, nsB, "import");
  insertSource(connection, nsPrimary, "import");
  insertSource(connection, nsRetired, "import");
  insertSource(connection, "collection-empty", "manual");

  insertIdentity(connection, idA, nsA, "Alpha Binder");
  insertIdentity(connection, idB, nsB, 'Bravo, "Binder"');
  insertIdentity(connection, idMain, nsPrimary, "Main collection");
  insertIdentity(connection, idEmpty, "collection-empty", "Empty Binder");
  insertIdentity(connection, idRetired, nsRetired, "Retired Binder", "2026-10-20T13:00:00.000Z");

  insertSnapshot(connection, snapA, nsA, "import-replace", "batch-a");
  insertSnapshot(connection, snapB, nsB, "import-replace", "batch-b");
  insertSnapshot(connection, snapMain, nsPrimary, "import-replace", "batch-main");
  insertSnapshot(connection, snapRetired, nsRetired, "import-replace", "batch-retired");
  insertHead(connection, nsA, snapA);
  insertHead(connection, nsB, snapB);
  insertHead(connection, nsPrimary, snapMain);
  insertHead(connection, nsRetired, snapRetired);

  connection.sqlite
    .prepare("INSERT INTO import_batches VALUES(?,?,?,?)")
    .run("batch-a", nsA, "manabox-v3", "a".repeat(64));
  connection.sqlite
    .prepare("INSERT INTO import_batches VALUES(?,?,?,?)")
    .run("batch-b", nsB, "manabox-v3", "b".repeat(64));
  connection.sqlite
    .prepare("INSERT INTO import_batches VALUES(?,?,?,?)")
    .run("batch-main", nsPrimary, "manabox-v3", "c".repeat(64));
  connection.sqlite
    .prepare("INSERT INTO import_batches VALUES(?,?,?,?)")
    .run("batch-retired", nsRetired, "manabox-v3", "d".repeat(64));

  const flags = [
    ["false", "false"],
    ["true", "false"],
    ["false", "true"],
    ["true", "true"],
  ] as const;
  flags.forEach(([signed, proxy], index) => {
    insertLot(connection, {
      id: lotA[index]!,
      oracleId: o1,
      printingId: p1,
      finish: "nonfoil",
      quantity: 1,
      namespace: nsA,
      batchId: "batch-a",
      ordinal: index + 1,
      amount: "1.25",
      acquiredAt: ts,
    });
    insertImportRow(connection, "batch-a", index + 1, metadata({ signed, proxy }));
    insertMembership(connection, snapA, lotA[index]!);
  });

  insertLot(connection, {
    id: lotB,
    oracleId: o2,
    printingId: p2,
    finish: "foil",
    quantity: 2,
    namespace: nsB,
    batchId: "batch-b",
    ordinal: 1,
    amount: "2.50",
    acquiredAt: "2026-10-20T12:05:00.000Z",
  });
  insertImportRow(
    connection,
    "batch-b",
    1,
    metadata({
      set_name: 'Innistrad, "Deluxe"',
      rarity: "rare",
      manabox_id: "mb-delver",
      signed: "true",
      proxy: "false",
    }),
  );
  insertMembership(connection, snapB, lotB);

  insertLot(connection, {
    id: lotMain,
    oracleId: o3,
    printingId: p3,
    finish: "nonfoil",
    quantity: 1,
    namespace: nsPrimary,
    batchId: "batch-main",
    ordinal: 1,
    amount: "3.00",
    acquiredAt: "2026-10-20T12:10:00.000Z",
  });
  insertImportRow(
    connection,
    "batch-main",
    1,
    metadata({ set_name: "Commander 2021", rarity: "rare", manabox_id: "mb-sol" }),
  );
  insertMembership(connection, snapMain, lotMain);

  insertLot(connection, {
    id: lotRetired,
    oracleId: o4,
    printingId: p4,
    finish: "nonfoil",
    quantity: 9,
    namespace: nsRetired,
    batchId: "batch-retired",
    ordinal: 1,
    amount: "9.00",
    acquiredAt: ts,
  });
  insertImportRow(
    connection,
    "batch-retired",
    1,
    metadata({ set_name: "Retired Set", rarity: "common", manabox_id: "mb-retired" }),
  );
  insertMembership(connection, snapRetired, lotRetired);

  return connection;
}

function snapshotCounts(connection: DatabaseConnection): Record<string, number> {
  return Object.fromEntries(
    [
      "named_collections",
      "collection_sources",
      "collection_source_heads",
      "collection_snapshots",
      "collection_snapshot_lots",
      "inventory_lots",
      "import_rows",
      "import_batches",
    ].map((table) => [table, connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number]),
  );
}

function addLegacyCollection(connection: DatabaseConnection): void {
  insertSource(connection, nsLegacy, "import");
  insertIdentity(connection, idLegacy, nsLegacy, "Legacy Binder");
  insertSnapshot(connection, snapLegacy, nsLegacy, "import-replace", "batch-legacy");
  insertHead(connection, nsLegacy, snapLegacy);
  connection.sqlite
    .prepare("INSERT INTO import_batches VALUES(?,?,?,?)")
    .run("batch-legacy", nsLegacy, "manabox-v2", "e".repeat(64));
  insertLot(connection, {
    id: lotLegacy,
    oracleId: o5,
    printingId: p5,
    finish: "nonfoil",
    quantity: 1,
    namespace: nsLegacy,
    batchId: "batch-legacy",
    ordinal: 1,
    amount: "0.25",
    acquiredAt: ts,
  });
  insertImportRow(
    connection,
    "batch-legacy",
    1,
    JSON.stringify({
      set_name: "Legacy Set",
      rarity: "common",
      manabox_id: "mb-legacy",
      misprint: "false",
      altered: "false",
      purchase_currency: "USD",
    }),
  );
  insertMembership(connection, snapLegacy, lotLegacy);
}

it("exports mixed binder sources as ordinary generic rows with binder locations and exact proxy states", () => {
  const connection = overviewFixture();
  const format = "generic-all-collections-csv";
  const original = exportAllNamedCollectionsCsv(connection, format);
  const updateBravoRow = connection.sqlite.prepare(
    "UPDATE import_rows SET raw_values_json=? WHERE batch_id='batch-b' AND row_ordinal=1",
  );
  connection.sqlite.prepare("UPDATE import_batches SET adapter_version='generic-v1' WHERE id='batch-b'").run();
  updateBravoRow.run(JSON.stringify({ proxy: "false", misprint: "false", altered: "false", signed: "true" }));
  expect(exportAllNamedCollectionsCsv(connection, format)).toEqual(original);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);

  const location = '=Bravo, "Binder"';
  connection.sqlite
    .prepare("UPDATE named_collections SET display_name=?, name_key=? WHERE id=?")
    .run(location, location.toLowerCase(), idB);
  updateBravoRow.run(JSON.stringify({ proxy: "unknown" }));
  const before = snapshotCounts(connection);
  const result = exportAllNamedCollectionsCsv(connection, format);
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  expect(result.export).toMatchObject({
    format,
    adapterVersion: "generic-all-collections-v1",
    rows: 6,
    quantity: 7,
    includedCollections: 3,
    omittedEmptyCollections: 1,
  });
  const content = result.export.content;
  expect(content.split("\r\n")[0]).toBe(
    "Location,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding,Misprint,Altered,Signed,Proxy",
  );
  expect(content).toContain(`"'=Bravo, ""Binder""",`);
  for (const hidden of [idB, nsB, lotB, snapB, "mb-arbor", "Retired Card", "Empty Binder"]) {
    expect(content).not.toContain(hidden);
  }

  const parsed = parseGenericCollectionCsv(content, {
    headerAliases: { foil: "finish", purchase_price_currency: "purchase_currency", added: "added_at" },
    acceptedMetadataColumns: ["set_name", "rarity"],
  });
  expect(parsed.state).toBe("ready");
  expect(parsed.totalQuantity).toBe(7);
  expect(parsed.rows.map((row) => row.raw.proxy)).toEqual(["unknown", "false", "false", "true", "true", "false"]);
  expect(parsed.rows[0]?.value).toEqual({
    location,
    quantity: 2,
    name: "Delver of Secrets // Insectile Aberration",
    scryfallId: p2,
    setCode: "isd",
    collectorNumber: "51",
    finish: "foil",
    condition: "near_mint",
    language: "en",
    purchasePrice: "2.50",
    purchaseCurrency: "USD",
    addedAt: "2026-10-20T12:05:00.000Z",
  });
  expect(parsed.rows[3]?.value).toMatchObject({ location: "Alpha Binder", quantity: 1, scryfallId: p1 });
  expect(parsed.rows[5]?.value).toMatchObject({ location: "Main collection", quantity: 1, scryfallId: p3 });
  expect(snapshotCounts(connection)).toEqual(before);
  expect(connection.sqlite.inTransaction).toBe(false);
});

it("exports the complete 20-column all-collections CSV in stable binder order", () => {
  const connection = overviewFixture();
  const before = snapshotCounts(connection);

  const result = exportAllNamedCollectionsCsv(connection);
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  expect(result.export).toMatchObject({
    format: "manabox-all-collections-csv",
    adapterVersion: "manabox-all-collections-v1",
    rows: 6,
    quantity: 7,
    includedCollections: 3,
    omittedEmptyCollections: 1,
  });

  const lines = result.export.content.split("\r\n");
  expect(lines).toHaveLength(8);
  expect(lines[0]).toBe(headers.join(","));
  expect(lines[1]).toBe(
    `Alpha Binder,binder,Arbor Elf,A25,Masters 25,160,normal,common,1,mb-arbor,${p1},1.25,false,false,false,near_mint,en,false,USD,${ts}`,
  );
  expect(lines[2]).toBe(
    `Alpha Binder,binder,Arbor Elf,A25,Masters 25,160,normal,common,1,mb-arbor,${p1},1.25,false,false,true,near_mint,en,false,USD,${ts}`,
  );
  expect(lines[3]).toBe(
    `Alpha Binder,binder,Arbor Elf,A25,Masters 25,160,normal,common,1,mb-arbor,${p1},1.25,false,false,false,near_mint,en,true,USD,${ts}`,
  );
  expect(lines[4]).toBe(
    `Alpha Binder,binder,Arbor Elf,A25,Masters 25,160,normal,common,1,mb-arbor,${p1},1.25,false,false,true,near_mint,en,true,USD,${ts}`,
  );
  expect(lines[5]).toBe(
    `"Bravo, ""Binder""",binder,Delver of Secrets // Insectile Aberration,ISD,"Innistrad, ""Deluxe""",51,foil,rare,2,mb-delver,${p2},2.50,false,false,true,near_mint,en,false,USD,2026-10-20T12:05:00.000Z`,
  );
  expect(lines[6]).toBe(
    `Main collection,binder,Sol Ring,C21,Commander 2021,263,normal,rare,1,mb-sol,${p3},3.00,false,false,false,near_mint,en,false,USD,2026-10-20T12:10:00.000Z`,
  );
  expect(lines[7]).toBe("");

  const records = parseCsvRecords(result.export.content);
  expect(records[0]!.fields).toEqual(headers);
  expect(records.slice(1).every((record) => record.fields.length === 20)).toBe(true);
  expect(records.slice(1).map((record) => record.fields[0])).toEqual([
    "Alpha Binder",
    "Alpha Binder",
    "Alpha Binder",
    "Alpha Binder",
    'Bravo, "Binder"',
    "Main collection",
  ]);
  expect(records.slice(1).every((record) => record.fields[1] === "binder")).toBe(true);

  const serial = JSON.stringify(result);
  for (const namespace of [nsA, nsB, nsPrimary, nsRetired, "collection-empty"]) {
    expect(result.export.content).not.toContain(namespace);
    expect(serial).not.toContain(namespace);
  }
  expect(result.export.content).not.toContain("Retired Card");
  expect(snapshotCounts(connection)).toEqual(before);
  expect(connection.sqlite.inTransaction).toBe(false);
});

it("reuses one existing read transaction and never writes", () => {
  const connection = overviewFixture();
  connection.sqlite.exec("BEGIN");
  const result = exportAllNamedCollectionsCsv(connection);
  expect(result.state).toBe("available");
  expect(connection.sqlite.inTransaction).toBe(true);
  connection.sqlite.exec("ROLLBACK");
  expect(connection.sqlite.inTransaction).toBe(false);
});

it("emits a header-only 20-column file when every active collection is empty", () => {
  const connection = overviewFixture();
  connection.sqlite.exec(`
    DELETE FROM collection_source_heads;
    DELETE FROM collection_snapshot_lots;
    DELETE FROM collection_snapshots;
  `);
  const result = exportAllNamedCollectionsCsv(connection);
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  expect(result.export).toMatchObject({
    content: `${headers.join(",")}\r\n`,
    rows: 0,
    quantity: 0,
    includedCollections: 0,
    omittedEmptyCollections: 4,
  });
});

it("keeps the existing individual 18-column and 16-column exports unchanged", () => {
  const connection = overviewFixture();
  addLegacyCollection(connection);

  const modern = exportNamedCollectionCsv(connection, idB, { format: "manabox-collection-csv" });
  expect(modern.state).toBe("available");
  if (modern.state !== "available") return;
  expect(modern.export.content.split("\r\n")[0]).toBe(manaboxCollectionCsvModernHeaders.join(","));
  expect(modern.export).toMatchObject({ rows: 1, quantity: 2 });

  const legacy = exportNamedCollectionCsv(connection, idLegacy, { format: "manabox-collection-csv" });
  expect(legacy.state).toBe("available");
  if (legacy.state !== "available") return;
  expect(legacy.export.content.split("\r\n")[0]).toBe(manaboxCollectionCsvRequirements.headers.join(","));
  expect(legacy.export).toMatchObject({ rows: 1, quantity: 1 });
});

it("exports an edited mark from the lot and keeps the raw row while that mark is NULL", () => {
  const connection = overviewFixture();
  const exportValues = (id: string) => {
    const exported = exportNamedCollectionCsv(connection, id, { format: "manabox-collection-csv" });
    expect(exported.state).toBe("available");
    if (exported.state !== "available") throw new Error("Binder must export");
    const parsed = parseManaBoxCollectionCsv(exported.export.content);
    expect(parsed.state).toBe("ready");
    if (parsed.state !== "ready") throw new Error("Exported CSV must parse");
    return parsed.rows[0]?.value;
  };

  // Main's raw row says Signed/Altered/Misprint=false; the edited lot says true.
  connection.sqlite.prepare("UPDATE inventory_lots SET signed=1, altered=1, misprint=1 WHERE id=?").run(lotMain);
  expect(exportValues(idMain)).toMatchObject({ signed: true, altered: true, misprint: true });

  // A NULL column keeps exactly today's raw-row value.
  connection.sqlite.prepare("UPDATE inventory_lots SET signed=NULL WHERE id=?").run(lotMain);
  expect(exportValues(idMain)).toMatchObject({ signed: false });
});

it("uses verified Oracle names for CSV and text when the exact printing name is absent", () => {
  const connection = createSchema();
  insertSource(connection, nsA, "manual");
  insertSnapshot(connection, snapA, nsA, "manual-edit", null);
  insertHead(connection, nsA, snapA);
  connection.sqlite.exec(`
    CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY, oracle_id TEXT);
    INSERT INTO catalog_printing_identities VALUES('${p1}','${o1}');
    INSERT INTO oracle_cards VALUES('${o1}','Registry name'),('${o2}','Stored name');
    INSERT INTO inventory_lots(id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at)
      VALUES('${lotA[0]}','${p1}','foil','unknown','ja',2,'manual','${nsA}','${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapA}','${lotA[0]}');
  `);
  const expectName = (name: string) => {
    expect(exportCurrentCollectionCsv(connection, nsA).content.split("\r\n")[1]).toBe(
      `${name},,,,foil,,2,${p1},,,ja,,,apostrophe-v1`,
    );
    expect(exportCurrentCollectionText(connection, nsA).content).toBe(`2 ${name}\r\n`);
  };
  expectName("Registry name");
  connection.sqlite.exec(`UPDATE inventory_lots SET oracle_id='${o2}'`);
  expectName("Stored name");
  connection.sqlite.exec(
    "UPDATE inventory_lots SET oracle_id=NULL; UPDATE catalog_printing_identities SET oracle_id=NULL",
  );
  for (const registryRowPresent of [true, false]) {
    if (!registryRowPresent) connection.sqlite.exec("DELETE FROM catalog_printing_identities");
    expect(() => exportCurrentCollectionCsv(connection, nsA)).toThrow("without a resolvable card name");
    expect(() => exportCurrentCollectionText(connection, nsA)).toThrow("cannot be written");
  }
});

it("refuses the whole file for a non-empty legacy 16-column collection", () => {
  const connection = overviewFixture();
  addLegacyCollection(connection);
  const before = snapshotCounts(connection);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
  expect(snapshotCounts(connection)).toEqual(before);
});

it.each([
  ["partial Signed/Proxy", { signed: "false", proxy: undefined }],
  ["malformed Signed/Proxy", { signed: "sometimes", proxy: "false" }],
  ["unsupported metadata", { signed: "false", proxy: "false", set_name: undefined }],
] as const)("refuses the whole file for %s", (_name, overrides) => {
  const connection = overviewFixture();
  addLegacyCollection(connection);
  connection.sqlite
    .prepare("UPDATE import_rows SET raw_values_json=? WHERE batch_id='batch-legacy' AND row_ordinal=1")
    .run(metadata(overrides as Record<string, string | undefined>));
  const before = snapshotCounts(connection);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
  expect(snapshotCounts(connection)).toEqual(before);
});

it("refuses malformed raw metadata JSON instead of publishing partial rows", () => {
  const connection = overviewFixture();
  addLegacyCollection(connection);
  connection.sqlite
    .prepare("UPDATE import_rows SET raw_values_json='{' WHERE batch_id='batch-legacy' AND row_ordinal=1")
    .run();
  const before = snapshotCounts(connection);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
  expect(snapshotCounts(connection)).toEqual(before);
});

it("refuses mixed known and unknown flag completeness in one collection", () => {
  const connection = overviewFixture();
  addLegacyCollection(connection);
  const secondLot = "20000000-0000-4000-8000-0000000000a9";
  insertLot(connection, {
    id: secondLot,
    oracleId: o5,
    printingId: p5,
    finish: "nonfoil",
    quantity: 1,
    namespace: nsLegacy,
    batchId: "batch-legacy",
    ordinal: 2,
    amount: "0.25",
    acquiredAt: ts,
  });
  insertImportRow(connection, "batch-legacy", 2, metadata());
  insertMembership(connection, snapLegacy, secondLot);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
});

it("refuses a non-empty manual collection without import metadata", () => {
  const connection = overviewFixture();
  insertSource(connection, "collection-manual", "manual");
  const idManual = "10000000-0000-4000-8000-000000000007";
  const snapManual = "50000000-0000-4000-8000-000000000006";
  const lotManual = "20000000-0000-4000-8000-000000000009";
  insertIdentity(connection, idManual, "collection-manual", "Manual Binder");
  insertSnapshot(connection, snapManual, "collection-manual", "manual-edit", null);
  insertHead(connection, "collection-manual", snapManual);
  insertLot(connection, {
    id: lotManual,
    oracleId: o3,
    printingId: p3,
    finish: "nonfoil",
    quantity: 2,
    namespace: "collection-manual",
    batchId: null,
    ordinal: null,
    amount: "",
    acquiredAt: ts,
  });
  insertMembership(connection, snapManual, lotManual);
  const before = snapshotCounts(connection);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
  expect(snapshotCounts(connection)).toEqual(before);
});

it("refuses a formula-leading binder label without publishing content", () => {
  const connection = overviewFixture();
  connection.sqlite
    .prepare("UPDATE named_collections SET display_name='=Alpha Binder', name_key='=alpha binder' WHERE id=?")
    .run(idA);
  const before = snapshotCounts(connection);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionExportRepresentabilityError);
  expect(snapshotCounts(connection)).toEqual(before);
});

it("refuses a primary source or head without exactly one active Main identity", () => {
  const connection = overviewFixture();
  connection.sqlite.prepare("DELETE FROM named_collections WHERE id=?").run(idMain);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(
    "Primary collection source has no active named collection identity.",
  );
});

it("refuses a foreign active head and a duplicate membership binding", () => {
  const foreign = overviewFixture();
  foreign.sqlite
    .prepare("UPDATE collection_source_heads SET active_snapshot_id=? WHERE source_namespace=?")
    .run(snapB, nsA);
  expect(() => exportAllNamedCollectionsCsv(foreign)).toThrow(NamedCollectionReadIntegrityError);

  const duplicate = overviewFixture();
  insertMembership(duplicate, snapA, lotA[0]!);
  expect(() => exportAllNamedCollectionsCsv(duplicate)).toThrow(NamedCollectionReadIntegrityError);

  const crossCollection = overviewFixture();
  insertMembership(crossCollection, snapB, lotA[0]!);
  expect(() => exportAllNamedCollectionsCsv(crossCollection)).toThrow(NamedCollectionReadIntegrityError);
});

it("reports absent metadata explicitly and refuses malformed metadata", () => {
  const absent = track(openDatabase(":memory:"));
  expect(exportAllNamedCollectionsCsv(absent)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });

  const malformed = track(openDatabase(":memory:"));
  malformed.sqlite.exec("CREATE VIEW named_collections AS SELECT 1");
  expect(() => exportAllNamedCollectionsCsv(malformed)).toThrow(NamedCollectionReadIntegrityError);
});

it("refuses a missing inventory member instead of silently exporting fewer source rows", () => {
  const connection = overviewFixture();
  connection.sqlite.pragma("foreign_keys = OFF");
  connection.sqlite.prepare("DELETE FROM inventory_lots WHERE id=?").run(lotA[0]);
  connection.sqlite.pragma("foreign_keys = ON");
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow(NamedCollectionReadIntegrityError);
});

it("exports remaining binders after the primary identity is retired", () => {
  const connection = overviewFixture();
  const retired = connection.sqlite
    .transaction(() =>
      retireNamedCollectionIdentity(connection.sqlite, {
        id: idMain,
        expectedDisplayName: "Main collection",
        expectedActiveSnapshotId: snapMain,
        retiredAt: ts,
      }),
    )
    .immediate();
  expect(retired.state).toBe("retired");
  const result = exportAllNamedCollectionsCsv(connection);
  expect(result.state).toBe("available");
  if (result.state !== "available") return;
  expect(result.export.rows).toBe(5);
  expect(result.export.content).toContain("Alpha Binder");
  expect(result.export.content).not.toContain("Main collection");
});

it("refuses a retired primary that retains history without its head", () => {
  const connection = overviewFixture();
  connection.sqlite
    .transaction(() =>
      retireNamedCollectionIdentity(connection.sqlite, {
        id: idMain,
        expectedDisplayName: "Main collection",
        expectedActiveSnapshotId: snapMain,
        retiredAt: ts,
      }),
    )
    .immediate();
  connection.sqlite.prepare("DELETE FROM collection_source_heads WHERE source_namespace=?").run(nsPrimary);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow("retains history without an active snapshot");
});

it("refuses an active primary identity whose retained history lost its head", () => {
  const connection = overviewFixture();
  connection.sqlite.prepare("DELETE FROM collection_source_heads WHERE source_namespace=?").run(nsPrimary);
  expect(() => exportAllNamedCollectionsCsv(connection)).toThrow("retains history without an active snapshot");
});
