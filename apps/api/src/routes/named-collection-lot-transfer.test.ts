import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogUserWritePlan,
  createEmptyNamedCollection,
  type DatabaseConnection,
  getCurrentCollectionLots,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const at = "2026-12-01T10:00:00.000Z";
const binder = (displayName: string) => ({
  displayName,
  collectionId: randomUUID(),
  sourceNamespace: `collection-${randomUUID()}`,
  snapshotId: randomUUID(),
  createdAt: at,
});

let root: string;
let user: DatabaseConnection;
let catalog: DatabaseConnection;
let app: FastifyInstance;
let source: ReturnType<typeof binder>;
let target: ReturnType<typeof binder>;
let deck: ReturnType<typeof binder>;
const lotId = "30000000-0000-4000-8000-000000000001";
const printingId = "20000000-0000-4000-8000-000000000001";
/** Held only by a retained older card version. */
const retiredPrintingId = "20000000-0000-4000-8000-000000000002";

async function buildRoutes(withWriter: boolean) {
  const routes = Fastify({ logger: false });
  registerNamedCollectionRoutes(routes, {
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
    ...(withWriter && {
      applyCatalogUserWrite: async <T>(_request: unknown, _review: unknown, plan: CatalogUserWritePlan<T>) =>
        user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
    }),
    now: () => new Date("2026-12-01T12:00:00.000Z"),
  });
  await routes.ready();
  return routes;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-lot-transfer-route-"));
  const path = join(root, "store.sqlite");
  user = openDatabase(path);
  migrateDatabase(user);
  const db = user.sqlite;
  db.pragma("recursive_triggers=ON");
  source = binder("Alpha");
  target = binder("Trades");
  deck = binder("Deck binder");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
      );
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(db);
    installRegisteredDeckSchema(db);
    for (const item of [source, target, deck]) createEmptyNamedCollection(db, { ...item, accentColor: "#F44336" });
    db.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status)
      VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known', '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1, 'catalog');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card', 'tst', 'Test Set', '1',
        'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
        ('${retiredPrintingId}', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card', 'old', 'Old Set', '1',
        'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
      INSERT INTO printing_finishes VALUES ('${printingId}', 'foil'), ('${retiredPrintingId}', 'foil');
      INSERT INTO inventory_lots (id, oracle_id, finish, condition, quantity, source_kind, source_namespace, created_at)
      VALUES ('${lotId}', '10000000-0000-4000-8000-000000000001', 'foil', 'near_mint', 3, 'manual',
        '${source.sourceNamespace}', '${at}');
      INSERT INTO collection_snapshot_lots VALUES ('${source.snapshotId}', '${lotId}');
      INSERT INTO decks (id, created_at) VALUES ('deck', '${at}');
      INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
      VALUES ('version', 'deck', 1, '${at}', 'Deck', 'no-format', '', '{}');
      INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
      VALUES ('deck', '${deck.collectionId}', '${at}', 'version');
    `);
  })();
  db.exec(`
    CREATE VIEW active_search_printings AS SELECT * FROM printings WHERE set_code <> 'old';
    CREATE VIEW active_search_printing_finishes AS SELECT f.* FROM printing_finishes f
      JOIN printings p USING (printing_id) WHERE p.set_code <> 'old';
  `);
  catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  app = await buildRoutes(true);
});

afterEach(async () => {
  await app.close();
  catalog.close();
  user.close();
  await rm(root, { recursive: true, force: true });
});

const body = (overrides: Record<string, unknown> = {}) => ({
  action: "move",
  quantity: 1,
  expectedActiveSnapshotId: source.snapshotId,
  target: { collectionId: target.collectionId, expectedActiveSnapshotId: target.snapshotId },
  ...overrides,
});

const send = (payload: object, routes = app) =>
  routes.inject({
    method: "POST",
    url: `/api/collection/named/collections/${source.collectionId}/lots/${lotId}/transfer`,
    payload,
  });

const state = () =>
  ["collection_source_heads", "collection_snapshots", "collection_snapshot_lots", "inventory_lots"].map((table) =>
    user.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
  );

const held = (namespace: string) =>
  getCurrentCollectionLots(user, namespace).map((lot) => ({ id: lot.lotId, quantity: lot.quantity }));

describe("binder card transfer route", () => {
  it("moves copies and names the new head and row of both binders", async () => {
    const response = await send(body());
    expect(response.statusCode, response.body).toBe(200);
    const moved = response.json();
    expect(moved).toMatchObject({
      action: "move",
      collectionId: source.collectionId,
      lotId,
      quantity: 1,
      target: { collectionId: target.collectionId },
    });
    expect(held(source.sourceNamespace)).toEqual([{ id: moved.remainingLotId, quantity: 2 }]);
    expect(held(target.sourceNamespace)).toEqual([{ id: moved.target.lotId, quantity: 1 }]);
  });

  it("removes the last copies without a target", async () => {
    const response = await send(body({ action: "remove", quantity: 3, target: undefined }));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ action: "remove", remainingLotId: null, target: null });
    expect(held(source.sourceNamespace)).toEqual([]);
  });

  it("refuses to write without the guarded writer", async () => {
    const before = state();
    const readOnly = await buildRoutes(false);
    const response = await send(body(), readOnly);
    await readOnly.close();
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().code).toBe("catalog-writer-unavailable");
    expect(state()).toEqual(before);
  });

  it("refuses malformed requests before any write", async () => {
    const before = state();
    for (const quantity of [0, -1, 1.5, "1", null, 1_000_001]) {
      const response = await send(body({ quantity }));
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error).toBe("Enter the quantity as a whole number from 1 to 1,000,000.");
    }
    for (const payload of [
      {},
      body({ action: "trade" }),
      body({ target: undefined }),
      body({ action: "remove" }),
      body({ expectedActiveSnapshotId: "not-a-uuid" }),
    ]) {
      const response = await send(payload);
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error).toBe("Invalid binder card request");
    }
    expect(state()).toEqual(before);
  });

  it("refuses more copies than held, a changed binder on either side and a deck's binder", async () => {
    const before = state();
    const stale = {
      status: 409,
      error: { error: "A binder changed in another window. Reload it and try again.", code: "stale-source-head" },
    };
    for (const { payload, status, error } of [
      { payload: body({ quantity: 4 }), status: 400, error: { code: "invalid-manual-holding" } },
      { payload: body({ expectedActiveSnapshotId: randomUUID() }), ...stale },
      {
        payload: body({ target: { collectionId: target.collectionId, expectedActiveSnapshotId: randomUUID() } }),
        ...stale,
      },
      {
        payload: body({
          target: { collectionId: deck.collectionId, expectedActiveSnapshotId: deck.snapshotId },
        }),
        status: 422,
        error: { code: "named-collection-registered-deck" },
      },
    ]) {
      const response = await send(payload);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json()).toMatchObject(error);
    }
    expect(state()).toEqual(before);
  });
});

describe("binder card add route", () => {
  const card = (overrides: Record<string, unknown> = {}) => ({
    expectedActiveSnapshotId: target.snapshotId,
    printingId,
    finish: "foil",
    quantity: 2,
    ...overrides,
  });
  const add = (payload: object, collectionId = target.collectionId, routes = app) =>
    routes.inject({ method: "POST", url: `/api/collection/named/collections/${collectionId}/cards`, payload });

  it("adds copies, refuses the repeated click, and the binder undo takes them back", async () => {
    const response = await add(card());
    expect(response.statusCode, response.body).toBe(200);
    const added = response.json();
    expect(Object.keys(added).sort()).toEqual(["collectionId", "lotId", "snapshotId"]);
    expect(held(target.sourceNamespace)).toEqual([{ id: added.lotId, quantity: 2 }]);

    const repeated = await add(card());
    expect(repeated.statusCode, repeated.body).toBe(409);
    expect(repeated.json()).toEqual({
      error: "This binder changed in another window. Reload it and try again.",
      code: "stale-source-head",
    });
    expect(held(target.sourceNamespace)).toEqual([{ id: added.lotId, quantity: 2 }]);

    const undone = await app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${target.collectionId}/undo`,
      payload: { expectedActiveSnapshotId: added.snapshotId },
    });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(held(target.sourceNamespace)).toEqual([]);
  });

  it("refuses bad requests with a plain message before any write", async () => {
    const before = state();
    const quantity = "Enter the quantity as a whole number from 1 to 1,000,000.";
    const invalid = "Invalid binder card request";
    for (const [payload, status, error, collectionId] of [
      ...[0, -1, 1.5, "1", null, 1_000_001].map((value) => [card({ quantity: value }), 400, quantity] as const),
      [card({ finish: "shiny" }), 400, invalid],
      [card({ condition: "chewed" }), 400, invalid],
      [card({ language: "English" }), 400, invalid],
      [card({ purchasePrice: "1" }), 400, invalid],
      [card({ expectedActiveSnapshotId: undefined }), 400, invalid],
      [card(), 400, invalid, "not-a-uuid"],
      [card({ printingId: randomUUID() }), 400, "That printing is not in the card database."],
      [card({ printingId: retiredPrintingId }), 400, "That printing is not in the card database."],
      [card({ finish: "nonfoil" }), 400, "That printing does not have that finish."],
      [card(), 404, "That binder does not exist any more.", randomUUID()],
      [
        card({ expectedActiveSnapshotId: deck.snapshotId }),
        422,
        "A registered deck is changed in Decks, not in a binder.",
        deck.collectionId,
      ],
    ] as const) {
      const response = await add(payload, collectionId);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json().error).toBe(error);
    }
    expect(state()).toEqual(before);
  });

  it("refuses to write without the guarded writer", async () => {
    const before = state();
    const readOnly = await buildRoutes(false);
    const response = await add(card(), target.collectionId, readOnly);
    await readOnly.close();
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().code).toBe("catalog-writer-unavailable");
    expect(state()).toEqual(before);
  });
});

