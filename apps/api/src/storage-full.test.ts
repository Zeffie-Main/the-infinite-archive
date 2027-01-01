import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DatabaseConnection, migrateDatabase, openDatabase } from "@mtg-tool/data";
import { normalizeCatalogName } from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { withFullDisk } from "../../../packages/data/src/full-disk-fixture.js";
import { buildApp, registerStorageFullErrorHandler } from "./app.js";
import { registerCollectionRoutes } from "./routes/collection.js";
import { isStorageFullError, STORAGE_FULL_RESPONSE } from "./routes/shared.js";
import { registerWishlistRoutes } from "./routes/wishlist.js";

const ids = {
  wishlist: "00000000-0000-4000-8000-000000000001",
  oracle1: "40000000-0000-4000-8000-000000000001",
  oracle2: "40000000-0000-4000-8000-000000000002",
  printing1: "50000000-0000-4000-8000-000000000001",
  printing2: "50000000-0000-4000-8000-000000000002",
} as const;
const fillerOracleIds = Array.from(
  { length: 120 },
  (_, index) => `40000000-0000-4000-8000-${(0x100 + index).toString(16).padStart(12, "0")}`,
);
const csv =
  "quantity,name,scryfall_id,finish\n" +
  Array.from({ length: 300 }, () => `1,Fixture Commander,${ids.printing1},nonfoil`).join("\n") +
  "\n";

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
  const insertOracle = connection.sqlite.prepare(
    "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?,?,'normal','[]',1,'snap')",
  );
  for (const oracleId of fillerOracleIds) insertOracle.run(oracleId, "F".repeat(500));
  const insertAlias = connection.sqlite.prepare(
    "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, 'snap')",
  );
  for (const [oracleId, name] of [
    [ids.oracle1, "Fixture Commander"],
    [ids.oracle2, "Fixture Spell"],
  ] as const)
    insertAlias.run(oracleId, name, normalizeCatalogName(name));
}

const temporaryDirectories: string[] = [];
const apps: FastifyInstance[] = [];
const connections: DatabaseConnection[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const connection of connections.splice(0)) if (connection.sqlite.open) connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-storage-full-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** The two single-file routes as the live app registers them, with the app's real error handler. */
async function startRoutes() {
  const connection = openDatabase(join(await temporaryDirectory(), "store.sqlite"));
  connections.push(connection);
  migrateDatabase(connection);
  seed(connection);
  const app = Fastify({ logger: false });
  apps.push(app);
  registerStorageFullErrorHandler(app);
  const now = () => new Date("2026-12-01T15:00:00.000Z");
  registerCollectionRoutes(app, { catalog: connection, now });
  registerWishlistRoutes(app, { catalog: connection, now });
  return { app, connection };
}

function rowCount(connection: DatabaseConnection, table: string): number {
  return connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
}

function collectionState(connection: DatabaseConnection) {
  const rows = (table: string) => connection.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  return {
    counts: {
      snapshots: rowCount(connection, "collection_snapshots"),
      snapshotLots: rowCount(connection, "collection_snapshot_lots"),
      lots: rowCount(connection, "inventory_lots"),
      batches: rowCount(connection, "import_batches"),
      importRows: rowCount(connection, "import_rows"),
      heads: rowCount(connection, "collection_source_heads"),
    },
    contentSha256: createHash("sha256")
      .update(
        JSON.stringify({
          snapshots: rows("collection_snapshots"),
          snapshotLots: rows("collection_snapshot_lots"),
          lots: rows("inventory_lots"),
          heads: rows("collection_source_heads"),
        }),
      )
      .digest("hex"),
  };
}

function wishlistState(connection: DatabaseConnection) {
  return {
    revision: connection.sqlite.prepare("SELECT revision FROM wishlists").pluck().get(),
    items: connection.sqlite.prepare("SELECT * FROM wishlist_items ORDER BY id").all(),
  };
}

