import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DatabaseConnection, migrateDatabase, openDatabase } from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

const ids = {
  deck: "10000000-0000-4000-8000-000000000001",

  oracle1: "40000000-0000-4000-8000-000000000001",
  oracle2: "40000000-0000-4000-8000-000000000002",
  printing1: "50000000-0000-4000-8000-000000000001",
  printing2: "50000000-0000-4000-8000-000000000002",
  printing3: "50000000-0000-4000-8000-000000000003",
  unknown: "40000000-0000-4000-8000-0000000000ff",
} as const;
function seed(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason,
      retrieved_at, content_sha256, source_schema, status)
    VALUES ('snap', 'fixture', 'all-cards', '2026-09-15T12:00:00.000Z', 'known', NULL, '2026-09-15T12:00:01.000Z',
      '${"a".repeat(64)}', 'fixture-v1', 'active');
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES
      ('${ids.oracle1}', 'Fixture Commander', 'normal', '["U"]', 1, 'snap'),
      ('${ids.oracle2}', 'Fixture Spell', 'normal', '["B"]', 1, 'snap');
    INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, released_at_reason, rarity, rarity_state, rarity_reason,
      games_json, schema_version, source_snapshot_id) VALUES
      ('${ids.printing1}', '${ids.oracle1}', 'known', NULL, 'Fixture Commander', 'tst', 'Test Set', '1', 'en',
       '2026-01-01', 'known', NULL, 'rare', 'known', NULL, '["paper"]', 1, 'snap'),
      ('${ids.printing2}', '${ids.oracle2}', 'known', NULL, 'Fixture Spell', 'tst', 'Test Set', '2', 'en',
       '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'snap'),
      ('${ids.printing3}', '${ids.oracle2}', 'known', NULL, 'Fixture Spell', 'tst', 'Test Set', '3', 'en',
       '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'snap');
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printing1}', 'nonfoil'), ('${ids.printing2}', 'nonfoil'),
      ('${ids.printing3}', 'foil');
    INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
      provider, basis, provider_item_id, purchase_uri, availability_state, available, availability_reason, observed_at,
      source_snapshot_id)
    VALUES ('${ids.printing2}', 'nonfoil', NULL, 'USD', '4.25', 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL,
      'unknown', NULL, 'not-provided', '2026-09-15T12:00:00.000Z', NULL);
  `);
}

const temporaryDirectories: string[] = [];
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function start() {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-wishlist-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "store.sqlite");
  const connection = openDatabase(databasePath);
  migrateDatabase(connection);
  seed(connection);
  connection.close();
  app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, imageCacheDirectory: false });
  const health = (await app.inject({ url: "/api/health" })).json();
  const headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4311",
    "x-mtg-tool-write-token": health.writeToken,
  };
  const running = app;
  const send = (method: "POST" | "PATCH" | "DELETE", url: string, payload: object) =>
    running.inject({ method, url, headers, payload });
  /** The only (or oldest) list, with its entries. */
  const only = async () => {
    const [list] = (await running.inject({ url: "/api/wishlists", headers })).json().wishlists;
    return (await running.inject({ url: `/api/wishlists/${list.wishlistId}`, headers })).json();
  };
  return { app, headers, databasePath, send, only };
}

describe("wishlist routes", () => {
  it("returns 404 for the retired routes without changing the list", async () => {
    const { app, headers, only } = await start();
    const before = await only();
    expect(before).toMatchObject({ name: "Wishlist", revision: 0, items: [] });
    for (const url of [`/api/decks/${ids.deck}/wishlist/missing`, "/api/wishlist/cards"]) {
      const retired = await app.inject({ method: "POST", url, headers, payload: {} });
      expect(retired.statusCode, retired.body).toBe(404);
      expect(retired.json().message).toBe(`Route POST:${url} not found`);
    }
    expect(await only()).toEqual(before);
  });

  it("refuses a card with no paper printing and changes nothing (#463)", async () => {
    const { databasePath, send, only } = await start();
    const connection = openDatabase(databasePath);
    connection.sqlite.prepare("UPDATE printings SET games_json = '[\"mtgo\"]' WHERE oracle_id = ?").run(ids.oracle1);
    connection.close();
    const list = await only();
    const add = (oracleId: string) =>
      send("POST", `/api/wishlists/${list.wishlistId}/items`, { oracleId, quantity: 1, expectedRevision: 0 });
    const refused = await add(ids.oracle1);
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error).toBe("This card is only on MTGO, so it can't go in a paper deck or wishlist.");
    expect(await only()).toEqual(list);
    expect((await add(ids.oracle2)).statusCode).toBe(200);
  });

  it("keeps two lists with the same card in different printings and finishes, and adds up equal entries", async () => {
    const { send, only, app, headers } = await start();
    const first = await only();
    const second = await send("POST", "/api/wishlists", { name: "  Trades ", accentColor: "#F44336" });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ name: "Trades", accentColor: "#F44336", revision: 0, items: [] });
    const lists = [first, second.json()].map(({ wishlistId }) => `/api/wishlists/${wishlistId}`);
    const nonfoil = { oracleId: ids.oracle2, quantity: 1, printingId: ids.printing2, finish: "nonfoil" };
    const foil = { oracleId: ids.oracle2, quantity: 1, printingId: ids.printing3, finish: "foil" };
    await send("POST", `${lists[0]}/items`, { ...nonfoil, expectedRevision: 0 });
    const twice = await send("POST", `${lists[0]}/items`, { ...nonfoil, expectedRevision: 1 });
    expect(twice.json().items).toEqual([expect.objectContaining({ printingId: ids.printing2, quantity: 2 })]);
    await send("POST", `${lists[1]}/items`, { ...nonfoil, expectedRevision: 0 });
    const other = await send("POST", `${lists[1]}/items`, { ...foil, expectedRevision: 1 });
    expect(other.json().items).toHaveLength(2);
    // Any printing is an entry of its own, and adding it twice still gives one.
    const any = { oracleId: ids.oracle2, quantity: 1 };
    await send("POST", `${lists[1]}/items`, { ...any, expectedRevision: 2 });
    const three = await send("POST", `${lists[1]}/items`, { ...any, expectedRevision: 3 });
    expect(
      three
        .json()
        .items.map((item: { printingId: string | null; finish: string | null; quantity: number }) => [
          item.printingId,
          item.finish,
          item.quantity,
        ])
        .sort(),
    ).toEqual(
      [
        [null, null, 2],
        [ids.printing2, "nonfoil", 1],
        [ids.printing3, "foil", 1],
      ].sort(),
    );
    const listed = (await app.inject({ url: "/api/wishlists", headers })).json();
    expect(
      listed.wishlists.map(({ name, entries, copies }: Record<string, unknown>) => [name, entries, copies]),
    ).toEqual([
      ["Wishlist", 1, 2],
      ["Trades", 3, 4],
    ]);
  });

  it("adds up known prices and counts the unknown ones instead of pricing them at 0", async () => {
    const { send, only, app, headers } = await start();
    const url = `/api/wishlists/${(await only()).wishlistId}`;
    expect((await only()).value).toEqual({ currency: "USD", amount: "0", unknownPrices: 0 });
    // Only the nonfoil printing 2 has a price, so the foil and the other card stay unknown.
    const foil = await send("POST", `${url}/items`, {
      expectedRevision: 0,
      oracleId: ids.oracle2,
      quantity: 1,
      printingId: ids.printing3,
      finish: "foil",
    });
    expect(foil.json().value).toEqual({ currency: "USD", amount: null, unknownPrices: 1 });
    await send("POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.oracle1, quantity: 5 });
    const priced = await send("POST", `${url}/items`, { expectedRevision: 2, oracleId: ids.oracle2, quantity: 3 });
    expect(priced.json().value).toEqual({ currency: "USD", amount: "12.75", unknownPrices: 2 });
    const [summary] = (await app.inject({ url: "/api/wishlists", headers })).json().wishlists;
    expect(summary).toMatchObject({ entries: 3, copies: 9, value: priced.json().value });
    expect(summary).not.toHaveProperty("items");
  });

  it("renames, recolours and deletes lists, down to none", async () => {
    const { send, only, app, headers } = await start();
    const { wishlistId } = await only();
    const url = `/api/wishlists/${wishlistId}`;
    const second = (await send("POST", "/api/wishlists", { name: "Trades" })).json();
    const taken = await send("PATCH", url, { expectedRevision: 0, name: "TRADES" });
    expect(taken.statusCode).toBe(409);
    expect((await send("POST", "/api/wishlists", { name: "trades" })).statusCode).toBe(409);
    for (const name of ["", " ", "x".repeat(101)])
      expect((await send("POST", "/api/wishlists", { name })).statusCode, JSON.stringify(name)).toBe(400);
    expect((await send("PATCH", url, { expectedRevision: 0 })).statusCode).toBe(400);
    const renamed = await send("PATCH", url, { expectedRevision: 0, name: "Buy next", accentColor: "#2196F3" });
    expect(renamed.json()).toMatchObject({ name: "Buy next", accentColor: "#2196F3", revision: 1 });
    expect((await send("DELETE", url, { expectedRevision: 0 })).statusCode).toBe(409);
    expect((await app.inject({ url, headers })).json()).toEqual(renamed.json());
    expect((await send("DELETE", url, { expectedRevision: 1 })).statusCode).toBe(204);
    for (const gone of [
      await app.inject({ url, headers }),
      await app.inject({ url: `${url}/export?format=txt`, headers }),
      await send("DELETE", url, { expectedRevision: 1 }),
      await send("POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.oracle1, quantity: 1 }),
    ]) {
      expect(gone.statusCode).toBe(404);
      expect(gone.json()).toEqual({ error: "Wishlist not found." });
    }
    expect((await send("DELETE", `/api/wishlists/${second.wishlistId}`, { expectedRevision: 0 })).statusCode).toBe(204);
    expect((await app.inject({ url: "/api/wishlists", headers })).json()).toEqual({ wishlists: [] });
  });

  it("starts again with no list after the last one was deleted", async () => {
    const { send, only, app: running, databasePath } = await start();
    const url = `/api/wishlists/${(await only()).wishlistId}`;
    expect((await send("DELETE", url, { expectedRevision: 0 })).statusCode).toBe(204);
    await running.close();
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, imageCacheDirectory: false });
    const listed = await app.inject({ url: "/api/wishlists" });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual({ wishlists: [] });
  });

  it("says how many copies of each card the binders hold", async () => {
    const { send, only, databasePath } = await start();
    const db = openDatabase(databasePath);
    const ts = "2026-09-15T12:00:00.000Z";
    db.sqlite.exec(`
      INSERT INTO collection_sources VALUES ('binder', 'import', '${ts}', '${ts}');
      INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
      VALUES ('batch', 'binder', '${"c".repeat(64)}', 'fixture-v1', 'applied', '${ts}', '${ts}');
      INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
      VALUES ('batch', 1, '{}', 'matched', '{}');
      INSERT INTO collection_snapshots VALUES ('head', 'binder', NULL, 'batch', 'import-replace', '${ts}');
      INSERT INTO collection_source_heads VALUES ('binder', 'head');
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
        source_namespace, import_batch_id, import_row_ordinal, created_at)
      VALUES ('lot', '${ids.oracle2}', '${ids.printing3}', 'foil', 'near_mint', 'en', 3, 'import', 'binder', 'batch', 1, '${ts}');
      INSERT INTO collection_snapshot_lots VALUES ('head', 'lot');
    `);
    db.close();
    const url = `/api/wishlists/${(await only()).wishlistId}/items`;
    // The owned foil counts for a wanted nonfoil: the number is per card, not per printing.
    const wanted = { oracleId: ids.oracle2, quantity: 1, printingId: ids.printing2, finish: "nonfoil" };
    await send("POST", url, { ...wanted, expectedRevision: 0 });
    const saved = await send("POST", url, { oracleId: ids.oracle1, quantity: 1, expectedRevision: 1 });
    expect(saved.json().owned).toEqual({ [ids.oracle2]: 3, [ids.oracle1]: 0 });
    expect((await only()).owned).toEqual({ [ids.oracle2]: 3, [ids.oracle1]: 0 });
  });

  it("guards every edit with the revision, validates the printing and finish, and exports", async () => {
    const { send, only, app, headers } = await start();
    const url = `/api/wishlists/${(await only()).wishlistId}`;
    const add = await send("POST", `${url}/items`, { expectedRevision: 0, oracleId: ids.oracle2, quantity: 2 });
    expect(add.statusCode, add.body).toBe(200);
    expect(add.headers["cache-control"]).toBe("no-store");
    const saved = add.json();
    const [item] = saved.items;
    expect(item).toMatchObject({ name: "Fixture Spell", quantity: 2, printingId: null, finish: null });
    // The card facts name the entry they belong to, as the deck list needs them.
    expect(saved.facts).toEqual([expect.objectContaining({ entryId: item.itemId })]);

    const refused: [number, "POST" | "PATCH" | "DELETE", string, object][] = [
      [409, "POST", `${url}/items`, { expectedRevision: 0, oracleId: ids.oracle1, quantity: 1 }],
      [409, "PATCH", `${url}/items/${item.itemId}`, { expectedRevision: 0, quantity: 9 }],
      [409, "DELETE", `${url}/items/${item.itemId}`, { expectedRevision: 0 }],
      [409, "PATCH", url, { expectedRevision: 0, name: "Late" }],
      [404, "POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.unknown, quantity: 1 }],
      [404, "PATCH", `${url}/items/${ids.unknown}`, { expectedRevision: 1, quantity: 9 }],
      [404, "DELETE", `${url}/items/${ids.unknown}`, { expectedRevision: 1 }],
      [
        400,
        "POST",
        `${url}/items`,
        { expectedRevision: 1, oracleId: ids.oracle2, quantity: 1, printingId: ids.printing1 },
      ],
      [400, "POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.oracle2, quantity: 1, finish: "etched" }],
      [
        400,
        "POST",
        `${url}/items`,
        { expectedRevision: 1, oracleId: ids.oracle2, quantity: 1, printingId: ids.printing2, finish: "foil" },
      ],
      [400, "POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.oracle2, quantity: 9_999 }],
      [400, "POST", `${url}/items`, { expectedRevision: 1, oracleId: ids.oracle2, quantity: 0 }],
      [400, "PATCH", `${url}/items/${item.itemId}`, { expectedRevision: 1, printingId: ids.printing1 }],
      [400, "PATCH", `${url}/items/${item.itemId}`, { expectedRevision: 1, note: "x".repeat(501) }],
      [400, "PATCH", `${url}/items/${item.itemId}`, { expectedRevision: 1 }],
      [400, "PATCH", `${url}/items/${item.itemId}`, { quantity: 9 }],
    ];
    for (const [status, method, path, payload] of refused) {
      const response = await send(method, path, payload);
      expect(response.statusCode, `${method} ${JSON.stringify(payload)}: ${response.body}`).toBe(status);
    }
    expect(await only()).toEqual(saved);

    const edited = await send("PATCH", `${url}/items/${item.itemId}`, {
      expectedRevision: 1,
      quantity: 4,
      note: "cheapest\nsoon",
      printingId: ids.printing2,
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json()).toMatchObject({
      revision: 2,
      items: [{ quantity: 4, note: "cheapest\nsoon", printingId: ids.printing2, finish: null }],
      printingLabels: { [ids.printing2]: { setCode: "tst", collectorNumber: "2" } },
    });
    expect(await only()).toEqual(edited.json());

    const text = await app.inject({ url: `${url}/export?format=txt`, headers });
    expect(text.statusCode).toBe(200);
    expect(text.body).toBe("4 Fixture Spell (TST) 2\n");
    expect(text.headers["content-disposition"]).toContain("wishlist.txt");
    const csv = await app.inject({ url: `${url}/export?format=csv`, headers });
    expect(csv.statusCode).toBe(200);
    expect(csv.body.split("\r\n").slice(1)).toEqual(["4,Fixture Spell,tst,2,,cheapest soon,apostrophe-v1", ""]);
    expect((await app.inject({ url: `${url}/export?format=pdf`, headers })).statusCode).toBe(400);

    const removed = await send("DELETE", `${url}/items/${item.itemId}`, { expectedRevision: 2 });
    expect(removed.json()).toMatchObject({ revision: 3, items: [] });
  });

  it("shows any printing as the Cards tab does, and lends a box without a cover its first picture", async () => {
    const { databasePath, send, only, app, headers } = await start();
    const connection = openDatabase(databasePath);
    // Printing 3 is the oldest, which the Cards tab shows.
    connection.sqlite.exec(`
      UPDATE printings SET released_at='2020-01-01' WHERE printing_id='${ids.printing3}';
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
        normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id)
      SELECT printing_id, -1, 'highres_scan', 'https://cards.scryfall.io/small/x.jpg', 'known', NULL,
        'https://cards.scryfall.io/normal/x.jpg', 'known', NULL, 'snap'
      FROM printings WHERE oracle_id='${ids.oracle2}';
    `);
    connection.close();
    const listed = async () =>
      (await app.inject({ url: "/api/wishlists", headers })).json().wishlists as {
        fallbackImage: string | null;
        coverImage: string | null;
      }[];
    expect((await listed())[0]).toMatchObject({ coverImage: null, fallbackImage: null });

    const { wishlistId } = await only();
    const url = `/api/wishlists/${wishlistId}`;
    // Fixture Commander comes first but has no picture.
    await send("POST", `${url}/items`, { oracleId: ids.oracle1, quantity: 1, expectedRevision: 0 });
    const added = await send("POST", `${url}/items`, { oracleId: ids.oracle2, quantity: 1, expectedRevision: 1 });
    expect(JSON.stringify(added.json().facts)).toContain(ids.printing3);
    const cardsTab = await app.inject({ url: "/api/cards/directory", headers });
    expect(cardsTab.body).toContain(ids.printing3);
    const picture = (printingId: string) => expect.stringContaining(printingId);
    expect((await listed())[0]).toMatchObject({ coverImage: null, fallbackImage: picture(ids.printing3) });

    const exact = { printingId: ids.printing2, finish: "nonfoil", expectedRevision: 2 };
    await send("PATCH", `${url}/items/${added.json().items[1].itemId}`, exact);
    const [box] = await listed();
    expect(box).toMatchObject({ coverImage: null, fallbackImage: picture(ids.printing2) });
    await send("PATCH", url, { coverImage: box!.fallbackImage, expectedRevision: 3 });
    expect((await listed())[0]).toMatchObject({ coverImage: box!.fallbackImage, fallbackImage: null });
  });

  it("refuses every write without the write token, or from another host or origin", async () => {
    const { app, headers, only } = await start();
    const before = await only();
    const url = `/api/wishlists/${before.wishlistId}`;
    const { "x-mtg-tool-write-token": _token, ...noToken } = headers;
    for (const [method, path, payload] of [
      ["POST", "/api/wishlists", { name: "Trades" }],
      ["PATCH", url, { expectedRevision: 0, name: "Trades" }],
      ["DELETE", url, { expectedRevision: 0 }],
      ["POST", `${url}/items`, { expectedRevision: 0, oracleId: ids.oracle2, quantity: 1 }],
      ["PATCH", `${url}/items/${ids.unknown}`, { expectedRevision: 0, quantity: 1 }],
      ["DELETE", `${url}/items/${ids.unknown}`, { expectedRevision: 0 }],
    ] as const)
      for (const refused of [
        noToken,
        { ...headers, origin: "https://example.com" },
        { ...headers, host: "example.com" },
      ]) {
        const response = await app.inject({ method, url: path, headers: refused, payload });
        expect(response.statusCode, `${method} ${path}`).toBe(403);
        expect(response.headers["cache-control"]).toBe("no-store");
      }
    expect(await only()).toEqual(before);
  });
});
