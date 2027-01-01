import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CollectionExplorerFilter } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { useBoosterContents } from "./booster-contents.js";
import { activateStagedCatalog } from "./catalog-activation.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { bindCatalogSnapshotMemo } from "./catalog-snapshot-memo.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { exportCurrentCollectionCsv, exportCurrentCollectionText } from "./collection-export.js";
import { previewCollectionImport } from "./collection-import-preview.js";
import {
  applyCollectionImport,
  applyManualHoldingChange,
  applyNamedCollectionImport,
  applyNamedCollectionLotCorrection,
  applyReviewedSnapshotSuccessor,
  assertPrimaryImportAllowed,
  CollectionStoreError,
  getCollectionHeadStatus,
  getCollectionReviewPage,
  getCollectionSetProgressPage,
  getCurrentCollectionLots,
  reviewNamedCollectionImport,
  undoCollectionSource,
} from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { lotProxyStatus, lotSourceRowJsonSql } from "./lot-proxy-status.js";
import { manaboxCollectionCsvModernHeaders, manaboxCollectionCsvRequirements } from "./manabox-csv.js";
import { migrateDatabase } from "./migrations.js";
import { applyNamedCollectionLotMerge, reviewNamedCollectionLotMerge } from "./named-collection-lot-merge-store.js";
import { applyNamedCollectionLotTransfer } from "./named-collection-lot-transfer-store.js";
import {
  exportNamedCollectionCsv,
  exportNamedCollectionText,
  getNamedCollectionSetProgressPage,
  getNamedCollectionHistory,
} from "./named-collection-read.js";
import {
  createEmptyNamedCollection,
  createNamedImportedCollection,
  installNamedCollectionRetirementSchema,
} from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const catalogFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
);
const manaBoxFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-synthetic.csv", import.meta.url),
);
const manaBoxFlagsFixturePath = fileURLToPath(
  new URL("../../../data/fixtures/collection-imports/manabox-421-flags-synthetic.csv", import.meta.url),
);
const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-p1-08-"));
  temporaryDirectories.push(directory);
  const compressed = await gzipAsync(await readFile(catalogFixturePath));
  const compressedPath = join(directory, "all-cards.jsonl.gz");
  const stagingPath = join(directory, "staging.sqlite");
  await writeFile(compressedPath, compressed);
  await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: bulkItem(compressed.length),
  });
  connection = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(connection);
  activateStagedCatalog(connection, stagingPath);
});

afterEach(async () => {
  await useBoosterContents(null);
  connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("collection head status", () => {
  it("reports null for a namespace with no active collection and never guesses one", () => {
    // A namespace that has never been imported has no head row at all, so the
    // status must be an explicit null rather than an empty-but-valid collection.
    expect(getCollectionHeadStatus(connection, "primary-collection")).toEqual({
      sourceNamespace: "primary-collection",
      activeSnapshotId: null,
    });
  });

  it("reports exactly the active snapshot identity after an import, and follows an additive import", async () => {
    // The authored fixture is the one this catalog can fully match; the second
    // import changes a quantity so the content hash differs and the head moves.
    const first = applyCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"), {
      sourceNamespace: "primary-collection",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-22T10:00:00.000Z",
    });
    const afterFirst = getCollectionHeadStatus(connection, "primary-collection");
    expect(afterFirst.activeSnapshotId).toBe(first.snapshotId);

    const changed = (await readFile(manaBoxFixturePath, "utf8")).replace(",2,900001,", ",7,900001,");
    expect(changed).not.toBe(await readFile(manaBoxFixturePath, "utf8"));
    const second = applyCollectionImport(connection, changed, {
      sourceNamespace: "primary-collection",
      expectedActiveSnapshotId: first.snapshotId,
      appliedAt: "2026-09-22T11:00:00.000Z",
    });
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(getCollectionHeadStatus(connection, "primary-collection").activeSnapshotId).toBe(second.snapshotId);
    // A namespace with no import is unaffected by this source's new snapshot.
    expect(getCollectionHeadStatus(connection, "other-import").activeSnapshotId).toBeNull();
  });

  it("stays independent of the lots query it exists to avoid", async () => {
    applyCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"), {
      sourceNamespace: "primary-collection",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-22T12:00:00.000Z",
    });
    const status = getCollectionHeadStatus(connection, "primary-collection");
    // Only the two identity fields are exposed: no lots, counts, or paths.
    expect(Object.keys(status).sort()).toEqual(["activeSnapshotId", "sourceNamespace"]);
    expect(status.activeSnapshotId).toBe(getCurrentCollectionLots(connection, "primary-collection")[0]?.snapshotId);
  });
});

