import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import {
  catalogSchemaSha256,
  type CatalogReferenceControlIdentity,
  validateCatalogReferenceControl,
} from "./catalog-reference-control.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { DEFAULT_MIGRATIONS_FOLDER, migrateDatabase } from "./migrations.js";
import {
  createWishlistFixture,
  installSingleWishlistSchema,
  revertToSingleWishlist,
  wishlistFixtureIds as ids,
} from "./wishlist-fixture.js";
import { upgradeWishlistLists } from "./wishlist-lists-upgrade.js";
import { hasWishlistLists } from "./wishlist-schema.js";
import { getWishlist, listWishlists, writeWishlist } from "./wishlist-store.js";
import { upgradeWishlistSchema } from "./wishlist-upgrade.js";

const at = (day: number) => `2026-10-${day}T12:00:00.000Z`;
const itemA = "80000000-0000-4000-8000-00000000000a";
const itemB = "80000000-0000-4000-8000-00000000000b";
type Choice = null | { printingId: string; finish: string | null };
const foilA: Choice = { printingId: ids.printingA, finish: "foil" };
interface Item {
  id: string;
  oracleId: string;
  name: string;
  own: number;
  choice?: Choice;
  note?: string;
  wants?: [deckId: string, copies: number, choice: Choice, day: number][];
}

const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});
const connectionOf = (db: Database.Database) => ({ sqlite: db }) as DatabaseConnection;

