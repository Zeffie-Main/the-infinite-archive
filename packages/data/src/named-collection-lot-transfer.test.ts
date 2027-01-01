import { randomUUID } from "node:crypto";
import { namedCollectionLotBulkRequestSchema } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCurrentCollectionLots, undoCollectionSource } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { applyNamedCollectionLotBulk } from "./named-collection-lot-bulk-store.js";
import { lotMarksSql } from "./lot-proxy-status.js";
import { migrateDatabase } from "./migrations.js";
import {
  applyNamedCollectionCardAdd,
  applyNamedCollectionLotTransfer,
  type NamedCollectionLotTransferOptions,
} from "./named-collection-lot-transfer-store.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const at = "2026-12-01T10:00:00.000Z";
const changedAt = "2026-12-01T12:00:00.000Z";
const oracle = "10000000-0000-4000-8000-000000000001";
const printing = "20000000-0000-4000-8000-000000000011";

const binder = (displayName: string) => ({
  displayName,
  collectionId: randomUUID(),
  sourceNamespace: `collection-${randomUUID()}`,
  snapshotId: randomUUID(),
  createdAt: at,
});
type Binder = ReturnType<typeof binder>;

let user: DatabaseConnection;
let source: Binder;
let target: Binder;
let deck: Binder;
let lotId: string;

/** Three copies; the source row alone holds the proxy state and the Altered mark. */
const baseLot = {
  oracle_id: oracle,
  printing_id: printing as string | null,
  finish: "foil",
  condition: "near_mint",
  language: "ja" as string | null,
  quantity: 3,
  purchase_price_amount: "4.5000" as string | null,
  purchase_price_currency: "USD" as string | null,
  acquired_at: "2026-09-28T00:00:00.000Z" as string | null,
  signed: 1 as number | null,
  altered: null as number | null,
  misprint: null as number | null,
  merged_proxy_state: null as string | null,
};

function addLot(to: Binder, facts: Partial<typeof baseLot> = {}, importRow: number | null = 1): string {
  const id = randomUUID();
  const lot = {
    id,
    ...baseLot,
    ...facts,
    source_kind: importRow === null ? "manual" : "import",
    source_namespace: to.sourceNamespace,
    import_batch_id: importRow === null ? null : "batch",
    import_row_ordinal: importRow,
    created_at: at,
  };
  const columns = Object.keys(lot);
  user.sqlite
    .prepare(
      `INSERT INTO inventory_lots (${columns.join(", ")}) VALUES (${columns.map((name) => `@${name}`).join(", ")})`,
    )
    .run(lot);
  user.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES (?, ?)").run(to.snapshotId, id);
  return id;
}