describe("transactional collection imports", () => {
  it("refuses primary preview and apply on a current store unless primary is a binder", async () => {
    const csv = await readFile(manaBoxFixturePath, "utf8");
    connection.sqlite.pragma("recursive_triggers=ON");
    connection.sqlite.exec(
      "CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL); INSERT INTO catalog_reference_control VALUES(1,0,'healthy')",
    );
    connection.sqlite.transaction(() => {
      installNamedCollectionRetirementSchema(connection.sqlite);
      installRegisteredDeckSchema(connection.sqlite);
    })();

    const before = {
      heads: connection.sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
      snapshots: connection.sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
      lots: connection.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
    };
    expect(() => assertPrimaryImportAllowed(connection, "primary-collection")).toThrowError(
      expect.objectContaining({ code: "primary-import-needs-binder" }),
    );
    expect(() =>
      applyCollectionImport(connection, csv, { sourceNamespace: "primary-collection", expectedActiveSnapshotId: null }),
    ).toThrowError(expect.objectContaining({ code: "primary-import-needs-binder" }));
    expect({
      heads: connection.sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
      snapshots: connection.sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
      lots: connection.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
    }).toEqual(before);

    connection.sqlite
      .prepare(
        "INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES('primary-collection','import',?,?)",
      )
      .run("2026-11-28T12:00:00.000-05:00", "2026-11-28T12:00:00.000-05:00");
    connection.sqlite
      .prepare(
        `INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at,retired_at)
         VALUES(?, 'primary-collection', 'Main collection', 'main collection', ?, ?, NULL)`,
      )
      .run(randomUUID(), "2026-11-28T12:00:00.000-05:00", "2026-11-28T12:00:00.000-05:00");
    expect(() => assertPrimaryImportAllowed(connection, "primary-collection")).not.toThrow();
    expect(
      applyCollectionImport(connection, csv, { sourceNamespace: "primary-collection", expectedActiveSnapshotId: null })
        .state,
    ).toBe("applied");
  });

  it("adds a new import to an existing binder and keeps every existing lot", async () => {
    const original = await readFile(manaBoxFixturePath, "utf8");
    const changed = original.replace(",2,900001,", ",4,900001,");
    expect(changed).not.toBe(original);
    const options = { sourceNamespace: "primary-collection" };
    const first = applyCollectionImport(connection, original, { ...options, expectedActiveSnapshotId: null });
    const before = getCurrentCollectionLots(connection, options.sourceNamespace);
    expect(before).toHaveLength(2);
    const added = applyCollectionImport(connection, changed, {
      ...options,
      expectedActiveSnapshotId: first.snapshotId,
    });
    expect(added).toMatchObject({ state: "applied", quantity: 5 });
    const after = getCurrentCollectionLots(connection, options.sourceNamespace);
    expect(after).toHaveLength(4);
    // Nothing is removed: every original lot still belongs to the active binder.
    for (const lot of before) expect(after.map((current) => current.lotId)).toContain(lot.lotId);
    expect(after.map((lot) => lot.quantity).sort((left, right) => left - right)).toEqual([1, 1, 2, 4]);
    expect(after.reduce((sum, lot) => sum + lot.quantity, 0)).toBe(8);
  });

  it("importing the identical file twice adds the whole file twice", async () => {
    const original = await readFile(manaBoxFixturePath, "utf8");
    const options = { sourceNamespace: "primary-collection" };
    const first = applyCollectionImport(connection, original, { ...options, expectedActiveSnapshotId: null });
    const second = applyCollectionImport(connection, original, {
      ...options,
      expectedActiveSnapshotId: first.snapshotId,
    });
    expect(second).toMatchObject({ state: "applied", quantity: 3 });
    expect(second.importBatchId).not.toBe(first.importBatchId);
    expect(second.snapshotId).not.toBe(first.snapshotId);
    const lots = getCurrentCollectionLots(connection, options.sourceNamespace);
    expect(lots).toHaveLength(4);
    expect(lots.map((lot) => lot.quantity).sort((left, right) => left - right)).toEqual([1, 1, 2, 2]);
    expect(lots.reduce((sum, lot) => sum + lot.quantity, 0)).toBe(6);
    expect(count("import_batches")).toBe(2);
  });

  it("stores an authored import's rows and lots unchanged by the set-based insert", async () => {
    // The batched row/lot inserts must persist exactly the same columns as the
    // former per-row writes; lot ids are random, so the snapshot omits only id.
    const applied = applyCollectionImport(connection, await readFile(manaBoxFlagsFixturePath, "utf8"), {
      sourceNamespace: "batched-import",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:05:00.000Z",
    });
    const facts = {
      rows: connection.sqlite
        .prepare(`
          SELECT row_ordinal, raw_values_json, resolution_state, resolution_json,
            resolved_oracle_id, resolved_printing_id
          FROM import_rows WHERE batch_id = ? ORDER BY row_ordinal
        `)
        .all(applied.importBatchId),
      lots: connection.sqlite
        .prepare(`
          SELECT oracle_id, printing_id, finish, condition, language, quantity, source_kind,
            source_namespace, import_row_ordinal, purchase_price_amount, purchase_price_currency,
            acquired_at, created_at, signed, altered, misprint
          FROM inventory_lots WHERE import_batch_id = ? ORDER BY import_row_ordinal
        `)
        .all(applied.importBatchId),
    };
    expect(facts.rows).toHaveLength(4);
    expect(facts.lots).toHaveLength(4);
    // Pinned SHA-256 of the sorted rows+lots; the same digest passed against the
    // former per-row inserts, so batching changed no stored fact.
    expect(createHash("sha256").update(JSON.stringify(facts)).digest("hex")).toBe(
      "924297fb7de828c8d10185bdd7d2810927e909fdaf8438eb94e3a594a8ff41e5",
    );
  });

  it("re-importing after editing a lot adds the full file without resurrecting the removed lot", async () => {
    const options = { sourceNamespace: "primary-collection" };
    const first = applyCollectionImport(connection, exactPrintingCsv(4), {
      ...options,
      expectedActiveSnapshotId: null,
    });
    const [originalLot] = getCurrentCollectionLots(connection, options.sourceNamespace);
    const edited = applyReviewedSnapshotSuccessor(connection, {
      sourceNamespace: options.sourceNamespace,
      expectedActiveSnapshotId: first.snapshotId,
      removals: [{ lotId: originalLot!.lotId, quantity: 2 }],
      additions: [],
    });
    expect(getCurrentCollectionLots(connection, options.sourceNamespace)).toHaveLength(1);
    expect(getCurrentCollectionLots(connection, options.sourceNamespace)[0]!.quantity).toBe(2);
    const reimported = applyCollectionImport(connection, exactPrintingCsv(4), {
      ...options,
      expectedActiveSnapshotId: edited.snapshotId,
    });
    expect(reimported).toMatchObject({ state: "applied", quantity: 4 });
    const lots = getCurrentCollectionLots(connection, options.sourceNamespace);
    expect(lots).toHaveLength(2);
    expect(lots.reduce((sum, lot) => sum + lot.quantity, 0)).toBe(6);
    expect(lots.map((lot) => lot.lotId)).not.toContain(originalLot!.lotId);
    expect(count("import_batches")).toBe(2);
  });

  it("rolls back a failed additive import and leaves the existing binder untouched", async () => {
    const original = await readFile(manaBoxFixturePath, "utf8");
    const changed = original.replace(",2,900001,", ",4,900001,");
    const sourceNamespace = "additive-rollback";
    const first = applyCollectionImport(connection, original, {
      sourceNamespace,
      expectedActiveSnapshotId: null,
    });
    const before = getCurrentCollectionLots(connection, sourceNamespace);
    const beforeCounts = [count("import_batches"), count("inventory_lots"), count("collection_snapshots")];
    connection.sqlite.exec(`
      CREATE TRIGGER ia539_additive_rollback BEFORE INSERT ON collection_snapshot_lots
      WHEN NEW.snapshot_id <> '${first.snapshotId}'
      BEGIN SELECT RAISE(ABORT, 'authored additive rollback'); END
    `);
    try {
      expect(() =>
        applyCollectionImport(connection, changed, {
          sourceNamespace,
          expectedActiveSnapshotId: first.snapshotId,
        }),
      ).toThrowError(/authored additive rollback/u);
    } finally {
      connection.sqlite.exec("DROP TRIGGER ia539_additive_rollback");
    }
    expect(getCurrentCollectionLots(connection, sourceNamespace)).toEqual(before);
    expect(getCollectionHeadStatus(connection, sourceNamespace).activeSnapshotId).toBe(first.snapshotId);
    expect([count("import_batches"), count("inventory_lots"), count("collection_snapshots")]).toEqual(beforeCounts);
  });

  it("refuses an import while foreign key enforcement is off and leaves no state", async () => {
    const file = await readFile(manaBoxFixturePath, "utf8");
    connection.sqlite.pragma("foreign_keys=OFF");
    try {
      expect(() => applyCollectionImport(connection, file, { sourceNamespace: "ia300-fk-off" })).toThrow(
        /foreign key enforcement/iu,
      );
      expect(
        connection.sqlite
          .prepare("SELECT count(*) FROM import_batches WHERE source_namespace='ia300-fk-off'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(getCollectionHeadStatus(connection, "ia300-fk-off").activeSnapshotId).toBeNull();
    } finally {
      connection.sqlite.pragma("foreign_keys=ON");
    }
    expect(applyCollectionImport(connection, file, { sourceNamespace: "ia300-fk-off" })).toMatchObject({
      state: "applied",
      rows: 2,
      quantity: 3,
    });
  });

  it("rolls the whole import back when a foreign key fails mid-apply", async () => {
    const template = connection.sqlite
      .prepare("SELECT printing_id FROM printings WHERE oracle_id IS NOT NULL LIMIT 1")
      .pluck()
      .get() as string;
    const printingId = randomUUID();
    connection.sqlite
      .prepare(
        `INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, released_at_reason, games_json, schema_version,
          source_snapshot_id)
        SELECT ?, oracle_id, oracle_id_state, oracle_id_reason, name, 'ia300', set_name, 'fk-test', language,
          released_at, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
        FROM printings WHERE printing_id = ?`,
      )
      .run(printingId, template);
    connection.sqlite.prepare("INSERT INTO printing_finishes(printing_id,finish) VALUES(?,'nonfoil')").run(printingId);
    connection.sqlite
      .prepare(
        `INSERT INTO printing_name_aliases(printing_id,name,normalized_name,language,source_snapshot_id)
        SELECT ?, name, normalized_name, language, source_snapshot_id FROM printing_name_aliases WHERE printing_id = ?`,
      )
      .run(printingId, template);
    const card = connection.sqlite
      .prepare("SELECT name FROM printings WHERE printing_id=?")
      .pluck()
      .get(printingId) as string;
    const quotedCard = `"${card.replaceAll('"', '""')}"`;
    const csv = `quantity,name,scryfall_id,finish\n1,${quotedCard},${printingId},nonfoil\n`;
    const count = (table: string) => connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
    const state = () => ({
      batches: count("import_batches"),
      rows: count("import_rows"),
      lots: count("inventory_lots"),
      snapshots: count("collection_snapshots"),
      members: count("collection_snapshot_lots"),
    });
    const before = state();
    // The batch insert deletes the printing the preview just resolved, so the
    // batch's own import_rows insert violates its printing FK.
    connection.sqlite.exec(
      `CREATE TRIGGER ia300_import_fk_failure AFTER INSERT ON import_batches
      BEGIN DELETE FROM printings WHERE printing_id='${printingId}'; END`,
    );
    try {
      expect(() => applyCollectionImport(connection, csv, { sourceNamespace: "ia300-mid-apply" })).toThrow(
        /FOREIGN KEY/iu,
      );
      expect(state()).toEqual(before);
      expect(getCollectionHeadStatus(connection, "ia300-mid-apply").activeSnapshotId).toBeNull();
      // Both the trigger's delete and every partial insert rolled back.
      expect(connection.sqlite.prepare("SELECT 1 FROM printings WHERE printing_id=?").get(printingId)).toBeTruthy();
      expect(
        connection.sqlite.prepare("SELECT 1 FROM printing_finishes WHERE printing_id=?").get(printingId),
      ).toBeTruthy();
    } finally {
      connection.sqlite.exec("DROP TRIGGER ia300_import_fk_failure");
    }
    expect(applyCollectionImport(connection, csv, { sourceNamespace: "ia300-mid-apply" })).toMatchObject({
      state: "applied",
      rows: 1,
      quantity: 1,
    });
  });

  it("finds an accented owned card by folded name while unrelated and empty queries behave", () => {
    const oracleId = "10000000-0000-4000-8000-0000000000a1";
    const printingId = "20000000-0000-4000-8000-0000000000a1";
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      SELECT '${oracleId}', 'Sméagol, Helpful Guide', layout, color_identity_json, schema_version, source_snapshot_id
      FROM oracle_cards WHERE oracle_id = '10000000-0000-4000-8000-000000000001';
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) SELECT '${printingId}', '${oracleId}', oracle_id_state, oracle_id_reason, 'Sméagol, Helpful Guide',
        'tst', set_name, 'S01', language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printing_finishes (printing_id, finish)
      SELECT '${printingId}', finish FROM printing_finishes WHERE printing_id = '20000000-0000-4000-8000-000000000001';
    `);
    applyManualHoldingChange(connection, {
      sourceNamespace: "accented-search",
      expectedActiveSnapshotId: null,
      change: { type: "add", holding: { printingId, quantity: 1 } },
    });
    const page = (query: string) =>
      getCollectionReviewPage(connection, "accented-search", { query, queryMode: "card" });
    expect(page("smeagol")).toMatchObject({
      matchingLots: 1,
      matchingQuantity: 1,
      items: [expect.objectContaining({ cardName: "Sméagol, Helpful Guide" })],
    });
    expect(page("Sméagol").matchingLots).toBe(1);
    expect(page("gollum")).toMatchObject({ matchingLots: 0, matchingQuantity: 0, items: [] });
    expect(page("").matchingLots).toBe(1);
  });

  it("counts a binder lot with no matched printing as unknown for booster filters", async () => {
    applyManualHoldingChange(connection, {
      sourceNamespace: "booster-unprinted",
      expectedActiveSnapshotId: null,
      change: {
        type: "add",
        holding: { oracleId: "10000000-0000-4000-8000-000000000001", quantity: 1 },
      },
    });
    const boosterPath = join(temporaryDirectories.at(-1)!, "booster-contents.json");
    await writeFile(
      boosterPath,
      JSON.stringify({
        format: 1,
        mtgjsonDate: "2026-12-25",
        mtgjsonVersion: "5.3.0+test",
        savedAt: "2026-12-25T00:00:00.000Z",
        setsWithBoosters: ["tst"],
        printings: { tst: { "001★": "r" } },
      }),
    );
    await useBoosterContents(boosterPath);
    const matching = (filters: CollectionExplorerFilter[]) =>
      getCollectionReviewPage(connection, "booster-unprinted", { filters }).matchingLots;
    expect(matching([{ kind: "booster", value: "unknown" }])).toBe(1);
    expect(matching([{ kind: "booster", value: "regular" }])).toBe(0);
    expect(matching([{ kind: "booster", value: "regular", negated: true }])).toBe(0);
  });

  it("resolves ManaBox language independently while preserving raw IDs, quantities and history", async () => {
    const japaneseId = "20000000-0000-4000-8000-000000000001";
    const referenceId = "20000000-0000-4000-8000-000000000004";
    connection.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) SELECT '${referenceId}', oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, 'en', released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      FROM printings WHERE printing_id = '${japaneseId}';
      INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
      SELECT '${referenceId}', name, normalized_name, 'en', source_snapshot_id
      FROM printing_name_aliases WHERE printing_id = '${japaneseId}';
      INSERT INTO printing_finishes (printing_id, finish)
      SELECT '${referenceId}', finish FROM printing_finishes WHERE printing_id = '${japaneseId}';
    `);
    const original = await readFile(manaBoxFixturePath, "utf8");
    const input = original.replace(japaneseId, referenceId);
    expect(input).not.toBe(original);
    const options = { sourceNamespace: "manabox-language", expectedActiveSnapshotId: null };
    const applied = applyCollectionImport(connection, input, options);
    expect(applied).toMatchObject({ state: "applied", rows: 2, quantity: 3 });
    expect(getCurrentCollectionLots(connection, options.sourceNamespace)).toEqual([
      expect.objectContaining({ printingId: japaneseId, language: "ja", finish: "etched", quantity: 2 }),
      expect.objectContaining({ language: "en", finish: "nonfoil", quantity: 1 }),
    ]);
    const storedRow = connection.sqlite
      .prepare(`
      SELECT raw_values_json, resolution_json, resolved_printing_id FROM import_rows
      WHERE batch_id = ? AND row_ordinal = 1
    `)
      .get(applied.importBatchId) as { raw_values_json: string; resolution_json: string; resolved_printing_id: string };
    expect(JSON.parse(storedRow.raw_values_json)).toMatchObject({ scryfall_id: referenceId, language: "ja" });
    expect(JSON.parse(storedRow.resolution_json)).toMatchObject({ resolution: { printingId: japaneseId } });
    expect(JSON.parse(storedRow.resolution_json).correction).toBeUndefined();
    expect(storedRow.resolved_printing_id).toBe(japaneseId);
    expect(
      connection.sqlite.prepare("SELECT adapter_version FROM import_batches WHERE id = ?").get(applied.importBatchId),
    ).toMatchObject({ adapter_version: "manabox-v3" });
    const changed = input.replace(",2,900001,", ",4,900001,");
    expect(changed).not.toBe(input);
    const added = applyCollectionImport(connection, changed, {
      ...options,
      expectedActiveSnapshotId: applied.snapshotId,
    });
    expect(added).toMatchObject({ state: "applied", rows: 2, quantity: 5 });
    const japaneseLots = getCurrentCollectionLots(connection, options.sourceNamespace)
      .filter((lot) => lot.printingId === japaneseId)
      .map((lot) => lot.quantity)
      .sort((left, right) => left - right);
    expect(japaneseLots).toEqual([2, 4]);
    expect(
      connection.sqlite
        .prepare(`
      SELECT l.quantity FROM collection_snapshot_lots sl
      JOIN inventory_lots l ON l.id = sl.inventory_lot_id
      WHERE sl.snapshot_id = ? AND l.import_row_ordinal = 1
    `)
        .get(applied.snapshotId),
    ).toMatchObject({ quantity: 2 });
    expect(await readFile(manaBoxFixturePath, "utf8")).toBe(original);
  });

  it("applies a fully matched preview with provenance", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    const applied = applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-main",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:00:00.000Z",
    });
    expect(applied).toMatchObject({
      state: "applied",
      sourceNamespace: "manabox-main",
      rows: 2,
      quantity: 3,
    });
    expect(getCurrentCollectionLots(connection, "manabox-main")).toEqual([
      expect.objectContaining({
        sourceKind: "import",
        sourceNamespace: "manabox-main",
        quantity: 2,
        finish: "etched",
        language: "ja",
        purchasePriceAmount: "12.3400",
      }),
      expect.objectContaining({
        sourceKind: "import",
        sourceNamespace: "manabox-main",
        quantity: 1,
        finish: "nonfoil",
      }),
    ]);
    expect(getCollectionReviewPage(connection, "manabox-main", { limit: 1 })).toMatchObject({
      sourceNamespace: "manabox-main",
      activeSnapshotId: applied.snapshotId,
      totalLots: 2,
      totalQuantity: 3,
      offset: 0,
      limit: 1,
      items: [
        {
          cardName: "Fixture Dawn // Fixture Dusk",
          setName: "Test Fixture Set",
          collectorNumber: "001★",
          quantity: 2,
        },
      ],
    });
    const page = getCollectionReviewPage(connection, "manabox-main", { limit: 10 });
    for (const item of page.items) {
      if (!item.imageUri) continue;
      expect(item.printingId).toBeTruthy();
      expect(item.imageFace).toEqual(expect.any(Number));
      expect(["small", "normal"]).toContain(item.imageSize);
    }
    const exactLot = getCurrentCollectionLots(connection, "manabox-main")[1]!;
    expect(getCollectionReviewPage(connection, "manabox-main", { lotId: exactLot.lotId, limit: 1 })).toMatchObject({
      totalLots: 2,
      totalQuantity: 3,
      matchingLots: 1,
      matchingQuantity: exactLot.quantity,
      items: [expect.objectContaining({ lotId: exactLot.lotId })],
    });
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        lotId: "00000000-0000-4000-8000-000000000000",
        limit: 1,
      }),
    ).toMatchObject({ matchingLots: 0, matchingQuantity: 0, items: [] });
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        query: "fixture",
        queryMode: "set",
        sort: "quantity",
        direction: "desc",
      }),
    ).toMatchObject({
      totalLots: 2,
      totalQuantity: 3,
      matchingLots: 2,
      matchingQuantity: 3,
      items: [expect.objectContaining({ quantity: 2 }), expect.objectContaining({ quantity: 1 })],
    });
    connection.sqlite.exec(`
      UPDATE printings SET rarity = 'uncommon', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      UPDATE printings SET rarity = 'rare', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002';
    `);
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        sort: "rarity",
        direction: "asc",
      }).items.map((item) => item.printingId),
    ).toEqual(["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"]);
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        sort: "rarity",
        direction: "desc",
      }).items.map((item) => item.printingId),
    ).toEqual(["20000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000001"]);
    connection.sqlite
      .prepare(`
      UPDATE printings SET rarity = NULL, rarity_state = 'unknown', rarity_reason = 'not-in-source'
      WHERE printing_id = ?
    `)
      .run("20000000-0000-4000-8000-000000000002");
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        sort: "rarity",
        direction: "desc",
      }).items.map((item) => item.printingId),
    ).toEqual(["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"]);
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        sort: "rarity",
        direction: "asc",
      }).items.map((item) => item.printingId),
    ).toEqual(["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"]);
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        setCode: "TST",
      }),
    ).toMatchObject({
      matchingLots: 2,
      matchingQuantity: 3,
      items: [expect.objectContaining({ setCode: "tst" }), expect.objectContaining({ setCode: "tst" })],
    });
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        query: "not-owned",
        queryMode: "card",
      }),
    ).toMatchObject({ matchingLots: 0, matchingQuantity: 0, items: [] });
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        filters: [
          { kind: "quantity", operator: "gt", value: 1 },
          { kind: "finish", value: "etched" },
          { kind: "language", value: "ja" },
          { kind: "condition", value: "near_mint" },
          { kind: "purchase-price", operator: "lt", value: "13.00" },
        ],
      }),
    ).toMatchObject({
      matchingLots: 1,
      matchingQuantity: 2,
      items: [expect.objectContaining({ finish: "etched", language: "ja", quantity: 2 })],
    });
    expect(
      getCollectionReviewPage(connection, "manabox-main", {
        filters: [{ kind: "purchase-price", operator: "gt", value: "0" }],
      }),
    ).toMatchObject({ matchingLots: 1, matchingQuantity: 2 });
    // Scryfall-style search filters (cards 001 and 002 share one Oracle identity).
    const matchingLots = (filters: CollectionExplorerFilter[]) =>
      getCollectionReviewPage(connection, "manabox-main", { filters }).matchingLots;
    // Printing 001 is uncommon; 002 has an unknown rarity, which no rarity filter matches.
    expect(matchingLots([{ kind: "rarity", value: "uncommon" }])).toBe(1);
    expect(matchingLots([{ kind: "rarity", value: "rare" }])).toBe(0);
    expect(matchingLots([{ kind: "rarity", value: "rare", negated: true }])).toBe(1);
    expect(matchingLots([{ kind: "rarity", value: "uncommon", negated: true }])).toBe(0);
    expect(matchingLots([{ kind: "set", value: "TST" }])).toBe(2);
    expect(matchingLots([{ kind: "set", value: "tst", negated: true }])).toBe(0);
    expect(matchingLots([{ kind: "set", value: "abc", negated: true }])).toBe(2);
    expect(matchingLots([{ kind: "language", value: "ja" }])).toBe(1);
    expect(matchingLots([{ kind: "language", value: "ja", negated: true }])).toBe(1);
    expect(matchingLots([{ kind: "finish", value: "etched", negated: true }])).toBe(1);
    const boosterFile = (setsWithBoosters: string[], printings: Record<string, Record<string, string>>) =>
      JSON.stringify({
        format: 1,
        mtgjsonDate: "2026-12-25",
        mtgjsonVersion: "5.3.0+test",
        savedAt: "2026-12-25T00:00:00.000Z",
        setsWithBoosters,
        printings,
      });
    const boosterPath = join(temporaryDirectories.at(-1)!, "booster-contents.json");
    await writeFile(boosterPath, boosterFile(["tst"], { tst: { "001★": "r", "002a": "c" } }));
    await useBoosterContents(boosterPath);
    expect(matchingLots([{ kind: "booster", value: "regular" }])).toBe(1);
    expect(matchingLots([{ kind: "booster", value: "collector" }])).toBe(1);
    expect(matchingLots([{ kind: "booster", value: "not-in-boosters" }])).toBe(0);
    expect(matchingLots([{ kind: "booster", value: "unknown" }])).toBe(0);
    expect(
      matchingLots([
        {
          kind: "any-of",
          branches: [[{ kind: "booster", value: "regular" }], [{ kind: "booster", value: "collector" }]],
        },
      ]),
    ).toBe(2);
    expect(matchingLots([{ kind: "booster", value: "regular", negated: true }])).toBe(1);
    await writeFile(boosterPath, boosterFile(["tst"], { tst: { "001★": "o", "002a": "o" } }));
    await useBoosterContents(boosterPath);
    expect(matchingLots([{ kind: "booster", value: "not-in-boosters" }])).toBe(2);
    expect(matchingLots([{ kind: "booster", value: "regular" }])).toBe(0);
    await writeFile(boosterPath, boosterFile([], {}));
    await useBoosterContents(boosterPath);
    expect(matchingLots([{ kind: "booster", value: "unknown" }])).toBe(2);
    expect(matchingLots([{ kind: "booster", value: "regular" }])).toBe(0);
    expect(matchingLots([{ kind: "booster", value: "regular", negated: true }])).toBe(0);
    await useBoosterContents(null);
    expect(matchingLots([{ kind: "booster", value: "unknown" }])).toBe(2);
    expect(matchingLots([{ kind: "booster", value: "regular" }])).toBe(0);
    expect(matchingLots([{ kind: "booster", value: "regular", negated: true }])).toBe(0);
    expect(matchingLots([{ kind: "color-identity", mode: "at-most", colors: ["W", "U", "B"] }])).toBe(2);
    expect(matchingLots([{ kind: "color-identity", mode: "at-most", colors: ["W"] }])).toBe(0);
    expect(matchingLots([{ kind: "color-identity", mode: "including", colors: ["W", "B"] }])).toBe(2);
    expect(matchingLots([{ kind: "color-identity", mode: "exact", colors: ["W", "B"] }])).toBe(2);
    expect(matchingLots([{ kind: "color-identity", mode: "exact", colors: ["W"], negated: true }])).toBe(2);
    expect(matchingLots([{ kind: "color-identity", mode: "exact", colors: ["W", "B"], negated: true }])).toBe(0);
    // An unknown mana value never matches, positive or negated.
    connection.sqlite.exec(
      "UPDATE oracle_cards SET mana_value = NULL, mana_value_state = 'unknown', mana_value_reason = 'not-provided'",
    );
    expect(matchingLots([{ kind: "mana-value", operator: "gt", value: 3 }])).toBe(0);
    expect(matchingLots([{ kind: "mana-value", operator: "gt", value: 3, negated: true }])).toBe(0);
    connection.sqlite.exec(
      "UPDATE oracle_cards SET mana_value = 3, mana_value_state = 'known', mana_value_reason = NULL",
    );
    expect(matchingLots([{ kind: "mana-value", operator: "eq", value: 3 }])).toBe(2);
    expect(matchingLots([{ kind: "mana-value", operator: "gte", value: 3 }])).toBe(2);
    expect(matchingLots([{ kind: "mana-value", operator: "gt", value: 3 }])).toBe(0);
    expect(matchingLots([{ kind: "mana-value", operator: "gt", value: 3, negated: true }])).toBe(2);
    expect(matchingLots([{ kind: "mana-value", operator: "ne", value: 3 }])).toBe(0);
    // Face text facts: contains is case-insensitive, % and _ are literal, and unknown stays explicit.
    const setFaceFact = (name: string, fact: string) =>
      connection.sqlite
        .prepare(`UPDATE card_faces SET facts_json = json_set(facts_json, '$.${name}', json(?))`)
        .run(fact);
    setFaceFact("typeLine", '{"state":"known","value":"Legendary Creature — Elf"}');
    setFaceFact("oracleText", '{"state":"known","value":"Deals 100% of the damage."}');
    expect(matchingLots([{ kind: "type-line", value: "creature" }])).toBe(2);
    expect(matchingLots([{ kind: "type-line", value: "land" }])).toBe(0);
    expect(matchingLots([{ kind: "type-line", value: "land", negated: true }])).toBe(2);
    expect(matchingLots([{ kind: "type-line", value: "creature", negated: true }])).toBe(0);
    expect(matchingLots([{ kind: "oracle-text", value: "100%" }])).toBe(2);
    expect(matchingLots([{ kind: "oracle-text", value: "1%0" }])).toBe(0);
    expect(matchingLots([{ kind: "oracle-text", value: "the_damage" }])).toBe(0);
    // Card color is known only for single-faced cards: two faces never match, one face does.
    setFaceFact("colors", '{"state":"known","value":["W","B"]}');
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["W"] }])).toBe(0);
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["W"], negated: true }])).toBe(0);
    connection.sqlite.exec("DELETE FROM card_faces WHERE face_index = 1");
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["W"] }])).toBe(2);
    expect(matchingLots([{ kind: "card-color", mode: "exact", colors: ["W", "B"] }])).toBe(2);
    expect(matchingLots([{ kind: "card-color", mode: "at-most", colors: ["W"] }])).toBe(0);
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["R"], negated: true }])).toBe(2);
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["W"], negated: true }])).toBe(0);
    setFaceFact("colors", '{"state":"unknown","reason":"not-provided"}');
    expect(matchingLots([{ kind: "card-color", mode: "including", colors: ["R"], negated: true }])).toBe(0);
    // OR: any branch whose filters all match.
    expect(
      matchingLots([
        {
          kind: "any-of",
          branches: [
            [{ kind: "language", value: "ja" }],
            [
              { kind: "finish", value: "nonfoil" },
              { kind: "set", value: "nope" },
            ],
          ],
        },
      ]),
    ).toBe(1);
    expect(
      matchingLots([
        { kind: "any-of", branches: [[{ kind: "language", value: "ja" }], [{ kind: "language", value: "en" }]] },
      ]),
    ).toBe(2);
    expect(
      matchingLots([
        { kind: "any-of", branches: [[{ kind: "language", value: "fr" }], [{ kind: "rarity", value: "mythic" }]] },
      ]),
    ).toBe(0);
    setFaceFact("typeLine", '{"state":"unknown","reason":"not-provided"}');
    expect(matchingLots([{ kind: "type-line", value: "land", negated: true }])).toBe(0);
    expect(matchingLots([{ kind: "type-line", value: "creature" }])).toBe(0);
    const pricedItem = getCollectionReviewPage(connection, "manabox-main", { limit: 1 }).items[0]!;
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    connection.sqlite
      .prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, provider_item_id, purchase_uri, availability_state, available,
        availability_reason, observed_at, source_snapshot_id
      ) VALUES (?, ?, NULL, 'USD', '1.25', 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL, '2026-09-14T12:00:00.000Z', ?)
    `)
      .run(pricedItem.printingId, pricedItem.finish, activeSource.id);
    expect(
      getCollectionReviewPage(connection, "manabox-main", { sort: "price", direction: "asc", limit: 1 }).items[0],
    ).toMatchObject({
      printingId: pricedItem.printingId,
      comparisonPrice: { state: "known", amount: "1.25", currency: "USD" },
    });
    expect(getCollectionReviewPage(connection, "manabox-main").currentValue).toMatchObject({
      state: "known",
      amount: "5.75",
      currency: "USD",
      pricedLots: 2,
      pricedQuantity: 3,
    });
    expect(
      getCollectionSetProgressPage(connection, "manabox-main", {
        query: "fixture",
        sort: "completion",
        direction: "desc",
        hideUnowned: true,
      }),
    ).toMatchObject({
      totalSets: 1,
      sets: [
        expect.objectContaining({
          setCode: "tst",
          totalCards: 1,
          ownedCards: 1,
          completionPercent: 100,
        }),
      ],
    });
    const storedRow = connection.sqlite
      .prepare(`
      SELECT raw_values_json, resolution_json FROM import_rows
      WHERE batch_id = ? AND row_ordinal = 1
    `)
      .get(applied.importBatchId) as { raw_values_json: string; resolution_json: string };
    expect(JSON.parse(storedRow.raw_values_json)).toMatchObject({
      name: "Fixture Dawn // Fixture Dusk",
      collector_number: "001★",
      language: "ja",
    });
    expect(JSON.parse(storedRow.resolution_json)).toMatchObject({
      sourceRowNumber: 2,
      resolution: { state: "matched", printingId: "20000000-0000-4000-8000-000000000001" },
    });

    const repeated = applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-main",
      expectedActiveSnapshotId: applied.snapshotId,
      appliedAt: "2026-09-12T13:01:00.000Z",
    });
    expect(repeated).toMatchObject({ state: "applied", quantity: 3 });
    expect(repeated.importBatchId).not.toBe(applied.importBatchId);
    expect(count("collection_snapshots")).toBe(2);
    expect(count("inventory_lots")).toBe(4);
    expect(count("import_batches")).toBe(2);
    expect(getCurrentCollectionLots(connection, "manabox-main").reduce((sum, lot) => sum + lot.quantity, 0)).toBe(6);
  });

  it("scopes current-value totals to held printing/finish pairs and keeps the newest eligible observation", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-main",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:00:00.000Z",
    });
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    const insertObservation = (printingId: string, finish: string | null, amount: string, observedAt: string) => {
      connection.sqlite
        .prepare(`
        INSERT INTO price_observations (
          printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
          provider, basis, provider_item_id, purchase_uri, availability_state, available,
          availability_reason, observed_at, source_snapshot_id
        ) VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL, ?, ?)
      `)
        .run(printingId, finish, amount, observedAt, activeSource.id);
    };
    // Clear the fixture catalog's own prices so only the inserted observations count.
    connection.sqlite.prepare("DELETE FROM price_observations").run();

    insertObservation("20000000-0000-4000-8000-000000000001", "etched", "1.25", "2026-09-14T12:00:00.000Z");
    insertObservation("20000000-0000-4000-8000-000000000002", "nonfoil", "2.00", "2026-09-14T12:00:00.000Z");
    expect(getCollectionReviewPage(connection, "manabox-main").currentValue).toMatchObject({
      state: "known",
      amount: "4.50",
      pricedLots: 2,
      pricedQuantity: 3,
    });

    // A newer observation for the same held pair replaces the older one.
    insertObservation("20000000-0000-4000-8000-000000000001", "etched", "1.75", "2026-09-14T13:00:00.000Z");
    // Observations for pairs the collection does not hold never enter the totals.
    insertObservation("20000000-0000-4000-8000-000000000003", "nonfoil", "99.00", "2026-09-14T13:00:00.000Z");
    // A different finish on a held printing must not price that lot either.
    insertObservation("20000000-0000-4000-8000-000000000001", "nonfoil", "3.00", "2026-09-14T13:00:00.000Z");
    expect(getCollectionReviewPage(connection, "manabox-main").currentValue).toMatchObject({
      state: "known",
      amount: "5.50",
      pricedLots: 2,
      pricedQuantity: 3,
    });

    // A lot whose finish is unknown stays unpriced, matching the established
    // comparison join semantics: no observation finish can equal NULL.
    connection.sqlite
      .prepare(`
      UPDATE inventory_lots SET finish = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002'
    `)
      .run();
    const review = getCollectionReviewPage(connection, "manabox-main");
    expect(review.currentValue).toMatchObject({
      state: "known",
      amount: "3.50",
      pricedLots: 1,
      pricedQuantity: 2,
    });
    const unknownFinishLot = review.items.find((item) => item.printingId === "20000000-0000-4000-8000-000000000002");
    expect(unknownFinishLot?.comparisonPrice).toEqual({ state: "missing" });
  });

  it("keeps totals and page prices aligned for unknowns, equal-time IDs and ineligible newer evidence", async () => {
    applyCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"), {
      sourceNamespace: "price-selection",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:00:00.000Z",
    });
    const activeSource = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status = 'active'")
      .pluck()
      .get();
    const oldSource = "60000000-0000-4000-8000-000000000099";
    connection.sqlite
      .prepare(`
      INSERT INTO source_snapshots (id,provider,feed,provider_updated_at,provider_updated_state,
        provider_updated_reason,retrieved_at,content_sha256,source_schema,status)
      SELECT ?,provider,feed,provider_updated_at,provider_updated_state,provider_updated_reason,
        retrieved_at,content_sha256,source_schema,'superseded' FROM source_snapshots WHERE id=?
    `)
      .run(oldSource, activeSource);
    connection.sqlite.prepare("DELETE FROM price_observations").run();
    const insert = (options: {
      printing?: string;
      finish?: string;
      amount?: string;
      source?: string | null;
      provider?: string;
      currency?: string;
      condition?: string | null;
      basis?: string;
      at?: string;
    }) =>
      connection.sqlite
        .prepare(`
      INSERT INTO price_observations (printing_id,finish,condition,currency,amount_text,amount_state,
        amount_reason,provider,basis,availability_state,availability_reason,observed_at,source_snapshot_id)
      VALUES (?,?,?,?,?,?,?, ?,?,'unknown','not-in-source',?,?)
    `)
        .run(
          options.printing ?? "20000000-0000-4000-8000-000000000001",
          options.finish ?? "etched",
          options.condition ?? null,
          options.currency ?? "USD",
          options.amount ?? null,
          options.amount === undefined ? "unknown" : "known",
          options.amount === undefined ? "not-in-source" : null,
          options.provider ?? "scryfall",
          options.basis ?? "daily-estimate",
          options.at ?? "2026-09-14T13:00:00.000Z",
          options.source === undefined ? activeSource : options.source,
        );
    insert({ amount: "1.25", at: "2026-09-14T12:00:00.000Z" });
    insert({ printing: "20000000-0000-4000-8000-000000000002", finish: "nonfoil", amount: "2.00", source: null });
    insert({}); // A newer unknown must replace the older known estimate.
    let page = getCollectionReviewPage(connection, "price-selection");
    expect(page.currentValue).toEqual({
      state: "known",
      amount: "2.00",
      currency: "USD",
      pricedLots: 1,
      pricedQuantity: 1,
    });
    expect(page.items.find((item) => item.finish === "etched")?.comparisonPrice).toMatchObject({
      state: "unknown",
      reason: "not-in-source",
    });
    insert({ amount: "0.00", provider: "Scryfall" }); // Equal timestamp: later local ID wins, and zero is known.
    for (const options of [
      { source: oldSource },
      { provider: "other" },
      { currency: "EUR" },
      { condition: "near_mint" },
      { basis: "other" },
      { finish: "nonfoil" },
    ])
      insert({ amount: "99.00", at: "2026-09-15T13:00:00.000Z", ...options });
    page = getCollectionReviewPage(connection, "price-selection", { limit: 1, offset: 1 });
    expect(page.currentValue).toEqual({
      state: "known",
      amount: "2.00",
      currency: "USD",
      pricedLots: 2,
      pricedQuantity: 3,
    });
    expect(
      getCollectionReviewPage(connection, "price-selection", { sort: "price", direction: "asc" }).items[0]
        ?.comparisonPrice,
    ).toMatchObject({ state: "known", amount: "0.00" });
    expect(getCollectionReviewPage(connection, "price-selection", { query: "absent" })).toMatchObject({
      currentValue: page.currentValue,
      matchingLots: 0,
      items: [],
    });
  });
  it("exports the active source to a canonical CSV that round-trips every lot fact", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    const original = applyCollectionImport(connection, input, {
      sourceNamespace: "export-source",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    const exported = exportCurrentCollectionCsv(connection, "export-source");
    expect(exported).toMatchObject({
      format: "generic-collection-csv",
      sourceNamespace: "export-source",
      snapshotId: original.snapshotId,
      rows: 2,
      quantity: 3,
    });
    expect(exported.content).toContain(
      "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding",
    );

    const restored = applyCollectionImport(connection, exported.content, {
      sourceNamespace: "export-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:11:00.000Z",
    });
    expect(restored).toMatchObject({ state: "applied", rows: 2, quantity: 3 });
    const comparable = (namespace: string) =>
      getCurrentCollectionLots(connection, namespace).map((lot) => ({
        oracleId: lot.oracleId,
        printingId: lot.printingId,
        finish: lot.finish,
        condition: lot.condition,
        language: lot.language,
        quantity: lot.quantity,
        purchasePriceAmount: lot.purchasePriceAmount,
        purchasePriceCurrency: lot.purchasePriceCurrency,
        acquiredAt: lot.acquiredAt,
      }));
    expect(comparable("export-restored")).toEqual(comparable("export-source"));
  });

  it("exports equivalent ManaBox and generic holdings as one identical neutral binder CSV", () => {
    // D111: Binder Export is one neutral CSV, so equal holdings must not carry
    // their source layout into it. Each import still keeps its own raw history.
    const manabox = [
      "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency,Added",
      "Fixture Dawn // Fixture Dusk,TST,Test Fixture Set,001★,etched,rare,2,900001,20000000-0000-4000-8000-000000000001,12.34,false,false,played,ja,USD,2026-11-29T10:00:00-05:00",
      "",
    ].join("\n");
    const generic = [
      "quantity,name,scryfall_id,set_code,collector_number,finish,condition,language,purchase_price,purchase_currency,added_at,misprint,altered",
      "2,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001,TST,001★,etched,played,ja,12.34,USD,2026-11-29T10:00:00-05:00,false,false",
      "",
    ].join("\n");

    for (const [format, input] of [
      ["manabox-collection-csv", manabox],
      ["generic-collection-csv", generic],
    ] as const) {
      expect(previewCollectionImport(connection, input)).toMatchObject({
        format,
        state: "ready",
        summary: { sourceRows: 1, matchedRows: 1, matchedQuantity: 2 },
      });
    }

    const appliedAt = "2026-11-29T10:05:00-05:00";
    for (const [sourceNamespace, input] of [
      ["cross-format-manabox", manabox],
      ["cross-format-generic", generic],
    ] as const) {
      expect(
        applyCollectionImport(connection, input, { sourceNamespace, expectedActiveSnapshotId: null, appliedAt }),
      ).toMatchObject({ state: "applied", rows: 1, quantity: 2 });
    }

    const manaboxExport = exportCurrentCollectionCsv(connection, "cross-format-manabox");
    const genericExport = exportCurrentCollectionCsv(connection, "cross-format-generic");
    for (const exported of [manaboxExport, genericExport]) {
      expect(exported).toMatchObject({ format: "generic-collection-csv", rows: 1, quantity: 2 });
    }
    expect(manaboxExport.content).toBe(genericExport.content);
    const [header, row] = manaboxExport.content.trim().split("\r\n");
    expect(header).toBe(
      "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding,Misprint,Altered,Signed",
    );
    // One exact printing and the supplied lot facts, not the source layout.
    expect(row).toBe(
      "Fixture Dawn // Fixture Dusk,TST,Test Fixture Set,001★,etched,,2,20000000-0000-4000-8000-000000000001,12.34,played,ja,USD,2026-11-29T10:00:00-05:00,apostrophe-v1,false,false,",
    );
    expect(collectionFacts("cross-format-manabox")).toEqual(collectionFacts("cross-format-generic"));

    // The equal export never rewrites history: each binder keeps its own batch
    // and its own raw source row in that format's layout.
    const storedBatch = (sourceNamespace: string) =>
      connection.sqlite
        .prepare(`
          SELECT batch.id, batch.adapter_version, row.raw_values_json
          FROM import_batches batch JOIN import_rows row ON row.batch_id = batch.id
          WHERE batch.source_namespace = ?
        `)
        .get(sourceNamespace) as { id: string; adapter_version: string; raw_values_json: string };
    const manaboxBatch = storedBatch("cross-format-manabox");
    const genericBatch = storedBatch("cross-format-generic");
    expect(manaboxBatch.id).not.toBe(genericBatch.id);
    expect(manaboxBatch.adapter_version).toBe("manabox-v3");
    expect(genericBatch.adapter_version).toBe("generic-v1");
    expect(JSON.parse(manaboxBatch.raw_values_json)).toMatchObject({
      manabox_id: "900001",
      set_name: "Test Fixture Set",
    });
    expect(JSON.parse(genericBatch.raw_values_json)).toMatchObject({ purchase_price: "12.34" });
    expect(JSON.parse(genericBatch.raw_values_json)).not.toHaveProperty("manabox_id");
  });

  it("stores the Cards-tab default printing for a set-less binder import and round-trips its CSV", () => {
    // D110: a name-only binder row stores the Cards-tab representative printing,
    // so its exported CSV carries a set code and collector number and re-imports.
    const input = "quantity,name\n1,Fixture Dusk\n";
    applyCollectionImport(connection, input, {
      sourceNamespace: "name-only-binder",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-07T12:00:00.000Z",
    });
    expect(getCurrentCollectionLots(connection, "name-only-binder")[0]).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
      condition: "near_mint",
      language: "en",
      quantity: 1,
    });
    const pricedPage = getCollectionReviewPage(connection, "name-only-binder");
    expect(pricedPage.items[0]!.comparisonPrice).toMatchObject({
      state: "known",
      amount: "3.25",
      currency: "USD",
    });
    expect(pricedPage.currentValue).toMatchObject({
      state: "known",
      amount: "3.25",
      pricedLots: 1,
      pricedQuantity: 1,
    });

    applyCollectionImport(
      connection,
      "quantity,name,scryfall_id\n1,Fixture Extra,20000000-0000-4000-8000-000000000003\n",
      { sourceNamespace: "unpriced-printing", expectedActiveSnapshotId: null, appliedAt: "2026-11-07T12:00:30.000Z" },
    );
    const unpricedPage = getCollectionReviewPage(connection, "unpriced-printing");
    expect(unpricedPage.items[0]).toMatchObject({
      finish: "nonfoil",
      condition: "near_mint",
      language: "en",
      comparisonPrice: { state: "missing" },
    });
    expect(unpricedPage.currentValue).toMatchObject({
      state: "unknown",
      pricedLots: 0,
      pricedQuantity: 0,
    });

    const exported = exportCurrentCollectionCsv(connection, "name-only-binder");
    const [header, row] = exported.content.trim().split("\r\n");
    expect(header).not.toContain("ManaBox ID");
    const fields = row!.split(",");
    expect(fields).toHaveLength(14);
    expect(fields[0]).toBe("Fixture Dawn // Fixture Dusk");
    expect(fields[1]).toBe("TST");
    expect(fields[2]).toBe("Test Fixture Set");
    expect(fields[3]).toBe("002a");
    // The printing's language and default finish are stored with Near Mint.
    expect(fields.slice(4, 6)).toEqual(["normal", ""]);
    expect(fields[6]).toBe("1");
    expect(fields[7]).toBe("20000000-0000-4000-8000-000000000002");
    expect(fields[8]).toBe("");
    expect(fields[9]).toBe("near_mint");
    expect(fields[10]).toBe("en");
    expect(fields.slice(11, 13)).toEqual(["", ""]);
    applyCollectionImport(connection, exported.content, {
      sourceNamespace: "name-only-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-07T12:01:00.000Z",
    });
    const restoredLot = getCurrentCollectionLots(connection, "name-only-restored")[0]!;
    expect(restoredLot).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000002",
      quantity: 1,
      finish: "nonfoil",
      condition: "near_mint",
      language: "en",
    });
    for (const blank of ["purchasePriceAmount", "purchasePriceCurrency", "acquiredAt"]) {
      expect(restoredLot).not.toHaveProperty(blank);
    }
  });

  it("matches stored legacy Near Mint condition spellings in the condition filter without rewriting them", () => {
    applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "legacy-conditions",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-10T12:00:00.000Z",
    });
    applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "legacy-conditions",
      expectedActiveSnapshotId: getCollectionHeadStatus(connection, "legacy-conditions").activeSnapshotId,
      appliedAt: "2026-11-10T12:01:00.000Z",
    });
    applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "legacy-conditions",
      expectedActiveSnapshotId: getCollectionHeadStatus(connection, "legacy-conditions").activeSnapshotId,
      appliedAt: "2026-11-10T12:02:00.000Z",
    });
    applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "legacy-conditions",
      expectedActiveSnapshotId: getCollectionHeadStatus(connection, "legacy-conditions").activeSnapshotId,
      appliedAt: "2026-11-10T12:03:00.000Z",
    });
    const lots = getCurrentCollectionLots(connection, "legacy-conditions");
    expect(lots).toHaveLength(4);
    const setCondition = connection.sqlite.prepare("UPDATE inventory_lots SET condition = ? WHERE id = ?");
    setCondition.run("Near Mint", lots[0]!.lotId);
    setCondition.run("near-mint", lots[1]!.lotId);
    setCondition.run("near_mint", lots[2]!.lotId);
    setCondition.run("shiny", lots[3]!.lotId);
    const page = getCollectionReviewPage(connection, "legacy-conditions", {
      filters: [{ kind: "condition", value: "near_mint" }],
    });
    expect(page.matchingLots).toBe(3);
    expect(page.items.map((item) => item.lotId).sort()).toEqual(
      lots
        .slice(0, 3)
        .map((lot) => lot.lotId)
        .sort(),
    );
    expect(
      connection.sqlite
        .prepare("SELECT condition FROM inventory_lots WHERE id IN (?, ?, ?, ?) ORDER BY condition")
        .all(lots[0]!.lotId, lots[1]!.lotId, lots[2]!.lotId, lots[3]!.lotId),
    ).toEqual([
      { condition: "Near Mint" },
      { condition: "near-mint" },
      { condition: "near_mint" },
      { condition: "shiny" },
    ]);
    expect(
      getCollectionReviewPage(connection, "legacy-conditions", {
        filters: [{ kind: "condition", value: "played" }],
      }).matchingLots,
    ).toBe(0);
  });

  it("maps known condition labels on import while preserving unknown text and raw source provenance", () => {
    const input =
      "quantity,name,scryfall_id,condition\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,Near Mint\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,shiny\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,near_mint\n";
    const applied = applyCollectionImport(connection, input, {
      sourceNamespace: "condition-labels",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-10T12:00:00.000Z",
    });
    expect(
      getCurrentCollectionLots(connection, "condition-labels")
        .map((lot) => lot.condition)
        .sort(),
    ).toEqual(["near_mint", "near_mint", "near_mint", "shiny"]);
    const rawRows = connection.sqlite
      .prepare("SELECT raw_values_json FROM import_rows WHERE batch_id = ? ORDER BY row_ordinal")
      .all(applied.importBatchId) as Array<{ raw_values_json: string }>;
    expect(rawRows.map((row) => JSON.parse(row.raw_values_json).condition)).toEqual([
      "Near Mint",
      "shiny",
      "",
      "near_mint",
    ]);
  });

  it("sorts collector numbers by number then text in both directions and across page boundaries", () => {
    const numbers = ["263", "117", "67", "128", "12a", "T5"];
    const printingIds = numbers.map((_, index) => `20000000-0000-4000-8000-00000000020${index}`);
    numbers.forEach((number, index) => {
      const printingId = printingIds[index]!;
      connection.sqlite.exec(`
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, released_at_reason,
          games_json, schema_version, source_snapshot_id
        ) SELECT
          '${printingId}', oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          '${number}', language, released_at, released_at_state, released_at_reason,
          games_json, schema_version, source_snapshot_id
        FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000002';
        INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
        SELECT '${printingId}', name, normalized_name, language, source_snapshot_id
        FROM printing_name_aliases WHERE printing_id = '20000000-0000-4000-8000-000000000002';
        INSERT INTO printing_finishes (printing_id, finish)
        SELECT '${printingId}', finish FROM printing_finishes WHERE printing_id = '20000000-0000-4000-8000-000000000002';
      `);
    });
    const csv = ["quantity,scryfall_id", ...printingIds.map((printingId) => `1,${printingId}`)].join("\n") + "\n";
    applyCollectionImport(connection, csv, {
      sourceNamespace: "collector-sort",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-10T12:00:00.000Z",
    });
    const page = (direction: "asc" | "desc", limit = 10, offset = 0) =>
      getCollectionReviewPage(connection, "collector-sort", {
        sort: "collector-number",
        direction,
        limit,
        offset,
      });
    const ascending = page("asc").items.map((item) => item.collectorNumber);
    expect(ascending).toEqual(["12a", "67", "117", "128", "263", "T5"]);
    expect(page("desc").items.map((item) => item.collectorNumber)).toEqual(["T5", "263", "128", "117", "67", "12a"]);
    const pages = [0, 2, 4].map((offset) => page("asc", 2, offset));
    expect(pages.map((result) => result.items.length)).toEqual([2, 2, 2]);
    const paged = pages.flatMap((result) => result.items);
    expect(paged.map((item) => item.collectorNumber)).toEqual(ascending);
    expect(new Set(paged.map((item) => item.lotId)).size).toBe(numbers.length);
  });

  it("defaults only missing lot attributes and keeps every supplied value", () => {
    const input =
      "quantity,name,scryfall_id,condition,language,finish\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001,played,ja,etched\n";
    applyCollectionImport(connection, input, {
      sourceNamespace: "supplied-lot-facts",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-10T12:00:00.000Z",
    });
    expect(getCurrentCollectionLots(connection, "supplied-lot-facts")[0]).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000001",
      finish: "etched",
      condition: "played",
      language: "ja",
      quantity: 1,
    });
  });

  it("defaults a foil-only printing to foil", () => {
    // Protects the finish fallback when the printing supports only foil.
    replacePrintingFinishes("20000000-0000-4000-8000-000000000001", ["foil"]);
    applyCollectionImport(
      connection,
      "quantity,name,scryfall_id\n1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001\n",
      { sourceNamespace: "foil-only-default", expectedActiveSnapshotId: null, appliedAt: "2026-11-10T12:00:00.000Z" },
    );
    expect(getCurrentCollectionLots(connection, "foil-only-default")[0]).toMatchObject({
      finish: "foil",
      condition: "near_mint",
      language: "ja",
    });
  });

  it("defaults an etched-only printing to etched", () => {
    // Protects the finish fallback when the printing supports only etched.
    replacePrintingFinishes("20000000-0000-4000-8000-000000000001", ["etched"]);
    applyCollectionImport(
      connection,
      "quantity,name,scryfall_id\n1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001\n",
      { sourceNamespace: "etched-only-default", expectedActiveSnapshotId: null, appliedAt: "2026-11-10T12:00:00.000Z" },
    );
    expect(getCurrentCollectionLots(connection, "etched-only-default")[0]).toMatchObject({
      finish: "etched",
      condition: "near_mint",
      language: "ja",
    });
  });

  it("stores a null finish when a printing has no finishes and still inserts the lot", () => {
    // Protects the null-finish insert against inventory_lots_printing_finish_fk.
    replacePrintingFinishes("20000000-0000-4000-8000-000000000001", []);
    applyCollectionImport(
      connection,
      "quantity,name,scryfall_id\n1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001\n",
      { sourceNamespace: "no-finish-default", expectedActiveSnapshotId: null, appliedAt: "2026-11-10T12:00:00.000Z" },
    );
    const lot = getCurrentCollectionLots(connection, "no-finish-default")[0]!;
    expect(lot).not.toHaveProperty("finish");
    expect(lot).toMatchObject({ condition: "near_mint", language: "ja" });
    expect(
      connection.sqlite
        .prepare("SELECT finish FROM inventory_lots WHERE source_namespace = ?")
        .get("no-finish-default"),
    ).toEqual({ finish: null });
  });

  it("round-trips a formula-leading card name and set name through the neutral export", async () => {
    const input =
      "quantity,name,scryfall_id,set_code,collector_number,language,finish\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,tst,002a,en,nonfoil\n";
    applyCollectionImport(connection, input, {
      sourceNamespace: "formula-source",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-07T13:00:00.000Z",
    });
    // Make the English printing's card name and set name formula-leading in
    // every name tier the resolver uses.
    const oracleId = "10000000-0000-4000-8000-000000000001";
    const printingId = "20000000-0000-4000-8000-000000000002";
    connection.sqlite.prepare("UPDATE oracle_cards SET name='=Formula Card' WHERE oracle_id=?").run(oracleId);
    connection.sqlite
      .prepare(
        "UPDATE oracle_name_aliases SET name='=Formula Card', normalized_name='formula card' WHERE oracle_id=? AND alias_kind='primary'",
      )
      .run(oracleId);
    connection.sqlite
      .prepare("UPDATE printings SET name='=Formula Card', set_name='=Formula Set' WHERE printing_id=?")
      .run(printingId);
    connection.sqlite
      .prepare(
        "UPDATE printing_name_aliases SET name='=Formula Card', normalized_name='formula card' WHERE printing_id=?",
      )
      .run(printingId);

    const exported = exportCurrentCollectionCsv(connection, "formula-source");
    expect(exported.content).toContain("'=Formula Card");
    expect(exported.content).toContain("'=Formula Set");
    expect(exported.content).toContain("apostrophe-v1");

    const restored = applyCollectionImport(connection, exported.content, {
      sourceNamespace: "formula-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-11-07T13:01:00.000Z",
    });
    expect(restored).toMatchObject({ state: "applied", rows: 1, quantity: 1 });
    expect(getCurrentCollectionLots(connection, "formula-restored")).toMatchObject([{ printingId, quantity: 1 }]);
  });

  it("exports deterministic quantity and card-name text lines per physical lot without merging", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    applyCollectionImport(connection, input, {
      sourceNamespace: "text-source",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    const before = getCurrentCollectionLots(connection, "text-source");
    const counts = [count("inventory_lots"), count("collection_snapshots"), count("import_batches")];

    const exported = exportCurrentCollectionText(connection, "text-source");
    expect(exported).toMatchObject({
      format: "collection-text",
      adapterVersion: "collection-text-v1",
      sourceNamespace: "text-source",
      rows: 2,
      quantity: 3,
    });
    // Both physical lots carry the same card name but different quantities, so
    // neither may be merged into a single counted line.
    expect(exported.content).toBe("2 Fixture Dawn // Fixture Dusk\r\n1 Fixture Dawn // Fixture Dusk\r\n");
    expect(getCurrentCollectionLots(connection, "text-source")).toEqual(before);
    expect([count("inventory_lots"), count("collection_snapshots"), count("import_batches")]).toEqual(counts);
    expect(exportCurrentCollectionText(connection, "text-empty")).toMatchObject({
      snapshotId: null,
      rows: 0,
      quantity: 0,
      content: "",
    });
  });

  it("fails closed when text export finds a missing name, multiline name or invalid quantity", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    applyCollectionImport(connection, input, {
      sourceNamespace: "text-invalid",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    connection.sqlite
      .prepare("UPDATE printings SET name='' WHERE printing_id='20000000-0000-4000-8000-000000000001'")
      .run();
    expect(() => exportCurrentCollectionText(connection, "text-invalid")).toThrow("cannot be written");
    connection.sqlite
      .prepare("UPDATE printings SET name=? WHERE printing_id='20000000-0000-4000-8000-000000000001'")
      .run("Fixture\r\nInjected");
    expect(() => exportCurrentCollectionText(connection, "text-invalid")).toThrow("cannot be written");
    connection.sqlite
      .prepare("UPDATE printings SET name=? WHERE printing_id='20000000-0000-4000-8000-000000000001'")
      .run("Fixture Dawn // Fixture Dusk");
    // The schema normally enforces positive quantities; ignore that check only
    // in this authored harness to prove the reader rejects impossible history.
    connection.sqlite.exec("PRAGMA ignore_check_constraints = ON");
    connection.sqlite
      .prepare(
        `UPDATE inventory_lots SET quantity=0 WHERE id=(
          SELECT member.inventory_lot_id
          FROM collection_source_heads head
          JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id
          WHERE head.source_namespace='text-invalid'
          LIMIT 1
        )`,
      )
      .run();
    expect(() => exportCurrentCollectionText(connection, "text-invalid")).toThrow("cannot be written");
  });

  it("round-trips ManaBox columns, metadata and separate physical lots without changing the source", async () => {
    const input = await readFile(manaBoxFixturePath, "utf8");
    const original = applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-export",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    const before = getCurrentCollectionLots(connection, "manabox-export");
    const counts = [count("inventory_lots"), count("collection_snapshots"), count("import_batches")];
    const exported = exportCurrentCollectionCsv(connection, "manabox-export", { format: "manabox-collection-csv" });
    expect(exported).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-export-v2",
      snapshotId: original.snapshotId,
      rows: 2,
      quantity: 3,
    });
    expect(exported.content.split("\r\n")[0]).toBe(manaboxCollectionCsvRequirements.headers.join(","));
    expect(exported.content).not.toContain("Signed");
    expect(exported.content).toBe(input.replace(/\r?\n/g, "\r\n"));
    expect(getCurrentCollectionLots(connection, "manabox-export")).toEqual(before);
    expect([count("inventory_lots"), count("collection_snapshots"), count("import_batches")]).toEqual(counts);
    const restored = applyCollectionImport(connection, exported.content, {
      sourceNamespace: "manabox-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:11:00.000Z",
    });
    expect(restored).toMatchObject({ state: "applied", rows: 2, quantity: 3 });
    expect(
      exportCurrentCollectionCsv(connection, "manabox-restored", { format: "manabox-collection-csv" }).content,
    ).toBe(exported.content);
    const facts = (namespace: string) =>
      getCurrentCollectionLots(connection, namespace).map(
        ({
          oracleId,
          printingId,
          finish,
          condition,
          language,
          quantity,
          purchasePriceAmount,
          purchasePriceCurrency,
          acquiredAt,
        }) => ({
          oracleId,
          printingId,
          finish,
          condition,
          language,
          quantity,
          purchasePriceAmount,
          purchasePriceCurrency,
          acquiredAt,
        }),
      );
    expect(facts("manabox-restored")).toEqual(facts("manabox-export"));
  });

  it("stores four same-printing Signed/Proxy lots and round-trips the modern 18-column export", async () => {
    const input = await readFile(manaBoxFlagsFixturePath, "utf8");
    const applied = applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-flags",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:10:00.000Z",
    });
    expect(applied).toMatchObject({ state: "applied", rows: 4, quantity: 4 });
    const lots = getCurrentCollectionLots(connection, "manabox-flags");
    expect(lots).toHaveLength(4);
    expect(new Set(lots.map((lot) => lot.lotId)).size).toBe(4);
    expect(
      lots.map((lot) => ({
        printingId: lot.printingId,
        finish: lot.finish,
        language: lot.language,
        quantity: lot.quantity,
      })),
    ).toEqual(
      Array.from({ length: 4 }, () => ({
        printingId: "20000000-0000-4000-8000-000000000002",
        finish: "nonfoil",
        language: "en",
        quantity: 1,
      })),
    );
    expect(storedFlagMatrix(applied.importBatchId)).toEqual([
      ["false", "false"],
      ["true", "false"],
      ["false", "true"],
      ["true", "true"],
    ]);
    expect(
      connection.sqlite
        .prepare(
          "SELECT signed, altered, misprint FROM inventory_lots WHERE source_namespace = ? ORDER BY import_row_ordinal",
        )
        .all("manabox-flags"),
    ).toEqual([
      { signed: 0, altered: 0, misprint: 0 },
      { signed: 1, altered: 0, misprint: 0 },
      { signed: 0, altered: 0, misprint: 0 },
      { signed: 1, altered: 0, misprint: 0 },
    ]);
    expect(
      connection.sqlite.prepare("SELECT adapter_version FROM import_batches WHERE id = ?").get(applied.importBatchId),
    ).toMatchObject({ adapter_version: "manabox-v3" });

    const exported = exportCurrentCollectionCsv(connection, "manabox-flags", {
      format: "manabox-collection-csv",
    });
    expect(exported).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-export-v2",
      snapshotId: applied.snapshotId,
      rows: 4,
      quantity: 4,
    });
    expect(exported.content.split("\r\n")[0]).toBe(manaboxCollectionCsvModernHeaders.join(","));
    expect(exported.content).toBe(input.replace(/\r?\n/g, "\r\n"));

    const restored = applyCollectionImport(connection, exported.content, {
      sourceNamespace: "manabox-flags-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:11:00.000Z",
    });
    expect(restored).toMatchObject({ state: "applied", rows: 4, quantity: 4 });
    expect(storedFlagMatrix(restored.importBatchId)).toEqual(storedFlagMatrix(applied.importBatchId));
    expect(
      exportCurrentCollectionCsv(connection, "manabox-flags-restored", {
        format: "manabox-collection-csv",
      }).content,
    ).toBe(exported.content);
    expect(collectionFacts("manabox-flags-restored")).toEqual(collectionFacts("manabox-flags"));
  });

  it("exports an empty collection as legacy 16 columns and refuses unknown, partial, mixed or malformed flags", async () => {
    const empty = exportCurrentCollectionCsv(connection, "manabox-empty", { format: "manabox-collection-csv" });
    expect(empty).toMatchObject({
      format: "manabox-collection-csv",
      adapterVersion: "manabox-export-v2",
      snapshotId: null,
      rows: 0,
      quantity: 0,
    });
    expect(empty.content).toBe(`${manaboxCollectionCsvRequirements.headers.join(",")}\r\n`);

    const input = await readFile(manaBoxFlagsFixturePath, "utf8");
    const partial = input.replace("false,false,false,near_mint,en,false,USD", "false,false,,near_mint,en,false,USD");
    expect(partial).not.toBe(input);
    applyCollectionImport(connection, partial, {
      sourceNamespace: "manabox-flags-partial",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:12:00.000Z",
    });
    expect(() =>
      exportCurrentCollectionCsv(connection, "manabox-flags-partial", { format: "manabox-collection-csv" }),
    ).toThrow(/Signed\/Proxy/);

    const mixed = input.replace("false,false,false,near_mint,en,false,USD", "false,false,,near_mint,en,,USD");
    expect(mixed).not.toBe(input);
    applyCollectionImport(connection, mixed, {
      sourceNamespace: "manabox-flags-mixed",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:13:00.000Z",
    });
    expect(() =>
      exportCurrentCollectionCsv(connection, "manabox-flags-mixed", { format: "manabox-collection-csv" }),
    ).toThrow(/Signed\/Proxy/);

    const malformed = applyCollectionImport(connection, input, {
      sourceNamespace: "manabox-flags-malformed",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-20T12:14:00.000Z",
    });
    const stored = connection.sqlite
      .prepare("SELECT raw_values_json FROM import_rows WHERE batch_id = ? AND row_ordinal = 1")
      .get(malformed.importBatchId) as { raw_values_json: string };
    const raw = JSON.parse(stored.raw_values_json) as Record<string, unknown>;
    raw.signed = "sometimes";
    connection.sqlite
      .prepare("UPDATE import_rows SET raw_values_json = ? WHERE batch_id = ? AND row_ordinal = 1")
      .run(JSON.stringify(raw), malformed.importBatchId);
    // Only a NULL column falls back to the raw row and keeps today's refusal.
    connection.sqlite
      .prepare("UPDATE inventory_lots SET signed = NULL WHERE source_namespace = ?")
      .run("manabox-flags-malformed");
    expect(() =>
      exportCurrentCollectionCsv(connection, "manabox-flags-malformed", { format: "manabox-collection-csv" }),
    ).toThrow(/Signed\/Proxy/);
  });

  it("retains unknown modern flags and refuses a whole-column partial profile", async () => {
    // This authored fixture has no quoted fields. Remove Proxy entirely while
    // retaining every Signed value, then separately blank both flag columns.
    const records = (await readFile(manaBoxFlagsFixturePath, "utf8")).trim().split(/\r?\n/);
    const partial =
      records
        .map((line) => {
          const fields = line.split(",");
          fields.splice(15, 1);
          return fields.join(",");
        })
        .join("\n") + "\n";
    expect(
      applyCollectionImport(connection, partial, {
        sourceNamespace: "manabox-flags-one-column",
        expectedActiveSnapshotId: null,
        appliedAt: "2026-10-21T12:00:00.000Z",
      }),
    ).toMatchObject({ state: "applied", rows: 4, quantity: 4 });
    expect(() =>
      exportCurrentCollectionCsv(connection, "manabox-flags-one-column", {
        format: "manabox-collection-csv",
      }),
    ).toThrow(/Signed\/Proxy/);
    expect(exportCurrentCollectionText(connection, "manabox-flags-one-column")).toMatchObject({ rows: 4, quantity: 4 });

    const blank =
      records
        .map((line, index) => {
          if (index === 0) return line;
          const fields = line.split(",");
          fields[12] = "";
          fields[15] = " ";
          return fields.join(",");
        })
        .join("\n") + "\n";
    const applied = applyCollectionImport(connection, blank, {
      sourceNamespace: "manabox-flags-unknown",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-21T12:01:00.000Z",
    });
    expect(applied).toMatchObject({ state: "applied", rows: 4, quantity: 4 });
    expect(storedFlagMatrix(applied.importBatchId)).toEqual(Array.from({ length: 4 }, () => ["", " "]));
    const exported = exportCurrentCollectionCsv(connection, "manabox-flags-unknown", {
      format: "manabox-collection-csv",
    });
    expect(exported.content.split("\r\n")[0]).toBe(manaboxCollectionCsvRequirements.headers.join(","));
    const reimported = previewCollectionImport(connection, exported.content);
    expect(reimported.state).toBe("ready");
    expect(reimported.rows).toHaveLength(4);
    expect(reimported.rows.every((row) => row.value?.signed === undefined && row.value?.proxy === undefined)).toBe(
      true,
    );
  });

  it("quotes ManaBox metadata and retains duplicate physical references as separate lots", async () => {
    const input = (await readFile(manaBoxFixturePath, "utf8"))
      .replaceAll("Synthetic Set", '"Synthetic, ""Quoted"" Set\n第二"')
      .replace("002a,normal", "001★,etched")
      .replace("20000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000001")
      .replace(",near_mint,en,", ",near_mint,ja,");
    applyCollectionImport(connection, input, {
      sourceNamespace: "quoted-export",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    const exported = exportCurrentCollectionCsv(connection, "quoted-export", { format: "manabox-collection-csv" });
    expect(exported).toMatchObject({ rows: 2, quantity: 3 });
    expect(exported.content).toBe(input.replace(/\r?\n/g, "\r\n").replaceAll("Set\r\n第二", "Set\n第二"));
    const imported = applyCollectionImport(connection, exported.content, {
      sourceNamespace: "quoted-restored",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:11:00.000Z",
    });
    expect(imported).toMatchObject({ rows: 2, quantity: 3 });
    expect(
      exportCurrentCollectionCsv(connection, "quoted-restored", { format: "manabox-collection-csv" }).content,
    ).toBe(exported.content);
  });

  it("requires complete ManaBox facts and protects formula-leading metadata without disabling Portable CSV", async () => {
    applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "generic-export",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:10:00.000Z",
    });
    expect(() =>
      exportCurrentCollectionCsv(connection, "generic-export", { format: "manabox-collection-csv" }),
    ).toThrow("cannot be exported as CSV");
    expect(exportCurrentCollectionCsv(connection, "generic-export")).toMatchObject({
      format: "generic-collection-csv",
      rows: 1,
      quantity: 1,
    });
    const input = (await readFile(manaBoxFixturePath, "utf8")).replaceAll("Synthetic Set", "+Synthetic Set");
    applyCollectionImport(connection, input, {
      sourceNamespace: "formula-export",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:11:00.000Z",
    });
    expect(() =>
      exportCurrentCollectionCsv(connection, "formula-export", { format: "manabox-collection-csv" }),
    ).toThrow("cannot be exported as CSV");
    expect(exportCurrentCollectionCsv(connection, "formula-export")).toMatchObject({
      format: "generic-collection-csv",
      rows: 2,
      quantity: 3,
    });
  });

  it("writes formula-leading catalog card names raw in ManaBox CSV", async () => {
    applyCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"), {
      sourceNamespace: "mace-export",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T13:12:00.000Z",
    });
    connection.sqlite.prepare("UPDATE printings SET name = '+2 Mace'").run();
    const exported = exportCurrentCollectionCsv(connection, "mace-export", { format: "manabox-collection-csv" });
    expect(exported.content.split("\r\n")[1]).toMatch(/^\+2 Mace,TST,/);
    expect(exportCurrentCollectionCsv(connection, "empty-export", { format: "manabox-collection-csv" })).toMatchObject({
      rows: 0,
      quantity: 0,
    });
  });

  it("adds to only one source and restores its previous snapshot without duplicating history", () => {
    applyManualHoldingChange(connection, {
      sourceNamespace: "binder",
      change: {
        type: "add",
        holding: {
          oracleId: "10000000-0000-4000-8000-000000000001",
          quantity: 1,
          condition: "near_mint",
        },
      },
      expectedActiveSnapshotId: null,
      changedAt: "2026-09-12T14:00:00.000Z",
    });
    const first = applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "other-import",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T14:01:00.000Z",
    });
    const added = applyCollectionImport(connection, exactPrintingCsv(4), {
      sourceNamespace: "other-import",
      expectedActiveSnapshotId: first.snapshotId,
      appliedAt: "2026-09-12T14:02:00.000Z",
    });
    expect(added).toMatchObject({ state: "applied", previousSnapshotId: first.snapshotId });
    expect(
      getCurrentCollectionLots(connection, "other-import")
        .map((lot) => lot.quantity)
        .sort(),
    ).toEqual([1, 4]);
    expect(getCurrentCollectionLots(connection).reduce((sum, lot) => sum + lot.quantity, 0)).toBe(6);
    expect(count("inventory_lots")).toBe(3);

    const undone = undoCollectionSource(connection, "other-import", {
      expectedActiveSnapshotId: added.snapshotId,
      undoneAt: "2026-09-12T14:03:00.000Z",
    });
    expect(undone).toMatchObject({
      fromSnapshotId: added.snapshotId,
      toSnapshotId: first.snapshotId,
      lots: [expect.objectContaining({ quantity: 1 })],
    });
    expect(getCurrentCollectionLots(connection, "binder")).toEqual([
      expect.objectContaining({ quantity: 1, sourceKind: "manual" }),
    ]);
    expect(getCurrentCollectionLots(connection).reduce((sum, lot) => sum + lot.quantity, 0)).toBe(2);

    const reapplied = applyCollectionImport(connection, exactPrintingCsv(4), {
      sourceNamespace: "other-import",
      expectedActiveSnapshotId: first.snapshotId,
      appliedAt: "2026-09-12T14:04:00.000Z",
    });
    expect(reapplied).toMatchObject({ state: "applied", quantity: 4 });
    expect(
      getCurrentCollectionLots(connection, "other-import")
        .map((lot) => lot.quantity)
        .sort(),
    ).toEqual([1, 4]);
    expect(count("inventory_lots")).toBe(4);
  });

  it("keeps the stale active-head guard and leaves the active lots unchanged", () => {
    const first = applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "stale-head-guard",
      expectedActiveSnapshotId: null,
    });
    const before = getCurrentCollectionLots(connection, "stale-head-guard");
    expect(() =>
      applyCollectionImport(connection, exactPrintingCsv(2), {
        sourceNamespace: "stale-head-guard",
        expectedActiveSnapshotId: randomUUID(),
      }),
    ).toThrowError(/changed since preview/i);
    expect(getCurrentCollectionLots(connection, "stale-head-guard")).toEqual(before);
    expect(first).toMatchObject({ state: "applied", rows: 1 });
  });

  it("refuses unresolved input and stale applies without partial writes", () => {
    expect(() =>
      applyCollectionImport(connection, "quantity,name\n1,Missing Fixture\n", {
        sourceNamespace: "rejected",
        expectedActiveSnapshotId: null,
      }),
    ).toThrowError(CollectionStoreError);
    expect(count("collection_sources")).toBe(0);
    expect(count("import_batches")).toBe(0);
    expect(count("inventory_lots")).toBe(0);

    const first = applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "guarded",
      expectedActiveSnapshotId: null,
    });
    expect(() =>
      applyCollectionImport(connection, exactPrintingCsv(2), {
        sourceNamespace: "guarded",
        expectedActiveSnapshotId: null,
      }),
    ).toThrowError(/changed since preview/i);
    expect(getCurrentCollectionLots(connection, "guarded")).toEqual([
      expect.objectContaining({ quantity: 1, snapshotId: first.snapshotId }),
    ]);
  });

  it("applies a reviewed printing correction without changing the source row", () => {
    connection.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) SELECT
        '20000000-0000-4000-8000-000000000004', oracle_id, oracle_id_state,
        oracle_id_reason, name, set_code, set_name, collector_number, 'en', released_at,
        released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      FROM printings WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printing_name_aliases (
        printing_id, name, normalized_name, language, source_snapshot_id
      ) SELECT
        '20000000-0000-4000-8000-000000000004', name, normalized_name, 'en', source_snapshot_id
      FROM printing_name_aliases WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('20000000-0000-4000-8000-000000000004', 'nonfoil');
    `);
    const input =
      "quantity,name,scryfall_id,set_code,collector_number,language,finish\n" +
      "1,Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000004,TST,001★,ja,nonfoil\n";
    const report = applyCollectionImport(connection, input, {
      sourceNamespace: "corrected-import",
      corrections: [
        {
          rowNumber: 2,
          printingId: "20000000-0000-4000-8000-000000000001",
        },
      ],
      acknowledgeWarnings: true,
      expectedActiveSnapshotId: null,
    });
    expect(report).toMatchObject({ state: "applied", rows: 1, quantity: 1 });
    expect(report.contentSha256).not.toBe(report.sourceContentSha256);
    const stored = connection.sqlite
      .prepare(`
      SELECT batch.source_content_sha256, row.raw_values_json, row.resolution_json
      FROM import_batches batch JOIN import_rows row ON row.batch_id = batch.id
      WHERE batch.id = ?
    `)
      .get(report.importBatchId) as {
      source_content_sha256: string;
      raw_values_json: string;
      resolution_json: string;
    };
    expect(stored.source_content_sha256).toBe(report.sourceContentSha256);
    expect(JSON.parse(stored.raw_values_json)).toMatchObject({
      scryfall_id: "20000000-0000-4000-8000-000000000004",
      language: "ja",
    });
    expect(JSON.parse(stored.resolution_json)).toMatchObject({
      correction: {
        rowNumber: 2,
        printingId: "20000000-0000-4000-8000-000000000001",
      },
      resolution: { printingId: "20000000-0000-4000-8000-000000000001" },
    });
  });

  it("restores the active collection snapshot from a verified database backup", async () => {
    const applied = applyCollectionImport(connection, exactPrintingCsv(2), {
      sourceNamespace: "recoverable",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-09-12T14:10:00.000Z",
    });
    const directory = temporaryDirectories.at(-1)!;
    const backup = await createVerifiedBackup(
      connection,
      join(directory, "backups", "collection.sqlite"),
      () => new Date("2026-09-12T14:11:00.000Z"),
    );
    applyCollectionImport(connection, exactPrintingCsv(5), {
      sourceNamespace: "recoverable",
      expectedActiveSnapshotId: applied.snapshotId,
      appliedAt: "2026-09-12T14:12:00.000Z",
    });

    const restoredPath = join(directory, "restored.sqlite");
    await restoreVerifiedBackup(backup.backupPath, restoredPath);
    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      expect(getCurrentCollectionLots(restored, "recoverable")).toEqual([
        expect.objectContaining({ quantity: 2, snapshotId: applied.snapshotId }),
      ]);
    } finally {
      restored.close();
    }
  });
});