/** Both stores as they were before several lists, with a way to upgrade each. */
const stores = {
  split() {
    const { db, previous } = createWishlistFixture();
    open.push(db);
    db.transaction(() => installSingleWishlistSchema(db)).immediate();
    let controls: CatalogReferenceControlIdentity = { ...previous, schemaSha256: catalogSchemaSha256(db) };
    return {
      db,
      controls,
      save(items: Item[]) {
        for (const item of items) {
          const columns = (choice: Choice | undefined) =>
            choice
              ? ["printing", choice.printingId, choice.finish === null ? "any" : "exact", choice.finish]
              : ["unlocked", null, null, null];
          db.prepare("INSERT INTO wishlist_items VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(
            ...[item.id, ids.wishlist, item.oracleId, item.name, item.own],
            ...columns(item.choice),
            ...[item.note ?? "", at(10), at(11)],
          );
          for (const [deck, copies, choice, day] of item.wants ?? [])
            db.prepare("INSERT INTO wishlist_deck_wants VALUES (?,?,'Deck','v',?,?,?,?,?,?)").run(
              ...[item.id, deck, copies],
              ...columns(choice),
              at(day),
            );
        }
        db.prepare("UPDATE wishlists SET revision=4,updated_at=?").run(at(12));
      },
      upgrade: () => void (controls = upgradeWishlistLists(db, controls).controls),
    };
  },
  "single-file"() {
    const connection = openDatabase(":memory:");
    const db = connection.sqlite;
    open.push(db);
    db.transaction(() => {
      db.exec('CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
      for (const migration of readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 28)) {
        for (const sql of migration.sql) db.exec(sql);
        db.prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)').run(
          migration.hash,
          migration.folderMillis,
        );
      }
      for (const deck of [ids.deck, ids.deckB])
        db.prepare("INSERT INTO decks (id,created_at) VALUES (?,?)").run(deck, at(1));
    }).immediate();
    return {
      db,
      save(items: Item[]) {
        const json = (choice: Choice | undefined) =>
          JSON.stringify(
            choice
              ? {
                  state: "printing",
                  printingId: choice.printingId,
                  finish: choice.finish === null ? { state: "any" } : { state: "exact", value: choice.finish },
                }
              : { state: "unlocked" },
          );
        for (const item of items) {
          db.prepare("INSERT INTO wishlist_items VALUES (?,?,?,?,?,?,?,?,?)").run(
            ...[item.id, ids.wishlist, item.oracleId, item.name, item.own, json(item.choice), item.note ?? ""],
            ...[at(10), at(11)],
          );
          for (const [deck, copies, choice, day] of item.wants ?? [])
            db.prepare("INSERT INTO wishlist_deck_wants VALUES (?,?,'Deck','v',?,?,?)").run(
              ...[item.id, deck, copies, json(choice), at(day)],
            );
        }
        db.prepare("UPDATE wishlists SET revision=4,updated_at=?").run(at(12));
      },
      upgrade: () => void migrateDatabase(connection),
    };
  },
};
const oldRows = (db: Database.Database) =>
  ["wishlists", "wishlist_items", "wishlist_deck_wants"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
const entries = (db: Database.Database) =>
  getWishlist(connectionOf(db), ids.wishlist)!.items.map(({ name, quantity, printingId, finish, note }) => ({
    name,
    quantity,
    printingId,
    finish,
    note,
  }));

describe.each(["split", "single-file"] as const)("one wishlist becomes the first of many in the %s store", (kind) => {
  it("keeps items, notes and printing choices exactly, and turns deck wants into copies", () => {
    const store = stores[kind]();
    store.save([
      {
        id: itemA,
        oracleId: ids.oracleA,
        name: "Card A",
        own: 2,
        choice: foilA,
        note: "played is fine",
        // An equal printing, no printing (the item's choice applied) and another finish.
        wants: [
          [ids.deck, 3, foilA, 12],
          [ids.deckB, 1, { printingId: ids.printingA, finish: "nonfoil" }, 13],
        ],
      },
      {
        id: itemB,
        oracleId: ids.oracleB,
        name: "Card B",
        own: 1,
        wants: [
          [ids.deck, 4, null, 12],
          [ids.deckB, 2, { printingId: ids.printingB, finish: null }, 13],
        ],
      },
    ]);
    store.upgrade();
    const list = getWishlist(connectionOf(store.db), ids.wishlist)!;
    expect(list).toMatchObject({
      name: "Wishlist",
      accentColor: null,
      coverImage: null,
      revision: 4,
      updatedAt: at(12),
    });
    expect(entries(store.db)).toHaveLength(4);
    expect(entries(store.db)).toEqual(
      expect.arrayContaining([
        { name: "Card A", quantity: 5, ...foilA, note: "played is fine" },
        { name: "Card A", quantity: 1, printingId: ids.printingA, finish: "nonfoil", note: "" },
        { name: "Card B", quantity: 5, printingId: null, finish: null, note: "" },
        { name: "Card B", quantity: 2, printingId: ids.printingB, finish: null, note: "" },
      ]),
    );
    expect(list.items.find((item) => item.itemId === itemA)).toMatchObject({
      quantity: 5,
      createdAt: at(10),
      updatedAt: at(11),
    });
    expect(list.items.find((item) => item.itemId === itemB)).toMatchObject({ quantity: 5 });
    // The upgraded list is an ordinary one.
    const connection = connectionOf(store.db);
    writeWishlist(connection, { type: "delete", wishlistId: ids.wishlist, expectedRevision: 4 }, at(20));
    expect(listWishlists(connection)).toEqual([]);
  });

  it("gives a want without copies of its own the printing chosen on the item, as the old screen showed it", () => {
    const store = stores[kind]();
    store.save([
      {
        id: itemA,
        oracleId: ids.oracleA,
        name: "Card A",
        own: 0,
        choice: foilA,
        note: "kept",
        wants: [
          [ids.deck, 1, null, 12],
          [ids.deckB, 2, { printingId: ids.printingA, finish: null }, 13],
        ],
      },
      // The oldest want carries the item's id and note on when the item has no copies of its own.
      {
        id: itemB,
        oracleId: ids.oracleB,
        name: "Card B",
        own: 0,
        note: "oldest",
        wants: [
          [ids.deck, 1, { printingId: ids.printingB, finish: "foil" }, 14],
          [ids.deckB, 2, null, 13],
        ],
      },
    ]);
    store.upgrade();
    expect(entries(store.db)).toHaveLength(3);
    expect(entries(store.db)).toEqual(
      expect.arrayContaining([
        { name: "Card A", quantity: 3, ...foilA, note: "kept" },
        { name: "Card B", quantity: 2, printingId: null, finish: null, note: "oldest" },
        { name: "Card B", quantity: 1, printingId: ids.printingB, finish: "foil", note: "" },
      ]),
    );
  });

  it("stops instead of losing copies when a sum passes the limit", () => {
    const store = stores[kind]();
    store.save([
      { id: itemA, oracleId: ids.oracleA, name: "Card A", own: 9_999, wants: [[ids.deck, 2, null, 12]] },
      { id: itemB, oracleId: ids.oracleB, name: "Card B", own: 1, note: "kept" },
    ]);
    const before = oldRows(store.db);
    let stopped: unknown;
    try {
      store.upgrade();
    } catch (error) {
      stopped = error;
    }
    expect(`${stopped} ${(stopped as Error).cause}`).toMatch(/CHECK constraint failed/u);
    expect(oldRows(store.db)).toEqual(before);
    store.db.exec("UPDATE wishlist_deck_wants SET missing_quantity=1");
    store.upgrade();
    expect(entries(store.db).map(({ quantity }) => quantity)).toEqual([10_000, 1]);
  });

  it("upgrades an empty wishlist", () => {
    const store = stores[kind]();
    store.upgrade();
    expect(entries(store.db)).toEqual([]);
  });
});

describe("the split store's one-time wishlist upgrade", () => {
  const saved = () => {
    const store = stores.split();
    store.save([{ id: itemA, oracleId: ids.oracleA, name: "Card A", own: 1, wants: [[ids.deck, 2, foilA, 12]] }]);
    return store;
  };

  it("ends in the same schema as a new store and moves no other row or control", () => {
    const { db, controls } = saved();
    const snapshot = readProductionActivationSnapshot(db);
    const result = upgradeWishlistLists(db, controls);
    expect(result.snapshot).toEqual(snapshot);
    expect(result.preservedRows.map((row) => row.table)).toEqual(expect.arrayContaining(["decks", "wishlist_schema"]));
    const fresh = createWishlistFixture();
    open.push(fresh.db);
    expect(upgradeWishlistSchema(fresh.db, fresh.previous).controls.schemaSha256).toBe(result.controls.schemaSha256);
    validateCatalogReferenceControl(db, result.controls, productionCompositionExtensionFor(db));
    expect(() => upgradeWishlistLists(db, result.controls)).toThrow(/requires the single-list wishlist/u);
    // And the test-only way back gives the old schema again.
    revertToSingleWishlist(db);
    expect(catalogSchemaSha256(db)).toBe(controls.schemaSha256);
  });

  it("rolls a faulted or cancelled upgrade back completely, then succeeds", () => {
    const { db, controls } = saved();
    const before = oldRows(db);
    const fault = () => {
      throw new Error("injected stop");
    };
    expect(() => upgradeWishlistLists(db, controls, { fault })).toThrow(/injected stop/u);
    const controller = new AbortController();
    expect(() =>
      upgradeWishlistLists(db, controls, { signal: controller.signal, fault: () => controller.abort() }),
    ).toThrow(/abort/iu);
    expect(oldRows(db)).toEqual(before);
    expect(hasWishlistLists(db)).toBe(false);
    validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
    upgradeWishlistLists(db, controls);
    expect(entries(db).reduce((sum, { quantity }) => sum + quantity, 0)).toBe(3);
  });

  it("refuses a gated writer and a store whose schema is not the pinned one", () => {
    const { db, controls } = saved();
    expect(() => upgradeWishlistLists(db, { ...controls, schemaSha256: "f".repeat(64) })).toThrow(/schema changed/u);
    db.exec("UPDATE catalog_reference_control SET gate_state='pending-smoke'");
    expect(() => upgradeWishlistLists(db, controls)).toThrow();
    expect(hasWishlistLists(db)).toBe(false);
  });
});
