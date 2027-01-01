import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendDeckVersion,
  buildPreconCopyDocument,
  createDeck,
  createEmptyNamedCollection,
  loadPreconDirectory,
  installNamedCollectionSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";

const host = "127.0.0.1:4310";
const printingId = "20000000-0000-4000-8000-000000000001";
const oracleId = "10000000-0000-4000-8000-000000000001";
const snapshotId = "30000000-0000-4000-8000-000000000001";
const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const imageSha = createHash("sha256").update(imageBytes).digest("hex");
const fixtureRoots: string[] = [];
let app: FastifyInstance;

async function seedCatalog() {
  const root = await mkdtemp(join(tmpdir(), "mtg-media-cache-route-"));
  fixtureRoots.push(root);
  const databasePath = join(root, "catalog.sqlite");
  const catalog = openDatabase(databasePath);
  try {
    migrateDatabase(catalog);
    catalog.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshotId}', 'scryfall',
      'all_cards', '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
    catalog.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Fixture Card', 'normal', '[]', 1, ?)",
      )
      .run(oracleId, snapshotId);
    catalog.sqlite
      .prepare(
        "INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id) VALUES (?, ?, 'known', 'Fixture Card', 'tst', 'Test Fixture Set', '1', 'en', '2026-01-01', 'known', '[\"paper\"]', 1, ?)",
      )
      .run(printingId, oracleId, snapshotId);
    const image = catalog.sqlite.prepare(`INSERT INTO printing_images (printing_id, face_index, image_status,
      small_uri, small_uri_state, normal_uri, normal_uri_state, source_snapshot_id)
      VALUES (?, ?, 'highres_scan', ?, 'known', ?, 'known', ?)`);
    image.run(
      printingId,
      -1,
      "https://cards.scryfall.io/small/fixture.jpg",
      "https://cards.scryfall.io/normal/fixture.jpg",
      snapshotId,
    );
    image.run(
      printingId,
      1,
      "https://cards.scryfall.io/small/broken.jpg",
      "https://cards.scryfall.io/normal/broken.jpg",
      snapshotId,
    );
  } finally {
    catalog.close();
  }
  return { root, databasePath };
}