describe("manual holding snapshots", () => {
  it("defaults a manual lot's missing condition, language and finish from the printing", () => {
    const added = applyManualHoldingChange(connection, {
      sourceNamespace: "manual-defaults",
      expectedActiveSnapshotId: null,
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000002",
          quantity: 1,
        },
      },
    });
    expect(added.lots[0]).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000002",
      condition: "near_mint",
      language: "en",
      finish: "nonfoil",
    });
  });

  it("adds, updates, removes, and undoes manual lots without destroying history", () => {
    const added = applyManualHoldingChange(connection, {
      sourceNamespace: "manual-binder",
      expectedActiveSnapshotId: null,
      changedAt: "2026-09-12T15:00:00.000Z",
      change: {
        type: "add",
        holding: {
          oracleId: "10000000-0000-4000-8000-000000000001",
          quantity: 1,
          condition: "near_mint",
        },
      },
    });
    const updated = applyManualHoldingChange(connection, {
      sourceNamespace: "manual-binder",
      expectedActiveSnapshotId: added.snapshotId,
      changedAt: "2026-09-12T15:01:00.000Z",
      change: {
        type: "update",
        lotId: added.addedLotId!,
        holding: {
          printingId: "20000000-0000-4000-8000-000000000002",
          finish: "nonfoil",
          language: "en",
          quantity: 2,
          condition: "near_mint",
        },
      },
    });
    expect(updated.lots).toEqual([
      expect.objectContaining({ quantity: 2, printingId: "20000000-0000-4000-8000-000000000002" }),
    ]);
    const restored = undoCollectionSource(connection, "manual-binder", {
      expectedActiveSnapshotId: updated.snapshotId,
      undoneAt: "2026-09-12T15:02:00.000Z",
    });
    expect(restored.lots).toEqual([expect.objectContaining({ lotId: added.addedLotId, quantity: 1 })]);

    const removed = applyManualHoldingChange(connection, {
      sourceNamespace: "manual-binder",
      expectedActiveSnapshotId: restored.toSnapshotId,
      changedAt: "2026-09-12T15:03:00.000Z",
      change: { type: "remove", lotId: added.addedLotId! },
    });
    expect(removed.lots).toEqual([]);
    expect(
      undoCollectionSource(connection, "manual-binder", {
        expectedActiveSnapshotId: removed.snapshotId,
        undoneAt: "2026-09-12T15:04:00.000Z",
      }).lots,
    ).toEqual([expect.objectContaining({ lotId: added.addedLotId, quantity: 1 })]);
    expect(count("inventory_lots")).toBe(2);
  });

  it("keeps unnamed manual namespaces from impersonating import while a hand-made binder accepts it", () => {
    const manual = applyManualHoldingChange(connection, {
      sourceNamespace: "shared-name",
      expectedActiveSnapshotId: null,
      change: {
        type: "add",
        holding: {
          oracleId: "10000000-0000-4000-8000-000000000001",
          quantity: 1,
        },
      },
    });
    expect(() =>
      applyCollectionImport(connection, exactPrintingCsv(1), {
        sourceNamespace: "shared-name",
        expectedActiveSnapshotId: manual.snapshotId,
      }),
    ).toThrowError(/manual, not imported/i);
    expect(getCurrentCollectionLots(connection, "shared-name")).toEqual([
      expect.objectContaining({ sourceKind: "manual", quantity: 1 }),
    ]);

    installNamedCollectionFacet();
    const binder = createNamedBinder("Hand-made binder");
    const csv = exactPrintingCsv(2);
    const applied = importIntoNamedBinder(binder.collectionId, csv);
    expect(applied.applied).toMatchObject({ state: "applied", collectionId: binder.collectionId, quantity: 2 });
    expect(getCurrentCollectionLots(connection, binder.sourceNamespace)).toEqual([
      expect.objectContaining({ sourceKind: "import", quantity: 2, finish: "nonfoil" }),
    ]);
    expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");
  });
});