beforeEach(() => {
  user = openDatabase(":memory:");
  const db = user.sqlite;
  migrateDatabase(user);
  db.pragma("recursive_triggers=ON");
  source = binder("Source");
  target = binder("Target");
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
      VALUES ('${oracle}', 'Fixture Card', 'normal', '[]', 1, 'catalog');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
      VALUES ('${printing}', '${oracle}', 'known', 'Fixture Card', 'tst', 'Test Set', '1',
        'ja', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
      INSERT INTO printing_finishes VALUES ('${printing}', 'foil'), ('${printing}', 'nonfoil');
      INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
      VALUES ('batch', '${source.sourceNamespace}', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}');
      INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
      VALUES ('batch', 1, '{"proxy":"true","altered":"true"}', 'matched', '{}'),
        ('batch', 2, '{"proxy":"maybe"}', 'matched', '{}');
      INSERT INTO decks (id, created_at) VALUES ('deck', '${at}');
      INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
      VALUES ('version', 'deck', 1, '${at}', 'Deck', 'no-format', '', '{}');
    `);
    db.prepare(
      "INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id) VALUES ('deck', ?, ?, 'version')",
    ).run(deck.collectionId, at);
    lotId = addLot(source);
  })();
});

afterEach(() => user.close());

const toTarget = () => ({ collectionId: target.collectionId, expectedActiveSnapshotId: target.snapshotId });
const run = (input: object) =>
  applyNamedCollectionLotTransfer(user, {
    collectionId: source.collectionId,
    lotId,
    expectedActiveSnapshotId: source.snapshotId,
    quantity: 1,
    changedAt,
    ...input,
  } as NamedCollectionLotTransferOptions);

const quantities = (of: Binder) =>
  getCurrentCollectionLots(user, of.sourceNamespace)
    .map((lot) => lot.quantity)
    .sort();

/** Everything stored about a lot except its id, binder and quantity, with the marks as the app shows them. */
function facts(id: string) {
  const stored = user.sqlite.prepare("SELECT * FROM inventory_lots WHERE id = ?").get(id) as Record<string, unknown>;
  const { id: _, quantity: __, source_namespace: ___, ...rest } = stored;
  const marks = user.sqlite
    .prepare(`SELECT ${lotMarksSql("lot", user.sqlite)} FROM inventory_lots lot WHERE id = ?`)
    .get(id);
  return { rest, marks };
}

function state() {
  return ["collection_source_heads", "collection_snapshots", "collection_snapshot_lots", "inventory_lots"].map(
    (table) => user.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  );
}

describe("binder card transfer", () => {
  it("removes 1 of 3 copies and keeps the rest with every fact", () => {
    const before = facts(lotId);
    const result = run({ action: "remove" });
    expect(quantities(source)).toEqual([2]);
    expect(facts(result.remainingLotId!)).toEqual(before);
    expect(result.target).toBeNull();
    // The earlier snapshot still holds the original three.
    expect(
      user.sqlite
        .prepare("SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?")
        .pluck()
        .all(source.snapshotId),
    ).toEqual([lotId]);
  });

  it("removes the row with its last copy and leaves its neighbour", () => {
    const neighbour = addLot(source, { finish: "nonfoil", quantity: 1 });
    expect(run({ action: "remove", quantity: 3 }).remainingLotId).toBeNull();
    expect(getCurrentCollectionLots(user, source.sourceNamespace).map((lot) => lot.lotId)).toEqual([neighbour]);
  });

  it("moves 1 of 3 copies and carries every fact, also those only the import row holds", () => {
    const before = facts(lotId);
    expect(before.marks).toEqual({ signed: 1, altered: 1, misprint: null });
    const result = run({ action: "move", target: toTarget() });
    expect(quantities(source)).toEqual([2]);
    expect(quantities(target)).toEqual([1]);
    expect(facts(result.target!.lotId)).toEqual(before);
    expect(before.rest).toMatchObject({ import_batch_id: "batch", import_row_ordinal: 1 });
  });

  it("moves the whole row", () => {
    expect(run({ action: "move", quantity: 3, target: toTarget() }).remainingLotId).toBeNull();
    expect(quantities(source)).toEqual([]);
    expect(quantities(target)).toEqual([3]);
  });

  it("copies without touching the source binder", () => {
    const result = run({ action: "copy", quantity: 2, target: toTarget() });
    expect(result).toMatchObject({ snapshotId: source.snapshotId, remainingLotId: lotId });
    expect(quantities(source)).toEqual([3]);
    expect(quantities(target)).toEqual([2]);
  });

  it("joins a stack whose facts are equal however they are stored", () => {
    // A manual row: its own columns say what the source row's import row says.
    const twin = addLot(
      target,
      { quantity: 2, purchase_price_amount: "4.5", altered: 1, merged_proxy_state: "true" },
      null,
    );
    const before = facts(twin);
    const result = run({ action: "move", target: toTarget() });
    expect(quantities(target)).toEqual([3]);
    expect(facts(result.target!.lotId)).toEqual(before);
  });

  it.each([
    ["price", { purchase_price_amount: "4.51" }, 1],
    ["currency", { purchase_price_currency: "EUR" }, 1],
    ["acquired date", { acquired_at: null }, 1],
    ["finish", { finish: "nonfoil" }, 1],
    ["condition", { condition: "good" }, 1],
    ["language", { language: null }, 1],
    ["an unknown mark against No", { misprint: 0 }, 1],
    ["a mark against No", { signed: 0 }, 1],
    ["proxy state", { merged_proxy_state: "false" }, 1],
    ["an unreadable proxy state", { altered: 1 }, 2],
  ])("keeps its own row when the stacks differ in %s", (_name, difference, importRow) => {
    addLot(target, difference, importRow);
    run({ action: "move", target: toTarget() });
    expect(quantities(target)).toEqual([1, 3]);
  });

  it("never joins copies that have no printing", () => {
    user.sqlite.prepare("UPDATE inventory_lots SET printing_id = NULL WHERE id = ?").run(lotId);
    addLot(target, { printing_id: null });
    run({ action: "move", target: toTarget() });
    expect(quantities(target)).toEqual([1, 3]);
  });

  it.each([
    ["a changed source", () => ({ action: "remove", expectedActiveSnapshotId: randomUUID() }), "stale-source-head"],
    [
      "a changed target",
      () => ({ action: "move", target: { ...toTarget(), expectedActiveSnapshotId: randomUUID() } }),
      "stale-source-head",
    ],
    [
      "the same binder",
      () => ({
        action: "move",
        target: { collectionId: source.collectionId, expectedActiveSnapshotId: source.snapshotId },
      }),
      "named-collection-merge-same-binder",
    ],
    [
      "a registered deck as target",
      () => ({
        action: "copy",
        target: { collectionId: deck.collectionId, expectedActiveSnapshotId: deck.snapshotId },
      }),
      "named-collection-registered-deck",
    ],
    [
      "a registered deck as source",
      () => ({ action: "remove", collectionId: deck.collectionId, expectedActiveSnapshotId: deck.snapshotId }),
      "named-collection-registered-deck",
    ],
    [
      "a binder that is gone",
      () => ({ action: "move", target: { ...toTarget(), collectionId: randomUUID() } }),
      "named-collection-not-found",
    ],
    ["a card that is gone", () => ({ action: "remove", lotId: randomUUID() }), "manual-lot-not-found"],
    ["more copies than held", () => ({ action: "remove", quantity: 4 }), "invalid-manual-holding"],
  ])("refuses %s and writes nothing", (_name, input, code) => {
    const before = state();
    expect(() => run(input())).toThrow(expect.objectContaining({ code }));
    expect(state()).toEqual(before);
  });

  it.each([0, -1, 1.5, 1_000_001])("refuses the quantity %s", (quantity) => {
    const before = state();
    expect(() => run({ action: "remove", quantity })).toThrow();
    expect(state()).toEqual(before);
  });

  it("writes neither binder when the second one fails", () => {
    const before = state();
    // The target is written first, so failing on the source head proves the target rolls back.
    user.sqlite.exec(`
      CREATE TEMP TRIGGER fail_transfer BEFORE UPDATE ON main.collection_source_heads
      WHEN OLD.source_namespace = '${source.sourceNamespace}'
        AND EXISTS (SELECT 1 FROM collection_source_heads
          WHERE source_namespace = '${target.sourceNamespace}' AND active_snapshot_id <> '${target.snapshotId}')
      BEGIN SELECT RAISE(ABORT, 'authored failure'); END;
    `);
    expect(() => run({ action: "move", target: toTarget() })).toThrow("authored failure");
    expect(state()).toEqual(before);
  });
});

describe("adding a card to a binder", () => {
  const add = (input: object = {}) =>
    applyNamedCollectionCardAdd(user, {
      collectionId: target.collectionId,
      expectedActiveSnapshotId: target.snapshotId,
      printingId: printing,
      finish: "foil",
      quantity: 2,
      changedAt,
      ...input,
    });
  const plainFacts = { purchase_price_amount: null, purchase_price_currency: null, acquired_at: null, signed: null };

  it("stores copies in an empty binder with default condition, the printing's language and nothing invented", () => {
    const added = add();
    const lots = getCurrentCollectionLots(user, target.sourceNamespace);
    expect(lots.map((lot) => [lot.lotId, lot.quantity])).toEqual([[added.lotId, 2]]);
    const { rest, marks } = facts(added.lotId);
    expect(rest).toMatchObject({
      oracle_id: oracle,
      printing_id: printing,
      finish: "foil",
      condition: "near_mint",
      language: "ja",
      source_kind: "manual",
      import_batch_id: null,
      purchase_price_amount: null,
      purchase_price_currency: null,
      acquired_at: null,
    });
    expect(marks).toEqual({ signed: null, altered: null, misprint: null });
    expect(
      user.sqlite
        .prepare("SELECT previous_snapshot_id FROM collection_snapshots WHERE id=?")
        .pluck()
        .get(added.snapshotId),
    ).toBe(target.snapshotId);
  });

  it("joins the lot whose every fact matches, and undo restores it", () => {
    const twin = addLot(target, { ...plainFacts, quantity: 3 }, null);
    const added = add();
    expect(quantities(target)).toEqual([5]);
    undoCollectionSource(user, target.sourceNamespace, { expectedActiveSnapshotId: added.snapshotId });
    expect(getCurrentCollectionLots(user, target.sourceNamespace).map((lot) => [lot.lotId, lot.quantity])).toEqual([
      [twin, 3],
    ]);
  });

  it.each([
    ["finish", { finish: "nonfoil" }],
    ["condition", { condition: "good" }],
    ["language", { language: "en" }],
  ])("keeps its own lot for another %s", (name, difference) => {
    addLot(target, { ...plainFacts, quantity: 3 }, null);
    const added = add(difference);
    expect(quantities(target)).toEqual([2, 3]);
    expect(facts(added.lotId).rest).toMatchObject({ [name]: Object.values(difference)[0] });
  });

  it("does not join a lot with a known price", () => {
    addLot(target, { ...plainFacts, purchase_price_amount: "1", purchase_price_currency: "USD" }, null);
    add();
    expect(quantities(target)).toEqual([2, 3]);
  });

  it.each([
    ["an unknown printing", () => ({ printingId: randomUUID() }), "That printing is not in the card database."],
    ["a finish it lacks", () => ({ finish: "etched" }), "That printing does not have that finish."],
    ["a missing binder", () => ({ collectionId: randomUUID() }), "Named collection not found."],
    [
      "a registered deck",
      () => ({ collectionId: deck.collectionId, expectedActiveSnapshotId: deck.snapshotId }),
      "A registered deck is changed in Decks, not in a binder.",
    ],
  ])("refuses %s and writes nothing", (_name, input, message) => {
    const before = state();
    expect(() => add(input())).toThrow(message);
    expect(state()).toEqual(before);
  });

  it.each([0, -1, 1.5, 1_000_001])("refuses the quantity %s", (quantity) => {
    const before = state();
    expect(() => add({ quantity })).toThrow();
    expect(state()).toEqual(before);
  });

  it("refuses the same request a second time", () => {
    add();
    const before = state();
    expect(() => add()).toThrow(expect.objectContaining({ code: "stale-source-head" }));
    expect(state()).toEqual(before);
  });

  it("rolls the new lot back when the head cannot move", () => {
    const before = state();
    // The lot and snapshot rows are written before the head.
    user.sqlite.exec(`
      CREATE TEMP TRIGGER fail_add BEFORE UPDATE ON main.collection_source_heads
      WHEN EXISTS (SELECT 1 FROM inventory_lots WHERE source_namespace = '${target.sourceNamespace}')
      BEGIN SELECT RAISE(ABORT, 'authored failure'); END;
    `);
    expect(() => add()).toThrow("authored failure");
    expect(state()).toEqual(before);
  });
});

const bulkLot = (id: string, quantity: number, head = source.snapshotId) => ({
  lotId: id,
  quantity,
  expectedActiveSnapshotId: head,
});
const bulk = (payload: object) =>
  applyNamedCollectionLotBulk(user, {
    ...namedCollectionLotBulkRequestSchema.parse(payload),
    changedAt,
    collectionId: source.collectionId,
  });

function exactLots(binder: Binder) {
  return user.sqlite
    .prepare(`
    SELECT lot.* FROM collection_source_heads head
    JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
    JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
    WHERE head.source_namespace = ? ORDER BY lot.id
  `)
    .all(binder.sourceNamespace);
}

describe("bulk binder data", () => {
  it("moves three distinct lots with all their facts and leaves the neighbour byte-identical", () => {
    const second = addLot(source, { finish: "nonfoil", purchase_price_amount: "2" }, 2);
    user.sqlite.prepare("INSERT INTO printing_finishes VALUES (?, 'etched')").run(printing);
    const third = addLot(source, { finish: "etched", purchase_price_amount: "3", language: "en" }, null);
    const neighbour = addLot(source, { purchase_price_amount: "12" });
    const neighbourBefore = exactLots(source).find((row) => (row as { id: string }).id === neighbour);
    const before = [lotId, second, third].map(facts);
    const { undo } = bulk({
      action: "move",
      lots: [lotId, second, third].map((id) => bulkLot(id, 3)),
      target: toTarget(),
    });
    expect(undo.map(({ collectionId }) => collectionId)).toEqual([source.collectionId, target.collectionId]);
    expect(exactLots(source)).toEqual([neighbourBefore]);
    const after = getCurrentCollectionLots(user, target.sourceNamespace).map(({ lotId }) => facts(lotId));
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining(before));
  });

  it("copies into an identical stack using the one-lot matching rule", () => {
    const twin = addLot(target);
    const before = exactLots(source);
    const { undo } = bulk({ action: "copy", lots: [bulkLot(lotId, 1)], target: toTarget() });
    expect(undo.map(({ collectionId }) => collectionId)).toEqual([target.collectionId]);
    expect(exactLots(source)).toEqual(before);
    expect(quantities(target)).toEqual([4]);
    expect(facts(getCurrentCollectionLots(user, target.sourceNamespace)[0]!.lotId)).toEqual(facts(twin));
  });

  it("edits only the selected copies and provided fields, and Undo restores the exact rows", () => {
    const second = addLot(source, { language: "en", purchase_price_amount: "7" });
    const before = exactLots(source);
    const { undo } = bulk({
      action: "edit",
      lots: [bulkLot(lotId, 2), bulkLot(second, 3)],
      changes: { condition: "good", purchasePrice: null },
    });
    const after = exactLots(source);
    expect(after).toHaveLength(3);
    expect(after).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          quantity: 1,
          condition: "near_mint",
          language: "ja",
          purchase_price_amount: "4.5000",
        }),
        expect.objectContaining({
          quantity: 2,
          condition: "good",
          language: "ja",
          purchase_price_amount: null,
          acquired_at: baseLot.acquired_at,
        }),
        expect.objectContaining({
          quantity: 3,
          condition: "good",
          language: "en",
          purchase_price_amount: null,
          signed: 1,
        }),
      ]),
    );
    undoCollectionSource(user, source.sourceNamespace, undo[0]);
    expect(exactLots(source)).toEqual(before);
  });

  it("removes partial and whole lots, allows an empty binder, and restores both steps", () => {
    const second = addLot(source, { finish: "nonfoil" });
    const before = exactLots(source);
    const { undo } = bulk({ action: "remove", lots: [bulkLot(lotId, 1), bulkLot(second, 3)] });
    const remaining = getCurrentCollectionLots(user, source.sourceNamespace)[0]!;
    expect(quantities(source)).toEqual([2]);
    const emptied = bulk({ action: "remove", lots: [bulkLot(remaining.lotId, 2, undo[0]!.expectedActiveSnapshotId)] });
    expect(exactLots(source)).toEqual([]);
    undoCollectionSource(user, source.sourceNamespace, emptied.undo[0]);
    expect(quantities(source)).toEqual([2]);
    undoCollectionSource(user, source.sourceNamespace, undo[0]);
    expect(exactLots(source)).toEqual(before);
  });

  it("refuses one stale guard in an otherwise valid selection", () => {
    const second = addLot(source, { finish: "nonfoil" });
    const before = state();
    expect(() => bulk({ action: "remove", lots: [bulkLot(lotId, 1), bulkLot(second, 2, randomUUID())] })).toThrow(
      expect.objectContaining({ code: "stale-source-head" }),
    );
    expect(state()).toEqual(before);
  });

  it("rolls back both binders when a later insert fails", () => {
    const second = addLot(source, { finish: "nonfoil", purchase_price_amount: "7" });
    user.sqlite.exec(`
      CREATE TRIGGER refuse_second_lot BEFORE INSERT ON inventory_lots
      WHEN NEW.source_namespace = '${target.sourceNamespace}' AND NEW.finish = 'nonfoil'
      BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END;
    `);
    const before = state();
    expect(() => bulk({ action: "move", lots: [bulkLot(lotId, 2), bulkLot(second, 1)], target: toTarget() })).toThrow(
      "fixture insert failure",
    );
    expect(state()).toEqual(before);
  });
});