async function previewCollection(app: FastifyInstance) {
  const response = await app.inject({ method: "POST", url: "/api/collection/import/preview", payload: { csv } });
  expect(response.statusCode, response.body).toBe(200);
  // The preview echoes the review but not the source file; apply needs both.
  return { csv, acknowledgeWarnings: true, ...response.json() };
}

describe("a full disk stops writes cleanly", () => {
  it("answers 507 for a collection import apply and keeps every collection row unchanged", async () => {
    const { app, connection } = await startRoutes();
    const reviewed = await previewCollection(app);
    const before = collectionState(connection);
    const response = await withFullDisk(connection.sqlite, () =>
      app.inject({ method: "POST", url: "/api/collection/import/apply", payload: reviewed }),
    );
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(collectionState(connection)).toEqual(before);
  });

  it("answers 507 for a wishlist add and keeps the wishlist rows unchanged", async () => {
    const { app, connection } = await startRoutes();
    let before = wishlistState(connection);
    let response: Awaited<ReturnType<FastifyInstance["inject"]>> | undefined;
    response = await withFullDisk(connection.sqlite, async () => {
      let revision = 0;
      for (const oracleId of fillerOracleIds) {
        before = wishlistState(connection);
        const added = await app.inject({
          method: "POST",
          url: `/api/wishlists/${ids.wishlist}/items`,
          payload: { expectedRevision: revision, oracleId, quantity: 1 },
        });
        if (added.statusCode !== 200) return added;
        revision = added.json().revision;
      }
      return undefined;
    });
    expect(response?.statusCode, response?.body).toBe(507);
    expect(response?.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(wishlistState(connection)).toEqual(before);
  });

  it("keeps today's status and message for non-disk failures on both routes", async () => {
    const { app } = await startRoutes();
    const reviewed = await previewCollection(app);
    const collection = await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      payload: { ...reviewed, contentSha256: "0".repeat(64) },
    });
    expect(collection.statusCode, collection.body).toBe(409);
    expect(collection.json()).toEqual({ error: "The selected file changed after preview; review it again" });
    const wishlist = await app.inject({
      method: "POST",
      url: `/api/wishlists/${ids.wishlist}/items`,
      payload: { expectedRevision: 5, oracleId: ids.oracle2, quantity: 1 },
    });
    expect(wishlist.statusCode, wishlist.body).toBe(409);
    expect(wishlist.json()).toEqual({
      error: "The wishlist changed after it was read. Reload it and try again.",
    });
  });

  it("registers the 507 answer in the built app without changing other errors", async () => {
    const directory = await temporaryDirectory();
    const app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: join(directory, "built.sqlite"),
      imageCacheDirectory: false,
    });
    apps.push(app);
    app.get("/test/disk-full", async () => {
      throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    });
    app.get("/test/other", async () => {
      throw new Error("plain failure");
    });
    const full = await app.inject({ url: "/test/disk-full" });
    expect(full.statusCode, full.body).toBe(507);
    expect(full.json()).toEqual(STORAGE_FULL_RESPONSE);
    const other = await app.inject({ url: "/test/other" });
    expect(other.statusCode).toBe(500);
    expect(other.json()).toMatchObject({ statusCode: 500, error: "Internal Server Error", message: "plain failure" });
  });
});

describe("isStorageFullError", () => {
  it("recognizes SQLite and filesystem codes plus the driver's message, and nothing else", () => {
    expect(isStorageFullError(Object.assign(new Error("x"), { code: "SQLITE_FULL" }))).toBe(true);
    expect(isStorageFullError(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(true);
    expect(isStorageFullError(new Error("database or disk is full"))).toBe(true);
    expect(isStorageFullError(Object.assign(new Error("x"), { code: "SQLITE_BUSY" }))).toBe(false);
    expect(isStorageFullError(new Error("disk I/O error"))).toBe(false);
    expect(isStorageFullError("database or disk is full")).toBe(false);
    expect(isStorageFullError(undefined)).toBe(false);
  });
});