describe("hand-made binder imports", () => {
  it("imports into empty and stocked hand-made binders without changing old lots or the source kind", () => {
    installNamedCollectionFacet();
    const empty = createNamedBinder("Empty hand-made");
    const stocked = createNamedBinder("Stocked hand-made");
    const changedAt = "2026-12-10T10:00:00.000Z";
    const firstManual = applyManualHoldingChange(connection, {
      sourceNamespace: stocked.sourceNamespace,
      expectedActiveSnapshotId: stocked.snapshotId,
      changedAt,
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: "foil",
          condition: "lightly_played",
          language: "ja",
          quantity: 2,
          purchasePriceAmount: "12.3400",
          purchasePriceCurrency: "USD",
          acquiredAt: "2026-09-12T12:00:00.000Z",
        },
      },
    });
    const secondManual = applyManualHoldingChange(connection, {
      sourceNamespace: stocked.sourceNamespace,
      expectedActiveSnapshotId: firstManual.snapshotId,
      changedAt,
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000002",
          condition: "near_mint",
          language: "en",
          quantity: 1,
          purchasePriceAmount: "3.25",
          purchasePriceCurrency: "USD",
        },
      },
    });
    const oldLots = getCurrentCollectionLots(connection, stocked.sourceNamespace);
    expect(oldLots).toHaveLength(2);
    expect(oldLots.every((lot) => lot.sourceKind === "manual")).toBe(true);

    const csv = exactPrintingCsv(3);
    const emptyImport = importIntoNamedBinder(empty.collectionId, csv);
    expect(emptyImport.applied).toMatchObject({
      state: "applied",
      destinationKind: "existing",
      collectionId: empty.collectionId,
      previousSnapshotId: empty.snapshotId,
      rows: 1,
      quantity: 3,
    });
    const emptyLots = getCurrentCollectionLots(connection, empty.sourceNamespace);
    expect(emptyLots).toEqual([
      expect.objectContaining({
        sourceKind: "import",
        quantity: 3,
        finish: "nonfoil",
        condition: "near_mint",
        importBatchId: emptyImport.applied.importBatchId,
      }),
    ]);
    expect(storedSourceKind(empty.sourceNamespace)).toBe("manual");

    const stockedImport = importIntoNamedBinder(stocked.collectionId, csv);
    expect(stockedImport.applied).toMatchObject({
      state: "applied",
      destinationKind: "existing",
      collectionId: stocked.collectionId,
      previousSnapshotId: secondManual.snapshotId,
      rows: 1,
      quantity: 3,
    });
    const afterLots = getCurrentCollectionLots(connection, stocked.sourceNamespace);
    expect(afterLots).toHaveLength(3);
    for (const oldLot of oldLots) {
      const kept = afterLots.find((lot) => lot.lotId === oldLot.lotId);
      expect(kept, "Every older lot keeps its id").toBeDefined();
      expect(factsWithoutSnapshot(kept!)).toEqual(factsWithoutSnapshot(oldLot));
    }
    const addedImport = afterLots.find((lot) => lot.importBatchId === stockedImport.applied.importBatchId);
    expect(addedImport).toMatchObject({
      sourceKind: "import",
      quantity: 3,
      finish: "nonfoil",
      condition: "near_mint",
    });
    expect(storedSourceKind(stocked.sourceNamespace)).toBe("manual");
    expect(
      connection.sqlite
        .prepare("SELECT operation, import_batch_id, previous_snapshot_id FROM collection_snapshots WHERE id = ?")
        .get(stockedImport.applied.snapshotId),
    ).toEqual({
      operation: "import-replace",
      import_batch_id: stockedImport.applied.importBatchId,
      previous_snapshot_id: secondManual.snapshotId,
    });
  });

  it("undoes a hand-made binder import to its exact earlier state and allows another import", () => {
    installNamedCollectionFacet();
    const empty = createNamedBinder("Undo empty");
    const stocked = createNamedBinder("Undo stocked");
    const added = applyManualHoldingChange(connection, {
      sourceNamespace: stocked.sourceNamespace,
      expectedActiveSnapshotId: stocked.snapshotId,
      changedAt: "2026-12-10T10:00:00.000Z",
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000002",
          condition: "lightly_played",
          quantity: 2,
          purchasePriceAmount: "3.25",
          purchasePriceCurrency: "USD",
        },
      },
    });
    const cases = [
      { binder: empty, snapshotId: empty.snapshotId, lots: [] as ReturnType<typeof getCurrentCollectionLots> },
      {
        binder: stocked,
        snapshotId: added.snapshotId,
        lots: getCurrentCollectionLots(connection, stocked.sourceNamespace),
      },
    ];
    for (const { binder, snapshotId, lots: beforeLots } of cases) {
      const csv = exactPrintingCsv(2);
      const first = importIntoNamedBinder(binder.collectionId, csv);
      expect(first.applied.state).toBe("applied");
      expect(first.applied.previousSnapshotId).toBe(snapshotId);
      const undone = undoCollectionSource(connection, binder.sourceNamespace, {
        expectedActiveSnapshotId: first.applied.snapshotId,
        undoneAt: "2026-12-10T10:05:00.000Z",
      });
      expect(undone.fromSnapshotId).toBe(first.applied.snapshotId);
      expect(undone.toSnapshotId).toBe(snapshotId);
      expect(getCollectionHeadStatus(connection, binder.sourceNamespace).activeSnapshotId).toBe(snapshotId);
      expect(getCurrentCollectionLots(connection, binder.sourceNamespace)).toEqual(beforeLots);
      expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");
      expect(
        connection.sqlite
          .prepare("SELECT status FROM import_batches WHERE id = ?")
          .pluck()
          .get(first.applied.importBatchId),
      ).toBe("reversed");

      const second = importIntoNamedBinder(binder.collectionId, csv);
      expect(second.applied).toMatchObject({
        state: "applied",
        previousSnapshotId: snapshotId,
        rows: 1,
        quantity: 2,
      });
      expect(second.applied.importBatchId).not.toBe(first.applied.importBatchId);
      const afterSecond = getCurrentCollectionLots(connection, binder.sourceNamespace);
      expect(afterSecond).toHaveLength(beforeLots.length + 1);
      for (const oldLot of beforeLots) {
        const kept = afterSecond.find((lot) => lot.lotId === oldLot.lotId);
        expect(kept).toBeDefined();
        expect(factsWithoutSnapshot(kept!)).toEqual(factsWithoutSnapshot(oldLot));
      }
      expect(afterSecond.find((lot) => lot.importBatchId === second.applied.importBatchId)).toMatchObject({
        sourceKind: "import",
        quantity: 2,
      });
      expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");
      undoCollectionSource(connection, binder.sourceNamespace, {
        expectedActiveSnapshotId: second.applied.snapshotId,
        undoneAt: "2026-12-10T10:06:00.000Z",
      });
      expect(getCurrentCollectionLots(connection, binder.sourceNamespace)).toEqual(beforeLots);
    }
  });

  it("keeps hand edits, transfer, card merge, export, history and re-import working on a mixed binder", () => {
    installNamedCollectionFacet();
    const binder = createNamedBinder("Mixed actions");
    const old = applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: binder.snapshotId,
      changedAt: "2026-12-10T10:00:00.000Z",
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000002",
          finish: "nonfoil",
          condition: "near_mint",
          language: "en",
          quantity: 1,
        },
      },
    });
    const oldLotId = old.addedLotId!;
    const csv = exactPrintingCsv(3);
    const first = importIntoNamedBinder(binder.collectionId, csv);
    const imported = getCurrentCollectionLots(connection, binder.sourceNamespace).find(
      (lot) => lot.importBatchId === first.applied.importBatchId,
    )!;
    expect(imported).toMatchObject({ sourceKind: "import", quantity: 3 });

    const added = applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: first.applied.snapshotId,
      changedAt: "2026-12-10T10:10:00.000Z",
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: "foil",
          condition: "lightly_played",
          language: "ja",
          quantity: 2,
          purchasePriceAmount: "12.3400",
          purchasePriceCurrency: "USD",
        },
      },
    });
    expect(added.lots).toHaveLength(3);
    expect(added.lots.find((lot) => lot.lotId === imported.lotId)).toMatchObject({
      sourceKind: "import",
      quantity: 3,
      importBatchId: first.applied.importBatchId,
    });

    let head = getCollectionHeadStatus(connection, binder.sourceNamespace).activeSnapshotId!;
    const corrected = applyNamedCollectionLotCorrection(connection, {
      collectionId: binder.collectionId,
      lotId: imported.lotId,
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
      expectedActiveSnapshotId: head,
      correctedAt: "2026-12-10T10:15:00.000Z",
      quantity: 4,
    });
    let lots = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(lots.find((lot) => lot.lotId === corrected.lotId)).toMatchObject({
      quantity: 4,
      sourceKind: "import",
      importBatchId: first.applied.importBatchId,
      condition: "near_mint",
      finish: "nonfoil",
    });
    expect(lots.find((lot) => lot.lotId === oldLotId)).toMatchObject({ quantity: 1, sourceKind: "manual" });
    expect(lots.find((lot) => lot.lotId === added.addedLotId!)).toMatchObject({ quantity: 2, sourceKind: "manual" });

    const target = createNamedBinder("Move target");
    const targetHead = getCollectionHeadStatus(connection, target.sourceNamespace).activeSnapshotId!;
    head = getCollectionHeadStatus(connection, binder.sourceNamespace).activeSnapshotId!;
    const moved = applyNamedCollectionLotTransfer(connection, {
      collectionId: binder.collectionId,
      lotId: corrected.lotId,
      action: "move",
      quantity: 1,
      target: { collectionId: target.collectionId, expectedActiveSnapshotId: targetHead },
      expectedActiveSnapshotId: head,
      changedAt: "2026-12-10T10:20:00.000Z",
    });
    expect(moved).toMatchObject({
      action: "move",
      quantity: 1,
      collectionId: binder.collectionId,
      target: { collectionId: target.collectionId },
    });
    expect(moved.remainingLotId).toBeTruthy();
    expect(getCurrentCollectionLots(connection, target.sourceNamespace)).toEqual([
      expect.objectContaining({
        sourceKind: "import",
        importBatchId: first.applied.importBatchId,
        printingId: "20000000-0000-4000-8000-000000000002",
        finish: "nonfoil",
        condition: "near_mint",
        quantity: 1,
      }),
    ]);
    lots = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(lots.find((lot) => lot.lotId === corrected.lotId)).toBeUndefined();
    expect(lots.find((lot) => lot.lotId === moved.remainingLotId)).toMatchObject({
      sourceKind: "import",
      importBatchId: first.applied.importBatchId,
      quantity: 3,
    });

    head = getCollectionHeadStatus(connection, binder.sourceNamespace).activeSnapshotId!;
    const mergeReview = reviewNamedCollectionLotMerge(connection, binder.collectionId);
    const group = mergeReview.groups.find(
      (item) => item.lotIds.includes(oldLotId) && item.lotIds.includes(moved.remainingLotId!),
    );
    expect(group, "The old manual lot and the imported lot form one merge group").toBeDefined();
    expect(group!.quantity).toBe(4);
    const merged = applyNamedCollectionLotMerge(connection, {
      collectionId: binder.collectionId,
      expectedActiveSnapshotId: head,
      groups: [{ groupId: group!.groupId, lotIds: [...group!.lotIds], quantity: group!.quantity }],
      mergedAt: "2026-12-10T10:25:00.000Z",
    });
    expect(merged.groups).toHaveLength(1);
    lots = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(lots).toHaveLength(2);
    expect(lots.find((lot) => lot.lotId === merged.groups[0]!.mergedLotId)).toMatchObject({
      quantity: 4,
      sourceKind: "manual",
    });
    expect(lots.find((lot) => lot.lotId === added.addedLotId!)).toMatchObject({ quantity: 2, sourceKind: "manual" });
    expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");

    const exportedCsv = exportNamedCollectionCsv(connection, binder.collectionId);
    expect(exportedCsv.state).toBe("available");
    if (exportedCsv.state === "available") {
      expect(exportedCsv.export).toMatchObject({ format: "generic-collection-csv", rows: 2, quantity: 6 });
      expect(exportedCsv.export.content).toContain("Fixture Dawn // Fixture Dusk");
    }
    const exportedText = exportNamedCollectionText(connection, binder.collectionId);
    expect(exportedText.state).toBe("available");
    if (exportedText.state === "available") {
      expect(exportedText.export).toMatchObject({ rows: 2, quantity: 6 });
    }
    const history = getNamedCollectionHistory(connection, binder.collectionId);
    expect(history.state).toBe("available");
    if (history.state === "available") {
      expect(history.entries.some((entry) => entry.operation === "import-replace")).toBe(true);
      expect(history.entries.some((entry) => entry.operation === "manual-edit")).toBe(true);
    }

    const again = importIntoNamedBinder(binder.collectionId, csv);
    expect(again.applied).toMatchObject({
      state: "applied",
      previousSnapshotId: merged.snapshotId,
      rows: 1,
      quantity: 3,
    });
    expect(again.applied.importBatchId).not.toBe(first.applied.importBatchId);
    const finalLots = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(finalLots).toHaveLength(3);
    expect(finalLots.find((lot) => lot.lotId === merged.groups[0]!.mergedLotId)).toBeDefined();
    expect(finalLots.find((lot) => lot.lotId === added.addedLotId!)).toBeDefined();
    expect(finalLots.filter((lot) => lot.importBatchId === again.applied.importBatchId)).toHaveLength(1);
    expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");
  });

  it("refuses a registered deck's binder for hand-made import without writing", () => {
    installNamedCollectionFacet();
    const at = "2026-12-10T10:00:00.000Z";
    const deckId = randomUUID();
    const deckCollectionId = randomUUID();
    const namespace = `deck-owned-${deckId}`;
    const snapshotId = randomUUID();
    const versionId = randomUUID();
    connection.sqlite
      .transaction(() => {
        connection.sqlite
          .prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,?,?,?)")
          .run(namespace, "manual", at, at);
        connection.sqlite
          .prepare(
            "INSERT INTO collection_snapshots(id,source_namespace,previous_snapshot_id,import_batch_id,operation,created_at) VALUES(?,?,NULL,NULL,'manual-edit',?)",
          )
          .run(snapshotId, namespace, at);
        connection.sqlite
          .prepare("INSERT INTO collection_source_heads(source_namespace,active_snapshot_id) VALUES(?,?)")
          .run(namespace, snapshotId);
        connection.sqlite
          .prepare(
            "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)",
          )
          .run(deckCollectionId, namespace, "Registered deck", "registered deck", at, at);
        connection.sqlite.prepare("INSERT INTO decks VALUES (?,?,0)").run(deckId, at);
        connection.sqlite
          .prepare(
            "INSERT INTO deck_versions (id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json) VALUES (?,?,1,NULL,?,'Deck','commander-paper-multiplayer','','{}')",
          )
          .run(versionId, deckId, at);
        connection.sqlite
          .prepare(
            "INSERT INTO registered_decks(deck_id,collection_id,registered_at,built_version_id) VALUES (?,?,?,?)",
          )
          .run(deckId, deckCollectionId, at, versionId);
      })
      .immediate();
    const csv = exactPrintingCsv(1);
    const destination = { kind: "existing" as const, collectionId: deckCollectionId };
    const before = rowCounts();
    expect(() => reviewNamedCollectionImport(connection, csv, { destination })).toThrowError(
      expect.objectContaining({ code: "destination-absent" }),
    );
    expect(() =>
      applyNamedCollectionImport(connection, csv, {
        destination,
        destinationReviewFingerprint: "a".repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ code: "destination-absent" }));
    expect(rowCounts()).toEqual(before);
    expect(getCurrentCollectionLots(connection, namespace)).toEqual([]);
  });

  it("reads imported and removed named binder positions immediately with cached catalog totals", async () => {
    installNamedCollectionFacet();
    const binder = createNamedBinder("Set positions");
    const source = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const path = join(temporaryDirectories.at(-1)!, "set-catalog.sqlite");
    await connection.sqlite.backup(path);
    const owner = {};
    let projectionReads = 0;
    const getSets = (hideUnowned = false) => {
      const read = openDatabase(connection.sqlite.name, { readonly: true });
      const view = createCatalogReadView(read.sqlite, [{ generationId: "fixture", path }], source);
      bindCatalogSnapshotMemo(view, owner, source);
      const prepare = view.sqlite.prepare.bind(view.sqlite);
      vi.spyOn(view.sqlite, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("json_group_array(json_object('id', printing_id")) projectionReads += 1;
        return prepare(sql);
      });
      try {
        return getNamedCollectionSetProgressPage(view, binder.collectionId, { hideUnowned });
      } finally {
        view.close();
      }
    };
    expect(getSets()).toMatchObject({ page: { sets: [{ setCode: "tst", totalCards: 1, ownedCards: 0 }] } });
    expect(getSets(true)).toMatchObject({ page: { sets: [] } });

    const { applied } = importIntoNamedBinder(binder.collectionId, exactPrintingCsv(2));
    expect(getSets(true)).toMatchObject({ page: { sets: [{ setCode: "tst", totalCards: 1, ownedCards: 1 }] } });
    expect(getSets(true)).toMatchObject({ page: { sets: [{ ownedCards: 1 }] } });
    expect(projectionReads).toBe(2);

    const [lot] = getCurrentCollectionLots(connection, binder.sourceNamespace);
    applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: applied.snapshotId,
      change: { type: "remove", lotId: lot!.lotId },
    });
    expect(getSets()).toMatchObject({ page: { sets: [{ setCode: "tst", totalCards: 1, ownedCards: 0 }] } });
    expect(getSets(true)).toMatchObject({ page: { sets: [] } });
    expect(projectionReads).toBe(3);
  });

  it("refuses a stale reviewed binder head without writing", () => {
    installNamedCollectionFacet();
    const imported = createNamedBinder("Stale imported", "import");
    const first = importIntoNamedBinder(imported.collectionId, exactPrintingCsv(2));
    const csv = exactPrintingCsv(4);
    const destination = { kind: "existing" as const, collectionId: imported.collectionId };
    const staleReview = reviewNamedCollectionImport(connection, csv, { destination });
    expect(staleReview.expectedActiveSnapshotId).toBe(first.applied.snapshotId);
    importIntoNamedBinder(imported.collectionId, exactPrintingCsv(1));
    const before = rowCounts();
    const headBefore = getCollectionHeadStatus(connection, imported.sourceNamespace).activeSnapshotId;
    const lotsBefore = getCurrentCollectionLots(connection, imported.sourceNamespace);
    expect(() =>
      applyNamedCollectionImport(connection, csv, {
        destination,
        destinationReviewFingerprint: staleReview.fingerprint,
      }),
    ).toThrowError(expect.objectContaining({ code: "destination-review-stale" }));
    expect(rowCounts()).toEqual(before);
    expect(getCollectionHeadStatus(connection, imported.sourceNamespace).activeSnapshotId).toBe(headBefore);
    expect(getCurrentCollectionLots(connection, imported.sourceNamespace)).toEqual(lotsBefore);
  });

  it("treats a file with an unresolved row the same for hand-made and imported binders", () => {
    installNamedCollectionFacet();
    const manual = createNamedBinder("Unresolved manual");
    const imported = createNamedBinder("Unresolved imported", "import");
    const csv = "quantity,name\n1,No Such Fixture Card\n";
    const attempt = (binder: ReturnType<typeof createNamedBinder>) => {
      const destination = { kind: "existing" as const, collectionId: binder.collectionId };
      const review = reviewNamedCollectionImport(connection, csv, { destination });
      const before = rowCounts();
      let error: unknown;
      try {
        applyNamedCollectionImport(connection, csv, {
          destination,
          destinationReviewFingerprint: review.fingerprint,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CollectionStoreError);
      expect(error).toMatchObject({ code: "preview-not-applicable" });
      expect(rowCounts()).toEqual(before);
      expect(getCurrentCollectionLots(connection, binder.sourceNamespace)).toEqual([]);
      return {
        state: review.preview.state,
        summary: review.preview.summary,
        rows: review.preview.rows,
      };
    };
    const manualOutcome = attempt(manual);
    const importedOutcome = attempt(imported);
    expect(manualOutcome).toEqual(importedOutcome);
    expect(manualOutcome.state).toBe("needs-review");
    expect(manualOutcome.rows).toHaveLength(1);
    expect(manualOutcome.rows[0]).toMatchObject({ state: "unresolved" });
    expect(storedSourceKind(manual.sourceNamespace)).toBe("manual");
  });

  it("adds, updates and removes manual holdings on a mixed binder without losing imported lots", () => {
    installNamedCollectionFacet();
    const binder = createNamedBinder("Mixed manual holding");
    const first = importIntoNamedBinder(binder.collectionId, exactPrintingCsv(2));
    const importedLot = getCurrentCollectionLots(connection, binder.sourceNamespace)[0]!;
    expect(importedLot).toMatchObject({
      sourceKind: "import",
      importBatchId: first.applied.importBatchId,
      finish: "nonfoil",
      condition: "near_mint",
      quantity: 2,
    });
    const added = applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: first.applied.snapshotId,
      changedAt: "2026-12-10T11:00:00.000Z",
      change: {
        type: "add",
        holding: {
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: "foil",
          condition: "lightly_played",
          language: "ja",
          quantity: 1,
        },
      },
    });
    const addedLotId = added.addedLotId!;
    const afterAdd = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(afterAdd).toHaveLength(2);
    expect(factsWithoutSnapshot(afterAdd.find((lot) => lot.lotId === importedLot.lotId)!)).toEqual(
      factsWithoutSnapshot(importedLot),
    );
    const updated = applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: added.snapshotId,
      changedAt: "2026-12-10T11:05:00.000Z",
      change: {
        type: "update",
        lotId: addedLotId,
        holding: {
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: "foil",
          condition: "lightly_played",
          language: "ja",
          quantity: 3,
        },
      },
    });
    const afterUpdate = getCurrentCollectionLots(connection, binder.sourceNamespace);
    expect(afterUpdate.find((lot) => lot.lotId === importedLot.lotId)).toMatchObject({
      sourceKind: "import",
      importBatchId: first.applied.importBatchId,
      finish: "nonfoil",
      condition: "near_mint",
      quantity: 2,
    });
    expect(afterUpdate.find((lot) => lot.lotId === updated.addedLotId)).toMatchObject({
      sourceKind: "manual",
      quantity: 3,
    });
    const removed = applyManualHoldingChange(connection, {
      sourceNamespace: binder.sourceNamespace,
      expectedActiveSnapshotId: updated.snapshotId,
      changedAt: "2026-12-10T11:10:00.000Z",
      change: { type: "remove", lotId: updated.addedLotId! },
    });
    expect(removed.lots).toEqual([
      expect.objectContaining({
        lotId: importedLot.lotId,
        sourceKind: "import",
        importBatchId: first.applied.importBatchId,
        finish: "nonfoil",
        condition: "near_mint",
        quantity: 2,
      }),
    ]);
    expect(storedSourceKind(binder.sourceNamespace)).toBe("manual");

    const importedOnly = createNamedBinder("Import source", "import");
    importIntoNamedBinder(importedOnly.collectionId, exactPrintingCsv(1));
    const beforeRefusal = rowCounts();
    expect(() =>
      applyManualHoldingChange(connection, {
        sourceNamespace: importedOnly.sourceNamespace,
        expectedActiveSnapshotId: getCollectionHeadStatus(connection, importedOnly.sourceNamespace).activeSnapshotId!,
        changedAt: "2026-12-10T11:15:00.000Z",
        change: {
          type: "add",
          holding: {
            printingId: "20000000-0000-4000-8000-000000000002",
            quantity: 1,
          },
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "source-kind-conflict" }));
    expect(rowCounts()).toEqual(beforeRefusal);
  });
});

