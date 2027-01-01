import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogUserWritePlan,
  type DatabaseConnection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerCardsRoutes } from "./cards.js";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const at = "2026-12-01T10:00:00.000Z";
const correctedAt = "2026-12-01T12:00:00.000Z";

let root: string;
let user: DatabaseConnection;
let catalog: DatabaseConnection;
let app: FastifyInstance;
let binder: {
  collectionId: string;
  namespace: string;
  snapshotId: string;
  lotId: string;
  twinLotId: string;
  deckCollectionId: string;
  deckSnapshotId: string;
  deckLotId: string;
};

async function start() {
  root = await mkdtemp(join(tmpdir(), "mtg-lot-correction-route-"));
  const path = join(root, "store.sqlite");
  const setup = openDatabase(path);
  migrateDatabase(setup);
  setup.sqlite.pragma("recursive_triggers=ON");
  const collectionId = randomUUID();
  const namespace = `collection-${randomUUID()}`;
  const snapshotId = randomUUID();
  const lotId = randomUUID();
  const twinLotId = randomUUID();
  const deckCollectionId = randomUUID();
  const deckNamespace = `collection-${randomUUID()}`;
  const deckSnapshotId = randomUUID();
  const deckLotId = randomUUID();
  setup.sqlite.transaction(() => {
    setup.sqlite.exec(`
      CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
      );
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(setup.sqlite);
    installRegisteredDeckSchema(setup.sqlite);
    setup.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status
      ) VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known',
        '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('10000000-0000-4000-8000-000000000001', 'Fixture Card A', 'normal', '[]', 1, 'catalog'),
          ('10000000-0000-4000-8000-000000000002', 'Fixture Card B', 'normal', '[]', 1, 'catalog');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version,
        source_snapshot_id
      ) VALUES ('20000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card A', 'tst', 'Test Set', '1',
        'ja', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
        ('20000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card A', 'tst', 'Test Set', '2',
        'en', '2026-01-01', 'known', 'rare', 'known', '["paper"]', 1, 'catalog'),
        ('20000000-0000-4000-8000-000000000013', '10000000-0000-4000-8000-000000000002', 'known', 'Fixture Card B', 'tst', 'Test Set', '3',
        'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
      INSERT INTO printing_finishes VALUES ('20000000-0000-4000-8000-000000000011', 'foil'), ('20000000-0000-4000-8000-000000000011', 'nonfoil'),
        ('20000000-0000-4000-8000-000000000012', 'nonfoil'), ('20000000-0000-4000-8000-000000000012', 'foil'), ('20000000-0000-4000-8000-000000000013', 'foil');
      INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
        VALUES ('batch-import', '${namespace}', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}', '${at}');
      INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
        VALUES ('batch-import', 1, '{}', 'matched', '{}'), ('batch-import', 2, '{}', 'matched', '{}');
    `);
    const addBinder = (id: string, binderNamespace: string, activeSnapshotId: string, displayName: string) => {
      setup.sqlite.prepare("INSERT INTO collection_sources VALUES (?,?,?,?)").run(binderNamespace, "import", at, at);
      setup.sqlite
        .prepare("INSERT INTO collection_snapshots VALUES (?,?,?,?,?,?)")
        .run(activeSnapshotId, binderNamespace, null, "batch-import", "import-replace", at);
      setup.sqlite.prepare("INSERT INTO collection_source_heads VALUES (?,?)").run(binderNamespace, activeSnapshotId);
      setup.sqlite
        .prepare(
          "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, binderNamespace, displayName, displayName.toLowerCase(), at, at);
    };
    addBinder(collectionId, namespace, snapshotId, "Alpha");
    addBinder(deckCollectionId, deckNamespace, deckSnapshotId, "Deck binder");
    const insertLot = setup.sqlite.prepare(`
      INSERT INTO inventory_lots (
        id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, import_batch_id, import_row_ordinal,
        purchase_price_amount, purchase_price_currency, acquired_at, created_at
      ) VALUES (?, '10000000-0000-4000-8000-000000000001', ?, ?, 'near_mint', 'ja', 3, 'import', ?, 'batch-import', ?, '4.5000', 'USD',
        '2026-09-28T00:00:00.000Z', ?)
    `);
    const member = setup.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES (?,?)");
    insertLot.run(lotId, "20000000-0000-4000-8000-000000000011", "foil", namespace, 1, at);
    insertLot.run(twinLotId, "20000000-0000-4000-8000-000000000011", "foil", namespace, 2, at);
    member.run(snapshotId, lotId);
    member.run(snapshotId, twinLotId);
    setup.sqlite.prepare("UPDATE inventory_lots SET signed = 1, altered = 0 WHERE id = ?").run(lotId);
    insertLot.run(deckLotId, "20000000-0000-4000-8000-000000000011", "foil", deckNamespace, 1, at);
    member.run(deckSnapshotId, deckLotId);
    setup.sqlite.prepare("INSERT INTO decks VALUES ('deck-correction',?,0)").run(at);
    setup.sqlite
      .prepare(
        "INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json) VALUES ('version-correction','deck-correction',1,NULL,?,'Deck','commander-paper-multiplayer','','{}')",
      )
      .run(at);
    setup.sqlite
      .prepare("INSERT INTO registered_decks VALUES ('deck-correction',?,?,'version-correction')")
      .run(deckCollectionId, at);
  })();
  setup.close();

  binder = {
    collectionId,
    namespace,
    snapshotId,
    lotId,
    twinLotId,
    deckCollectionId,
    deckSnapshotId,
    deckLotId,
  };
  user = openDatabase(path);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  app = Fastify({ logger: false });
  registerNamedCollectionRoutes(app, {
    catalog,
    catalogForRequest: () => catalog,
    catalogReviewForRequest: () => ({
      version: 1,
      storeId: randomUUID(),
      generationId: randomUUID(),
      dependencySetId: "c".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: randomUUID(),
    }),
    applyCatalogUserWrite: async <T>(_request, _review, plan: CatalogUserWritePlan<T>) =>
      user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
    now: () => new Date(correctedAt),
  });
  registerCardsRoutes(app, { catalog });
  await app.ready();
}

beforeEach(start);

afterEach(async () => {
  await app.close();
  catalog.close();
  user.close();
  await rm(root, { recursive: true, force: true });
});

function correctionPath(collectionId: string, lotId: string) {
  return `/api/collection/named/collections/${collectionId}/lots/${lotId}/correction`;
}

function state() {
  return {
    heads: user.sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
    snapshots: user.sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
    members: user.sqlite.prepare("SELECT * FROM collection_snapshot_lots ORDER BY snapshot_id, inventory_lot_id").all(),
    lots: user.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
  };
}

describe("binder lot correction route", () => {
  it("corrects one lot and undo restores the original", async () => {
    const current = await app.inject({
      method: "GET",
      url: `/api/collection/named/collections/${binder.collectionId}/lots/${binder.lotId}`,
    });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.json()).toMatchObject({
      item: { lotId: binder.lotId, signed: true, altered: false, misprint: null },
    });

    const corrected = await app.inject({
      method: "POST",
      url: correctionPath(binder.collectionId, binder.lotId),
      payload: {
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil",
        expectedActiveSnapshotId: binder.snapshotId,
        signed: false,
        altered: true,
        misprint: true,
      },
    });
    expect(corrected.statusCode, corrected.body).toBe(200);
    expect(corrected.json()).toMatchObject({
      collectionId: binder.collectionId,
      previousSnapshotId: binder.snapshotId,
      replacedLotId: binder.lotId,
      printingId: "20000000-0000-4000-8000-000000000012",
      finish: "nonfoil",
    });
    const newLotId = corrected.json().lotId as string;
    expect(
      user.sqlite
        .prepare("SELECT printing_id, finish, signed, altered, misprint FROM inventory_lots WHERE id = ?")
        .get(newLotId),
    ).toEqual({
      printing_id: "20000000-0000-4000-8000-000000000012",
      finish: "nonfoil",
      signed: 0,
      altered: 1,
      misprint: 1,
    });

    const undone = await app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${binder.collectionId}/undo`,
      payload: { expectedActiveSnapshotId: corrected.json().snapshotId },
    });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json()).toMatchObject({
      collectionId: binder.collectionId,
      fromSnapshotId: corrected.json().snapshotId,
      toSnapshotId: binder.snapshotId,
    });
    expect(
      user.sqlite
        .prepare(
          "SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ? ORDER BY inventory_lot_id",
        )
        .pluck()
        .all(binder.snapshotId),
    ).toEqual([binder.lotId, binder.twinLotId].sort());
    expect(
      user.sqlite.prepare("SELECT signed, altered, misprint FROM inventory_lots WHERE id = ?").get(binder.lotId),
    ).toEqual({ signed: 1, altered: 0, misprint: null });
  });

  it("keeps a digital copy's printing and finish when only its quantity is edited", async () => {
    const digitalId = "20000000-0000-4000-8000-000000000014";
    user.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version,
        source_snapshot_id
      ) VALUES ('${digitalId}', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card A', 'vma', 'Digital Set', '4',
        'en', '2026-01-01', 'known', 'rare', 'known', '["mtgo"]', 1, 'catalog');
      INSERT INTO printing_finishes VALUES ('${digitalId}', 'foil');
    `);
    const lotPath = correctionPath(binder.collectionId, binder.lotId);
    const toDigital = await app.inject({
      method: "POST",
      url: lotPath,
      payload: { printingId: digitalId, finish: "foil", expectedActiveSnapshotId: binder.snapshotId },
    });
    expect(toDigital.statusCode, toDigital.body).toBe(200);

    // Both printing lists hold the copy's own pair, so Edit card can send it back unchanged.
    const query = "oracleId=10000000-0000-4000-8000-000000000001";
    for (const url of [
      `/api/cards/printings?${query}&scope=oracle`,
      `/api/cards/printing-picker?${query}&currentPrintingId=${digitalId}&currentFinish=foil`,
    ]) {
      const listed = await app.inject({ method: "GET", url });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().variants).toContainEqual(
        expect.objectContaining({ printingId: digitalId, finish: "foil", setCode: "vma" }),
      );
    }

    const edited = await app.inject({
      method: "POST",
      url: correctionPath(binder.collectionId, toDigital.json().lotId),
      payload: {
        printingId: digitalId,
        finish: "foil",
        quantity: 2,
        expectedActiveSnapshotId: toDigital.json().snapshotId,
      },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(
      user.sqlite
        .prepare("SELECT printing_id, finish, quantity FROM inventory_lots WHERE id = ?")
        .get(edited.json().lotId),
    ).toEqual({ printing_id: digitalId, finish: "foil", quantity: 2 });
  });

  it("refuses a stale head, another card, an unsupported finish, an unknown lot and a deck binder without writing", async () => {
    const before = state();
    const cases = [
      {
        url: correctionPath(binder.collectionId, binder.lotId),
        payload: {
          printingId: "20000000-0000-4000-8000-000000000012",
          finish: "nonfoil",
          expectedActiveSnapshotId: randomUUID(),
          signed: true,
          altered: true,
          misprint: true,
        },
        status: 409,
        code: "stale-source-head",
      },
      {
        url: correctionPath(binder.collectionId, binder.lotId),
        payload: {
          printingId: "20000000-0000-4000-8000-000000000013",
          finish: "foil",
          expectedActiveSnapshotId: binder.snapshotId,
        },
        status: 400,
        code: "invalid-manual-holding",
      },
      {
        url: correctionPath(binder.collectionId, binder.lotId),
        payload: {
          printingId: "20000000-0000-4000-8000-000000000012",
          finish: "etched",
          expectedActiveSnapshotId: binder.snapshotId,
        },
        status: 400,
        code: "invalid-manual-holding",
      },
      {
        url: correctionPath(binder.collectionId, randomUUID()),
        payload: {
          printingId: "20000000-0000-4000-8000-000000000012",
          finish: "nonfoil",
          expectedActiveSnapshotId: binder.snapshotId,
        },
        status: 404,
        code: "manual-lot-not-found",
      },
      {
        url: correctionPath(binder.deckCollectionId, binder.deckLotId),
        payload: {
          printingId: "20000000-0000-4000-8000-000000000012",
          finish: "nonfoil",
          expectedActiveSnapshotId: binder.deckSnapshotId,
          signed: true,
          altered: true,
          misprint: true,
        },
        status: 422,
        code: "named-collection-registered-deck",
      },
    ] as const;
    for (const item of cases) {
      const response = await app.inject({ method: "POST", url: item.url, payload: item.payload });
      expect(response.statusCode, response.body).toBe(item.status);
      expect(response.json()).toMatchObject({ code: item.code });
    }
    expect(state()).toEqual(before);
  });

  it("edits quantity, condition, language, price and proxy through the same write", async () => {
    const corrected = await app.inject({
      method: "POST",
      url: correctionPath(binder.collectionId, binder.lotId),
      payload: {
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "foil",
        expectedActiveSnapshotId: binder.snapshotId,
        quantity: 2,
        condition: "good",
        language: "en",
        purchasePrice: { amount: "1.25", currency: "USD" },
        proxy: true,
      },
    });
    expect(corrected.statusCode, corrected.body).toBe(200);
    expect(
      user.sqlite
        .prepare(
          "SELECT quantity, condition, language, purchase_price_amount, merged_proxy_state FROM inventory_lots WHERE id = ?",
        )
        .get(corrected.json().lotId),
    ).toEqual({
      quantity: 2,
      condition: "good",
      language: "en",
      purchase_price_amount: "1.25",
      merged_proxy_state: "true",
    });
  });

  it("uses plain words for bad price, bad quantity and a stale edit", async () => {
    const before = state();
    const valid = {
      printingId: "20000000-0000-4000-8000-000000000012",
      finish: "nonfoil",
      expectedActiveSnapshotId: binder.snapshotId,
    };
    const cases = [
      {
        payload: { ...valid, purchasePrice: { amount: "abc", currency: "USD" } },
        error: "Enter the price as a number, like 1.50.",
      },
      {
        payload: { ...valid, quantity: 0 },
        error: "Enter the quantity as a whole number from 1 to 1,000,000.",
      },
      {
        payload: { ...valid, condition: "pristine" },
        error: "Invalid collection lot correction request",
      },
    ];
    for (const item of cases) {
      const response = await app.inject({
        method: "POST",
        url: correctionPath(binder.collectionId, binder.lotId),
        payload: item.payload,
      });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error).toBe(item.error);
    }
    const stale = await app.inject({
      method: "POST",
      url: correctionPath(binder.collectionId, binder.lotId),
      payload: { ...valid, expectedActiveSnapshotId: randomUUID() },
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({
      error: "This binder changed in another window. Reload it and try again.",
      code: "stale-source-head",
    });
    expect(state()).toEqual(before);
  });

  it("refuses malformed requests before any write", async () => {
    const before = state();
    const valid = {
      printingId: "20000000-0000-4000-8000-000000000012",
      finish: "nonfoil",
      expectedActiveSnapshotId: binder.snapshotId,
    };
    for (const payload of [
      { ...valid, quantity: 0 },
      { ...valid, condition: "pristine" },
      { ...valid, language: "xx" },
      { ...valid, purchasePrice: { amount: "abc", currency: "USD" } },
      { ...valid, signed: "true" },
      { ...valid, altered: 1 },
      { ...valid, misprint: null },
      {},
      { printingId: "20000000-0000-4000-8000-000000000012", finish: "nonfoil" },
      { printingId: "not-a-uuid", finish: "nonfoil", expectedActiveSnapshotId: binder.snapshotId },
      {
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "glossy",
        expectedActiveSnapshotId: binder.snapshotId,
      },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: correctionPath(binder.collectionId, binder.lotId),
        payload,
      });
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(state()).toEqual(before);
  });
});
