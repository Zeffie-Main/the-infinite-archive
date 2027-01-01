import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CatalogUserWriteError,
  type CatalogReadStore,
  type CatalogWriteStore,
  createEmptyNamedCollection,
  type DatabaseConnection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { installWishlistSchema } from "../../../packages/data/src/wishlist-schema.js";
import { buildApp } from "./app.js";

// Authored stand-ins for the verified split reader/writer. They keep the real contracts that matter to the
// routes: a readonly catalog lease marked as a read view, a review binding that moves with the reference epoch,
// registry rows ensured before the sealed plan runs, and one immediate transaction per write. The native
// production writer is rehearsed on Windows.
const ids = {
  wishlist: "00000000-0000-4000-8000-000000000001",
  oracle1: "40000000-0000-4000-8000-000000000001",
  oracle2: "40000000-0000-4000-8000-000000000002",
  printing1: "50000000-0000-4000-8000-000000000001",
  printing2: "50000000-0000-4000-8000-000000000002",
  binder: "60000000-0000-4000-8000-000000000001",
  binderSource: "60000000-0000-4000-8000-000000000002",
  binderHead: "60000000-0000-4000-8000-000000000003",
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
       '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'snap');
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printing1}', 'nonfoil'), ('${ids.printing2}', 'nonfoil');
  `);
}

const readViewMarker = Symbol.for("mtg-tool.catalog-read-view");

function seedSplit(connection: DatabaseConnection, facet: boolean): void {
  seed(connection);
  const { sqlite } = connection;
  sqlite.exec(`
    DROP TABLE wishlist_items; DROP TABLE wishlists;
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY CHECK(id=1),store_id TEXT NOT NULL,
      reference_epoch INTEGER NOT NULL,gate_revision INTEGER NOT NULL,gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,'authored-split',0,0,'healthy');
    CREATE TABLE catalog_store_metadata(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
    INSERT INTO catalog_store_metadata VALUES('user_schema_version','1');
    CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL,oracle_id TEXT,
      oracle_id_state TEXT NOT NULL,oracle_id_reason TEXT,UNIQUE(printing_id,oracle_id));
    CREATE TABLE catalog_finish_identities(printing_id TEXT NOT NULL,finish TEXT NOT NULL,PRIMARY KEY(printing_id,finish));
    CREATE TABLE catalog_image_identities(printing_id TEXT NOT NULL,face_index INTEGER NOT NULL,
      PRIMARY KEY(printing_id,face_index));
  `);
  sqlite.pragma("recursive_triggers=ON");
  sqlite
    .transaction(() => {
      installNamedCollectionSchema(sqlite);
      installRegisteredDeckSchema(sqlite);
      if (facet) {
        installWishlistSchema(sqlite);
        sqlite.exec(`INSERT INTO wishlists(id,name,name_key,revision,created_at)
          VALUES('${ids.wishlist}','Wishlist','wishlist',0,'2026-09-15T12:00:00.000Z')`);
      }
      createEmptyNamedCollection(sqlite, {
        displayName: "Binder",
        collectionId: ids.binder,
        sourceNamespace: `collection-${ids.binderSource}`,
        snapshotId: ids.binderHead,
        createdAt: "2026-09-15T12:00:00.000Z",
      });
      // The seeded binder is test setup, not a written change: leave the first review epoch at its documented zero.
      sqlite.prepare("UPDATE catalog_reference_control SET reference_epoch=0").run();
    })
    .immediate();
}

const leases = { acquired: 0, released: 0 };
function splitStores(path: string): { reader: CatalogReadStore; writer: CatalogWriteStore } {
  const control = (sqlite: DatabaseConnection["sqlite"]) =>
    sqlite.prepare("SELECT * FROM catalog_reference_control WHERE id=1").get() as {
      store_id: string;
      reference_epoch: number;
      gate_revision: number;
    };
  return {
    reader: {
      async acquire() {
        const connection = openDatabase(path, { readonly: true, fileMustExist: true });
        Object.defineProperty(connection, readViewMarker, { value: true });
        connection.sqlite.exec("BEGIN DEFERRED");
        const row = control(connection.sqlite);
        leases.acquired++;
        let released = false;
        return {
          connection,
          storeId: row.store_id,
          generationId: "authored-generation",
          dependencySetId: "70000000-0000-4000-8000-000000000001",
          activationSequence: "1",
          referenceEpoch: String(row.reference_epoch),
          gateRevision: String(row.gate_revision),
          sourceSnapshotId: "snap",
          retainedGenerationIds: [],
          release() {
            if (released) return;
            released = true;
            leases.released++;
            if (connection.sqlite.inTransaction) connection.sqlite.exec("ROLLBACK");
            connection.close();
          },
        };
      },
    },
    writer: {
      async apply(lease, plan) {
        const user = openDatabase(path, { fileMustExist: true });
        try {
          user.sqlite.pragma("recursive_triggers = ON");
          const registry = structuredClone(plan.registry);
          return user.sqlite
            .transaction(() => {
              if (String(control(user.sqlite).reference_epoch) !== lease.referenceEpoch)
                throw new CatalogUserWriteError("Catalog or user state changed after preview; review again", 409);
              for (const oracle of registry.oracles)
                user.sqlite.prepare("INSERT OR IGNORE INTO catalog_oracle_identities VALUES (?)").run(oracle);
              for (const row of registry.printings)
                user.sqlite
                  .prepare("INSERT OR IGNORE INTO catalog_printing_identities VALUES (?,?,?,?)")
                  .run(row.printing_id, row.oracle_id, row.oracle_id_state, row.oracle_id_reason);
              for (const row of registry.finishes)
                user.sqlite
                  .prepare("INSERT OR IGNORE INTO catalog_finish_identities VALUES (?,?)")
                  .run(row.printing_id, row.finish);
              return plan.apply(user);
            })
            .immediate();
        } finally {
          user.close();
        }
      },
    },
  };
}

const temporaryDirectories: string[] = [];
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function start(facet = true) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-wishlist-split-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "store.sqlite");
  const connection = openDatabase(databasePath);
  migrateDatabase(connection);
  seedSplit(connection, facet);
  connection.close();
  leases.acquired = leases.released = 0;
  const { reader, writer } = splitStores(databasePath);
  app = await buildApp({
    catalogReadStore: reader,
    catalogWriteStore: writer,
    catalogDatabasePath: false,
    serveWeb: false,
    imageCacheDirectory: false,
  });
  const health = (await app.inject({ url: "/api/health" })).json();
  const headers = {
    host: "127.0.0.1:4310",
    origin: "http://127.0.0.1:4311",
    "x-mtg-tool-write-token": health.writeToken,
  };
  return { app, headers };
}

const json = (response: { json(): unknown }) => response.json() as Record<string, any>;

describe("wishlist routes on the verified split store", () => {
  it("answers 503 with an upgrade hint, and touches nothing, while the store has no wishlist facet", async () => {
    const { app, headers } = await start(false);
    const url = `/api/wishlists/${ids.wishlist}`;
    for (const request of [
      { method: "GET", url: "/api/wishlists" },
      { method: "GET", url },
      { method: "GET", url: `${url}/export?format=txt` },
      { method: "POST", url: "/api/wishlists", payload: { name: "Trades" } },
      { method: "POST", url: `${url}/items`, payload: { expectedRevision: 0, oracleId: ids.oracle2, quantity: 1 } },
    ] as const) {
      const response = await app.inject({ ...request, headers });
      expect(response.statusCode, response.body).toBe(503);
      expect(json(response).error).toMatch(/one-time upgrade/u);
    }
    expect(leases.acquired).toBe(leases.released);
  });

  it("reads an empty list with a review, writes only with that review, and hands back the next one", async () => {
    const { app, headers } = await start();
    const url = `/api/wishlists/${ids.wishlist}`;
    const read = async () => json(await app.inject({ url, headers }));
    const add = (payload: object) => app.inject({ method: "POST", url: `${url}/items`, headers, payload });
    const empty = await read();
    expect(empty).toMatchObject({ revision: 0, items: [], printingLabels: {} });
    expect(empty.catalogReview).toMatchObject({ version: 1, referenceEpoch: "0" });
    expect(json(await app.inject({ url: "/api/wishlists", headers })).catalogReview).toEqual(empty.catalogReview);

    expect((await add({ expectedRevision: 0, oracleId: ids.oracle2, quantity: 2 })).statusCode).toBe(400);
    expect(await read()).toEqual(empty);

    const added = await add({
      expectedRevision: 0,
      expectedCatalogReview: empty.catalogReview,
      oracleId: ids.oracle2,
      quantity: 2,
    });
    expect(added.statusCode, added.body).toBe(200);
    const saved = json(added);
    expect(saved).toMatchObject({ revision: 1, items: [{ name: "Fixture Spell", quantity: 2 }] });
    // The write moved the reference epoch, so the old review is stale and the response carries the new one.
    expect(Number(saved.catalogReview.referenceEpoch)).toBeGreaterThan(Number(empty.catalogReview.referenceEpoch));

    for (const [status, payload] of [
      [409, { expectedRevision: 1, expectedCatalogReview: empty.catalogReview, oracleId: ids.oracle1 }],
      [409, { expectedRevision: 0, expectedCatalogReview: saved.catalogReview, oracleId: ids.oracle1 }],
      [
        404,
        {
          expectedRevision: 1,
          expectedCatalogReview: saved.catalogReview,
          oracleId: "40000000-0000-4000-8000-0000000000ff",
        },
      ],
    ] as const) {
      const refused = await add({ ...payload, quantity: 1 });
      expect(refused.statusCode, refused.body).toBe(status);
      expect(await read()).toEqual(saved);
    }
    expect(leases.acquired).toBe(leases.released);
  });

  it("edits, validates printings against the card, removes, and keeps a second list apart", async () => {
    const { app, headers } = await start();
    const url = `/api/wishlists/${ids.wishlist}`;
    let state = json(await app.inject({ url, headers }));
    const write = async (method: "POST" | "PATCH" | "DELETE", path: string, body: Record<string, unknown>) => {
      const response = await app.inject({
        method,
        url: path,
        headers,
        payload: { expectedRevision: state.revision, expectedCatalogReview: state.catalogReview, ...body },
      });
      if (response.statusCode === 200) state = json(response);
      return response;
    };
    await write("POST", `${url}/items`, { oracleId: ids.oracle2, quantity: 2 });
    const item = state.items[0];
    const wrong = await write("PATCH", `${url}/items/${item.itemId}`, { printingId: ids.printing1 });
    expect(wrong.statusCode).toBe(400);
    expect(json(await app.inject({ url, headers }))).toEqual(state);
    const edited = await write("PATCH", `${url}/items/${item.itemId}`, {
      quantity: 4,
      note: "cheapest",
      printingId: ids.printing2,
      finish: "nonfoil",
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(state).toMatchObject({
      revision: 2,
      items: [{ quantity: 4, note: "cheapest", printingId: ids.printing2, finish: "nonfoil" }],
      printingLabels: { [ids.printing2]: { setCode: "tst", collectorNumber: "2" } },
    });
    const text = await app.inject({ url: `${url}/export?format=txt`, headers });
    expect(text.body).toBe("4 Fixture Spell (TST) 2\n");

    const created = await app.inject({
      method: "POST",
      url: "/api/wishlists",
      headers,
      payload: { name: "Trades", expectedCatalogReview: state.catalogReview },
    });
    expect(created.statusCode, created.body).toBe(200);
    const second = json(created);
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/wishlists/${second.wishlistId}`,
      headers,
      payload: { expectedRevision: 0, expectedCatalogReview: second.catalogReview },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    const after = json(await app.inject({ url, headers }));
    expect({ ...after, catalogReview: null }).toEqual({ ...state, catalogReview: null });
    state = after;

    const removed = await write("DELETE", `${url}/items/${item.itemId}`, {});
    expect(removed.statusCode, removed.body).toBe(200);
    expect(state).toMatchObject({ revision: 3, items: [] });
    expect(leases.acquired).toBe(leases.released);
  });

  it("moves a wished card into a binder and answers with the new owned count", async () => {
    const { app, headers } = await start();
    const url = `/api/wishlists/${ids.wishlist}`;
    let state = json(await app.inject({ url, headers }));
    const added = await app.inject({
      method: "POST",
      url: `${url}/items`,
      headers,
      payload: {
        expectedRevision: state.revision,
        expectedCatalogReview: state.catalogReview,
        oracleId: ids.oracle2,
        quantity: 3,
      },
    });
    expect(added.statusCode, added.body).toBe(200);
    state = json(added);
    const item = state.items[0];
    const got = await app.inject({
      method: "POST",
      url: `${url}/items/${item.itemId}/got`,
      headers,
      payload: {
        expectedRevision: state.revision,
        expectedCatalogReview: state.catalogReview,
        quantity: 2,
        printingId: ids.printing2,
        finish: "nonfoil",
        binder: { collectionId: ids.binder, expectedActiveSnapshotId: ids.binderHead },
      },
    });
    expect(got.statusCode, got.body).toBe(200);
    const saved = json(got);
    expect(saved).toMatchObject({
      revision: 2,
      items: [{ itemId: item.itemId, quantity: 1 }],
      owned: { [ids.oracle2]: 2 },
    });
    const binder = await app.inject({ url: `/api/collection/named/collections/${ids.binder}?limit=60`, headers });
    expect(binder.statusCode, binder.body).toBe(200);
    expect(json(binder)).toMatchObject({
      totalQuantity: 2,
      items: [
        expect.objectContaining({ oracleId: ids.oracle2, printingId: ids.printing2, finish: "nonfoil", quantity: 2 }),
      ],
    });
    expect(leases.acquired).toBe(leases.released);
  });

  it("refuses stale, missing and too-large got it changes and leaves both sides unchanged", async () => {
    const { app, headers } = await start();
    const url = `/api/wishlists/${ids.wishlist}`;
    let state = json(await app.inject({ url, headers }));
    const added = await app.inject({
      method: "POST",
      url: `${url}/items`,
      headers,
      payload: {
        expectedRevision: state.revision,
        expectedCatalogReview: state.catalogReview,
        oracleId: ids.oracle2,
        quantity: 2,
      },
    });
    expect(added.statusCode, added.body).toBe(200);
    state = json(added);
    const item = state.items[0];
    const got = (body: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: `${url}/items/${item.itemId}/got`,
        headers,
        payload: {
          expectedRevision: state.revision,
          expectedCatalogReview: state.catalogReview,
          quantity: 1,
          printingId: ids.printing2,
          finish: "nonfoil",
          binder: { collectionId: ids.binder, expectedActiveSnapshotId: ids.binderHead },
          ...body,
        },
      });
    const refusals = [
      [
        409,
        "A binder changed in another window. Try again.",
        await got({
          binder: { collectionId: ids.binder, expectedActiveSnapshotId: "60000000-0000-4000-8000-0000000000ff" },
        }),
      ],
      [
        404,
        "That binder does not exist any more.",
        await got({
          binder: { collectionId: "60000000-0000-4000-8000-0000000000fe", expectedActiveSnapshotId: ids.binderHead },
        }),
      ],
      [400, "This wishlist only wants 2 of that card.", await got({ quantity: 3 })],
    ] as const;
    for (const [status, message, response] of refusals) {
      expect(response.statusCode, response.body).toBe(status);
      expect(json(response).error).toBe(message);
      expect(json(await app.inject({ url, headers }))).toEqual(state);
    }
    const binder = await app.inject({ url: `/api/collection/named/collections/${ids.binder}?limit=60`, headers });
    expect(binder.statusCode, binder.body).toBe(200);
    expect(json(binder)).toMatchObject({ totalQuantity: 0, items: [] });
    expect(leases.acquired).toBe(leases.released);
  });
});