function installNamedCollectionFacet(): void {
  connection.sqlite.pragma("recursive_triggers=ON");
  connection.sqlite.exec(
    "CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL); INSERT INTO catalog_reference_control VALUES(1,0,'healthy')",
  );
  connection.sqlite.transaction(() => {
    installNamedCollectionRetirementSchema(connection.sqlite);
    installRegisteredDeckSchema(connection.sqlite);
  })();
}

function createNamedBinder(displayName: string, kind: "manual" | "import" = "manual") {
  const collectionId = randomUUID();
  const sourceNamespace = `collection-${randomUUID()}`;
  const snapshotId = randomUUID();
  const createdAt = "2026-12-10T09:00:00.000Z";
  if (kind === "manual") {
    connection.sqlite
      .transaction(() =>
        createEmptyNamedCollection(connection.sqlite, {
          collectionId,
          sourceNamespace,
          snapshotId,
          displayName,
          createdAt,
        }),
      )
      .immediate();
  } else {
    connection.sqlite
      .transaction(() => {
        createNamedImportedCollection(connection.sqlite, {
          id: collectionId,
          sourceNamespace,
          displayName,
          nameKey: displayName.toLowerCase(),
          createdAt,
          updatedAt: createdAt,
        });
      })
      .immediate();
  }
  return { collectionId, sourceNamespace, snapshotId };
}

