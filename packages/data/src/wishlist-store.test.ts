import { randomUUID } from "node:crypto";
import type { WishlistDocument } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyManualHoldingChange, getCurrentCollectionLots } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";
import { createWishlistFixture, seedWishlistFixtureList, wishlistFixtureIds as ids } from "./wishlist-fixture.js";
import {
  getWishlist,
  listWishlists,
  type WishlistChange,
  WishlistWriteError,
  writeWishlist,
} from "./wishlist-store.js";
import { upgradeWishlistSchema } from "./wishlist-upgrade.js";

const uuid = (n: number) => `80000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const at = "2026-12-23T12:00:00.000Z";
const later = "2026-12-23T13:00:00.000Z";
const foil = { oracleId: ids.oracleA, name: "Card A", printingId: ids.printingA, finish: "foil" } as const;
const anyA = { oracleId: ids.oracleA, name: "Card A", printingId: null, finish: null } as const;

const stores: Record<string, () => DatabaseConnection> = {
  "single-file": () => {
    const connection = openDatabase(":memory:");
    migrateDatabase(connection);
    return connection;
  },
  split: () => {
    const { db, previous } = createWishlistFixture();
    upgradeWishlistSchema(db, previous);
    seedWishlistFixtureList(db);
    return { sqlite: db, db: null as never, close: () => db.close() };
  },
};

describe.each(Object.keys(stores))("wishlists in the %s store", (kind) => {
  let connection: DatabaseConnection;
  let nextItem = 100;
  beforeEach(() => {
    connection = stores[kind]!();
  });
  afterEach(() => connection.close());

  const write = (change: WishlistChange, now = at) => writeWishlist(connection, change, now);
  const create = (n: number, name: string) =>
    write({ type: "create", wishlistId: uuid(n), name, accentColor: null, coverImage: null })!;
  const add = (list: WishlistDocument, entry: typeof foil | typeof anyA | object, quantity = 1) =>
    write({
      type: "add-item",
      wishlistId: list.wishlistId,
      expectedRevision: list.revision,
      itemId: uuid(++nextItem),
      quantity,
      ...anyA,
      ...entry,
    })!;
  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(WishlistWriteError);
      return (error as WishlistWriteError).status;
    }
    return "accepted";
  };

  it("starts with one empty list called Wishlist", () => {
    if (kind === "single-file") expect(getSchemaVersion(connection)).toBe(CURRENT_SCHEMA_VERSION);
    expect(listWishlists(connection)).toEqual([
      expect.objectContaining({ wishlistId: ids.wishlist, name: "Wishlist", revision: 0, items: [] }),
    ]);
  });

  it("keeps the same card apart by list, printing and finish, and sums an equal entry", () => {
    let one = create(1, "Buy now");
    let two = create(2, "Someday");
    one = add(one, anyA);
    one = add(one, foil);
    one = add(one, { ...foil, finish: null });
    one = add(one, { ...anyA, finish: "foil" });
    two = add(two, { ...foil, finish: "nonfoil" });
    expect(one.items).toHaveLength(4);
    one = add(one, anyA);
    one = add(one, foil, 3);
    expect(one).toMatchObject({ revision: 6, updatedAt: at });
    const copies = one.items.map(({ printingId, finish, quantity }) => ({ printingId, finish, quantity }));
    expect(copies).toHaveLength(4);
    expect(copies).toEqual(
      expect.arrayContaining([
        { printingId: null, finish: null, quantity: 2 },
        { printingId: ids.printingA, finish: "foil", quantity: 4 },
        { printingId: ids.printingA, finish: null, quantity: 1 },
        { printingId: null, finish: "foil", quantity: 1 },
      ]),
    );
    expect(getWishlist(connection, one.wishlistId)).toEqual(one);
    expect(getWishlist(connection, two.wishlistId)?.items).toHaveLength(1);
  });

  it("refuses a sum over the copy limit and keeps the entry", () => {
    const list = add(create(1, "Bulk"), anyA, 9_999);
    expect(refusal(() => add(list, anyA, 2))).toBe(400);
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
    expect(add(list, anyA, 1).items[0]!.quantity).toBe(10_000);
  });

  it("edits one entry, and refuses an edit that would equal another one", () => {
    const list = add(add(create(1, "Edits"), anyA), foil);
    const target = list.items.find((item) => item.printingId === null)!;
    const edit = (expectedRevision: number, change: object) =>
      write(
        { type: "edit-item", wishlistId: list.wishlistId, expectedRevision, itemId: target.itemId, ...change },
        later,
      )!;
    const noted = edit(2, { note: "for the next event", quantity: 3 });
    expect(noted.items.find((item) => item.itemId === target.itemId)).toEqual({
      ...target,
      note: "for the next event",
      quantity: 3,
      updatedAt: later,
    });
    expect(noted.items.find((item) => item.itemId !== target.itemId)).toEqual(
      list.items.find((item) => item.itemId !== target.itemId),
    );
    expect(refusal(() => edit(3, { printingId: ids.printingA, finish: "foil" }))).toBe(409);
    expect(getWishlist(connection, list.wishlistId)).toEqual(noted);
    const removed = write({
      type: "remove-item",
      wishlistId: list.wishlistId,
      expectedRevision: 3,
      itemId: target.itemId,
    })!;
    expect(removed.items.map((item) => item.itemId)).toEqual([
      list.items.find((item) => item.itemId !== target.itemId)!.itemId,
    ]);
  });

  it("changes nothing for an old revision, an unknown list or an unknown entry", () => {
    const list = add(create(1, "Guarded"), anyA);
    const itemId = list.items[0]!.itemId;
    const on = (wishlistId: string, expectedRevision: number): WishlistChange[] => [
      { type: "update", wishlistId, expectedRevision, name: "Other" },
      { type: "delete", wishlistId, expectedRevision },
      { type: "add-item", wishlistId, expectedRevision, itemId: uuid(99), quantity: 1, ...foil },
      { type: "edit-item", wishlistId, expectedRevision, itemId, quantity: 7 },
      { type: "remove-item", wishlistId, expectedRevision, itemId },
    ];
    for (const change of on(list.wishlistId, 0))
      expect(
        refusal(() => write(change)),
        change.type,
      ).toBe(409);
    for (const change of on(uuid(98), 1))
      expect(
        refusal(() => write(change)),
        change.type,
      ).toBe(404);
    for (const type of ["edit-item", "remove-item"] as const)
      expect(refusal(() => write({ type, wishlistId: list.wishlistId, expectedRevision: 1, itemId: uuid(97) }))).toBe(
        404,
      );
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
  });

  it("renames and colours a list, refuses a used name and a cover the store does not hold", () => {
    const list = create(1, "Trades");
    const update = (change: object, expectedRevision = list.revision) =>
      write({ type: "update", wishlistId: list.wishlistId, expectedRevision, ...change })!;
    expect(refusal(() => create(2, "TRADES"))).toBe(409);
    expect(refusal(() => update({ name: "wishlist" }))).toBe(409);
    expect(refusal(() => update({ coverImage: `/api/images/${uuid(96)}/0/normal` }))).toBe(400);
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
    expect(listWishlists(connection)).toHaveLength(2);
    expect(update({ name: "trades", accentColor: "#F44336" })).toMatchObject({
      name: "trades",
      accentColor: "#F44336",
      coverImage: null,
      revision: 1,
    });
    if (kind === "split")
      expect(update({ coverImage: `/api/images/${ids.printingA}/0/normal` }, 1).coverImage).toBe(
        `/api/images/${ids.printingA}/0/normal`,
      );
  });

  it("deletes every list, the first one too, with its entries only", () => {
    const kept = add(create(1, "Kept"), anyA);
    const first = add(getWishlist(connection, ids.wishlist)!, foil);
    const remove = (list: WishlistDocument) =>
      write({ type: "delete", wishlistId: list.wishlistId, expectedRevision: list.revision });
    expect(remove(first)).toBeUndefined();
    expect(listWishlists(connection)).toEqual([kept]);
    remove(kept);
    expect(listWishlists(connection)).toEqual([]);
    expect(connection.sqlite.prepare("SELECT count(*) FROM wishlist_items").pluck().get()).toBe(0);
    expect(create(1, "Wishlist").items).toEqual([]);
  });

  it("rolls the whole change back when its last statement fails", () => {
    const list = add(create(1, "Atomic"), anyA);
    connection.sqlite.exec(
      "CREATE TEMP TRIGGER stop BEFORE UPDATE OF revision ON wishlists BEGIN SELECT RAISE(ABORT,'injected stop'); END",
    );
    expect(() => add(list, foil)).toThrow(/injected stop/u);
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
  });

  it("keeps an entry unique in SQL when printing and finish are both, or one of them, any", () => {
    let list = create(1, "Unique");
    for (const entry of [anyA, foil, { ...foil, finish: null }, { ...anyA, finish: "foil" as const }])
      list = add(list, entry);
    for (const item of list.items)
      expect(
        () =>
          connection.sqlite
            .prepare(
              `INSERT INTO wishlist_items SELECT ?,wishlist_id,oracle_id,name,quantity,printing_id,finish,note,created_at,updated_at
               FROM wishlist_items WHERE id=?`,
            )
            .run(uuid(95), item.itemId),
        `${item.printingId} ${item.finish}`,
      ).toThrow(/UNIQUE/u);
  });
});

describe("wishlist Got it", () => {
  const printingC = "20000000-0000-4000-8000-00000000000c";
  const binder = (displayName: string) => ({
    displayName,
    collectionId: randomUUID(),
    sourceNamespace: `collection-${randomUUID()}`,
    snapshotId: randomUUID(),
    createdAt: at,
  });
  type Binder = ReturnType<typeof binder>;
  let connection: DatabaseConnection;
  let target: Binder;
  let deckBinder: Binder;
  let nextItem = 300;

  beforeEach(() => {
    connection = openDatabase(":memory:");
    migrateDatabase(connection);
    const db = connection.sqlite;
    db.pragma("recursive_triggers=ON");
    target = binder("Binder");
    deckBinder = binder("Deck binder");
    db.transaction(() => {
      db.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(db);
      installRegisteredDeckSchema(db);
      for (const item of [target, deckBinder]) createEmptyNamedCollection(db, item);
      db.exec(`
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status)
        VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known', '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${ids.oracleA}', 'Card A', 'normal', '["U"]', 1, 'catalog'),
          ('${ids.oracleB}', 'Card B', 'normal', '["B"]', 1, 'catalog');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
        VALUES ('${ids.printingA}', '${ids.oracleA}', 'known', 'Card A', 'tst', 'Test Set', '1',
            'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
          ('${ids.printingB}', '${ids.oracleB}', 'known', 'Card B', 'tst', 'Test Set', '2',
            'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
          ('${printingC}', '${ids.oracleA}', 'known', 'Card A', 'tst', 'Test Set', '3',
            'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES
          ('${ids.printingA}', 'nonfoil'), ('${ids.printingA}', 'foil'),
          ('${ids.printingB}', 'nonfoil'),
          ('${printingC}', 'nonfoil'), ('${printingC}', 'foil');
        INSERT INTO decks (id, created_at) VALUES ('deck', '${at}');
        INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
        VALUES ('version', 'deck', 1, '${at}', 'Deck', 'no-format', '', '{}');
        INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
        VALUES ('deck', '${deckBinder.collectionId}', '${at}', 'version');
      `);
    })();
  });
  afterEach(() => connection.close());

  const write = (change: WishlistChange, now = at) => writeWishlist(connection, change, now);
  const create = () =>
    write({ type: "create", wishlistId: uuid(1), name: "Buy now", accentColor: null, coverImage: null })!;
  const add = (list: WishlistDocument, entry: object, quantity = 1) =>
    write({
      type: "add-item",
      wishlistId: list.wishlistId,
      expectedRevision: list.revision,
      itemId: uuid(++nextItem),
      quantity,
      ...anyA,
      ...entry,
    })!;
  const headOf = (of: Binder) =>
    connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
      .pluck()
      .get(of.sourceNamespace) as string;
  const lotsOf = (of: Binder) => getCurrentCollectionLots(connection, of.sourceNamespace);
  const snapshots = () =>
    connection.sqlite.prepare("SELECT count(*) FROM collection_snapshots").pluck().get() as number;
  const got = (list: WishlistDocument, itemId: string, extra: object = {}) =>
    write({
      type: "got-item",
      wishlistId: list.wishlistId,
      expectedRevision: list.revision,
      itemId,
      quantity: 1,
      printingId: ids.printingA,
      finish: "foil",
      binder: { collectionId: target.collectionId, expectedActiveSnapshotId: headOf(target) },
      ...extra,
    })!;
  const failure = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it("takes part of the wanted copies into the binder and lowers the entry", () => {
    const list = add(create(), foil, 3);
    const item = list.items[0]!;
    const saved = got(list, item.itemId, { quantity: 2 });
    expect(saved).toMatchObject({ revision: 2, items: [{ itemId: item.itemId, quantity: 1 }] });
    expect(lotsOf(target)).toEqual([
      expect.objectContaining({ oracleId: ids.oracleA, printingId: ids.printingA, finish: "foil", quantity: 2 }),
    ]);
  });

  it("takes the chosen printing for an any entry and removes the entry with its last copy", () => {
    let list = add(create(), foil, 1);
    list = add(list, anyA, 1);
    const anyItem = list.items.find((entry) => entry.printingId === null)!;
    const saved = got(list, anyItem.itemId, { printingId: ids.printingA, finish: "nonfoil" });
    expect(saved.items.map((entry) => entry.itemId)).toEqual([
      list.items.find((entry) => entry.printingId === ids.printingA)!.itemId,
    ]);
    expect(lotsOf(target)).toEqual([
      expect.objectContaining({ oracleId: ids.oracleA, printingId: ids.printingA, finish: "nonfoil", quantity: 1 }),
    ]);
  });

  it("joins a binder stack whose facts are equal", () => {
    const manual = applyManualHoldingChange(connection, {
      sourceNamespace: target.sourceNamespace,
      expectedActiveSnapshotId: target.snapshotId,
      changedAt: at,
      change: {
        type: "add",
        holding: { oracleId: ids.oracleA, printingId: ids.printingA, finish: "foil", quantity: 2 },
      },
    });
    expect(manual.addedLotId).toBeTruthy();
    const list = add(create(), foil, 1);
    const saved = got(list, list.items[0]!.itemId);
    expect(saved.items).toEqual([]);
    expect(lotsOf(target)).toEqual([
      expect.objectContaining({ oracleId: ids.oracleA, printingId: ids.printingA, finish: "foil", quantity: 3 }),
    ]);
  });

  it("writes nothing on either side for a stale binder head", () => {
    const list = add(create(), foil, 2);
    const item = list.items[0]!;
    const beforeHead = headOf(target);
    const beforeSnapshots = snapshots();
    const error = failure(() =>
      got(list, item.itemId, {
        binder: { collectionId: target.collectionId, expectedActiveSnapshotId: randomUUID() },
      }),
    );
    expect(error).toMatchObject({ code: "stale-source-head" });
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
    expect(headOf(target)).toBe(beforeHead);
    expect(lotsOf(target)).toEqual([]);
    expect(snapshots()).toBe(beforeSnapshots);
  });

  it("refuses more copies than the wishlist wants, changing nothing", () => {
    const list = add(create(), foil, 2);
    const error = failure(() => got(list, list.items[0]!.itemId, { quantity: 3 }));
    expect(error).toMatchObject({ status: 400, message: "This wishlist only wants 2 of that card." });
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
    expect(lotsOf(target)).toEqual([]);
  });

  it("refuses a printing or finish other than the wished one, changing nothing", () => {
    const list = add(create(), foil, 1);
    for (const [name, extra] of [
      ["printing", { printingId: printingC, finish: "foil" }],
      ["finish", { printingId: ids.printingA, finish: "nonfoil" }],
    ] as const) {
      const error = failure(() => got(list, list.items[0]!.itemId, extra));
      expect(error, name).toMatchObject({ status: 400, message: "That is not the printing on the wishlist." });
      expect(getWishlist(connection, list.wishlistId)).toEqual(list);
      expect(lotsOf(target)).toEqual([]);
    }
  });

  it("refuses a registered deck's own binder, changing nothing", () => {
    const list = add(create(), foil, 1);
    const error = failure(() =>
      got(list, list.items[0]!.itemId, {
        binder: { collectionId: deckBinder.collectionId, expectedActiveSnapshotId: deckBinder.snapshotId },
      }),
    );
    expect(error).toMatchObject({ code: "named-collection-registered-deck" });
    expect(getWishlist(connection, list.wishlistId)).toEqual(list);
    expect(lotsOf(deckBinder)).toEqual([]);
  });
});