beforeEach(async () => {
  const { root, databasePath } = await seedCatalog();
  app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: databasePath,
    imageCacheDirectory: join(root, "images"),
    imageFetcher: (async (input: string | URL | Request) => {
      if (String(input).includes("broken")) return new Response("", { status: 503 });
      return new Response(imageBytes, { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as typeof fetch,
  });
});

afterEach(async () => {
  await app.close();
  await Promise.all(fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("card image cache policy (#1320)", () => {
  it("serves a successful image with the sha ETag and revalidates it with a 304", async () => {
    const first = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/normal`,
      headers: { host },
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers.etag).toBe(`"${imageSha}"`);
    expect(first.headers["x-mtg-tool-image-sha256"]).toBe(imageSha);

    const second = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/normal`,
      headers: { host, "if-none-match": `W/"${imageSha}", "other"` },
    });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
    expect(second.headers["cache-control"]).toBe("private, no-cache");
    expect(second.headers.etag).toBe(`"${imageSha}"`);

    // A changed image has a new sha, so the old validator must fetch fresh bytes.
    const changed = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/normal`,
      headers: { host, "if-none-match": `"${"b".repeat(64)}"` },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).toBe(`"${imageSha}"`);
  });

  it("keeps no-store on image errors and every other API response", async () => {
    const missing = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/9/normal`,
      headers: { host },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");

    const providerFailure = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/1/normal`,
      headers: { host },
    });
    expect(providerFailure.statusCode).toBe(502);
    expect(providerFailure.headers["cache-control"]).toBe("no-store");

    const invalid = await app.inject({
      method: "GET",
      url: `/api/images/${printingId}/-1/huge`,
      headers: { host },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.headers["cache-control"]).toBe("no-store");

    const health = await app.inject({ method: "GET", url: "/api/health", headers: { host } });
    expect(health.statusCode).toBe(200);
    expect(health.headers["cache-control"]).toBe("no-store");
  });
});

describe("set symbol miss memory (#1331)", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';

  it("answers a known-missing code without another provider attempt, and keeps real failures retryable", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-media-cache-symbols-"));
    fixtureRoots.push(root);
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const uri = String(input);
      if (uri.includes("/cmr.svg?")) return new Response(svg, { headers: { "content-type": "image/svg+xml" } });
      if (uri.includes("/err.svg?")) return new Response("", { status: 503 });
      return new Response("", { status: 404 });
    });
    const symbols = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: join(root, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    try {
      const missing = await symbols.inject({ method: "GET", url: "/api/set-symbols/zzz", headers: { host } });
      expect(missing.statusCode).toBe(204);
      expect(missing.headers["x-mtg-tool-set-symbol"]).toBe("missing");
      expect(missing.headers["cache-control"]).toBe("no-store");
      expect(fetcher).toHaveBeenCalledTimes(1);

      const started = performance.now();
      const repeated = await symbols.inject({
        method: "GET",
        url: "/api/set-symbols/zzz",
        headers: { host },
      });
      const elapsed = performance.now() - started;
      expect(repeated.statusCode).toBe(204);
      expect(repeated.body).toBe("");
      expect(repeated.headers["x-mtg-tool-set-symbol"]).toBe("missing");
      expect(repeated.headers["cache-control"]).toBe("no-store");
      // No provider round trip: the answer comes from the route's miss memory.
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(50);

      const loaded = await symbols.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host } });
      expect(loaded.statusCode).toBe(200);
      await symbols.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host } });
      // A successful symbol still uses the disk cache: one provider request.
      expect(fetcher).toHaveBeenCalledTimes(2);

      const failed = await symbols.inject({ method: "GET", url: "/api/set-symbols/err", headers: { host } });
      expect(failed.statusCode).toBe(502);
      const failedAgain = await symbols.inject({ method: "GET", url: "/api/set-symbols/err", headers: { host } });
      expect(failedAgain.statusCode).toBe(502);
      // A 502 is not a definitive miss, so the next open may retry it.
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      await symbols.close();
    }
  });

  it("serves a symbol cached after a 404 instead of the remembered miss", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-media-cache-symbols-"));
    fixtureRoots.push(root);
    const open = (fetcher: typeof fetch) =>
      buildApp({
        serveWeb: false,
        catalogDatabasePath: false,
        imageCacheDirectory: join(root, "media"),
        imageFetcher: fetcher,
      });
    const down = vi.fn(async () => new Response("", { status: 404 }));
    const up = vi.fn(async () => new Response(svg, { headers: { "content-type": "image/svg+xml" } }));
    const first = await open(down as unknown as typeof fetch);
    const second = await open(up as unknown as typeof fetch);
    try {
      const missing = await first.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host } });
      expect(missing.statusCode).toBe(204);
      expect((await second.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host } })).statusCode).toBe(
        200,
      );
      // The first app remembered the miss, yet the warmed cache wins and no provider call is made.
      const served = await first.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host } });
      expect(served.statusCode).toBe(200);
      expect(down).toHaveBeenCalledTimes(1);
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("offline picture removal", () => {
  const removalPrintings = [1, 2, 3, 4, 5].map((index) => `20000000-0000-4000-8000-00000000000${index}`);
  const [deckPrinting, binderOnlyPrinting, sharedPrinting, mainPrinting, unusedPrinting] = removalPrintings;

  async function buildRemovalApp(options: { fetcher?: typeof fetch } = {}) {
    const root = await mkdtemp(join(tmpdir(), "mtg-media-remove-route-"));
    fixtureRoots.push(root);
    const databasePath = join(root, "catalog.sqlite");
    const catalog = openDatabase(databasePath);
    let binderA!: ReturnType<typeof createEmptyNamedCollection>;
    let binderB!: ReturnType<typeof createEmptyNamedCollection>;
    let snapshotA!: string;
    let snapshotB!: string;
    try {
      migrateDatabase(catalog);
      catalog.sqlite.pragma("recursive_triggers = ON");
      catalog.sqlite.exec(`
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
        VALUES ('${snapshotId}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known', NULL,
          '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${oracleId}', 'Fixture Card', 'normal', '[]', 1, '${snapshotId}');
      `);
      const insertPrinting = catalog.sqlite.prepare(`
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'known', ?, 'tst', 'Test Fixture Set', ?, 'en', '2026-01-01', 'known', '["paper"]', 1, ?)
      `);
      const insertImage = catalog.sqlite.prepare(`
        INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
          small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id)
        VALUES (?, -1, 'highres_scan', ?, 'known', NULL, NULL, 'unknown', 'scryfall-missing', ?)
      `);
      for (const [index, printing] of removalPrintings.entries()) {
        insertPrinting.run(printing, oracleId, `Fixture Card ${index + 1}`, String(index + 1), snapshotId);
        catalog.sqlite
          .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
          .run(printing);
        insertImage.run(printing, `https://cards.scryfall.io/small/fixture-${index + 1}.jpg`, snapshotId);
      }
      const createdAt = "2026-09-12T12:00:00.000Z";
      catalog.sqlite
        .transaction(() => {
          catalog.sqlite.exec(`
          CREATE TABLE IF NOT EXISTS catalog_reference_control(
            id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
          );
          INSERT OR IGNORE INTO catalog_reference_control VALUES (1, 0, 'healthy');
        `);
          installNamedCollectionSchema(catalog.sqlite);
          const binderAId = randomUUID();
          const binderBId = randomUUID();
          snapshotA = randomUUID();
          snapshotB = randomUUID();
          binderA = createEmptyNamedCollection(catalog.sqlite, {
            collectionId: binderAId,
            sourceNamespace: `collection-${binderAId}`,
            snapshotId: snapshotA,
            displayName: "Binder A",
            createdAt,
          });
          binderB = createEmptyNamedCollection(catalog.sqlite, {
            collectionId: binderBId,
            sourceNamespace: `collection-${binderBId}`,
            snapshotId: snapshotB,
            displayName: "Binder B",
            createdAt,
          });
        })
        .immediate();
      const mainSnapshotId = randomUUID();
      catalog.sqlite
        .prepare(
          "INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at) VALUES ('primary-collection', 'manual', ?, ?)",
        )
        .run(createdAt, createdAt);
      catalog.sqlite
        .prepare(
          "INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at) VALUES (?, 'primary-collection', NULL, NULL, 'manual-edit', ?)",
        )
        .run(mainSnapshotId, createdAt);
      catalog.sqlite
        .prepare(
          "INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES ('primary-collection', ?)",
        )
        .run(mainSnapshotId);
      const addLot = (sourceNamespace: string, snapshot: string, printingId: string) => {
        const lotId = randomUUID();
        catalog.sqlite
          .prepare(
            `INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
              source_kind, source_namespace, created_at)
             VALUES (?, NULL, ?, NULL, 'near-mint', NULL, 1, 'manual', ?, ?)`,
          )
          .run(lotId, printingId, sourceNamespace, createdAt);
        catalog.sqlite
          .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
          .run(snapshot, lotId);
      };
      addLot(binderA.sourceNamespace, snapshotA, binderOnlyPrinting);
      addLot(binderA.sourceNamespace, snapshotA, sharedPrinting);
      addLot(binderB.sourceNamespace, snapshotB, sharedPrinting);
      addLot("primary-collection", mainSnapshotId, mainPrinting);
    } finally {
      catalog.close();
    }
    const app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(root, "images"),
      imageFetcher:
        options.fetcher ??
        ((async () =>
          new Response(imageBytes, { status: 200, headers: { "content-type": "image/jpeg" } })) as typeof fetch),
    });
    const health = await app.inject({ url: "/api/health", headers: { host } });
    const writeToken = health.json().writeToken as string;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": writeToken,
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: {
        title: "Deck",
        initialEntry: {
          entryId: randomUUID(),
          name: "Fixture Card",
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId },
          printing: {
            state: "printing",
            printingId: deckPrinting,
            finish: { state: "exact", value: "nonfoil" },
          },
        },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    return {
      app,
      root,
      databasePath,
      headers,
      binderA,
      binderB,
      writeToken,
    };
  }

  async function storeImages(instance: FastifyInstance, printingIds: string[]) {
    for (const printing of printingIds) {
      const stored = await instance.inject({
        url: `/api/images/${printing}/-1/small`,
        headers: { host },
      });
      expect(stored.statusCode, stored.body).toBe(200);
      expect(stored.headers["x-mtg-tool-image-cache"]).toBe("stored");
    }
  }

  async function cached(instance: FastifyInstance, printing: string) {
    const response = await instance.inject({ url: `/api/images/${printing}/-1/small`, headers: { host } });
    expect(response.statusCode, response.body).toBe(200);
    return response.headers["x-mtg-tool-image-cache"];
  }

  it("removes a set while keeping pictures a deck, a binder or the main collection uses", async () => {
    const fixture = await buildRemovalApp();
    try {
      await storeImages(fixture.app, removalPrintings);
      const removed = await fixture.app.inject({
        method: "POST",
        url: "/api/media/remove",
        headers: fixture.headers,
        payload: { kind: "set", setCode: "tst" },
      });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.headers["cache-control"]).toBe("no-store");
      expect(removed.json()).toEqual({ removed: 1, bytes: imageBytes.length, kept: 4 });
      for (const kept of [deckPrinting, binderOnlyPrinting, sharedPrinting, mainPrinting]) {
        expect(await cached(fixture.app, kept!)).toBe("hit");
      }
      expect(await cached(fixture.app, unusedPrinting!)).toBe("stored");
    } finally {
      await fixture.app.close();
    }
  });

  it("removes a binder's own picture and keeps what another binder still uses", async () => {
    const fixture = await buildRemovalApp();
    try {
      await storeImages(fixture.app, [binderOnlyPrinting!, sharedPrinting!]);
      const removed = await fixture.app.inject({
        method: "POST",
        url: "/api/media/remove",
        headers: fixture.headers,
        payload: { collectionId: fixture.binderA.id },
      });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json()).toEqual({ removed: 1, bytes: imageBytes.length, kept: 1 });
      expect(await cached(fixture.app, sharedPrinting!)).toBe("hit");
      expect(await cached(fixture.app, binderOnlyPrinting!)).toBe("stored");
    } finally {
      await fixture.app.close();
    }
  });

  it("refuses while a save runs and deletes nothing", async () => {
    let block = false;
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      if (block) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return Promise.resolve(new Response(imageBytes, { status: 200, headers: { "content-type": "image/jpeg" } }));
    });
    const fixture = await buildRemovalApp({ fetcher: fetcher as unknown as typeof fetch });
    try {
      await storeImages(fixture.app, [unusedPrinting!]);
      block = true;
      const save = await fixture.app.inject({
        method: "POST",
        url: "/api/media/hydrate/collection",
        headers: fixture.headers,
        payload: { kind: "set", setCode: "tst" },
      });
      expect(save.statusCode, save.body).toBe(202);
      const refused = await fixture.app.inject({
        method: "POST",
        url: "/api/media/remove",
        headers: fixture.headers,
        payload: { kind: "set", setCode: "tst" },
      });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual({ error: "Pictures are being saved. Stop that first." });
      expect(await cached(fixture.app, unusedPrinting!)).toBe("hit");
      await fixture.app.inject({
        method: "POST",
        url: "/api/media/hydrate/collection/cancel",
        headers: fixture.headers,
        payload: {},
      });
    } finally {
      await fixture.app.close();
    }
  });

  it("rejects a bad selection and a request without the write token", async () => {
    const fixture = await buildRemovalApp();
    try {
      await storeImages(fixture.app, [unusedPrinting!]);
      for (const payload of [{ kind: "other" }, { kind: "set" }, { kind: "set", setCode: "tst", extra: 1 }]) {
        const invalid = await fixture.app.inject({
          method: "POST",
          url: "/api/media/remove",
          headers: fixture.headers,
          payload,
        });
        expect(invalid.statusCode, invalid.body).toBe(400);
      }
      const noToken = await fixture.app.inject({
        method: "POST",
        url: "/api/media/remove",
        headers: { host, origin: `http://${host}`, "content-type": "application/json" },
        payload: { kind: "set", setCode: "tst" },
      });
      expect(noToken.statusCode, noToken.body).toBe(403);
      expect(await cached(fixture.app, unusedPrinting!)).toBe("hit");
    } finally {
      await fixture.app.close();
    }
  });

  it("deletes nothing when the deck and binder reads fail", async () => {
    const fixture = await buildRemovalApp();
    try {
      await storeImages(fixture.app, [unusedPrinting!]);
      const writer = openDatabase(fixture.databasePath);
      try {
        writer.sqlite.exec("DROP TABLE collection_source_heads");
      } finally {
        writer.close();
      }
      const refused = await fixture.app.inject({
        method: "POST",
        url: "/api/media/remove",
        headers: fixture.headers,
        payload: { kind: "set", setCode: "tst" },
      });
      expect(refused.statusCode, refused.body).toBe(503);
      expect(refused.json()).toEqual({ error: "Could not check which pictures your decks and binders use." });
      expect(await cached(fixture.app, unusedPrinting!)).toBe("hit");
    } finally {
      await fixture.app.close();
    }
  });
});