function importIntoNamedBinder(collectionId: string, csv: string) {
  const destination = { kind: "existing" as const, collectionId };
  const review = reviewNamedCollectionImport(connection, csv, { destination });
  const applied = applyNamedCollectionImport(connection, csv, {
    destination,
    destinationReviewFingerprint: review.fingerprint,
  });
  return { review, applied };
}

function storedSourceKind(namespace: string): string {
  return connection.sqlite
    .prepare("SELECT source_kind FROM collection_sources WHERE namespace = ?")
    .pluck()
    .get(namespace) as string;
}

function factsWithoutSnapshot(lot: ReturnType<typeof getCurrentCollectionLots>[number]) {
  const { snapshotId: _snapshotId, ...facts } = lot;
  return facts;
}

function rowCounts(): Record<string, number> {
  return Object.fromEntries(
    [
      "collection_sources",
      "collection_snapshots",
      "collection_snapshot_lots",
      "collection_source_heads",
      "inventory_lots",
      "import_batches",
      "import_rows",
      "named_collections",
      "registered_decks",
    ].map((table) => [table, count(table)]),
  );
}

describe("reviewed snapshot successors", () => {
  it("omits a fully removed lot and keeps the other lots and the old snapshot", async () => {
    const applied = applyCollectionImport(connection, await readFile(manaBoxFixturePath, "utf8"), {
      sourceNamespace: "successor-full",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-23T09:00:00.000Z",
    });
    const before = getCurrentCollectionLots(connection, "successor-full");
    expect(before).toHaveLength(2);
    const removedLot = before.find((lot) => lot.quantity === 2)!;
    const keptLot = before.find((lot) => lot.lotId !== removedLot.lotId)!;

    const report = applyReviewedSnapshotSuccessor(connection, {
      sourceNamespace: "successor-full",
      expectedActiveSnapshotId: applied.snapshotId,
      removals: [{ lotId: removedLot.lotId, quantity: 2 }],
      additions: [],
    });

    expect(report.removed).toEqual([{ lotId: removedLot.lotId, quantity: 2 }]);
    expect(report.replacementLots).toEqual([]);
    expect(report.addedLotIds).toEqual([]);
    expect(report.snapshotId).not.toBe(applied.snapshotId);
    expect(getCurrentCollectionLots(connection, "successor-full")).toEqual([
      expect.objectContaining({ lotId: keptLot.lotId, quantity: 1 }),
    ]);
    // History is append-only: the old snapshot, membership and lot all remain.
    expect(
      connection.sqlite.prepare("SELECT 1 FROM collection_snapshots WHERE id = ?").get(applied.snapshotId),
    ).toBeTruthy();
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id = ?")
        .get(applied.snapshotId, removedLot.lotId),
    ).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT quantity FROM inventory_lots WHERE id = ?").get(removedLot.lotId)).toEqual(
      {
        quantity: 2,
      },
    );
    expect(
      connection.sqlite
        .prepare("SELECT operation, previous_snapshot_id, import_batch_id FROM collection_snapshots WHERE id = ?")
        .get(report.snapshotId),
    ).toEqual({ operation: "manual-edit", previous_snapshot_id: applied.snapshotId, import_batch_id: null });
  });

  it("replaces a partly removed lot with a column copy that keeps import provenance and proxy status", async () => {
    const input = (await readFile(manaBoxFlagsFixturePath, "utf8")).replace(
      ",1,900002,20000000-0000-4000-8000-000000000002,,false,false,false,near_mint,en,true,",
      ",3,900002,20000000-0000-4000-8000-000000000002,,false,false,false,near_mint,en,true,",
    );
    const applied = applyCollectionImport(connection, input, {
      sourceNamespace: "successor-partial",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-23T09:10:00.000Z",
    });
    const oldLot = getCurrentCollectionLots(connection, "successor-partial").find((lot) => lot.quantity === 3)!;
    expect(oldLot).toBeDefined();
    const sourceRowJson = (lotId: string) =>
      (
        connection.sqlite
          .prepare(
            `SELECT ${lotSourceRowJsonSql("inventory_lots")} AS source_row_json FROM inventory_lots WHERE id = ?`,
          )
          .get(lotId) as { source_row_json: string | null }
      ).source_row_json;
    const oldSourceRow = sourceRowJson(oldLot.lotId);
    expect(lotProxyStatus(oldSourceRow)).toEqual({ state: "known", value: true });

    const report = applyReviewedSnapshotSuccessor(connection, {
      sourceNamespace: "successor-partial",
      expectedActiveSnapshotId: applied.snapshotId,
      removals: [{ lotId: oldLot.lotId, quantity: 1 }],
      additions: [],
    });

    expect(report.replacementLots).toHaveLength(1);
    const newLotId = report.replacementLots[0]!.newLotId;
    expect(report.replacementLots[0]!.oldLotId).toBe(oldLot.lotId);
    expect(newLotId).not.toBe(oldLot.lotId);
    const current = getCurrentCollectionLots(connection, "successor-partial");
    expect(current.find((lot) => lot.lotId === oldLot.lotId)).toBeUndefined();
    const replacement = current.find((lot) => lot.lotId === newLotId)!;
    expect(replacement.quantity).toBe(2);
    // Every other attribute, including import provenance and creation time, is a
    // column copy; only the id, quantity and active snapshot identity differ.
    const { snapshotId: _oldSnapshot, lotId: _oldId, quantity: _oldQuantity, ...oldFacts } = oldLot;
    const { snapshotId: _newSnapshot, lotId: _newId, quantity: _newQuantity, ...newFacts } = replacement;
    expect(newFacts).toEqual(oldFacts);
    expect(sourceRowJson(newLotId)).toBe(oldSourceRow);
    expect(lotProxyStatus(sourceRowJson(newLotId))).toEqual({ state: "known", value: true });

    // The replaced lot is not updated in place and keeps its original membership.
    expect(connection.sqlite.prepare("SELECT quantity FROM inventory_lots WHERE id = ?").get(oldLot.lotId)).toEqual({
      quantity: 3,
    });
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id = ?")
        .get(applied.snapshotId, oldLot.lotId),
    ).toBeTruthy();
  });

  it("adds manual lots to an import-kind namespace in the same successor", async () => {
    const applied = applyCollectionImport(connection, exactPrintingCsv(1), {
      sourceNamespace: "successor-add",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-23T09:20:00.000Z",
    });
    const addedId = "30000000-0000-4000-8000-000000000001";
    const report = applyReviewedSnapshotSuccessor(connection, {
      sourceNamespace: "successor-add",
      expectedActiveSnapshotId: applied.snapshotId,
      removals: [],
      additions: [
        {
          id: addedId,
          oracleId: "10000000-0000-4000-8000-000000000001",
          finish: "nonfoil",
          condition: "near_mint",
          language: "en",
          quantity: 2,
          createdAt: "2026-10-23T09:21:00.000Z",
        },
      ],
    });

    expect(report.addedLotIds).toEqual([addedId]);
    expect(report.replacementLots).toEqual([]);
    const lots = getCurrentCollectionLots(connection, "successor-add");
    expect(lots).toHaveLength(2);
    expect(lots.find((lot) => lot.lotId === addedId)).toMatchObject({
      sourceKind: "manual",
      sourceNamespace: "successor-add",
      quantity: 2,
      condition: "near_mint",
      language: "en",
      createdAt: "2026-10-23T09:21:00.000Z",
    });
    expect(lots.find((lot) => lot.lotId === addedId)).not.toHaveProperty("importBatchId");
    expect(lots.find((lot) => lot.lotId === addedId)).not.toHaveProperty("importRowOrdinal");
    expect(lots.some((lot) => lot.sourceKind === "import")).toBe(true);
  });

  it("rejects stale heads, unknown, duplicate, over-quantity and empty requests without writing", async () => {
    const applied = applyCollectionImport(connection, exactPrintingCsv(3), {
      sourceNamespace: "successor-guarded",
      expectedActiveSnapshotId: null,
      appliedAt: "2026-10-23T09:30:00.000Z",
    });
    const lot = getCurrentCollectionLots(connection, "successor-guarded")[0]!;
    const snapshotCount = count("collection_snapshots");
    const lotCount = count("inventory_lots");
    const options = { sourceNamespace: "successor-guarded", expectedActiveSnapshotId: applied.snapshotId };

    expect(() =>
      applyReviewedSnapshotSuccessor(connection, {
        ...options,
        expectedActiveSnapshotId: "50000000-0000-4000-8000-000000000001",
        removals: [{ lotId: lot.lotId, quantity: 1 }],
        additions: [],
      }),
    ).toThrowError(/changed since preview/i);
    expect(() =>
      applyReviewedSnapshotSuccessor(connection, {
        ...options,
        removals: [{ lotId: "30000000-0000-4000-8000-0000000000ff", quantity: 1 }],
        additions: [],
      }),
    ).toThrowError(/not in the active source snapshot/i);
    expect(() =>
      applyReviewedSnapshotSuccessor(connection, {
        ...options,
        removals: [{ lotId: lot.lotId, quantity: 4 }],
        additions: [],
      }),
    ).toThrowError(/exceeds its current quantity/i);
    expect(() =>
      applyReviewedSnapshotSuccessor(connection, {
        ...options,
        removals: [
          { lotId: lot.lotId, quantity: 1 },
          { lotId: lot.lotId, quantity: 1 },
        ],
        additions: [],
      }),
    ).toThrowError(/appears more than once/i);
    expect(() =>
      applyReviewedSnapshotSuccessor(connection, {
        ...options,
        removals: [{ lotId: lot.lotId, quantity: 0 }],
        additions: [],
      }),
    ).toThrowError(/whole number/i);
    expect(() => applyReviewedSnapshotSuccessor(connection, { ...options, removals: [], additions: [] })).toThrowError(
      /at least one removal or addition/i,
    );

    expect(getCurrentCollectionLots(connection, "successor-guarded")).toEqual([
      expect.objectContaining({ lotId: lot.lotId, quantity: 3 }),
    ]);
    expect(getCollectionHeadStatus(connection, "successor-guarded").activeSnapshotId).toBe(applied.snapshotId);
    expect(count("collection_snapshots")).toBe(snapshotCount);
    expect(count("inventory_lots")).toBe(lotCount);
  });
});