const sendBulk = (payload: object, routes = app) =>
  routes.inject({
    method: "POST",
    url: `/api/collection/named/collections/${source.collectionId}/lots/bulk`,
    payload,
  });
const selection = (quantity = 1) => [{ lotId, quantity, expectedActiveSnapshotId: source.snapshotId }];
const destination = () => ({ collectionId: target.collectionId, expectedActiveSnapshotId: target.snapshotId });
const undoBulk = (
  { collectionId, expectedActiveSnapshotId }: { collectionId: string; expectedActiveSnapshotId: string },
  also?: { collectionId: string; expectedActiveSnapshotId: string },
) =>
  app.inject({
    method: "POST",
    url: `/api/collection/named/collections/${collectionId}/undo`,
    payload: { expectedActiveSnapshotId, also },
  });

const activeRows = () =>
  user.sqlite
    .prepare(`
  SELECT lot.* FROM collection_source_heads head
  JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
  JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
  WHERE head.source_namespace IN (?, ?) ORDER BY lot.id
`)
    .all(source.sourceNamespace, target.sourceNamespace);

describe("bulk binder route", () => {
  it.each(["move", "copy"] as const)(
    "undoes %s with the returned guards and restores the exact rows",
    async (action) => {
      const before = activeRows();
      const result = await sendBulk({ action, lots: selection(), target: destination() });
      expect(result.statusCode, result.body).toBe(200);
      const { undo } = result.json();
      expect(undo.map(({ collectionId }: { collectionId: string }) => collectionId)).toEqual(
        action === "move" ? [source.collectionId, target.collectionId] : [target.collectionId],
      );
      if (action === "copy") expect(held(source.sourceNamespace)).toEqual([{ id: lotId, quantity: 3 }]);
      const undone = await undoBulk(undo[0], undo[1]);
      expect(undone.statusCode, undone.body).toBe(200);
      expect(activeRows()).toEqual(before);
    },
  );

  it("does not undo either binder after the destination changes", async () => {
    const result = await sendBulk({ action: "move", lots: selection(), target: destination() });
    expect(result.statusCode, result.body).toBe(200);
    const { undo } = result.json();
    const later = await undoBulk(undo[1]);
    expect(later.statusCode, later.body).toBe(200);
    const before = state();
    const refused = await undoBulk(undo[0], undo[1]);
    expect(state()).toEqual(before);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-source-head" });
  });

  it("reviews an optional printing change and preserves the unedited finish", async () => {
    const result = await sendBulk({
      action: "edit",
      lots: selection(3),
      changes: { printingId },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(activeRows()).toEqual([expect.objectContaining({ printing_id: printingId, finish: "foil" })]);
    const retained = await sendBulk({
      action: "edit",
      lots: [
        {
          lotId: held(source.sourceNamespace)[0]!.id,
          quantity: 3,
          expectedActiveSnapshotId: result.json().undo[0].expectedActiveSnapshotId,
        },
      ],
      changes: { finish: "nonfoil" },
    });
    expect(retained.statusCode, retained.body).toBe(400);
    expect(activeRows()).toEqual([expect.objectContaining({ printing_id: printingId, finish: "foil" })]);
  });

  it("refuses a registered second binder without undoing the first", async () => {
    const result = await sendBulk({ action: "remove", lots: selection() });
    expect(result.statusCode, result.body).toBe(200);
    const before = state();
    const refused = await undoBulk(result.json().undo[0], {
      collectionId: deck.collectionId,
      expectedActiveSnapshotId: deck.snapshotId,
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "named-collection-registered-deck" });
    expect(state()).toEqual(before);
  });

  it.each(["edit", "remove"] as const)("undoes %s for an exact restore", async (action) => {
    const before = activeRows();
    const result = await sendBulk({
      action,
      lots: selection(3),
      ...(action === "edit" && { changes: { language: "ja" } }),
    });
    expect(result.statusCode, result.body).toBe(200);
    if (action === "remove") expect(activeRows()).toEqual([]);
    else expect(activeRows()).toEqual([expect.objectContaining({ language: "ja", finish: "foil", quantity: 3 })]);
    const undone = await undoBulk(result.json().undo[0]);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(activeRows()).toEqual(before);
  });

  it.each([
    ["duplicate lot", () => ({ action: "remove", lots: [...selection(), ...selection()] }), 400, undefined],
    ["quantity over lot", () => ({ action: "remove", lots: selection(4) }), 400, "invalid-manual-holding"],
    [
      "missing lot",
      () => ({ action: "remove", lots: [{ ...selection()[0], lotId: randomUUID() }] }),
      404,
      "manual-lot-not-found",
    ],
    [
      "stale head",
      () => ({ action: "remove", lots: [{ ...selection()[0], expectedActiveSnapshotId: randomUUID() }] }),
      409,
      "stale-source-head",
    ],
    [
      "missing destination",
      () => ({ action: "move", lots: selection(), target: { ...destination(), collectionId: randomUUID() } }),
      404,
      "named-collection-not-found",
    ],
    [
      "same binder",
      () => ({
        action: "copy",
        lots: selection(),
        target: { collectionId: source.collectionId, expectedActiveSnapshotId: source.snapshotId },
      }),
      409,
      "named-collection-merge-same-binder",
    ],
    [
      "registered destination",
      () => ({
        action: "move",
        lots: selection(),
        target: { collectionId: deck.collectionId, expectedActiveSnapshotId: deck.snapshotId },
      }),
      422,
      "named-collection-registered-deck",
    ],
  ] as const)("refuses %s without changing data", async (_name, payload, status, code) => {
    const before = state();
    const response = await sendBulk(payload());
    expect(response.statusCode, response.body).toBe(status);
    if (code) expect(response.json()).toMatchObject({ code });
    expect(state()).toEqual(before);
  });
});