describe("offline picture selection", () => {
  const estimate = (query: string) => app.inject({ url: "/api/media/estimate?" + query, headers: { host } });
  it("rejects ambiguous or unknown choices without falling back to Main", async () => {
    for (const query of [
      "kind=decks&kind=set",
      "kind=set&setCode=tst&setCode=tst",
      "kind=set",
      "kind=other",
      "kind=decks&extra=1",
      "collectionId=bad",
    ]) {
      expect((await estimate(query)).statusCode, query).toBe(400);
    }
    expect((await estimate("kind=set&setCode=absent")).statusCode).toBe(404);
    expect((await estimate("collectionId=" + randomUUID())).statusCode).toBe(503);
    expect((await estimate("")).json()).toEqual({ missing: 0 });
    expect((await estimate("kind=decks")).json()).toEqual({ missing: 0 });
  });

  it("estimates without downloading, checks the write token and starts the selected set", async () => {
    const query = "kind=set&setCode=TST";
    const before = await estimate(query);
    expect(before.headers["cache-control"]).toBe("no-store");
    expect(before.json()).toEqual({ missing: 4 });
    const hit = await app.inject({ url: `/api/images/${printingId}/-1/normal`, headers: { host } });
    expect(hit.headers["x-mtg-tool-image-cache"]).toBe("stored");
    expect((await estimate(query)).json()).toEqual({ missing: 3, estimatedBytes: 3 * imageBytes.length });
    const url = "/api/media/hydrate/collection";
    const payload = { kind: "set", setCode: "tst" };
    const headers = { host, origin: `http://${host}` };
    expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(403);
    const token = (await app.inject({ url: "/api/health", headers })).json().writeToken;
    const start = (body: object) =>
      app.inject({ method: "POST", url, headers: { ...headers, "x-mtg-tool-write-token": token }, payload: body });
    expect((await start({ ...payload, setCode: "absent" })).statusCode).toBe(404);
    expect((await start({ ...payload, collectionId: randomUUID() })).statusCode).toBe(400);
    const response = await start(payload);
    expect(response.statusCode).toBe(202);
    expect(response.json().hydrate.target.displayName).toBe("TST");
  });

  it("uses the configured precons and only active saved deck revisions", async () => {
    const { root, databasePath } = await seedCatalog();
    const path = join(root, "precons.json");
    const card = { name: "Fixture Card", setCode: "TST", number: "1", count: 1, scryfallId: printingId };
    await writeFile(
      path,
      JSON.stringify({
        source: {
          name: "MTGJSON",
          url: "https://mtgjson.com/api/v5/DeckList.json",
          version: "fixture",
          date: "2026-01-02",
          licence: "MIT",
          attribution: "fixture",
          sha256: "a".repeat(64),
          dedupeRule: "fixture",
        },
        precons: [
          {
            id: "test",
            name: "Test",
            setCode: "TST",
            releaseDate: "2026-01-02",
            type: "Commander Deck",
            commanders: [card],
            mainBoard: [card],
          },
        ],
      }),
    );
    const db = openDatabase(databasePath);
    try {
      const token = randomUUID();
      db.sqlite
        .prepare(`INSERT INTO printings (printing_id,oracle_id,oracle_id_state,oracle_id_reason,name,set_code,set_name,collector_number,language,released_at,released_at_state,games_json,schema_version,source_snapshot_id)
        VALUES (?,NULL,'unknown','not-provided','Token','ttst','Tokens','2','en','2026-01-01','known','["paper"]',1,?)`)
        .run(token, snapshotId);
      db.sqlite
        .prepare(`INSERT INTO printing_images (printing_id,face_index,image_status,small_uri,small_uri_state,normal_uri,normal_uri_state,source_snapshot_id)
        VALUES (?,-1,'highres_scan','https://cards.scryfall.io/small/token.jpg','known','https://cards.scryfall.io/normal/token.jpg','known',?)`)
        .run(token, snapshotId);
      db.sqlite
        .prepare(`INSERT INTO card_relations (source_printing_id,related_scryfall_id,related_printing_id,component,related_name,related_normalized_name,related_type_line,resolution_state,source_snapshot_id)
        VALUES (?,?,?,'token','Token','token','Token Creature','resolved',?)`)
        .run(printingId, token, token, snapshotId);
      const precon = loadPreconDirectory(path).detail(db, "test")!;
      const { document } = buildPreconCopyDocument(
        precon,
        {
          deckId: randomUUID(),
          versionId: randomUUID(),
          createdAt: "2026-01-02T00:00:00.000Z",
          createEntryId: randomUUID,
          createUnresolvedId: randomUUID,
        },
        () => false,
      );
      db.sqlite.transaction(() => installNamedCollectionSchema(db.sqlite))();
      createDeck(db, document);
      const active = await buildApp({
        serveWeb: false,
        catalogDatabasePath: databasePath,
        imageCacheDirectory: join(root, "images"),
        imageFetcher: vi.fn(),
      });
      try {
        expect((await active.inject({ url: "/api/media/estimate?kind=decks", headers: { host } })).json()).toEqual({
          missing: 6,
        });
        expect(
          (await active.inject({ url: "/api/media/estimate?collectionId=" + randomUUID(), headers: { host } }))
            .statusCode,
        ).toBe(404);
      } finally {
        await active.close();
      }
      appendDeckVersion(
        db,
        {
          ...document,
          version: {
            ...document.version,
            revision: 2,
            versionId: randomUUID() as typeof document.version.versionId,
            previousVersionId: document.version.versionId,
            entries: [],
          },
        },
        document.version.versionId,
      );
    } finally {
      db.close();
    }
    const server = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      preconProjectionPath: path,
      imageCacheDirectory: join(root, "images"),
      imageFetcher: vi.fn(),
    });
    try {
      const count = async (kind: string) =>
        (await server.inject({ url: "/api/media/estimate?kind=" + kind, headers: { host } })).json();
      expect(await count("precons")).toEqual({ missing: 6 });
      expect(await count("decks")).toEqual({ missing: 0 });
    } finally {
      await server.close();
    }
  });
});