function replacePrintingFinishes(printingId: string, finishes: readonly ("nonfoil" | "foil" | "etched")[]): void {
  connection.sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ?").run(printingId);
  const insert = connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)");
  for (const finish of finishes) insert.run(printingId, finish);
}

function exactPrintingCsv(quantity: number): string {
  return [
    "quantity,name,scryfall_id,finish,condition,language",
    `${quantity},Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000002,normal,near_mint,en`,
    "",
  ].join("\n");
}

function count(table: string): number {
  return (
    connection.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get() as {
      count: number;
    }
  ).count;
}

function storedFlagMatrix(batchId: string): Array<[string, string]> {
  const rows = connection.sqlite
    .prepare("SELECT raw_values_json FROM import_rows WHERE batch_id = ? ORDER BY row_ordinal")
    .all(batchId) as Array<{ raw_values_json: string }>;
  return rows.map((row) => {
    const raw = JSON.parse(row.raw_values_json) as Record<string, string>;
    return [raw.signed!, raw.proxy!];
  });
}

function collectionFacts(namespace: string) {
  return getCurrentCollectionLots(connection, namespace).map(
    ({
      oracleId,
      printingId,
      finish,
      condition,
      language,
      quantity,
      purchasePriceAmount,
      purchasePriceCurrency,
      acquiredAt,
    }) => ({
      oracleId,
      printingId,
      finish,
      condition,
      language,
      quantity,
      purchasePriceAmount,
      purchasePriceCurrency,
      acquiredAt,
    }),
  );
}

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000008",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}

it("treats a retired primary as absent and refuses legacy import", async () => {
  const csv = await readFile(manaBoxFixturePath, "utf8");
  const first = applyCollectionImport(connection, csv, {
    sourceNamespace: "primary-collection",
    expectedActiveSnapshotId: null,
  });
  connection.sqlite.pragma("recursive_triggers=ON");
  connection.sqlite.exec(
    "CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL); INSERT INTO catalog_reference_control VALUES(1,0,'healthy')",
  );
  connection.sqlite.transaction(() => installNamedCollectionRetirementSchema(connection.sqlite))();
  connection.sqlite
    .prepare(`INSERT INTO named_collections
    (id,source_namespace,display_name,name_key,created_at,updated_at,retired_at) VALUES(?,?,?,?,?,?,?)`)
    .run(
      randomUUID(),
      "primary-collection",
      "Main collection",
      "main collection",
      "2026-10-30T00:00:00.000Z",
      "2026-10-30T00:00:00.000Z",
      "2026-10-30T00:00:00.000Z",
    );
  expect(getCollectionHeadStatus(connection, "primary-collection").activeSnapshotId).toBeNull();
  expect(getCurrentCollectionLots(connection, "primary-collection")).toEqual([]);
  expect(getCurrentCollectionLots(connection)).toEqual([]);
  expect(getCollectionReviewPage(connection, "primary-collection")).toMatchObject({
    activeSnapshotId: null,
    items: [],
    totalQuantity: 0,
  });
  expect(getCollectionSetProgressPage(connection, "primary-collection", { hideUnowned: true }).sets).toEqual([]);
  expect(exportCurrentCollectionCsv(connection, "primary-collection")).toMatchObject({ rows: 0, snapshotId: null });
  expect(exportCurrentCollectionText(connection, "primary-collection")).toMatchObject({ rows: 0, snapshotId: null });
  expect(() =>
    applyCollectionImport(connection, csv, {
      sourceNamespace: "primary-collection",
      expectedActiveSnapshotId: first.snapshotId,
    }),
  ).toThrowError(expect.objectContaining({ code: "primary-collection-retired" }));
});
