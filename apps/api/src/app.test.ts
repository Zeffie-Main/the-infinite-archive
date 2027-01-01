import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogRefreshReport,
  CURRENT_SCHEMA_VERSION,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  MAX_SET_SYMBOL_BYTES,
  migrateDatabase,
  migrateSchema15Fixture,
  normalizeScryfallCommanderCatalogFacts,
  openDatabase,
  PrintingImageCache,
} from "@mtg-tool/data";
import { type CatalogRefreshProgress, catalogStatusResponseSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApplicationReaderFixture } from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { buildApp } from "./app.js";

let app: FastifyInstance | undefined;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("local service boundary", () => {
  it("reports health for a loopback host and origin", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const response = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "127.0.0.1:4310", origin: "http://localhost:4311" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      service: "mtg-tool",
      status: "ok",
      writeToken: expect.any(String),
    });
  });

  it("guards bulk binder writes and admits a 20,000-lot JSON body", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken as string;
    const headers = { host, origin, "x-mtg-tool-write-token": token };
    const url = `/api/collection/named/collections/${randomUUID()}/lots/bulk`;
    const expectedActiveSnapshotId = randomUUID();
    const payload = {
      action: "remove",
      lots: Array.from({ length: 20_000 }, () => ({ lotId: randomUUID(), quantity: 1, expectedActiveSnapshotId })),
    };
    const requests = [
      { headers: { ...headers, host: "example.com" }, status: 403 },
      { headers: { ...headers, origin: "https://example.com" }, status: 403 },
      { headers: { host, origin }, status: 403 },
      { headers: { ...headers, "content-type": "text/plain" }, status: 415 },
      { headers, suffix: "?test=1&test=2", status: 400 },
      { headers, status: 503 },
    ];
    for (const entry of requests) {
      const response = await app.inject({
        method: "POST",
        url: url + (entry.suffix ?? ""),
        headers: entry.headers,
        payload,
      });
      expect(response.statusCode, response.body).toBe(entry.status);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it("keeps both binder merge endpoints behind the loopback guards", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = "http://localhost:4311";
    const health = await app.inject({ url: "/api/health", headers: { host } });
    const headers = { host, origin, "x-mtg-tool-write-token": health.json().writeToken as string };
    const id = randomUUID();
    const preview = `/api/collection/named/merge/preview?sourceId=${id}&destinationId=${randomUUID()}`;
    const apply = "/api/collection/named/merge/apply";
    for (const [response, status] of [
      [await app.inject({ url: preview, headers: { host: "example.com" } }), 403],
      [await app.inject({ url: preview, headers: { host, origin: "https://example.com" } }), 403],
      [await app.inject({ url: `${preview}&sourceId=${id}`, headers }), 400],
      [await app.inject({ url: preview, headers }), 503],
      [await app.inject({ method: "POST", url: apply, headers: { host }, payload: {} }), 403],
      [await app.inject({ method: "POST", url: apply, headers: { host, origin }, payload: {} }), 403],
      [
        await app.inject({
          method: "POST",
          url: apply,
          headers: { ...headers, "content-type": "text/plain" },
          payload: "{}",
        }),
        415,
      ],
      [await app.inject({ method: "POST", url: apply, headers, payload: {} }), 400],
    ] as const) {
      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it("keeps binder card transfers behind the loopback guards", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = "http://localhost:4311";
    const health = await app.inject({ url: "/api/health", headers: { host } });
    const headers = { host, origin, "x-mtg-tool-write-token": health.json().writeToken as string };
    const url = `/api/collection/named/collections/${randomUUID()}/lots/${randomUUID()}/transfer`;
    const payload = { action: "remove", quantity: 1, expectedActiveSnapshotId: randomUUID() };
    for (const [requestHeaders, status] of [
      [{ host, origin }, 403],
      [{ ...headers, origin: "https://example.com" }, 403],
      [headers, 503],
    ] as const) {
      const response = await app.inject({ method: "POST", url, payload, headers: requestHeaders });
      expect(response.statusCode, response.body).toBe(status);
    }
  });

  it("keeps adding a card to a binder behind the loopback guards", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = "http://localhost:4311";
    const health = await app.inject({ url: "/api/health", headers: { host } });
    const headers = { host, origin, "x-mtg-tool-write-token": health.json().writeToken as string };
    const url = `/api/collection/named/collections/${randomUUID()}/cards`;
    const payload = { expectedActiveSnapshotId: randomUUID(), printingId: randomUUID(), finish: "foil", quantity: 1 };
    for (const [requestHeaders, status] of [
      [{ host, origin }, 403],
      [{ ...headers, host: "example.com" }, 403],
      [{ ...headers, origin: "https://example.com" }, 403],
      [headers, 503],
    ] as const) {
      const response = await app.inject({ method: "POST", url, payload, headers: requestHeaders });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it("keeps binder lot correction and undo behind the loopback guards", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = "http://localhost:4311";
    const health = await app.inject({ url: "/api/health", headers: { host } });
    const headers = { host, origin, "x-mtg-tool-write-token": health.json().writeToken as string };
    const correction = `/api/collection/named/collections/${randomUUID()}/lots/${randomUUID()}/correction`;
    const undo = `/api/collection/named/collections/${randomUUID()}/undo`;
    const body = { printingId: randomUUID(), finish: "foil", expectedActiveSnapshotId: randomUUID() };
    for (const [response, status] of [
      [await app.inject({ method: "POST", url: correction, payload: body, headers: { host } }), 403],
      [
        await app.inject({
          method: "POST",
          url: correction,
          payload: body,
          headers: { host, origin: "https://example.com" },
        }),
        403,
      ],
      [await app.inject({ method: "POST", url: correction, payload: body, headers: { host, origin } }), 403],
      [
        await app.inject({
          method: "POST",
          url: correction,
          payload: body,
          headers: { ...headers, "content-type": "text/plain" },
        }),
        415,
      ],
      [await app.inject({ method: "POST", url: correction, payload: body, headers }), 503],
      [
        await app.inject({
          method: "POST",
          url: undo,
          payload: { expectedActiveSnapshotId: randomUUID() },
          headers: { host },
        }),
        403,
      ],
      [
        await app.inject({
          method: "POST",
          url: undo,
          payload: { expectedActiveSnapshotId: randomUUID() },
          headers,
        }),
        503,
      ],
    ] as const) {
      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it("sends anti-framing, CSP and nosniff headers on success and error responses", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = { host: "127.0.0.1:4310" };
    for (const response of [
      await app.inject({ method: "GET", url: "/api/health", headers: host }),
      await app.inject({ method: "GET", url: "/api/does-not-exist", headers: host }),
      await app.inject({ method: "GET", url: "/api/health", headers: { host: "example.com" } }),
    ]) {
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["x-frame-options"]).toBe("DENY");
      expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    }
  });

  it("sets no-store for an encoded API address and keeps successful image caching", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-encoded-api-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: async () => new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }),
    });
    const headers = { host: "127.0.0.1:4310" };

    const encoded = await app.inject({ method: "GET", url: "/%61pi/health", headers });
    expect(encoded.statusCode).toBe(200);
    expect(encoded.headers["cache-control"]).toBe("no-store");

    const image = await app.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers,
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers["cache-control"]).toBe("private, no-cache");
  });

  it("sets no-store on the 414 reply for a too-long address parameter", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const response = await app.inject({
      method: "GET",
      url: `/api/set-symbols/${"A".repeat(200)}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(response.statusCode).toBe(414);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it.each([
    { headers: { host: "example.com" }, reason: "host" },
    { headers: { host: "localhost:4310", origin: "https://example.com" }, reason: "origin" },
  ])("rejects a non-loopback $reason", async ({ headers }) => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const response = await app.inject({ method: "GET", url: "/api/health", headers });
    expect(response.statusCode).toBe(403);
  });

  it("logs an unexpected named-collection error and still answers the generic 500", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-named-error-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "store.sqlite");
    const collectionId = randomUUID();
    const at = "2026-11-05T12:00:00.000Z";
    const setup = openDatabase(databasePath);
    try {
      migrateDatabase(setup);
      setup.sqlite.pragma("recursive_triggers=ON");
      setup.sqlite.transaction(() => {
        setup.sqlite.exec(`
          CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
          INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        `);
        installNamedCollectionSchema(setup.sqlite);
        setup.sqlite
          .prepare(
            "INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES('collection-old','manual',?,?)",
          )
          .run(at, at);
        setup.sqlite
          .prepare(
            "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,'collection-old','Alpha','alpha',?,?)",
          )
          .run(collectionId, at, at);
      })();
    } finally {
      setup.close();
    }
    const reader = {
      async acquire() {
        const connection = openDatabase(databasePath, { readonly: true, fileMustExist: true });
        Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
        return {
          connection,
          storeId: randomUUID(),
          generationId: randomUUID(),
          dependencySetId: "c".repeat(64),
          activationSequence: "1",
          referenceEpoch: "2",
          gateRevision: "0",
          sourceSnapshotId: randomUUID(),
          retainedGenerationIds: [] as string[],
          release() {
            connection.close();
          },
        };
      },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      app = await buildApp({
        serveWeb: false,
        catalogDatabasePath: false,
        catalogReadStore: reader,
        catalogWriteStore: {
          async apply() {
            throw new Error("injected unexpected binder failure");
          },
        },
      });
      const host = "127.0.0.1:4310";
      const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken as string;
      const response = await app.inject({
        method: "PATCH",
        url: `/api/collection/named/collections/${collectionId}`,
        headers: { host, origin: `http://${host}`, "x-mtg-tool-write-token": token },
        payload: { displayName: "Alpha", expectedDisplayName: "Alpha" },
      });
      expect(response.statusCode, response.body).toBe(500);
      expect(response.json()).toEqual({ error: "Named collection operation failed" });
      expect(consoleError).toHaveBeenCalledWith("Unhandled named collection error", expect.any(Error));
    } finally {
      consoleError.mockRestore();
    }
  });

  it("serves the deck's stored tokens, with no image for an unresolved relation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-tokens-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const seeded = openDatabase(databasePath);
    seeded.sqlite.exec(`
      INSERT INTO card_relations (
        source_printing_id, related_scryfall_id, component, related_name, related_normalized_name,
        related_type_line, related_uri, related_printing_id, resolution_state, resolution_reason, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'token', 'Fixture Treasure',
         'fixture treasure', 'Token Artifact — Treasure', NULL, '20000000-0000-4000-8000-000000000001', 'resolved', NULL,
         '30000000-0000-4000-8000-000000000001'),
        ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000099', 'token', 'Missing Goblin',
         'missing goblin', 'Token Creature — Goblin', NULL, NULL, 'unresolved', 'not-in-snapshot',
         '30000000-0000-4000-8000-000000000001'),
        ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000098', 'combo_piece', 'Fixture Partner',
         'fixture partner', 'Creature', NULL, NULL, 'unresolved', 'not-in-snapshot',
         '30000000-0000-4000-8000-000000000001');
    `);
    seeded.close();
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const tokensOf = (query: string) =>
      app!.inject({ method: "GET", url: `/api/cards/deck-tokens${query}`, headers: { host: "127.0.0.1:4310" } });

    const response = await tokensOf("?oracleIds=10000000-0000-4000-8000-000000000001");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    // Only token relations; the unresolved one keeps its name and type line but has no printing (no image).
    expect(response.json()).toEqual({
      tokens: [
        {
          relatedScryfallId: "20000000-0000-4000-8000-000000000001",
          name: "Fixture Treasure",
          typeLine: "Token Artifact — Treasure",
          image: { printingId: "20000000-0000-4000-8000-000000000001", faceIndex: -1 },
          creators: [{ oracleId: "10000000-0000-4000-8000-000000000001", name: "Fixture Card" }],
        },
        {
          relatedScryfallId: "20000000-0000-4000-8000-000000000099",
          name: "Missing Goblin",
          typeLine: "Token Creature — Goblin",
          creators: [{ oracleId: "10000000-0000-4000-8000-000000000001", name: "Fixture Card" }],
        },
      ],
    });
    // An empty deck and a card with no stored relation add nothing.
    expect((await tokensOf("")).json()).toEqual({ tokens: [] });
    expect((await tokensOf("?oracleIds=00000000-0000-4000-8000-0000000000ff")).json()).toEqual({ tokens: [] });
    expect((await tokensOf("?oracleIds=not-an-id")).statusCode).toBe(400);
  });

  it("serves catalog search and printing-price details from the local database", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-09-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });

    const health = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(health.json()).toMatchObject({ catalog: { distinctCardNames: 1 } });

    const search = await app.inject({
      method: "GET",
      url: "/api/cards/search?q=Fixture",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json()).toMatchObject({
      matches: [
        {
          oracleId: "10000000-0000-4000-8000-000000000001",
          canonicalName: "Fixture Card",
        },
      ],
    });

    const printings = await app.inject({
      method: "GET",
      url: "/api/cards/printings?oracleId=10000000-0000-4000-8000-000000000001&currency=USD",
      headers: { host: "localhost:4310", origin: "http://127.0.0.1:4311" },
    });
    expect(printings.statusCode).toBe(200);
    expect(printings.json()).toMatchObject({
      state: "resolved",
      coverage: { knownComparisonPrices: 1, totalVariants: 1 },
      variants: [
        {
          printingId: "20000000-0000-4000-8000-000000000001",
          setName: "Test Fixture Set",
          comparisonPrice: { state: "known", amount: "4.25" },
          observations: [{ provider: "scryfall", currency: "USD" }],
          images: [
            {
              faceIndex: -1,
              status: "highres_scan",
              smallUri: { state: "known", value: "https://cards.scryfall.io/small/fixture.jpg" },
              provider: "scryfall",
            },
          ],
          textFaces: [
            {
              faceIndex: 0,
              oracleText: { state: "unknown", reason: "unresolved" },
              printedText: { state: "unknown", reason: "unresolved" },
              flavorText: { state: "unknown", reason: "unresolved" },
              oracleSource: { state: "unknown", reason: "not-in-source" },
              printingSource: { state: "unknown", reason: "unresolved" },
            },
          ],
        },
      ],
    });

    const printingDetails = await app.inject({
      method: "GET",
      url: "/api/cards/printings?printingId=20000000-0000-4000-8000-000000000001&scope=printing&currency=USD",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(printingDetails.statusCode).toBe(200);
    expect(printingDetails.headers["cache-control"]).toBe("no-store");
    expect(printingDetails.json()).toMatchObject({
      card: { resolvedPrintingId: "20000000-0000-4000-8000-000000000001" },
      coverage: { totalPrintings: 1, totalVariants: 1 },
      variants: [{ printingId: "20000000-0000-4000-8000-000000000001" }],
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/cards/printings?oracleId=10000000-0000-4000-8000-000000000001&scope=printing",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/cards/printings?oracleId=10000000-0000-4000-8000-000000000001&scope=unexpected",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);

    // Add sourced face facts only after the text-less printing assertions above,
    // so the read returns a real cost without changing their unknown text facts.
    const faced = openDatabase(databasePath);
    faced.sqlite
      .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, ?, ?, ?)")
      .run(
        "10000000-0000-4000-8000-000000000001",
        0,
        "Fixture Card",
        JSON.stringify({ manaCost: { state: "known", value: "{2}{U}" } }),
      );
    faced.close();
    const costsOf = (query: string) =>
      app!.inject({
        method: "GET",
        url: `/api/cards/mana-costs${query}`,
        headers: { host: "127.0.0.1:4310" },
      });
    // A sourced face returns its cost; unknown and absent ids return no invented cost.
    const costs = await costsOf("?oracleIds=10000000-0000-4000-8000-000000000001");
    expect(costs.statusCode).toBe(200);
    expect(costs.json()).toEqual({ costs: { "10000000-0000-4000-8000-000000000001": "{2}{U}" } });
    expect((await costsOf("")).json()).toEqual({ costs: {} });
    expect((await costsOf("?oracleIds=")).json()).toEqual({ costs: {} });
    expect((await costsOf("?oracleIds=00000000-0000-4000-8000-0000000000ff")).json()).toEqual({ costs: {} });
    // Bounded: at most 300 ids, and each id must be a UUID.
    const ids = (count: number) =>
      Array.from({ length: count }, (_, index) => `10000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    expect((await costsOf(`?oracleIds=${ids(300).join(",")}`)).statusCode).toBe(200);
    expect((await costsOf(`?oracleIds=${ids(301).join(",")}`)).statusCode).toBe(400);
    for (const invalid of ["not-an-id", "-".repeat(36), "10000000-0000-4000-8000-00000000000z"]) {
      expect((await costsOf(`?oracleIds=${invalid}`)).statusCode).toBe(400);
    }

    // The overlay's binder list reads this route; an empty store is an explicit empty list.
    const candidates = await app.inject({
      method: "GET",
      url: "/api/collection/named/candidates",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.json()).toEqual({ candidates: [], truncated: false });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/collection/named/candidates?unexpected=1",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);

    const sets = await app.inject({
      method: "GET",
      url: "/api/sets/search?q=fixture",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(sets.statusCode).toBe(200);
    expect(sets.json()).toEqual({
      query: "fixture",
      matches: [
        {
          setCode: "tst",
          setName: "Test Fixture Set",
          printingCount: 1,
          releasedAt: { state: "known", value: "2026-01-01" },
        },
      ],
    });

    const setDirectory = await app.inject({
      method: "GET",
      url: "/api/sets?offset=0&limit=60",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(setDirectory.statusCode).toBe(200);
    expect(setDirectory.json()).toEqual({
      offset: 0,
      limit: 60,
      totalSets: 1,
      sets: [
        {
          setCode: "tst",
          setName: "Test Fixture Set",
          printingCount: 1,
          releasedAt: { state: "known", value: "2026-01-01" },
        },
      ],
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/sets?releasedFrom=not-a-date",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/sets?minimumPrintingCount=-1",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);

    const filteredDirectory = await app.inject({
      method: "GET",
      url: `/api/cards/directory?filters=${encodeURIComponent(
        JSON.stringify([
          { kind: "language", value: "en" },
          { kind: "finish", value: "nonfoil" },
          { kind: "set", value: "tst" },
        ]),
      )}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(filteredDirectory.statusCode).toBe(200);
    expect(filteredDirectory.json()).toMatchObject({ totalCards: 1 });
    const nameSearchDirectory = await app.inject({
      method: "GET",
      url: "/api/cards/directory?q=fixture&limit=300",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(nameSearchDirectory.statusCode).toBe(200);
    expect(nameSearchDirectory.json()).toMatchObject({ totalCards: 1, limit: 300 });
    expect(nameSearchDirectory.json().cards[0]).toMatchObject({
      canonicalName: "Fixture Card",
      printCount: 1,
      finishChoiceCount: 1,
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/cards/directory?q=not%20a%20real%20name",
          headers: { host: "127.0.0.1:4310" },
        })
      ).json(),
    ).toMatchObject({ totalCards: 0, cards: [] });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/cards/directory?q=${"x".repeat(201)}`,
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);
    const rarityDirectory = await app.inject({
      method: "GET",
      url: "/api/cards/directory?groupPrintings=0&sort=rarity&direction=desc",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(rarityDirectory.statusCode).toBe(200);
    expect(rarityDirectory.json().cards[0]).toMatchObject({ printingId: expect.any(String) });
    const groupedRarityDirectory = await app.inject({
      method: "GET",
      url: "/api/cards/directory?sort=rarity&direction=desc",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(groupedRarityDirectory.statusCode).toBe(200);
    const groupedCards = groupedRarityDirectory.json().cards as Array<{ oracleId: string }>;
    expect(new Set(groupedCards.map((card) => card.oracleId)).size).toBe(groupedCards.length);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/cards/directory?filters=${encodeURIComponent(
            JSON.stringify([{ kind: "set", value: "not a set" }]),
          )}`,
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);

    const setPage = await app.inject({
      method: "GET",
      url: "/api/sets/printings?setCode=TST&offset=0&limit=60&currency=USD",
      headers: { host: "localhost:4310" },
    });
    expect(setPage.statusCode).toBe(200);
    expect(setPage.json()).toMatchObject({
      state: "resolved",
      set: { setCode: "tst", setName: "Test Fixture Set" },
      scope: {
        game: "paper",
        languages: "english-default",
        alternateLanguages: "expanded-view",
        exactSetCode: true,
        order: "collector-number",
      },
      page: { offset: 0, limit: 60, totalPrintings: 1, totalVariants: 1, totalLanguages: 1 },
      ownership: { state: "no-collection" },
      leftOut: { total: 0, unknown: 0 },
      variants: [{ printingId: "20000000-0000-4000-8000-000000000001" }],
    });
    const filteredSetPage = await app.inject({
      method: "GET",
      url: "/api/sets/printings?setCode=TST&offset=0&limit=60&sort=price&direction=desc&booster=regular,unknown",
      headers: { host: "localhost:4310" },
    });
    expect(filteredSetPage.statusCode, filteredSetPage.body).toBe(200);
    expect(filteredSetPage.json()).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 1 },
      leftOut: { total: 0, unknown: 0 },
    });
    for (const query of [
      "sort=rarity",
      "direction=sideways",
      "booster=regular,other",
      "booster=regular&booster=unknown",
      "booster=",
    ]) {
      const invalid = await app.inject({
        method: "GET",
        url: `/api/sets/printings?setCode=TST&${query}`,
        headers: { host: "localhost:4310" },
      });
      expect(invalid.statusCode, query).toBe(400);
    }

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/sets/printings?setCode=missing",
          headers: { host: "localhost:4310" },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("serves the deck printing picker as a light English projection that keeps the current printing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-printing-picker-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const source = "30000000-0000-4000-8000-000000000001";
    const oracleId = "10000000-0000-4000-8000-000000000001";
    const currentPrintingId = "20000000-0000-4000-8000-000000002000";
    const emptyOracleId = "10000000-0000-4000-8000-0000000000e0";
    const seed = openDatabase(databasePath);
    try {
      seed.sqlite.exec(`
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<61)
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state,
          released_at_reason, games_json, schema_version, source_snapshot_id
        )
        SELECT printf('20000000-0000-4000-8000-%012d', x + 1000), '${oracleId}', 'known', NULL,
          'Fixture Card', 'mny', 'Many Printings', printf('M%03d', x), 'en',
          '2026-01-01', 'known', NULL, '["paper"]', 1, '${source}' FROM n;
        UPDATE printings SET flavor_name = 'Fixture Flavor', set_code = 'sld', collector_number = '1926' WHERE printing_id = '20000000-0000-4000-8000-000000001001';
        INSERT INTO printing_finishes (printing_id, finish)
        SELECT printing_id, 'nonfoil' FROM printings WHERE set_code IN ('mny', 'sld');
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state,
          released_at_reason, games_json, schema_version, source_snapshot_id
        ) VALUES (
          '${currentPrintingId}', '${oracleId}', 'known', NULL, 'Fixture Card', 'mny',
          'Many Printings', 'M900', 'ja', '2026-01-01', 'known', NULL, '["paper"]', 1, '${source}'
        );
        INSERT INTO printing_finishes (printing_id, finish) VALUES ('${currentPrintingId}', 'foil');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${emptyOracleId}', 'Empty Fixture', 'normal', '[]', 1, '${source}');
      `);
    } finally {
      seed.close();
    }
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const response = await app.inject({
      method: "GET",
      url: `/api/cards/printing-picker?oracleId=${oracleId}&currentPrintingId=${currentPrintingId}&currentFinish=foil`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["server-timing"]).toMatch(/^printing-picker;dur=[\d.]+$/);
    const body = response.json();
    expect(body.variants).toHaveLength(63);
    expect(
      body.variants.find(
        (variant: { printingId: string }) => variant.printingId === "20000000-0000-4000-8000-000000001001",
      ),
    ).toMatchObject({ flavorName: "Fixture Flavor", setCode: "sld", collectorNumber: "1926" });
    expect(
      body.variants.find((variant: { printingId: string }) => variant.printingId === currentPrintingId).flavorName,
    ).toBeNull();
    expect(body.variants.filter((variant: { language: string }) => variant.language === "ja")).toEqual([
      expect.objectContaining({ printingId: currentPrintingId, finish: "foil", eligible: true }),
    ]);
    expect(body.variants[0]).not.toHaveProperty("observations");
    expect(body.variants[0]).not.toHaveProperty("textFaces");
    expect(body.variants[0]).not.toHaveProperty("sourceSnapshotId");
    const wide = await app.inject({
      method: "GET",
      url: `/api/cards/printing-picker?oracleId=${oracleId}&otherLanguages=1`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(wide.json().printingCount).toBe(body.printingCount);
    expect(wide.json().variants.map((variant: { printingId: string }) => variant.printingId)).toContain(
      currentPrintingId,
    );
    expect(
      body.variants.find((variant: { printingId: string }) => variant.printingId.endsWith("000001"))?.comparisonPrice,
    ).toEqual(expect.objectContaining({ state: "known", amount: "4.25" }));

    for (const url of [
      "/api/cards/printing-picker",
      `/api/cards/printing-picker?oracleId=${oracleId}&currentPrintingId=${currentPrintingId}`,
      `/api/cards/printing-picker?oracleId=${oracleId}&unexpected=1`,
    ]) {
      expect((await app.inject({ url, headers: { host: "127.0.0.1:4310" } })).statusCode, url).toBe(400);
    }
    const missing = await app.inject({
      url: "/api/cards/printing-picker?oracleId=10000000-0000-4000-8000-0000000000ff",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(missing.statusCode).toBe(404);
    const empty = await app.inject({
      url: `/api/cards/printing-picker?oracleId=${emptyOracleId}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      state: "resolved",
      faces: [],
      printingCount: 0,
      platforms: [],
      versionKind: "unknown",
      variants: [],
    });
  });

  it("hides a retired primary from legacy reads and refuses its import", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-retired-primary-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const origin = "http://127.0.0.1:4310";
    const headers = { host: "127.0.0.1:4310" };
    const token = (await app.inject({ url: "/api/health", headers })).json().writeToken as string;
    const writeHeaders = { ...headers, origin, "x-mtg-tool-write-token": token, "content-type": "application/json" };
    const csv = "quantity,scryfall_id,finish,language\n2,20000000-0000-4000-8000-000000000001,nonfoil,en\n";
    const preview = (
      await app.inject({
        method: "POST",
        url: "/api/collection/import/preview",
        headers: writeHeaders,
        payload: { csv, format: "generic-collection-csv" },
      })
    ).json();
    const payload = {
      csv,
      format: "generic-collection-csv",
      contentSha256: preview.contentSha256,
      expectedActiveSnapshotId: null,
      acknowledgeWarnings: true,
    };
    expect(
      (await app.inject({ method: "POST", url: "/api/collection/import/apply", headers: writeHeaders, payload }))
        .statusCode,
    ).toBe(200);
    const db = openDatabase(databasePath);
    db.sqlite.exec(
      "CREATE TABLE named_collections(source_namespace TEXT, retired_at TEXT); INSERT INTO named_collections VALUES('primary-collection','2026-10-30T00:00:00.000Z')",
    );
    db.close();
    const refusedPreview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: writeHeaders,
      payload: { csv, format: "generic-collection-csv" },
    });
    expect(refusedPreview.statusCode, refusedPreview.body).toBe(409);
    expect(refusedPreview.json().code).toBe("primary-collection-retired");
    expect((await app.inject({ url: "/api/collection/status", headers })).json().activeSnapshotId).toBeNull();
    expect((await app.inject({ url: "/api/collection", headers })).json()).toMatchObject({
      totalQuantity: 0,
      items: [],
    });
    expect((await app.inject({ url: "/api/collection/sets?hideUnowned=1", headers })).json().sets).toEqual([]);
    expect((await app.inject({ url: "/api/cards/search?q=Fixture&collectionOnly=1", headers })).json().matches).toEqual(
      [],
    );
    expect((await app.inject({ url: "/api/collection/export.csv", headers })).headers["x-mtg-tool-export-rows"]).toBe(
      "0",
    );
    const refused = await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers: writeHeaders,
      payload,
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().code).toBe("primary-collection-retired");
  });

  it("refuses primary imports on current stores without changing holdings or breaking locations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-primary-import-current-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const origin = "http://127.0.0.1:4310";
    const headers = { host: "127.0.0.1:4310" };
    const token = (await app.inject({ url: "/api/health", headers })).json().writeToken as string;
    const writeHeaders = { ...headers, origin, "x-mtg-tool-write-token": token, "content-type": "application/json" };
    const csv = "quantity,scryfall_id,finish,language\n1,20000000-0000-4000-8000-000000000001,nonfoil,en\n";
    const legacyPreview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: writeHeaders,
      payload: { csv, format: "generic-collection-csv" },
    });
    expect(legacyPreview.statusCode, legacyPreview.body).toBe(200);

    const setup = openDatabase(databasePath);
    try {
      setup.sqlite.pragma("recursive_triggers=ON");
      setup.sqlite.transaction(() => {
        setup.sqlite.exec(
          "CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL); INSERT INTO catalog_reference_control VALUES(1,0,'healthy')",
        );
        installNamedCollectionSchema(setup.sqlite);
        installRegisteredDeckSchema(setup.sqlite);
      })();
    } finally {
      setup.close();
    }
    const readStore = () => {
      const db = openDatabase(databasePath);
      try {
        return {
          heads: db.sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
          snapshots: db.sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
          lots: db.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
        };
      } finally {
        db.close();
      }
    };
    const before = readStore();
    const refusedPreview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: writeHeaders,
      payload: { csv, format: "generic-collection-csv" },
    });
    expect(refusedPreview.statusCode, refusedPreview.body).toBe(409);
    expect(refusedPreview.json()).toMatchObject({ code: "primary-import-needs-binder" });
    const refusedApply = await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers: writeHeaders,
      payload: {
        csv,
        format: "generic-collection-csv",
        contentSha256: legacyPreview.json().contentSha256,
        expectedActiveSnapshotId: null,
        acknowledgeWarnings: true,
      },
    });
    expect(refusedApply.statusCode, refusedApply.body).toBe(409);
    expect(refusedApply.json()).toMatchObject({ code: "primary-import-needs-binder" });
    expect(readStore()).toEqual(before);
    const locations = await app.inject({ url: "/api/physical/locations", headers });
    expect(locations.statusCode, locations.body).toBe(200);
  });

  it("caches the combined binder candidate list until an import changes the holdings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-candidates-cache-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const origin = "http://127.0.0.1:4310";
    const headers = { host: "127.0.0.1:4310" };
    const token = (await app.inject({ url: "/api/health", headers })).json().writeToken as string;
    const writeHeaders = { ...headers, origin, "x-mtg-tool-write-token": token, "content-type": "application/json" };
    const candidates = async () =>
      (await app!.inject({ url: "/api/collection/named/candidates", headers })).json() as {
        candidates: Array<{ cardName: string }>;
      };
    expect((await candidates()).candidates).toEqual([]);
    const csv = "quantity,scryfall_id,finish,language\n1,20000000-0000-4000-8000-000000000001,nonfoil,en\n";
    const preview = (
      await app.inject({
        method: "POST",
        url: "/api/collection/import/preview",
        headers: writeHeaders,
        payload: { csv, format: "generic-collection-csv" },
      })
    ).json();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/collection/import/apply",
          headers: writeHeaders,
          payload: {
            csv,
            format: "generic-collection-csv",
            contentSha256: preview.contentSha256,
            expectedActiveSnapshotId: null,
            acknowledgeWarnings: true,
          },
        })
      ).statusCode,
    ).toBe(200);
    expect((await candidates()).candidates.map((candidate) => candidate.cardName)).toContain("Fixture Card");
  });

  it("reports only the active collection head, with no active collection before the first import", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-f1-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const origin = "http://127.0.0.1:4310";
    const headers = { host: "127.0.0.1:4310" };

    // No import has happened yet: the head is explicitly null rather than an
    // empty-but-valid collection, so the export must be able to stay disabled.
    const empty = await app.inject({ method: "GET", url: "/api/collection/status", headers });
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.headers["cache-control"]).toBe("no-store");
    expect(empty.json()).toEqual({ sourceNamespace: "primary-collection", activeSnapshotId: null });
    // The minimal read exposes nothing else: no lots, counts, or paths.
    expect(Object.keys(empty.json()).sort()).toEqual(["activeSnapshotId", "sourceNamespace"]);

    const manaBoxCsv = [
      "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency,Added",
      "Fixture Card,TST,Synthetic Set,001,normal,rare,2,900001,20000000-0000-4000-8000-000000000001,12.3400,false,true,near_mint,en,USD,2026-09-12T12:00:00.000Z",
      "",
    ].join("\r\n");
    const token = (await app.inject({ url: "/api/health", headers })).json().writeToken as string;
    const writeHeaders = { ...headers, origin, "x-mtg-tool-write-token": token };
    const preview = (
      await app.inject({
        method: "POST",
        url: "/api/collection/import/preview",
        headers: writeHeaders,
        payload: { csv: manaBoxCsv, format: "manabox-collection-csv", corrections: [] },
      })
    ).json();
    const applied = await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers: writeHeaders,
      payload: {
        csv: manaBoxCsv,
        format: "manabox-collection-csv",
        contentSha256: preview.contentSha256,
        expectedActiveSnapshotId: preview.expectedActiveSnapshotId,
        acknowledgeWarnings: true,
        corrections: [],
      },
    });
    expect(applied.statusCode, applied.body).toBe(200);

    // After the import the head reports exactly the active collection snapshot,
    // matching the value the full collection page uses.
    const active = await app.inject({ method: "GET", url: "/api/collection/status", headers });
    expect(active.statusCode, active.body).toBe(200);
    expect(active.headers["cache-control"]).toBe("no-store");
    const page = await app.inject({ method: "GET", url: "/api/collection", headers });
    expect(active.json()).toEqual({
      sourceNamespace: "primary-collection",
      activeSnapshotId: page.json().activeSnapshotId,
    });
    expect(active.json().activeSnapshotId).toMatch(/^[0-9a-f-]{36}$/i);
    // No database-driver types, private paths, or lot payloads leak through.
    expect(active.body).not.toMatch(/sqlite|\.db|lots|C:\\\\/i);

    // The loopback host guard still applies to the new read route.
    expect(
      (await app.inject({ method: "GET", url: "/api/collection/status", headers: { host: "example.com" } })).statusCode,
    ).toBe(403);

    const headBeforeExport = (await app.inject({ method: "GET", url: "/api/collection/status", headers })).body;
    const manaBoxExport = await app.inject({
      method: "GET",
      url: "/api/collection/export.csv?format=manabox-collection-csv",
      headers,
    });
    expect(manaBoxExport.statusCode, manaBoxExport.body).toBe(200);
    expect(manaBoxExport.body).toBe(manaBoxCsv);
    expect(manaBoxExport.headers["x-mtg-tool-export-format"]).toBe("manabox-collection-csv");
    expect(manaBoxExport.headers["x-mtg-tool-export-rows"]).toBe("1");
    expect(manaBoxExport.headers["x-mtg-tool-export-quantity"]).toBe("2");
    const textExport = await app.inject({
      method: "GET",
      url: "/api/collection/export.txt",
      headers,
    });
    expect(textExport.statusCode, textExport.body).toBe(200);
    expect(textExport.headers["cache-control"]).toBe("no-store");
    expect(textExport.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(textExport.headers["content-disposition"]).toMatch(
      /^attachment; filename="mtg-collection-\d{4}-\d{2}-\d{2}\.txt"$/,
    );
    expect(textExport.headers["x-mtg-tool-export-format"]).toBe("collection-text");
    expect(textExport.headers["x-mtg-tool-export-rows"]).toBe("1");
    expect(textExport.headers["x-mtg-tool-export-quantity"]).toBe("2");
    expect(textExport.body).toBe("2 Fixture Card\r\n");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/collection/export.txt?format=text",
          headers,
        })
      ).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/collection/status", headers })).body).toBe(headBeforeExport);
  });

  it("rejects the collection head read when the catalog is unavailable", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const response = await app.inject({
      method: "GET",
      url: "/api/collection/status",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Catalog unavailable" });
  });

  it("guards registration preview with loopback, token, JSON and no-store", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const url = "/api/decks/00000000-0000-4000-8000-000000000000/registered/preview";
    const payload = {
      mode: "build",
      versionId: "10000000-0000-4000-8000-000000000000",
      options: {
        collectionIds: [],
        boards: ["mainboard"],
        includeBasicLands: true,
        useSpecifiedVersions: true,
        lookInOtherDecks: false,
        allowProxies: false,
        languages: null,
      },
    };
    const json = { "content-type": "application/json" };
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken as string;
    const noToken = await app.inject({ method: "POST", url, headers: { host, origin, ...json }, payload });
    const wrongHost = await app.inject({
      method: "POST",
      url,
      headers: { host: "example.com", origin, ...json, "x-mtg-tool-write-token": token },
      payload,
    });
    const wrongOrigin = await app.inject({
      method: "POST",
      url,
      headers: { host, origin: "https://example.com", ...json, "x-mtg-tool-write-token": token },
      payload,
    });
    const noOrigin = await app.inject({
      method: "POST",
      url,
      headers: { host, ...json, "x-mtg-tool-write-token": token },
      payload,
    });
    const notJson = await app.inject({
      method: "POST",
      url,
      headers: { host, origin, "content-type": "text/plain", "x-mtg-tool-write-token": token },
      payload,
    });
    const accepted = await app.inject({
      method: "POST",
      url,
      headers: { host, origin, ...json, "x-mtg-tool-write-token": token },
      payload,
    });
    expect([noToken, wrongHost, wrongOrigin, noOrigin].map((response) => response.statusCode)).toEqual([
      403, 403, 403, 403,
    ]);
    expect(notJson.statusCode).toBe(415);
    expect(accepted.statusCode).toBe(503);
    expect(accepted.json()).toEqual({ error: "Catalog unavailable" });
    for (const response of [noToken, wrongHost, wrongOrigin, noOrigin, notJson, accepted])
      expect(response.headers["cache-control"]).toBe("no-store");
  });

  it.each([false, true].flatMap((split) => [false, true].map((serveWeb) => ({ split, serveWeb }))))(
    "does not expose retired or unmatched routes (split: $split, web: $serveWeb)",
    async ({ split, serveWeb }) => {
      const directory = await mkdtemp(join(tmpdir(), "mtg-api-retired-routes-"));
      temporaryDirectories.push(directory);
      const fixture = split ? await createApplicationReaderFixture(join(directory, "case"), false) : undefined;
      await writeFile(join(directory, "index.html"), "<!doctype html><title>Authored web fixture</title>");
      try {
        app = await buildApp({
          serveWeb,
          webRoot: directory,
          catalogDatabasePath: false,
          ...(fixture ? { catalogReadStore: createSyntheticCatalogReadStore(fixture.handle) } : {}),
        });
        const host = "127.0.0.1:4310";
        const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken as string;
        const headers = {
          host,
          origin: `http://${host}`,
          "content-type": "application/json",
          "x-mtg-tool-write-token": token,
        };
        for (const url of ["/api/does-not-exist"]) {
          const response = await app.inject({
            method: "POST",
            url,
            headers,
            payload: {},
          });
          expect(response.statusCode, url).toBe(404);
          expect(response.headers["cache-control"]).toBe("no-store");
        }
        const missing = await app.inject({ url: "/api/does-not-exist", headers: { host } });
        expect(missing.statusCode).toBe(404);
        expect(missing.headers["cache-control"]).toBe("no-store");
        if (split) {
          const unavailable = await app.inject({ method: "POST", url: "/api/decks", headers, payload: {} });
          expect(unavailable.statusCode).toBe(503);
          expect(unavailable.headers["cache-control"]).toBe("no-store");
        }
      } finally {
        await app?.close();
        app = undefined;
        fixture?.db.close();
      }
    },
  );

  it("previews and applies a protected collection import, then returns its review page", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-10-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const csv = ["quantity,scryfall_id,finish,language", "2,20000000-0000-4000-8000-000000000001,nonfoil,en", ""].join(
      "\n",
    );
    const origin = "http://127.0.0.1:4310";

    const rejected = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers: { host: "127.0.0.1:4310", origin, "content-type": "application/json" },
      payload: { csv },
    });
    expect(rejected.statusCode).toBe(403);

    const health = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "127.0.0.1:4310", origin },
    });
    const writeToken = health.json().writeToken as string;
    const headers = {
      host: "127.0.0.1:4310",
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": writeToken,
    };
    const preview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers,
      payload: { csv },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      state: "ready",
      expectedActiveSnapshotId: null,
      summary: { sourceRows: 1, parsedQuantity: 2, matchedRows: 1 },
      reviewRows: [],
    });

    const applied = await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers,
      payload: {
        csv,
        format: preview.json().format,
        contentSha256: preview.json().contentSha256,
        expectedActiveSnapshotId: null,
      },
    });
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({
      state: "applied",
      rows: 1,
      quantity: 2,
      collection: {
        totalLots: 1,
        totalQuantity: 2,
        items: [
          {
            cardName: "Fixture Card",
            setName: "Test Fixture Set",
            quantity: 2,
          },
        ],
      },
    });

    const current = await app.inject({
      method: "GET",
      url: "/api/collection",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(current.json()).toMatchObject({ totalLots: 1, totalQuantity: 2 });
    const lotId = current.json().items[0].lotId as string;
    const exactLot = await app.inject({
      method: "GET",
      url: `/api/collection/lots/${lotId}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(exactLot.statusCode).toBe(200);
    expect(exactLot.headers["cache-control"]).toBe("no-store");
    expect(exactLot.json()).toMatchObject({ item: { lotId, cardName: "Fixture Card", quantity: 2 } });
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/collection/lots/not-a-uuid",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/collection/lots/00000000-0000-4000-8000-000000000000",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(404);

    const filtered = await app.inject({
      method: "GET",
      url: `/api/collection?filters=${encodeURIComponent(
        JSON.stringify([
          { kind: "quantity", operator: "gt", value: 1 },
          { kind: "finish", value: "nonfoil" },
          { kind: "language", value: "en" },
        ]),
      )}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(filtered.statusCode).toBe(200);

    const raritySorted = await app.inject({
      method: "GET",
      url: "/api/collection?sort=rarity&direction=desc",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(raritySorted.statusCode).toBe(200);
    expect(filtered.json()).toMatchObject({ matchingLots: 1, matchingQuantity: 2 });
    const exactSet = await app.inject({
      method: "GET",
      url: "/api/collection?setCode=TST&limit=10",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(exactSet.statusCode).toBe(200);
    expect(exactSet.json()).toMatchObject({
      matchingLots: 1,
      matchingQuantity: 2,
      items: [expect.objectContaining({ setCode: "tst" })],
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/collection?filters=${encodeURIComponent(JSON.stringify([{ kind: "language", value: "unknown" }]))}`,
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);

    const sets = await app.inject({
      method: "GET",
      url: "/api/collection/sets?q=fixture&sort=completion&hideUnowned=1",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(sets.statusCode, sets.body).toBe(200);
    expect(sets.json()).toMatchObject({
      totalSets: 1,
      sets: [
        expect.objectContaining({
          setCode: "tst",
          ownedCards: 1,
          completionPercent: 100,
        }),
      ],
    });

    const exported = await app.inject({
      method: "GET",
      url: "/api/collection/export.csv",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-type"]).toContain("text/csv");
    expect(exported.headers["content-disposition"]).toContain("mtg-collection-");
    expect(exported.headers["x-mtg-tool-export-rows"]).toBe("1");
    expect(exported.headers["x-mtg-tool-export-quantity"]).toBe("2");
    expect(exported.body).toContain(
      "Fixture Card,TST,Test Fixture Set,001,normal,,2,20000000-0000-4000-8000-000000000001",
    );
    expect(exported.headers["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/collection/export.csv?format=unknown",
          headers: { host: "127.0.0.1:4310" },
        })
      ).statusCode,
    ).toBe(400);
    const unavailableExport = await app.inject({
      method: "GET",
      url: "/api/collection/export.csv?format=manabox-collection-csv",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(unavailableExport.statusCode).toBe(409);
    expect(unavailableExport.json().error).toContain("cannot be exported as CSV");
  });

  it("previews reviewed deck text, applies it through guarded writes, and exposes immutable history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p2-01b-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const text = "[Commander]\n1 Fixture Card";

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/decks/import/preview",
          headers: { host, origin, "content-type": "application/json" },
          payload: { text },
        })
      ).statusCode,
    ).toBe(403);

    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/preview",
      headers,
      payload: { text },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers["cache-control"]).toBe("no-store");
    expect(preview.json()).toMatchObject({
      state: "ready",
      expectedCatalogSnapshotId: "30000000-0000-4000-8000-000000000001",
      summary: { sourceRows: 1, matchedRows: 1, matchedQuantity: 1 },
    });
    // An unsupported section is reported, then the next recognised marker still
    // selects its board for the rows that follow.
    const unsupportedThenKnown = await app.inject({
      method: "POST",
      url: "/api/decks/import/preview",
      headers,
      payload: { text: "[Sideboard]\n[Mainboard]\n1 Fixture Card" },
    });
    expect(unsupportedThenKnown.statusCode).toBe(200);
    expect(unsupportedThenKnown.json().state).toBe("invalid");
    expect(unsupportedThenKnown.json().rows).toEqual([
      expect.objectContaining({
        lineNumber: 1,
        state: "invalid",
        resolution: expect.objectContaining({ reason: "unsupported-section" }),
      }),
      expect.objectContaining({
        lineNumber: 3,
        state: "matched",
        value: expect.objectContaining({ board: "mainboard" }),
      }),
    ]);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/decks/import/preview",
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);

    const fileContent = "// COMMANDER\n1 Fixture Card (tst) 001";
    const filePreviewUrl = "/api/decks/import/file/preview";
    const fileApplyUrl = "/api/decks/import/file/apply";
    expect(
      (
        await app.inject({
          method: "POST",
          url: filePreviewUrl,
          headers: { host, origin, "content-type": "application/json" },
          payload: { content: fileContent, format: "manabox-deck-text-v1" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: filePreviewUrl,
          headers,
          payload: { content: fileContent, format: "unsupported" },
        })
      ).statusCode,
    ).toBe(400);
    const filePreview = await app.inject({
      method: "POST",
      url: filePreviewUrl,
      headers,
      payload: { content: fileContent, format: "manabox-deck-text-v1" },
    });
    expect(filePreview.statusCode).toBe(200);
    expect(filePreview.headers["cache-control"]).toBe("no-store");
    expect(filePreview.json()).toMatchObject({ state: "ready", summary: { sourceRows: 1, matchedRows: 1 } });
    const filePayload = {
      content: fileContent,
      format: "manabox-deck-text-v1",
      sourceContentSha256: filePreview.json().sourceContentSha256,
      expectedCatalogSnapshotId: filePreview.json().expectedCatalogSnapshotId,
      title: "Fixture file import",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: fileApplyUrl,
          headers,
          payload: { ...filePayload, sourceContentSha256: "0".repeat(64) },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "POST",
          url: fileApplyUrl,
          headers: { host, origin, "content-type": "application/json" },
          payload: filePayload,
        })
      ).statusCode,
    ).toBe(403);
    const importedFile = await app.inject({ method: "POST", url: fileApplyUrl, headers, payload: filePayload });
    expect(importedFile.statusCode).toBe(201);
    expect(importedFile.json()).toMatchObject({
      document: {
        version: {
          entries: [
            {
              identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
              printing: {
                state: "printing",
                printingId: "20000000-0000-4000-8000-000000000001",
                finish: { state: "exact", value: "nonfoil" },
              },
            },
          ],
        },
      },
    });
    // #467: table preferences are validated as a strict structured policy; the old free-text key is gone.
    const { socialPolicy: _policy, ...withoutPolicy } = deckPreferences();
    for (const preferences of [
      { ...deckPreferences(), socialPolicy: { ...neutralSocialPolicy(), massLandDenial: "exclude" } },
      { ...deckPreferences(), socialPolicy: { ...neutralSocialPolicy(), extra: true } },
      { ...deckPreferences(), socialPolicy: { ...neutralSocialPolicy(), state: "set", excludedCards: ["  "] } },
      { ...deckPreferences(), socialPolicy: { ...neutralSocialPolicy(), excludedCards: "Armageddon" } },
      { ...withoutPolicy, socialPreferences: { state: "unknown", reason: "not-provided" } },
      withoutPolicy,
    ])
      expect(
        (await app.inject({ method: "POST", url: fileApplyUrl, headers, payload: { ...filePayload, preferences } }))
          .statusCode,
      ).toBe(400);
    const updateContent = ["2 Fixture Card (TST) 001", "", "// SIDEBOARD", "1 Fixture Card (TST) 001"].join("\n");
    const updatePreview = await app.inject({
      method: "POST",
      url: filePreviewUrl,
      headers,
      payload: { content: updateContent, format: "manabox-deck-text-v1" },
    });
    const target = importedFile.json().document as { deckId: string; version: { versionId: string } };
    const updatePayload = {
      content: updateContent,
      format: "manabox-deck-text-v1",
      sourceContentSha256: updatePreview.json().sourceContentSha256,
      expectedCatalogSnapshotId: updatePreview.json().expectedCatalogSnapshotId,
      title: "Fixture file import",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
      targetDeckId: target.deckId,
      expectedActiveVersionId: target.version.versionId,
    };
    const updatedFile = await app.inject({ method: "POST", url: fileApplyUrl, headers, payload: updatePayload });
    expect(updatedFile.statusCode, updatedFile.body).toBe(200);
    expect(updatedFile.json()).toMatchObject({
      document: {
        deckId: target.deckId,
        version: {
          revision: 2,
          previousVersionId: target.version.versionId,
          entries: [
            { board: "commander", printing: { finish: { state: "exact", value: "nonfoil" } } },
            { board: "mainboard" },
            { board: "sideboard" },
          ],
        },
      },
    });
    const updatedVersionId = updatedFile.json().document.version.versionId as string;
    const exactFacts = await app.inject({
      method: "GET",
      url: `/api/decks/${target.deckId}/versions/${updatedVersionId}/facts`,
      headers: { host },
    });
    expect(exactFacts.statusCode, exactFacts.body).toBe(200);
    expect(exactFacts.json()).toMatchObject({
      priceSummary: {
        state: "complete",
        amount: "12.75",
        currency: "USD",
        pricedQuantity: 3,
        totalQuantity: 3,
      },
    });
    expect((await app.inject({ method: "POST", url: fileApplyUrl, headers, payload: updatePayload })).statusCode).toBe(
      409,
    );
    const manaBoxExport = await app.inject({
      method: "GET",
      url: `/api/decks/${target.deckId}/export/manabox.txt`,
      headers: { host },
    });
    expect(manaBoxExport.statusCode).toBe(200);
    expect(manaBoxExport.headers["content-type"]).toContain("text/plain");
    expect(manaBoxExport.body).toContain("// SIDEBOARD");
    expect(manaBoxExport.body).toContain("2 Fixture Card (TST) 001");
    expect(manaBoxExport.headers["x-mtg-tool-deck-version-id"]).toBe(updatedVersionId);
    const namesExport = await app.inject({
      method: "GET",
      url: `/api/decks/${target.deckId}/export/manabox.txt?includePrintings=false&expectedActiveVersionId=${updatedVersionId}`,
      headers: { host },
    });
    expect(namesExport.statusCode).toBe(200);
    expect(namesExport.body).toContain("2 Fixture Card\n");
    expect(namesExport.body).not.toContain("(TST)");
    expect(namesExport.headers["cache-control"]).toBe("no-store");
    for (const destination of ["manabox", "moxfield", "arena", "mtgo", "plain-text"]) {
      const response = await app.inject({
        method: "GET",
        headers: { host },
        url: `/api/decks/${target.deckId}/export/preview?destination=${destination}&includePrintings=false&expectedActiveVersionId=${updatedVersionId}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({
        state: "available",
        destination,
        includePrintings: false,
        versionId: updatedVersionId,
      });
      if (destination === "manabox") expect(response.json().content).toBe(namesExport.body);
    }
    for (const query of [
      "destination=arena&includePrintings=false",
      `destination=nope&includePrintings=false&expectedActiveVersionId=${updatedVersionId}`,
      `destination=arena&includePrintings=false&expectedActiveVersionId=${updatedVersionId}&rawProposal=yes`,
    ]) {
      expect(
        (
          await app.inject({
            method: "GET",
            headers: { host },
            url: `/api/decks/${target.deckId}/export/preview?${query}`,
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(
      (
        await app.inject({
          method: "GET",
          headers: { host },
          url: `/api/decks/${target.deckId}/export/preview?destination=arena&includePrintings=false&expectedActiveVersionId=${target.version.versionId}`,
        })
      ).statusCode,
    ).toBe(409);
    for (const query of ["includePrintings=yes", "expectedActiveVersionId=bad"]) {
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/decks/${target.deckId}/export/manabox.txt?${query}`,
            headers: { host },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/decks/${target.deckId}/export/manabox.txt?expectedActiveVersionId=${target.version.versionId}`,
          headers: { host },
        })
      ).statusCode,
    ).toBe(409);

    const apply = (payload: object) =>
      app!.inject({
        method: "POST",
        url: "/api/decks/import/apply",
        headers,
        payload,
      });
    expect(
      (
        await apply({
          text,
          sourceContentSha256: "0".repeat(64),
          expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
          title: "Fixture import",
          notes: "",
          preferences: deckPreferences(),
          choices: [],
        })
      ).statusCode,
    ).toBe(409);

    const created = await apply({
      text,
      sourceContentSha256: preview.json().sourceContentSha256,
      expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
      title: "Fixture import",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      document: {
        version: {
          revision: 1,
          entries: [
            expect.objectContaining({
              board: "commander",
              identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
              printing: { state: "unlocked" },
            }),
          ],
        },
      },
    });
    const deckId = created.json().document.deckId as string;
    const versionId = created.json().document.version.versionId as string;
    expect((await app.inject({ method: "GET", url: `/api/decks/${deckId}`, headers: { host } })).json()).toMatchObject({
      document: { deckId, version: { versionId } },
    });
    expect(
      (await app.inject({ method: "GET", url: `/api/decks/${deckId}/versions`, headers: { host } })).json(),
    ).toMatchObject({ versions: [{ versionId, revision: 1, active: true }] });
    expect(
      (
        await app.inject({ method: "GET", url: `/api/decks/${deckId}/versions/${versionId}`, headers: { host } })
      ).json(),
    ).toMatchObject({ document: { deckId, version: { versionId } } });
    const facts = await app.inject({
      method: "GET",
      url: `/api/decks/${deckId}/versions/${versionId}/facts`,
      headers: { host },
    });
    expect(facts.statusCode, facts.body).toBe(200);
    expect(facts.json()).toMatchObject({
      versionId,
      priceSummary: {
        state: "complete",
        amount: "4.25",
        currency: "USD",
        pricedQuantity: 1,
        totalQuantity: 1,
      },
      facts: [{ art: { state: "known", smallImage: true } }],
    });
    const catalog = openDatabase(databasePath);
    try {
      catalog.sqlite
        .prepare(
          "UPDATE printing_images SET small_uri = NULL, small_uri_state = 'unknown', small_uri_reason = 'fixture-missing' WHERE printing_id = ?",
        )
        .run("20000000-0000-4000-8000-000000000001");
    } finally {
      catalog.close();
    }
    const normalOnlyFacts = await app.inject({
      method: "GET",
      url: `/api/decks/${deckId}/versions/${versionId}/facts`,
      headers: { host },
    });
    expect(normalOnlyFacts.statusCode, normalOnlyFacts.body).toBe(200);
    expect(normalOnlyFacts.json()).toMatchObject({
      facts: [{ art: { state: "known", smallImage: false } }],
    });
    const changedDocument = structuredClone(created.json().document) as Record<string, any>;
    changedDocument.version.title = "Fixture import, edited";
    const appendUrl = `/api/decks/${deckId}/versions`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: appendUrl,
          headers,
          payload: {
            document: changedDocument,
            expectedActiveVersionId: versionId,
          },
        })
      ).statusCode,
    ).toBe(200);
    const appended = await app.inject({
      method: "POST",
      url: appendUrl,
      headers,
      payload: {
        document: changedDocument,
        expectedActiveVersionId: versionId,
      },
    });
    expect(appended.statusCode).toBe(409);
    // The first append above succeeded; verify the immutable new head and directory summary.
    const active = await app.inject({ method: "GET", url: `/api/decks/${deckId}`, headers: { host } });
    expect(active.json()).toMatchObject({
      document: {
        version: {
          revision: 2,
          previousVersionId: versionId,
          title: "Fixture import, edited",
          entries: [
            {
              identity: { oracleId: "10000000-0000-4000-8000-000000000001" },
              printing: { state: "unlocked" },
            },
          ],
        },
      },
    });
    const directoryResponse = await app.inject({ method: "GET", url: "/api/decks", headers: { host } });
    expect(directoryResponse.headers["cache-control"]).toBe("no-store");
    expect(directoryResponse.json().decks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deckId, revision: 2, title: "Fixture import, edited", entryCount: 1 }),
      ]),
    );
    expect(
      (await app.inject({ method: "GET", url: `/api/decks/${deckId}/versions`, headers: { host } })).json().versions,
    ).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/decks/import/json",
          headers,
          payload: { document: created.json().document },
        })
      ).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/decks/not-a-uuid", headers: { host } })).statusCode).toBe(400);

    const activeVersionId = active.json().document.version.versionId as string;
    const deleteUrl = `/api/decks/${deckId}`;
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: deleteUrl,
          headers: { host, origin, "content-type": "application/json" },
          payload: { expectedActiveVersionId: activeVersionId },
        })
      ).statusCode,
    ).toBe(403);
    expect((await app.inject({ method: "DELETE", url: deleteUrl, headers, payload: {} })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: "DELETE", url: deleteUrl, headers, payload: { expectedActiveVersionId: versionId } }))
        .statusCode,
    ).toBe(409);
    expect((await app.inject({ method: "GET", url: deleteUrl, headers: { host } })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/decks/not-a-uuid",
          headers,
          payload: { expectedActiveVersionId: activeVersionId },
        })
      ).statusCode,
    ).toBe(400);
    // A never-registered deck still takes the full permanent-deletion path.
    const disposable = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Disposable deck" },
    });
    expect(disposable.statusCode).toBe(201);
    const disposableId = disposable.json().document.deckId as string;
    const disposableVersionId = disposable.json().document.version.versionId as string;
    const disposableUrl = `/api/decks/${disposableId}`;
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: disposableUrl,
          headers,
          payload: { expectedActiveVersionId: disposableVersionId },
        })
      ).statusCode,
    ).toBe(204);
    expect((await app.inject({ method: "GET", url: disposableUrl, headers: { host } })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/decks", headers: { host } })).json().decks).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ deckId: disposableId })]),
    );
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: disposableUrl,
          headers,
          payload: { expectedActiveVersionId: disposableVersionId },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("creates revision one with its initial entry and leaves no deck after an invalid entry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-initial-entry-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin: `http://${host}`, "x-mtg-tool-write-token": token };
    const initialEntry = {
      entryId: randomUUID(),
      name: "Fixture Commander",
      board: "mainboard",
      quantity: 3,
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
      printing: {
        state: "printing",
        printingId: "20000000-0000-4000-8000-000000000001",
        finish: { state: "exact", value: "nonfoil" },
      },
    };
    const create = (entry: unknown) =>
      app.inject({
        method: "POST",
        url: "/api/decks",
        headers,
        payload: { title: "Initial entry", initialEntry: entry },
      });
    const before = (await app.inject({ url: "/api/decks", headers })).json().decks;
    for (const invalid of [
      null,
      {},
      { ...initialEntry, board: "sideboard" },
      { ...initialEntry, quantity: 10001 },
      {
        ...initialEntry,
        identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
        printing: { state: "unlocked" },
      },
      { ...initialEntry, identity: { state: "known", oracleId: randomUUID() } },
      { ...initialEntry, printing: { ...initialEntry.printing, printingId: randomUUID() } },
    ]) {
      const rejected = await create(invalid);
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect((await app.inject({ url: "/api/decks", headers })).json().decks).toEqual(before);
    }
    const db = openDatabase(databasePath);
    try {
      db.sqlite.exec(`
        CREATE TRIGGER refuse_initial_entry BEFORE INSERT ON deck_entries
        BEGIN SELECT RAISE(ABORT, 'forced entry insert refusal'); END;
      `);
      const rejected = await create(initialEntry);
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(rejected.body).toContain("forced entry insert refusal");
      expect((await app.inject({ url: "/api/decks", headers })).json().decks).toEqual(before);
      expect(db.sqlite.prepare("SELECT count(*) FROM decks").pluck().get()).toBe(before.length);
      expect(db.sqlite.prepare("SELECT count(*) FROM deck_versions").pluck().get()).toBe(0);
      db.sqlite.exec("DROP TRIGGER refuse_initial_entry");
    } finally {
      db.close();
    }
    const created = await create(initialEntry);
    expect(created.statusCode, created.body).toBe(201);
    const url = `/api/decks/${created.json().document.deckId}`;
    const reloaded = await app.inject({ url, headers });
    expect(reloaded.json()).toMatchObject({
      document: { version: { revision: 1, previousVersionId: null, entries: [initialEntry] } },
    });
    expect((await app.inject({ url: `${url}/versions`, headers })).json().versions).toHaveLength(1);
    const duplicate = await create({ ...initialEntry, name: "Duplicate must not overwrite" });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect((await app.inject({ url: "/api/decks", headers })).json().decks).toHaveLength(before.length + 1);
    expect((await app.inject({ url, headers })).json().document).toEqual(reloaded.json().document);
  });

  it("refuses to add a digital-only card to a deck and still saves a deck that already holds one (#463)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-digital-entry-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin: `http://${host}`, "x-mtg-tool-write-token": token };
    const entry = {
      entryId: randomUUID(),
      name: "Fixture Commander",
      board: "mainboard",
      quantity: 1,
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
      printing: { state: "unlocked" },
    };
    const setGames = (games: string) => {
      const db = openDatabase(databasePath);
      try {
        db.sqlite
          .prepare("UPDATE printings SET games_json = ? WHERE oracle_id = ?")
          .run(games, entry.identity.oracleId);
      } finally {
        db.close();
      }
    };
    const create = (title: string, initialEntry?: unknown) =>
      app!.inject({ method: "POST", url: "/api/decks", headers, payload: { title, initialEntry } });
    const save = async (url: string, entries: unknown[]) => {
      const { document } = (await app!.inject({ url, headers })).json();
      return app!.inject({
        method: "POST",
        url: `${url}/versions`,
        headers,
        payload: {
          document: { ...document, version: { ...document.version, entries } },
          expectedActiveVersionId: document.version.versionId,
        },
      });
    };
    const holding = `/api/decks/${(await create("Holds it", entry)).json().document.deckId}`;
    const empty = `/api/decks/${(await create("Empty")).json().document.deckId}`;

    setGames('["arena"]');
    const message = "Fixture Commander: This card is only on Arena, so it can't go in a paper deck or wishlist.";
    const refusedCreate = await create("Refused", { ...entry, entryId: randomUUID() });
    expect(refusedCreate.statusCode, refusedCreate.body).toBe(400);
    expect(refusedCreate.json().error).toBe(message);
    const refusedSave = await save(empty, [{ ...entry, entryId: randomUUID() }]);
    expect(refusedSave.statusCode, refusedSave.body).toBe(400);
    expect(refusedSave.json().error).toBe(message);
    expect((await app.inject({ url: empty, headers })).json().document.version.entries).toEqual([]);
    expect((await app.inject({ url: "/api/decks", headers })).json().decks).toHaveLength(2);
    // A deck that already holds the card can still be edited.
    const kept = await save(holding, [{ ...entry, quantity: 2 }]);
    expect(kept.statusCode, kept.body).toBeLessThan(300);

    setGames('["arena","paper"]');
    const added = await save(empty, [{ ...entry, entryId: randomUUID() }]);
    expect(added.statusCode, added.body).toBeLessThan(300);
  });

  it("creates a no-format deck, defaults to Commander, and refuses an unknown format without writing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-format-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };

    const noFormat = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Unformatted deck", format: "no-format" },
    });
    expect(noFormat.statusCode, noFormat.body).toBe(201);
    expect(noFormat.json().document.version.format).toBe("no-format");
    const noFormatId = noFormat.json().document.deckId as string;
    expect(
      (await app.inject({ url: `/api/decks/${noFormatId}`, headers: { host } })).json().document.version.format,
    ).toBe("no-format");

    const commander = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Defaulted" } });
    expect(commander.statusCode, commander.body).toBe(201);
    expect(commander.json().document.version.format).toBe("commander-paper-multiplayer");
    expect(commander.json().document.version.entries).toEqual([]);

    const before = (await app.inject({ url: "/api/decks", headers: { host } })).json().decks.length;
    const refused = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Unknown format", format: "modern" },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: "invalid-deck-format" });
    expect((await app.inject({ url: "/api/decks", headers: { host } })).json().decks.length).toBe(before);
  });

  it("refuses no-format on a store whose deck check is not upgraded without writing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-format-old-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "user.sqlite");
    const setup = openDatabase(databasePath);
    try {
      migrateSchema15Fixture(setup);
    } finally {
      setup.close();
    }
    const binding = {
      version: 1 as const,
      storeId: "authored-old-format-store",
      generationId: "authored-generation",
      dependencySetId: "a".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: "authored-source",
    };
    const reader = {
      async acquire() {
        const connection = openDatabase(databasePath, { readonly: true, fileMustExist: true });
        Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
        return {
          connection,
          ...binding,
          release() {
            connection.close();
          },
        };
      },
    };
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      catalogReadStore: reader,
      catalogWriteStore: {
        async apply(lease, plan) {
          return lease.connection.sqlite.transaction(() => plan.apply(lease.connection))();
        },
      },
    });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const response = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers: { host, origin: `http://${host}`, "content-type": "application/json", "x-mtg-tool-write-token": token },
      payload: { title: "Unformatted deck", format: "no-format", expectedCatalogReview: binding },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: "deck-format-upgrade-required" });
    const check = openDatabase(databasePath, { readonly: true, fileMustExist: true });
    try {
      expect(check.sqlite.prepare("SELECT count(*) FROM decks").pluck().get()).toBe(0);
    } finally {
      check.close();
    }
  });

  it("reads deck mana value from the active facts projection when the catalog column is unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-mana-value-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const oracleId = "10000000-0000-4000-8000-000000000001";
    const factsSnapshotId = "90000000-0000-4000-8000-000000000001";
    const catalog = openDatabase(databasePath);
    try {
      // The seeded catalog has a mana cost but no mana value, like the older
      // all_cards snapshots; the independently refreshed facts do have it.
      catalog.sqlite
        .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, ?, ?)")
        .run(
          oracleId,
          "Fixture Card",
          JSON.stringify({
            typeLine: { state: "known", value: "Creature â€” Fixture" },
            manaCost: { state: "known", value: "{1}{G}" },
          }),
        );
      const projection = normalizeScryfallCommanderCatalogFacts(
        {
          object: "card",
          id: "20000000-0000-4000-8000-000000000001",
          oracle_id: oracleId,
          name: "Fixture Card",
          layout: "normal",
          color_identity: ["G"],
          mana_value: 2,
          mana_cost: "{1}{G}",
          type_line: "Creature â€” Fixture",
          oracle_text: "",
          colors: ["G"],
          set: "tst",
          set_name: "Test Fixture Set",
          collector_number: "001",
          lang: "en",
          finishes: ["nonfoil"],
          games: ["paper"],
        },
        {
          schemaVersion: 1,
          snapshotId: factsSnapshotId,
          provider: "scryfall",
          feed: "oracle_cards",
          providerUpdatedAt: { state: "known", value: "2026-09-12T12:00:00.000Z" },
          retrievedAt: "2026-09-12T12:01:00.000Z",
          contentSha256: "b".repeat(64),
          sourceSchema: "scryfall-oracle-cards-commander-v2",
        },
      );
      catalog.sqlite
        .prepare(`INSERT INTO commander_fact_snapshots
          (id,provider,feed,provider_updated_at,retrieved_at,content_sha256,source_schema,schema_version,fact_count,status)
          VALUES (?,?,?,?,?,?,?,1,1,'active')`)
        .run(
          factsSnapshotId,
          "scryfall",
          "oracle_cards",
          "2026-09-12T12:00:00.000Z",
          "2026-09-12T12:01:00.000Z",
          "b".repeat(64),
          "scryfall-oracle-cards-commander-v2",
        );
      catalog.sqlite
        .prepare(
          "INSERT INTO commander_facts (source_snapshot_id,oracle_id,english_name,schema_version,facts_json) VALUES (?,?,?,1,?)",
        )
        .run(factsSnapshotId, oracleId, "Fixture Card", JSON.stringify(projection));
      expect(
        catalog.sqlite.prepare("SELECT mana_value_state FROM oracle_cards WHERE oracle_id=?").get(oracleId),
      ).toEqual({
        mana_value_state: "unknown",
      });
    } finally {
      catalog.close();
    }
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const text = "1 Fixture Card";
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/preview",
      headers,
      payload: { text },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const created = await app.inject({
      method: "POST",
      url: "/api/decks/import/apply",
      headers,
      payload: {
        text,
        sourceContentSha256: preview.json().sourceContentSha256,
        expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
        title: "Deck mana value",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { deckId, version } = created.json().document;
    const response = await app.inject({
      method: "GET",
      url: `/api/decks/${deckId}/versions/${version.versionId}/facts`,
      headers: { host },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().facts).toEqual([
      expect.objectContaining({
        manaValue: { state: "known", value: 2 },
        manaCost: { state: "known", value: "{1}{G}" },
      }),
    ]);
  });

  it("imports a digital-only printing as its paper printing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-digital-import-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const connection = openDatabase(databasePath);
    connection.sqlite.exec(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('20000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card', 'xyz', 'Digital', '7', 'en', 'unknown', 'not-in-source', '["mtgo"]', 1, '30000000-0000-4000-8000-000000000001')`);
    connection.close();
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin: `http://${host}`, "x-mtg-tool-write-token": token };
    const payload = { content: "1 Fixture Card (XYZ) 7", format: "manabox-deck-text-v1" };
    const preview = await app.inject({ method: "POST", url: "/api/decks/import/file/preview", headers, payload });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().rows[0]).toMatchObject({ state: "matched", digitalPrintingReplaced: true });
    const applied = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload: {
        ...payload,
        sourceContentSha256: preview.json().sourceContentSha256,
        expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
        title: "Imported deck",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(applied.statusCode, applied.body).toBe(201);
    expect(applied.json().document.version.entries[0].printing).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000001",
    });
  });

  it("previews and saves an inferred commander", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-commander-import-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const connection = openDatabase(databasePath);
    const snapshotId = "30000000-0000-4000-8000-000000000001";
    const card = JSON.parse(
      await readFile(
        new URL("../../../data/fixtures/commander-legality/catalog-projection.json", import.meta.url),
        "utf8",
      ),
    )[0].card;
    card.oracle_id = "10000000-0000-4000-8000-000000000001";
    const projection = normalizeScryfallCommanderCatalogFacts(card, {
      schemaVersion: 1,
      snapshotId,
      provider: "scryfall",
      feed: "all_cards",
      providerUpdatedAt: { state: "known", value: "2026-09-25T00:00:00.000Z" },
      retrievedAt: "2026-09-25T01:00:00.000Z",
      contentSha256: "a".repeat(64),
      sourceSchema: "scryfall-card-object-v11",
    });
    connection.sqlite
      .prepare("UPDATE source_snapshots SET source_schema='scryfall-card-object-v11' WHERE id=?")
      .run(snapshotId);
    connection.sqlite.prepare("INSERT INTO commander_catalog_fact_snapshots VALUES (?, 1, 1)").run(snapshotId);
    connection.sqlite
      .prepare("INSERT INTO commander_catalog_facts VALUES (?, ?, 1, ?)")
      .run(snapshotId, card.oracle_id, JSON.stringify(projection));
    connection.close();
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin: `http://${host}`, "x-mtg-tool-write-token": token };
    const payload = {
      content: "1 Fixture Card",
      format: "manabox-deck-text-v1",
      deckFormat: "commander-paper-multiplayer",
    };
    const preview = await app.inject({ method: "POST", url: "/api/decks/import/file/preview", headers, payload });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().notes).toEqual([
      "No commander was marked; the first line (Fixture Card) was set as the commander.",
    ]);
    const applied = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload: {
        ...payload,
        sourceContentSha256: preview.json().sourceContentSha256,
        expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
        title: "Imported deck",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(applied.statusCode, applied.body).toBe(201);
    expect(applied.json().document.version.entries[0].board).toBe("commander");
  });

  it("previews and applies reviewed CSV deck files and rejects unknown formats", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-csv-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin: `http://${host}`, "x-mtg-tool-write-token": token };
    const content = await readFile(new URL("./fixtures/moxfield-deck.csv", import.meta.url), "utf8");
    const format = "deck-csv-v1";
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content, format },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      summary: { matchedRows: 1, unresolvedRows: 1, invalidRows: 0 },
      rows: [
        { state: "matched", value: { board: "commander" } },
        {
          state: "unresolved",
          value: { name: "Invented Celestial Turnip", board: "mainboard" },
          resolution: { reason: "name-not-found" },
        },
      ],
    });
    const applied = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload: {
        content,
        format,
        sourceContentSha256: preview.json().sourceContentSha256,
        expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
        title: "CSV deck",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(applied.statusCode, applied.body).toBe(201);
    expect(applied.json().document.version.entries).toHaveLength(1);
    for (const url of ["/api/decks/import/file/preview", "/api/decks/import/file/apply"]) {
      const invalid = await app.inject({
        method: "POST",
        url,
        headers,
        payload: { content, format: "unknown", sourceContentSha256: preview.json().sourceContentSha256 },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toHaveProperty("error");
    }
  });

  it("creates and appends TXT and CSV deck files in explicit No format and keeps the stored format when omitted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-file-format-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const previewUrl = "/api/decks/import/file/preview";
    const applyUrl = "/api/decks/import/file/apply";
    const preview = (content: string, format: string, deckFormat?: string) =>
      app!.inject({
        method: "POST",
        url: previewUrl,
        headers,
        payload: { content, format, ...(deckFormat ? { deckFormat } : {}) },
      });
    const totals = (document: { version: { entries: Array<{ board: string; quantity: number }> } }) => ({
      commander: document.version.entries
        .filter((entry) => entry.board === "commander")
        .reduce((sum, entry) => sum + entry.quantity, 0),
      mainboard: document.version.entries
        .filter((entry) => entry.board === "mainboard")
        .reduce((sum, entry) => sum + entry.quantity, 0),
    });
    const cases = [
      {
        format: "manabox-deck-text-v1",
        createContent: "// COMMANDER\n1 Fixture Card (tst) 001\n\n1 Fixture Card (tst) 001",
        appendContent: "1 Fixture Card (tst) 001",
        omittedContent: "1 Fixture Card (tst) 001",
      },
      {
        format: "deck-csv-v1",
        createContent: "quantity,name,board\n1,Fixture Card,commander\n1,Fixture Card,mainboard",
        appendContent: "quantity,name\n1,Fixture Card",
        omittedContent: "quantity,name\n1,Fixture Card",
      },
    ] as const;
    for (const item of cases) {
      const createdPreview = await preview(item.createContent, item.format, "no-format");
      expect(createdPreview.statusCode, createdPreview.body).toBe(200);
      expect(createdPreview.json().state).toBe("ready");
      const created = await app.inject({
        method: "POST",
        url: applyUrl,
        headers,
        payload: {
          content: item.createContent,
          format: item.format,
          deckFormat: "no-format",
          sourceContentSha256: createdPreview.json().sourceContentSha256,
          expectedCatalogSnapshotId: createdPreview.json().expectedCatalogSnapshotId,
          title: `No format ${item.format}`,
          notes: "",
          preferences: deckPreferences(),
          choices: [],
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const first = created.json().document;
      expect(first.version).toMatchObject({ revision: 1, format: "no-format" });
      expect(totals(first)).toEqual({ commander: 1, mainboard: 1 });
      const deckId = first.deckId as string;
      const loaded = await app.inject({ url: `/api/decks/${deckId}`, headers: { host } });
      expect(loaded.json().document.version).toMatchObject({ revision: 1, format: "no-format" });

      const appendPreview = await preview(item.appendContent, item.format, "no-format");
      expect(appendPreview.statusCode, appendPreview.body).toBe(200);
      const appended = await app.inject({
        method: "POST",
        url: applyUrl,
        headers,
        payload: {
          content: item.appendContent,
          format: item.format,
          deckFormat: "no-format",
          sourceContentSha256: appendPreview.json().sourceContentSha256,
          expectedCatalogSnapshotId: appendPreview.json().expectedCatalogSnapshotId,
          title: "Ignored on append",
          notes: "",
          preferences: deckPreferences(),
          choices: [],
          targetDeckId: deckId,
          expectedActiveVersionId: first.version.versionId,
        },
      });
      expect(appended.statusCode, appended.body).toBe(200);
      const second = appended.json().document;
      expect(second.version).toMatchObject({
        revision: 2,
        previousVersionId: first.version.versionId,
        format: "no-format",
      });
      expect(totals(second)).toEqual({ commander: 1, mainboard: 2 });

      const omittedPreview = await preview(item.omittedContent, item.format);
      expect(omittedPreview.statusCode, omittedPreview.body).toBe(200);
      expect(omittedPreview.json().rows[0]?.value?.board).toBe("mainboard");
      const omitted = await app.inject({
        method: "POST",
        url: applyUrl,
        headers,
        payload: {
          content: item.omittedContent,
          format: item.format,
          sourceContentSha256: omittedPreview.json().sourceContentSha256,
          expectedCatalogSnapshotId: omittedPreview.json().expectedCatalogSnapshotId,
          title: "Ignored on append",
          notes: "",
          preferences: deckPreferences(),
          choices: [],
          targetDeckId: deckId,
          expectedActiveVersionId: second.version.versionId,
        },
      });
      expect(omitted.statusCode, omitted.body).toBe(200);
      const third = omitted.json().document;
      expect(third.version).toMatchObject({
        revision: 3,
        previousVersionId: second.version.versionId,
        format: "no-format",
      });
      expect(totals(third)).toEqual({ commander: 1, mainboard: 3 });
      const active = await app.inject({ url: `/api/decks/${deckId}`, headers: { host } });
      expect(active.json().document.version).toMatchObject({ revision: 3, format: "no-format" });
      const history = await app.inject({ url: `/api/decks/${deckId}/versions`, headers: { host } });
      expect(
        history.json().versions.map((version: { versionId: string; revision: number; active: boolean }) => ({
          versionId: version.versionId,
          revision: version.revision,
          active: version.active,
        })),
      ).toEqual([
        { versionId: third.version.versionId, revision: 3, active: true },
        { versionId: second.version.versionId, revision: 2, active: false },
        { versionId: first.version.versionId, revision: 1, active: false },
      ]);
      const previousVersion = await app.inject({
        url: `/api/decks/${deckId}/versions/${first.version.versionId}`,
        headers: { host },
      });
      expect(previousVersion.json().document.version).toMatchObject({
        revision: 1,
        format: "no-format",
        entries: first.version.entries,
      });
    }
  });

  it("rejects conflicting deck file formats and stale heads without writing while Commander stays Commander", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-file-format-conflict-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const previewUrl = "/api/decks/import/file/preview";
    const applyUrl = "/api/decks/import/file/apply";
    const content = "// COMMANDER\n1 Fixture Card (tst) 001";
    const preview = async (deckFormat?: string, sourceContent = content) => {
      const response = await app!.inject({
        method: "POST",
        url: previewUrl,
        headers,
        payload: { content: sourceContent, format: "manabox-deck-text-v1", ...(deckFormat ? { deckFormat } : {}) },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json() as { sourceContentSha256: string; expectedCatalogSnapshotId: string };
    };
    const apply = (
      source: { sourceContentSha256: string; expectedCatalogSnapshotId: string },
      deckFormat?: string,
      extra: Record<string, unknown> = {},
      sourceContent = content,
    ) =>
      app!.inject({
        method: "POST",
        url: applyUrl,
        headers,
        payload: {
          content: sourceContent,
          format: "manabox-deck-text-v1",
          ...(deckFormat ? { deckFormat } : {}),
          sourceContentSha256: source.sourceContentSha256,
          expectedCatalogSnapshotId: source.expectedCatalogSnapshotId,
          title: "Format control",
          notes: "Keep notes",
          preferences: deckPreferences(),
          choices: [],
          ...extra,
        },
      });
    const entriesWithoutIds = (entries: Array<Record<string, unknown>>) =>
      entries.map(({ entryId: _entryId, ...entry }) => entry);

    const noFormatSource = await preview("no-format");
    const noFormat = await apply(noFormatSource, "no-format");
    expect(noFormat.statusCode, noFormat.body).toBe(201);
    const noFormatDoc = noFormat.json().document;
    expect(noFormatDoc.version.format).toBe("no-format");
    const commanderSource = await preview("commander-paper-multiplayer");
    expect(commanderSource.sourceContentSha256).toBe(noFormatSource.sourceContentSha256);
    const commander = await apply(commanderSource, "commander-paper-multiplayer");
    expect(commander.statusCode, commander.body).toBe(201);
    const commanderDoc = commander.json().document;
    expect(commanderDoc.version.format).toBe("commander-paper-multiplayer");
    expect(entriesWithoutIds(commanderDoc.version.entries)).toEqual(entriesWithoutIds(noFormatDoc.version.entries));
    const defaultSource = await preview();
    expect(defaultSource.sourceContentSha256).toBe(noFormatSource.sourceContentSha256);
    const defaulted = await apply(defaultSource);
    expect(defaulted.statusCode, defaulted.body).toBe(201);
    expect(defaulted.json().document.version.format).toBe("commander-paper-multiplayer");

    const beforeConflict = (await app.inject({ url: `/api/decks/${noFormatDoc.deckId}`, headers: { host } })).json()
      .document;
    const conflictingPreview = await preview("commander-paper-multiplayer");
    const conflict = await apply(conflictingPreview, "commander-paper-multiplayer", {
      targetDeckId: noFormatDoc.deckId,
      expectedActiveVersionId: noFormatDoc.version.versionId,
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json().error).toMatch(/review the deck file again/i);
    const afterConflict = (await app.inject({ url: `/api/decks/${noFormatDoc.deckId}`, headers: { host } })).json()
      .document;
    expect(afterConflict).toEqual(beforeConflict);
    expect(
      (await app.inject({ url: `/api/decks/${noFormatDoc.deckId}/versions`, headers: { host } })).json().versions,
    ).toHaveLength(1);

    const commanderConflictPreview = await preview("no-format");
    const beforeCommanderConflict = (
      await app.inject({ url: `/api/decks/${commanderDoc.deckId}`, headers: { host } })
    ).json().document;
    const commanderConflict = await apply(commanderConflictPreview, "no-format", {
      targetDeckId: commanderDoc.deckId,
      expectedActiveVersionId: commanderDoc.version.versionId,
    });
    expect(commanderConflict.statusCode, commanderConflict.body).toBe(409);
    expect(commanderConflict.json().error).toMatch(/review the deck file again/i);
    expect((await app.inject({ url: `/api/decks/${commanderDoc.deckId}`, headers: { host } })).json().document).toEqual(
      beforeCommanderConflict,
    );

    const appendContent = "1 Fixture Card (tst) 001";
    const appendSource = await preview("commander-paper-multiplayer", appendContent);
    const commanderAppend = await apply(
      appendSource,
      "commander-paper-multiplayer",
      {
        targetDeckId: commanderDoc.deckId,
        expectedActiveVersionId: commanderDoc.version.versionId,
      },
      appendContent,
    );
    expect(commanderAppend.statusCode, commanderAppend.body).toBe(200);
    const commanderSecond = commanderAppend.json().document;
    expect(commanderSecond.version).toMatchObject({
      revision: 2,
      previousVersionId: commanderDoc.version.versionId,
      format: "commander-paper-multiplayer",
    });

    const beforeStale = (await app.inject({ url: `/api/decks/${commanderDoc.deckId}`, headers: { host } })).json()
      .document;
    const stale = await apply(
      appendSource,
      "commander-paper-multiplayer",
      {
        targetDeckId: commanderDoc.deckId,
        expectedActiveVersionId: commanderDoc.version.versionId,
      },
      appendContent,
    );
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error).toContain("Deck changed after it was read");
    expect((await app.inject({ url: `/api/decks/${commanderDoc.deckId}`, headers: { host } })).json().document).toEqual(
      beforeStale,
    );
    expect(
      (await app.inject({ url: `/api/decks/${commanderDoc.deckId}/versions`, headers: { host } })).json().versions,
    ).toHaveLength(2);
    const previous = await app.inject({
      url: `/api/decks/${commanderDoc.deckId}/versions/${commanderDoc.version.versionId}`,
      headers: { host },
    });
    expect(previous.json().document.version).toMatchObject({
      revision: 1,
      format: "commander-paper-multiplayer",
      entries: commanderDoc.version.entries,
    });
  });

  it("imports matched deck lines, reports unmatched rows, and publishes deck progress", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-progress-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const importId = randomUUID();
    const headers = {
      host,
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
      "x-mtg-tool-import-id": importId,
    };
    const content = "1 Fixture Card (tst) 001\n1 Missing Fixture";
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content, format: "manabox-deck-text-v1" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      state: "needs-review",
      summary: { matchedRows: 1, unresolvedRows: 1 },
    });
    const matched = await app.inject({
      method: "GET",
      url: `/api/decks/import/progress/${importId}`,
      headers: { host },
    });
    expect(matched.statusCode).toBe(200);
    expect(matched.json()).toMatchObject({ phase: "matching", done: false });
    expect(matched.json().percent).toBeLessThan(100);

    const created = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload: {
        content,
        format: "manabox-deck-text-v1",
        sourceContentSha256: preview.json().sourceContentSha256,
        expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
        title: "Matched deck",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().document.version.entries).toHaveLength(1);
    expect(created.json().document.version.entries[0]).toMatchObject({
      name: "Fixture Card",
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
    });

    const finished = await app.inject({
      method: "GET",
      url: `/api/decks/import/progress/${importId}`,
      headers: { host },
    });
    expect(finished.statusCode).toBe(200);
    expect(finished.json()).toEqual({ phase: "saving", completed: 2, total: 2, percent: 100, done: true });

    // A paste whose only card line is unmatched must not create an empty deck.
    const failingId = randomUUID();
    const failingHeaders = { ...headers, "x-mtg-tool-import-id": failingId };
    const failingPreview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers: failingHeaders,
      payload: { content: "1 Missing Fixture", format: "manabox-deck-text-v1" },
    });
    expect(failingPreview.statusCode).toBe(200);
    expect(failingPreview.json()).toMatchObject({ state: "needs-review", summary: { matchedRows: 0 } });
    const refused = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers: failingHeaders,
      payload: {
        content: "1 Missing Fixture",
        format: "manabox-deck-text-v1",
        sourceContentSha256: failingPreview.json().sourceContentSha256,
        expectedCatalogSnapshotId: failingPreview.json().expectedCatalogSnapshotId,
        title: "All failing",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "No deck lines matched a card; nothing was imported." });
    const directoryAfterFailure = await app.inject({ method: "GET", url: "/api/decks", headers: { host } });
    expect(directoryAfterFailure.json().decks).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ title: "All failing" })]),
    );
  });

  it("refuses an active import id and creates again only after the deck is fully deleted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-import-refusal-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const content = "1 Fixture Card (tst) 001";
    const importId = randomUUID();
    const headers = {
      host,
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
      "x-mtg-tool-import-id": importId,
    };
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content, format: "manabox-deck-text-v1" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const payload = {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.json().sourceContentSha256,
      expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
      title: "Refused replay deck",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
    };
    const apply = (applyHeaders: Record<string, string>, body: object = payload) =>
      app!.inject({
        method: "POST",
        url: "/api/decks/import/file/apply",
        headers: applyHeaders,
        payload: body,
      });
    const titles = async () =>
      (await app!.inject({ method: "GET", url: "/api/decks", headers: { host } }))
        .json()
        .decks.map((deck: { title: string }) => deck.title);
    const refusedReplayCount = async () => (await titles()).filter((title) => title === "Refused replay deck").length;

    const created = await apply(headers);
    expect(created.statusCode, created.body).toBe(201);
    const deckId = created.json().document.deckId as string;
    const versionId = created.json().document.version.versionId as string;
    expect(await refusedReplayCount()).toBe(1);

    // The first response was lost: the same import id refuses instead of
    // replaying stale details or committing a duplicate.
    const replayed = await apply(headers);
    expect(replayed.statusCode, replayed.body).toBe(409);
    expect(replayed.headers["cache-control"]).toBe("no-store");
    expect(replayed.json()).toMatchObject({
      code: "deck-import-id-used",
      deckId,
      error: "This import already created the deck 'Refused replay deck'. Open it from Decks, or start a new import.",
    });
    expect(await refusedReplayCount()).toBe(1);

    // A changed title is still the same import id: it must not create a deck.
    const renamed = await apply(headers, { ...payload, title: "Renamed replay deck" });
    expect(renamed.statusCode, renamed.body).toBe(409);
    expect(renamed.json()).toMatchObject({ code: "deck-import-id-used", deckId });
    expect(await refusedReplayCount()).toBe(1);
    expect(await titles()).not.toContain("Renamed replay deck");

    // A refusal still needs the write token: the guard chain is unchanged.
    const unauthorized = await apply({
      host,
      origin,
      "content-type": "application/json",
      "x-mtg-tool-import-id": importId,
    });
    expect(unauthorized.statusCode).toBe(403);
    expect(await refusedReplayCount()).toBe(1);

    // A different import id is a different import and creates its own deck.
    const otherId = randomUUID();
    const otherPreview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers: { ...headers, "x-mtg-tool-import-id": otherId },
      payload: { content, format: "manabox-deck-text-v1" },
    });
    expect(otherPreview.statusCode).toBe(200);
    const other = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers: { ...headers, "x-mtg-tool-import-id": otherId },
      payload: {
        ...payload,
        title: "Second refused replay deck",
        sourceContentSha256: otherPreview.json().sourceContentSha256,
      },
    });
    expect(other.statusCode, other.body).toBe(201);
    expect(other.json().document.deckId).not.toBe(deckId);
    expect(await titles()).toEqual(expect.arrayContaining(["Refused replay deck", "Second refused replay deck"]));

    // A full deletion leaves nothing behind, so the explicit Create click may
    // import again under the same id and recreates the same deterministic deck.
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/decks/${deckId}`,
      headers,
      payload: { expectedActiveVersionId: versionId },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    expect(await refusedReplayCount()).toBe(0);
    const recreated = await apply(headers);
    expect(recreated.statusCode, recreated.body).toBe(201);
    expect(recreated.json().document.deckId).toBe(deckId);
    expect(recreated.json().document.version.revision).toBe(1);
    expect(await refusedReplayCount()).toBe(1);
    expect(await titles()).toEqual(expect.arrayContaining(["Refused replay deck", "Second refused replay deck"]));
  });

  it("refuses an import id whose decks row is retained after retirement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-import-retained-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const importId = randomUUID();
    const headers = {
      host,
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
      "x-mtg-tool-import-id": importId,
    };
    const content = "1 Fixture Card (tst) 001";
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content, format: "manabox-deck-text-v1" },
    });
    const payload = {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.json().sourceContentSha256,
      expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
      title: "Retained deck",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload,
    });
    expect(created.statusCode, created.body).toBe(201);
    const deckId = created.json().document.deckId as string;

    // A retired deck keeps its `decks` row and history but loses its head.
    const owner = openDatabase(databasePath);
    try {
      owner.sqlite.prepare("DELETE FROM deck_presentations WHERE deck_id = ?").run(deckId);
      owner.sqlite.prepare("DELETE FROM deck_heads WHERE deck_id = ?").run(deckId);
    } finally {
      owner.close();
    }
    expect((await app.inject({ method: "GET", url: "/api/decks", headers: { host } })).json().decks).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ deckId })]),
    );

    const refused = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload,
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toEqual({
      code: "deck-import-id-used",
      error: "This import already created a deck that is no longer active. Start a new import.",
    });
  });

  it("maps a concurrent same-import-id create to 409 instead of 400", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-import-concurrent-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const importId = randomUUID();
    const headers = {
      host,
      origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
      "x-mtg-tool-import-id": importId,
    };
    const content = "1 Fixture Card (tst) 001";
    const preview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content, format: "manabox-deck-text-v1" },
    });
    const payload = {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.json().sourceContentSha256,
      expectedCatalogSnapshotId: preview.json().expectedCatalogSnapshotId,
      title: "Concurrent deck",
      notes: "",
      preferences: deckPreferences(),
      choices: [],
    };
    const apply = () => app!.inject({ method: "POST", url: "/api/decks/import/file/apply", headers, payload });
    const titles = async () =>
      (await app!.inject({ method: "GET", url: "/api/decks", headers: { host } }))
        .json()
        .decks.map((deck: { title: string }) => deck.title);

    const raced = await Promise.all([apply(), apply()]);
    expect(raced.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    const refused = raced.find((response) => response.statusCode === 409)!;
    expect(refused.json()).toMatchObject({ code: "deck-import-id-used" });
    expect(refused.json().error).not.toMatch(/SQLITE|UNIQUE|constraint/i);

    // A later repeated create is refused the same way, never a raw 400.
    const repeated = await apply();
    expect(repeated.statusCode, repeated.body).toBe(409);
    expect(repeated.json()).toMatchObject({ code: "deck-import-id-used" });
    expect((await titles()).filter((title) => title === "Concurrent deck")).toEqual(["Concurrent deck"]);
  });

  it("saves deck presentation atomically through a guarded route with exact-art eligibility", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p2-presentation-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-16T12:00:00.000Z"),
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const art = { printingId: "20000000-0000-4000-8000-000000000001", faceIndex: -1 };

    const fileContent = "// COMMANDER\n1 Fixture Card (tst) 001";
    const filePreview = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/preview",
      headers,
      payload: { content: fileContent, format: "manabox-deck-text-v1" },
    });
    const imported = await app.inject({
      method: "POST",
      url: "/api/decks/import/file/apply",
      headers,
      payload: {
        content: fileContent,
        format: "manabox-deck-text-v1",
        sourceContentSha256: filePreview.json().sourceContentSha256,
        expectedCatalogSnapshotId: filePreview.json().expectedCatalogSnapshotId,
        title: "Presentation deck",
        notes: "",
        preferences: deckPreferences(),
        choices: [],
      },
    });
    const deckId = imported.json().document.deckId as string;
    const versionId = imported.json().document.version.versionId as string;
    const url = `/api/decks/${deckId}/presentation`;

    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers: { host, origin, "content-type": "application/json" },
          payload: { title: "Presentation deck", expectedActiveVersionId: versionId, artwork: art },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers,
          payload: { title: "Presentation deck" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers,
          payload: {
            title: "Presentation deck",
            expectedActiveVersionId: versionId,
            artwork: { printingId: "20000000-0000-4000-8000-000000000099", faceIndex: -1 },
          },
        })
      ).statusCode,
    ).toBe(400);

    const artOnly = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: { title: "Presentation deck", expectedActiveVersionId: versionId, artwork: art },
    });
    expect(artOnly.statusCode).toBe(200);
    expect(artOnly.headers["cache-control"]).toBe("no-store");
    expect(artOnly.json()).toMatchObject({ artwork: art, document: { version: { revision: 1 } } });

    const directoryAfterArt = await app.inject({ method: "GET", url: "/api/decks", headers: { host } });
    expect(directoryAfterArt.json().decks.find((deck: { deckId: string }) => deck.deckId === deckId).artwork).toEqual(
      art,
    );

    const combined = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: { title: "Renamed presentation deck", expectedActiveVersionId: versionId, artwork: art },
    });
    expect(combined.statusCode).toBe(200);
    expect(combined.json()).toMatchObject({
      artwork: art,
      document: { version: { revision: 2, title: "Renamed presentation deck" } },
    });
    const newVersionId = combined.json().document.version.versionId as string;

    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          headers,
          payload: { title: "Stale rename", expectedActiveVersionId: versionId, artwork: art },
        })
      ).statusCode,
    ).toBe(409);

    const cleared = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: { title: "Renamed presentation deck", expectedActiveVersionId: newVersionId, artwork: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ artwork: null, document: { version: { revision: 2 } } });

    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/decks/00000000-0000-4000-8000-000000000000/presentation",
          headers,
          payload: { title: "Missing", expectedActiveVersionId: versionId, artwork: null },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("reports failed background refreshes without replacing the active catalog", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-refresh-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      catalogWorkingDirectory: join(directory, "ingestion"),
      refreshRunner: async () => {
        throw new Error("Fixture network unavailable");
      },
    });
    const origin = "http://127.0.0.1:4310";
    const health = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "127.0.0.1:4310", origin },
    });
    const token = health.json().writeToken as string;
    const started = await app.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers: {
        host: "127.0.0.1:4310",
        origin,
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      },
      payload: {},
    });
    expect(started.statusCode).toBe(202);

    await vi.waitFor(async () => {
      const status = await app!.inject({
        method: "GET",
        url: "/api/catalog/status",
        headers: { host: "127.0.0.1:4310" },
      });
      expect(status.json()).toMatchObject({
        active: { snapshotId: "30000000-0000-4000-8000-000000000001" },
        refresh: { state: "failed", error: "Fixture network unavailable" },
      });
    });
  });

  it("publishes measured refresh progress and never revives a terminal state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-f2-progress-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    let publish: ((progress: CatalogRefreshProgress) => void) | undefined;
    let finish: (() => void) | undefined;
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      now: () => new Date("2026-09-13T12:00:00.000Z"),
      refreshRunner: async ({ onProgress }) => {
        publish = onProgress;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return {
          activation: {
            snapshotId: "30000000-0000-4000-8000-000000000001",
            reusedActiveSnapshot: false,
          },
        } as unknown as CatalogRefreshReport;
      },
    });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const status = async () => (await app!.inject({ url: "/api/catalog/status", headers: { host } })).json();

    expect((await app.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} })).statusCode).toBe(
      202,
    );
    try {
      expect((await status()).refresh).toMatchObject({
        state: "running",
        startedAt: "2026-09-13T12:00:00.000Z",
      });
      expect((await status()).refresh.progress).toBeUndefined();

      // A real counter with a real total, published by the running job.
      const measured = {
        phase: "downloading",
        phaseStartedAt: "2026-09-13T12:00:01.000Z",
        lastProgressAt: "2026-09-13T12:00:05.000Z",
        counter: { completed: 40, total: 100, unit: "bytes" },
      };
      publish!(measured);
      await vi.waitFor(async () => {
        expect((await status()).refresh.progress).toEqual(measured);
      });
      // The whole status body satisfies the canonical browser contract.
      catalogStatusResponseSchema.parse(await status());

      finish!();
      await vi.waitFor(async () => {
        expect((await status()).refresh).toMatchObject({ state: "succeeded" });
      });
      // The terminal state drops the measurement instead of freezing a stale one,
      // and a late value cannot revive the finished run.
      expect((await status()).refresh.progress).toBeUndefined();
      publish!({ ...measured, phase: "staging" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const settled = await status();
      expect(settled.refresh.state).toBe("succeeded");
      expect(settled.refresh.progress).toBeUndefined();
      expect((await app.inject({ url: "/api/catalog/status", headers: { host: "example.com" } })).statusCode).toBe(403);
    } finally {
      // Never leave the runner pending, so a failed assertion above cannot hang
      // the app-close hook.
      finish?.();
    }
  });

  it("runs a verified backup in the background and reports its manifest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p1-11-backup-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      backupDirectory: join(directory, "backups"),
      backupRunner: async (_connection, backupPath) => ({
        backupPath,
        manifestPath: `${backupPath}.manifest.json`,
        manifest: {
          formatVersion: 1,
          createdAt: "2026-09-13T12:00:00.000Z",
          schemaVersion: CURRENT_SCHEMA_VERSION,
          sourceSnapshotIds: ["30000000-0000-4000-8000-000000000001"],
          databaseSha256: "b".repeat(64),
        },
      }),
      now: () => new Date("2026-09-13T12:00:00.000Z"),
    });
    const origin = "http://127.0.0.1:4310";
    const health = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "127.0.0.1:4310", origin },
    });
    const token = health.json().writeToken as string;
    const started = await app.inject({
      method: "POST",
      url: "/api/system/backup",
      headers: {
        host: "127.0.0.1:4310",
        origin,
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      },
      payload: {},
    });
    expect(started.statusCode).toBe(202);
    await vi.waitFor(async () => {
      const status = await app!.inject({
        method: "GET",
        url: "/api/system/backup/status",
        headers: { host: "127.0.0.1:4310" },
      });
      expect(status.json()).toMatchObject({
        backup: {
          state: "succeeded",
          schemaVersion: CURRENT_SCHEMA_VERSION,
          databaseSha256: "b".repeat(64),
        },
      });
    });
  });

  it("rejects missing review versions, stale heads, changed files, and unacknowledged warnings without changing inventory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-acceptance-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const csv = "quantity,name,custom_note\n2,Fixture Card,retained\n";
    const preview = (
      await app.inject({ method: "POST", url: "/api/collection/import/preview", headers, payload: { csv } })
    ).json();
    expect(preview.hasWarnings).toBe(true);
    expect(preview.issues[0].message).toContain("custom_note");
    const base = { csv, contentSha256: preview.contentSha256 };
    const apply = (payload: object) =>
      app!.inject({ method: "POST", url: "/api/collection/import/apply", headers, payload });
    expect((await apply(base)).statusCode).toBe(400);
    expect((await apply({ ...base, expectedActiveSnapshotId: null })).statusCode).toBe(422);
    expect((await apply({ ...base, csv: csv.replace("2,", "3,"), expectedActiveSnapshotId: null })).statusCode).toBe(
      409,
    );
    const accepted = await apply({ ...base, expectedActiveSnapshotId: null, acknowledgeWarnings: true });
    expect(accepted.json().state).toBe("applied");
    expect((await apply({ ...base, expectedActiveSnapshotId: null, acknowledgeWarnings: true })).statusCode).toBe(409);
    const repeated = await apply({
      ...base,
      expectedActiveSnapshotId: accepted.json().snapshotId,
      acknowledgeWarnings: true,
    });
    expect(repeated.json().state).toBe("applied");
    expect((await app.inject({ url: "/api/collection", headers: { host } })).json().totalQuantity).toBe(4);
  });

  it("cancels a running refresh, rejects a duplicate, and permits a later retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-cancel-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      refreshRunner: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener("abort", () => reject(new Error("cancelled fixture")), { once: true });
        }),
    });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const start = () => app!.inject({ method: "POST", url: "/api/catalog/refresh", headers, payload: {} });
    const cancel = () => app!.inject({ method: "POST", url: "/api/catalog/refresh/cancel", headers, payload: {} });
    expect((await start()).statusCode).toBe(202);
    expect((await start()).statusCode).toBe(409);
    expect((await cancel()).statusCode).toBe(202);
    await vi.waitFor(async () => {
      expect((await app!.inject({ url: "/api/catalog/status", headers: { host } })).json()).toMatchObject({
        active: { snapshotId: "30000000-0000-4000-8000-000000000001" },
        refresh: { state: "cancelled" },
      });
    });
    expect((await start()).statusCode).toBe(202);
    expect((await cancel()).statusCode).toBe(202);
  });

  it("creates an actual verified backup using the default worker and keeps reads available", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-worker-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, backupDirectory: directory });
    const host = "127.0.0.1:4310";
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": token,
    };
    const start = await app.inject({ method: "POST", url: "/api/system/backup", headers, payload: {} });
    expect(start.statusCode).toBe(202);
    expect(start.json().backup.state).toBe("running");
    expect((await app.inject({ url: "/api/cards/search?q=Fixture", headers: { host } })).json().matches).toHaveLength(
      1,
    );
    await vi.waitFor(
      async () => {
        const backup = (await app!.inject({ url: "/api/system/backup/status", headers: { host } })).json().backup;
        expect(backup.state, backup.error).toBe("succeeded");
        const manifest = JSON.parse(await readFile(join(directory, `${backup.fileName}.manifest.json`), "utf8"));
        expect(manifest.databaseSha256).toBe(backup.databaseSha256);
      },
      { timeout: 5000 },
    );
  });

  it("hydrates exact collection image targets explicitly with progress, counts, and cancellation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-media-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 3]);
    const fetcher = vi.fn(async () => new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }));
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const health = await app.inject({ url: "/api/health", headers: { host, origin } });
    const token = health.json().writeToken as string;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const csv = "quantity,scryfall_id\n2,20000000-0000-4000-8000-000000000001\n";
    const preview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers,
      payload: { csv },
    });
    await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers,
      payload: {
        csv,
        contentSha256: preview.json().contentSha256,
        expectedActiveSnapshotId: null,
      },
    });

    const start = () => app!.inject({ method: "POST", url: "/api/media/hydrate/collection", headers, payload: {} });
    const status = () => app!.inject({ method: "GET", url: "/api/media/status", headers: { host } });
    expect((await status()).json()).toMatchObject({ cache: { configured: true }, hydrate: { state: "idle" } });

    const first = await start();
    expect(first.statusCode).toBe(202);
    expect(first.json().hydrate.state).toBe("running");
    await vi.waitFor(async () => {
      expect((await status()).json().hydrate).toMatchObject({
        state: "succeeded",
        summary: {
          targets: 2,
          missing: 0,
          unresolvedLots: 0,
          printings: 1,
          alreadyCached: 0,
          stored: 2,
          failed: 0,
        },
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const second = await start();
    expect(second.statusCode).toBe(202);
    await vi.waitFor(async () => {
      expect((await status()).json().hydrate).toMatchObject({
        state: "succeeded",
        summary: { targets: 2, alreadyCached: 2, stored: 0, failed: 0, bytesStored: 0 },
      });
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects duplicate hydration starts, cancels a running job, and keeps disabled caches explicit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-media-cancel-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedCatalog(databasePath);
    const fetcher = vi.fn(
      (_uri: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error(init.signal?.reason ?? "aborted")), {
            once: true,
          });
        }),
    );
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as unknown as typeof fetch,
    });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host, origin } })).json().writeToken as string;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const csv = "quantity,scryfall_id\n1,20000000-0000-4000-8000-000000000001\n";
    const preview = await app.inject({
      method: "POST",
      url: "/api/collection/import/preview",
      headers,
      payload: { csv },
    });
    await app.inject({
      method: "POST",
      url: "/api/collection/import/apply",
      headers,
      payload: { csv, contentSha256: preview.json().contentSha256, expectedActiveSnapshotId: null },
    });

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/media/hydrate/collection",
          headers: { host, origin, "content-type": "application/json" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    const start = () => app!.inject({ method: "POST", url: "/api/media/hydrate/collection", headers, payload: {} });
    const cancel = () =>
      app!.inject({ method: "POST", url: "/api/media/hydrate/collection/cancel", headers, payload: {} });
    const status = () => app!.inject({ method: "GET", url: "/api/media/status", headers: { host } });
    expect((await start()).statusCode).toBe(202);
    expect((await start()).statusCode).toBe(409);
    expect((await cancel()).statusCode).toBe(202);
    await vi.waitFor(async () => {
      const hydrate = (await status()).json().hydrate;
      expect(hydrate.state).toBe("cancelled");
      expect(hydrate.summary.targets).toBe(2);
      expect(hydrate.summary.stored + hydrate.summary.alreadyCached + hydrate.summary.failed).toBeLessThan(
        hydrate.summary.targets,
      );
    });
    expect((await cancel()).statusCode).toBe(409);
    await app.close();

    const disabled = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, imageCacheDirectory: false });
    const disabledToken = (await disabled.inject({ url: "/api/health", headers: { host, origin } })).json()
      .writeToken as string;
    const disabledHeaders = { ...headers, "x-mtg-tool-write-token": disabledToken };
    const disabledStart = await disabled.inject({
      method: "POST",
      url: "/api/media/hydrate/collection",
      headers: disabledHeaders,
      payload: {},
    });
    expect(disabledStart.statusCode).toBe(503);
    expect(disabledStart.json()).toEqual({ error: "Local image cache is disabled" });
    expect(
      (await disabled.inject({ method: "GET", url: "/api/media/status", headers: { host } })).json(),
    ).toMatchObject({ cache: { configured: false }, hydrate: { state: "idle" } });
    await disabled.close();
  });

  it("rejects malformed authorities and repeated query values", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    for (const host of ["other@localhost:4310", "127.0.0.1:4310/path", "localhost.evil.test"]) {
      expect((await app.inject({ url: "/api/health", headers: { host } })).statusCode).toBe(403);
    }
    expect(
      (await app.inject({ url: "/api/health", headers: { host: "[::1]:4310", origin: "http://[::1]:4310" } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: "/api/cards/search?q=a&q=b", headers: { host: "localhost:4310" } })).statusCode,
    ).toBe(400);
  });

  it("serves guarded local printing images, storing on miss and reading verified cache hits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    let imageFetchSignal: AbortSignal | undefined;
    const fetcher = vi.fn(async (_uri: string | URL | Request, init?: RequestInit) => {
      imageFetchSignal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };
    const url = "/api/images/20000000-0000-4000-8000-000000000001/-1/small";

    const stored = await app.inject({ method: "GET", url, headers });
    expect(stored.statusCode).toBe(200);
    expect(stored.headers["content-type"]).toBe("image/png");
    expect(stored.headers["content-length"]).toBe(String(bytes.length));
    expect(stored.headers["cache-control"]).toBe("private, no-cache");
    expect(stored.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(stored.headers["x-mtg-tool-image-cache"]).toBe("stored");
    expect(stored.headers["x-mtg-tool-image-source"]).toBe("https://cards.scryfall.io/small/fixture.jpg");
    expect(stored.headers["x-mtg-tool-image-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.headers["x-mtg-tool-image-fetched-at"]).toEqual(expect.any(String));
    expect(stored.headers["x-mtg-tool-image-provider-status"]).toBe("highres_scan");
    expect(stored.headers["x-mtg-tool-image-snapshot"]).toBe("30000000-0000-4000-8000-000000000001");
    expect(stored.rawPayload).toEqual(Buffer.from(bytes));
    expect(imageFetchSignal?.aborted).toBe(false);

    const hit = await app.inject({ method: "GET", url, headers });
    expect(hit.statusCode).toBe(200);
    expect(hit.headers["x-mtg-tool-image-cache"]).toBe("hit");
    expect(hit.rawPayload).toEqual(Buffer.from(bytes));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("serves verified local set symbols through the guarded loopback route", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbols-"));
    temporaryDirectories.push(directory);
    const svg =
      '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    const fetcher = vi.fn(async () => new Response(svg, { headers: { "content-type": "image/svg+xml" } }));
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };
    const url = "/api/set-symbols/CMR";

    const stored = await app.inject({ method: "GET", url, headers });
    expect(stored.statusCode).toBe(200);
    expect(stored.headers["content-type"]).toBe("image/svg+xml");
    expect(stored.headers["content-length"]).toBe(String(Buffer.byteLength(svg)));
    expect(stored.headers["cache-control"]).toBe("no-store");
    expect(stored.headers["x-content-type-options"]).toBe("nosniff");
    expect(stored.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    expect(stored.headers["x-mtg-tool-image-cache"]).toBe("stored");
    expect(stored.headers["x-mtg-tool-image-source"]).toBe("https://svgs.scryfall.io/sets/cmr.svg?1796014800");
    expect(stored.headers["x-mtg-tool-image-sha256"]).toBe(createHash("sha256").update(svg).digest("hex"));
    expect(stored.body).toBe(svg);
    expect((await app.inject({ url: "/api/health", headers })).headers["content-security-policy"]).toContain(
      "script-src 'self'",
    );

    const hit = await app.inject({ method: "GET", url, headers });
    expect(hit.statusCode).toBe(200);
    expect(hit.headers["x-mtg-tool-image-cache"]).toBe("hit");
    expect(hit.body).toBe(svg);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("resolves a set symbol from the sourced icon and keeps a missing one explicit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbols-alias-"));
    temporaryDirectories.push(directory);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const uri = String(input);
      return uri.includes("/grn.svg?")
        ? new Response(svg, { headers: { "content-type": "image/svg+xml" } })
        : new Response("", { status: 404 });
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };

    // gk1's own icon path 404s; Scryfall names grn.svg as the set's icon.
    const aliased = await app.inject({ method: "GET", url: "/api/set-symbols/gk1", headers });
    expect(aliased.statusCode).toBe(200);
    expect(aliased.headers["x-mtg-tool-image-source"]).toBe("https://svgs.scryfall.io/sets/grn.svg?1796014800");
    expect(aliased.headers["x-mtg-tool-image-cache"]).toBe("stored");
    expect(aliased.body).toBe(svg);
    expect(fetcher).toHaveBeenCalledWith("https://svgs.scryfall.io/sets/grn.svg?1796014800", expect.anything());
    const hit = await app.inject({ method: "GET", url: "/api/set-symbols/gk1", headers });
    expect(hit.headers["x-mtg-tool-image-cache"]).toBe("hit");

    const missing = await app.inject({ method: "GET", url: "/api/set-symbols/zzz", headers });
    expect(missing.statusCode).toBe(204);
    expect(missing.headers["x-mtg-tool-set-symbol"]).toBe("missing");
    expect(missing.headers["cache-control"]).toBe("no-store");
    expect(missing.body).toBe("");
    expect(missing.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid set-symbol codes and keeps cached misses and a disabled cache explicit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbols-states-"));
    temporaryDirectories.push(directory);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: (async () => {
        throw new Error("Fixture network offline");
      }) as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };
    for (const url of ["/api/set-symbols/..%2F..%2Fetc", "/api/set-symbols/not-a-code"]) {
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: "GET", url: "/api/set-symbols/cmr/extra", headers })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: "/api/set-symbols/cmr", headers: { host: "evil.test" } })).statusCode,
    ).toBe(403);
    const miss = await app.inject({ method: "GET", url: "/api/set-symbols/cmr", headers });
    expect(miss.statusCode).toBe(502);
    expect(miss.json()).toEqual({ state: "unavailable", reason: "Fixture network offline" });
    await app.close();
    app = undefined;

    const disabled = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: false,
    });
    const response = await disabled.inject({ method: "GET", url: "/api/set-symbols/cmr", headers });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Local image cache is disabled" });
    await disabled.close();
  });

  it("refuses non-SVG and oversized set-symbol provider bodies at the route", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbols-bodies-"));
    temporaryDirectories.push(directory);
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const uri = String(input);
      if (uri.includes("/bad.svg?")) {
        return new Response("<html></html>", { headers: { "content-type": "text/html" } });
      }
      if (uri.includes("/fake.svg?")) {
        return new Response("<html></html>", { headers: { "content-type": "image/svg+xml" } });
      }
      return new Response(new Uint8Array(MAX_SET_SYMBOL_BYTES + 1), {
        headers: { "content-type": "image/svg+xml" },
      });
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };
    const setSymbolCsp = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

    const badType = await app.inject({ method: "GET", url: "/api/set-symbols/bad", headers });
    expect(badType.statusCode).toBe(502);
    expect(badType.headers["content-security-policy"]).toBe(setSymbolCsp);
    expect(badType.json()).toEqual({
      state: "unavailable",
      reason: "Image response has an unsupported content type.",
    });

    const fakeSvg = await app.inject({ method: "GET", url: "/api/set-symbols/fake", headers });
    expect(fakeSvg.statusCode).toBe(502);
    expect(fakeSvg.json()).toEqual({
      state: "unavailable",
      reason: "Image response bytes do not match the declared content type.",
    });

    const oversized = await app.inject({ method: "GET", url: "/api/set-symbols/big", headers });
    expect(oversized.statusCode).toBe(502);
    expect(oversized.json()).toMatchObject({ state: "unavailable" });
    expect(oversized.json().reason).toContain("size limit");
  });

  it("serves a stale recent set symbol at once and swaps in a changed provider icon", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbol-refresh-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedSetReleaseCatalog(databasePath, [{ code: "trk", releasedAt: dateDaysAgo(10) }]);
    const cacheDirectory = join(directory, "media");
    const oldSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    const newSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>';
    await seedSetSymbolCache(cacheDirectory, "trk", oldSvg, new Date(Date.now() - 8 * DAY_MS).toISOString());
    const fetcher = vi.fn(async () => new Response(newSvg, { headers: { "content-type": "image/svg+xml" } }));
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: cacheDirectory,
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };

    const first = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
    expect(first.statusCode).toBe(200);
    expect(first.body).toBe(oldSvg);
    expect(first.headers["x-mtg-tool-image-cache"]).toBe("hit");

    // Probing through the route can race the re-check's image/manifest renames: the
    // reader then discards the entry and fetches again. Wait for the committed
    // manifest, then assert the swap and that the provider was called once.
    await vi.waitFor(
      async () =>
        expect((await readSetSymbolManifest(cacheDirectory, "trk")).sha256).toBe(
          createHash("sha256").update(newSvg).digest("hex"),
        ),
      { timeout: 15_000 },
    );
    const next = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
    expect(next.statusCode).toBe(200);
    expect(next.body).toBe(newSvg);
    expect(next.headers["x-mtg-tool-image-cache"]).toBe("hit");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not re-check a young symbol or a set released over 180 days ago", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbol-fresh-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedSetReleaseCatalog(databasePath, [
      { code: "trk", releasedAt: dateDaysAgo(10) },
      { code: "old", releasedAt: dateDaysAgo(400) },
    ]);
    const cacheDirectory = join(directory, "media");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    await seedSetSymbolCache(cacheDirectory, "trk", svg, new Date(Date.now() - DAY_MS).toISOString());
    await seedSetSymbolCache(cacheDirectory, "old", svg, new Date(Date.now() - 8 * DAY_MS).toISOString());
    const fetcher = vi.fn(async () => {
      throw new Error("Fixture network offline");
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: cacheDirectory,
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };

    for (const code of ["trk", "old"]) {
      const response = await app.inject({ method: "GET", url: `/api/set-symbols/${code}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(svg);
      expect(response.headers["x-mtg-tool-image-cache"]).toBe("hit");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("re-checks a stale symbol whose set release date is unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbol-unknown-"));
    temporaryDirectories.push(directory);
    const cacheDirectory = join(directory, "media");
    const oldSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    const newSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>';
    await seedSetSymbolCache(cacheDirectory, "trk", oldSvg, new Date(Date.now() - 8 * DAY_MS).toISOString());
    const fetcher = vi.fn(async () => new Response(newSvg, { headers: { "content-type": "image/svg+xml" } }));
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: cacheDirectory,
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };

    const first = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
    expect(first.statusCode).toBe(200);
    expect(first.body).toBe(oldSvg);
    await vi.waitFor(
      async () =>
        expect((await readSetSymbolManifest(cacheDirectory, "trk")).sha256).toBe(
          createHash("sha256").update(newSvg).digest("hex"),
        ),
      { timeout: 15_000 },
    );
    const next = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
    expect(next.statusCode).toBe(200);
    expect(next.body).toBe(newSvg);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps serving a stale cached symbol when the re-check returns 404 or 502", async () => {
    for (const status of [404, 502]) {
      const directory = await mkdtemp(join(tmpdir(), `mtg-tool-api-symbol-fail-${status}-`));
      temporaryDirectories.push(directory);
      const databasePath = join(directory, "catalog.sqlite");
      seedSetReleaseCatalog(databasePath, [{ code: "trk", releasedAt: dateDaysAgo(10) }]);
      const cacheDirectory = join(directory, "media");
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
      await seedSetSymbolCache(cacheDirectory, "trk", svg, new Date(Date.now() - 8 * DAY_MS).toISOString());
      const fetcher = vi.fn(async () => new Response("", { status }));
      app = await buildApp({
        serveWeb: false,
        catalogDatabasePath: databasePath,
        imageCacheDirectory: cacheDirectory,
        imageFetcher: fetcher as typeof fetch,
      });
      const headers = { host: "127.0.0.1:4310" };

      const first = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
      expect(first.statusCode).toBe(200);
      expect(first.body).toBe(svg);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

      const second = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
      expect(second.statusCode).toBe(200);
      expect(second.body).toBe(svg);
      expect(second.headers["x-mtg-tool-image-cache"]).toBe("hit");
      expect(second.headers["x-mtg-tool-set-symbol"]).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);

      await app.close();
      app = undefined;
    }
  });

  it("refreshes fetchedAt after an identical re-check and waits seven days before checking again", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-symbol-identical-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedSetReleaseCatalog(databasePath, [{ code: "trk", releasedAt: dateDaysAgo(10) }]);
    const cacheDirectory = join(directory, "media");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    const oldFetchedAt = new Date(Date.now() - 8 * DAY_MS).toISOString();
    await seedSetSymbolCache(cacheDirectory, "trk", svg, oldFetchedAt);
    const fetcher = vi.fn(async () => new Response(svg, { headers: { "content-type": "image/svg+xml" } }));
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: cacheDirectory,
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };

    expect((await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers })).statusCode).toBe(200);
    await vi.waitFor(async () => {
      expect((await readSetSymbolManifest(cacheDirectory, "trk")).fetchedAt).not.toBe(oldFetchedAt);
    });
    const refreshed = await readSetSymbolManifest(cacheDirectory, "trk");
    expect(refreshed.sha256).toBe(createHash("sha256").update(svg).digest("hex"));
    await app.close();
    app = undefined;

    const untouchedFetcher = vi.fn(async () => {
      throw new Error("Fixture network offline");
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: cacheDirectory,
      imageFetcher: untouchedFetcher as typeof fetch,
      now: () => new Date(Date.now() + DAY_MS),
    });
    const after = await app.inject({ method: "GET", url: "/api/set-symbols/trk", headers });
    expect(after.statusCode).toBe(200);
    expect(after.body).toBe(svg);
    expect(untouchedFetcher).not.toHaveBeenCalled();
  });

  it("cancels an image fetch only after the client drops its response and keeps the API alive", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-abort-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    let imageFetchSignal: AbortSignal | undefined;
    let markProviderFetchStarted!: () => void;
    const providerFetchStarted = new Promise<void>((resolve) => {
      markProviderFetchStarted = resolve;
    });
    const fetcher = vi.fn(
      (_uri: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          imageFetchSignal = init?.signal ?? undefined;
          imageFetchSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          markProviderFetchStarted();
        }),
    );
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected the API to listen on a TCP port");
    const clientAbort = new AbortController();
    const cancelledRequest = fetch(
      `http://127.0.0.1:${address.port}/api/images/20000000-0000-4000-8000-000000000001/-1/small`,
      {
        signal: clientAbort.signal,
      },
    ).catch(() => undefined);

    await providerFetchStarted;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(imageFetchSignal?.aborted).toBe(false);
    clientAbort.abort();
    await cancelledRequest;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(imageFetchSignal?.aborted).toBe(true);

    const health = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    expect(health.status).toBe(200);
  });

  it("keeps a shared in-flight image alive for the remaining consumer after one client disconnects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-shared-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    let markProviderFetchStarted!: () => void;
    const providerFetchStarted = new Promise<void>((resolve) => {
      markProviderFetchStarted = resolve;
    });
    let abortCount = 0;
    const fetcher = vi.fn(
      (_uri: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              abortCount += 1;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
          markProviderFetchStarted();
          setTimeout(
            () => resolve(new Response(bytes, { status: 200, headers: { "content-type": "image/png" } })),
            300,
          );
        }),
    );
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected the API to listen on a TCP port");
    const url = `http://127.0.0.1:${address.port}/api/images/20000000-0000-4000-8000-000000000001/-1/small`;

    const controller = new AbortController();
    const first = fetch(url, { signal: controller.signal }).catch(() => undefined);
    const second = fetch(url);
    await providerFetchStarted;
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await first;

    const response = await second;
    expect(response.status).toBe(200);
    expect(response.headers.get("x-mtg-tool-image-cache")).toBe("stored");
    expect(abortCount).toBe(0);

    const hit = await fetch(url);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-mtg-tool-image-cache")).toBe("hit");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const health = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    expect(health.status).toBe(200);
  });

  it("records zero unhandled rejection and zero uncaught exception across a repeated-abort stress window", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-stress-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    let providerFetchCalls = 0;
    let providerAbortCalls = 0;
    const fetcher = vi.fn(
      (_uri: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          providerFetchCalls += 1;
          // A fetcher that honors the cache-level abort signal: it rejects only once
          // the cache aborts the provider fetch, so the shared rejection is observable.
          init?.signal?.addEventListener(
            "abort",
            () => {
              providerAbortCalls += 1;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        }),
    );
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected the API to listen on a TCP port");
    const url = `http://127.0.0.1:${address.port}/api/images/20000000-0000-4000-8000-000000000001/-1/small`;

    const unhandledRejections: unknown[] = [];
    const uncaughtExceptions: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    const onUncaughtException = (error: unknown) => {
      uncaughtExceptions.push(error);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    process.on("uncaughtException", onUncaughtException);
    try {
      for (let round = 0; round < 25; round += 1) {
        const clientAbort = new AbortController();
        const pending = fetch(url, { signal: clientAbort.signal }).catch(() => undefined);
        // Wait for this round's provider fetch to start before aborting.
        await vi.waitFor(() => expect(providerFetchCalls).toBe(round + 1), { timeout: 5000 });
        clientAbort.abort();
        await pending;
        // Wait for the cache to abort the provider fetch: this proves the shared
        // rejection is owned and observed, and that the in-flight entry is cleared.
        await vi.waitFor(() => expect(providerAbortCalls).toBe(round + 1), { timeout: 5000 });
      }
      // Allow any deferred unhandled rejection/uncaught exception to surface.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(unhandledRejections).toEqual([]);
      expect(uncaughtExceptions).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandledRejection);
      process.removeListener("uncaughtException", onUncaughtException);
    }
    expect(providerFetchCalls).toBe(25);
    expect(providerAbortCalls).toBe(25);

    const health = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    expect(health.status).toBe(200);
  });

  it("removes the request and socket close listeners after success and provider failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-listeners-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);

    const assertListenerCleanup = (instance: FastifyInstance) => {
      const rawBaselines = new Map<string, number>();
      const socketBaselines = new Map<string, number>();
      instance.addHook("onRequest", async (request) => {
        rawBaselines.set(request.id, request.raw.listenerCount("close"));
        socketBaselines.set(request.id, request.raw.socket.listenerCount("close"));
      });
      instance.addHook("onResponse", async (request) => {
        expect(request.raw.listenerCount("close")).toBe(rawBaselines.get(request.id));
        expect(request.raw.socket.listenerCount("close")).toBe(socketBaselines.get(request.id));
      });
    };

    const successApp = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: async () => new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }),
    });
    assertListenerCleanup(successApp);
    const success = await successApp.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(success.statusCode).toBe(200);
    await successApp.close();

    const failureApp = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media-fail"),
      imageFetcher: async () => new Response("", { status: 503 }),
    });
    assertListenerCleanup(failureApp);
    const failure = await failureApp.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(failure.statusCode).toBe(502);
    await failureApp.close();
  });

  it("returns request and socket close listeners to their baselines after a real client abort", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-abort-listeners-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    let markProviderFetchStarted!: () => void;
    const providerFetchStarted = new Promise<void>((resolve) => {
      markProviderFetchStarted = resolve;
    });
    const fetcher = vi.fn(
      (_uri: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          markProviderFetchStarted();
        }),
    );
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    let capturedRaw: { listenerCount(event: string): number } | undefined;
    let capturedSocket: { listenerCount(event: string): number } | undefined;
    let rawBaseline = -1;
    let socketBaseline = -1;
    app.addHook("onRequest", async (request) => {
      capturedRaw = request.raw;
      capturedSocket = request.raw.socket;
      rawBaseline = request.raw.listenerCount("close");
      socketBaseline = request.raw.socket.listenerCount("close");
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected the API to listen on a TCP port");
    const url = `http://127.0.0.1:${address.port}/api/images/20000000-0000-4000-8000-000000000001/-1/small`;

    const clientAbort = new AbortController();
    const pending = fetch(url, { signal: clientAbort.signal }).catch(() => undefined);
    await providerFetchStarted;
    clientAbort.abort();
    await pending;
    // The route's finally restores the request and socket close-listener counts to
    // their exact pre-request baselines after the abort completes.
    await vi.waitFor(
      () => {
        expect(capturedRaw!.listenerCount("close")).toBe(rawBaseline);
        expect(capturedSocket!.listenerCount("close")).toBe(socketBaseline);
      },
      { timeout: 3000 },
    );
  });

  it("does not attempt to send an error reply to a destroyed response", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-destroyed-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    let markNormalFetchStarted!: () => void;
    const normalFetchStarted = new Promise<void>((resolve) => {
      markNormalFetchStarted = resolve;
    });
    const fetcher = vi.fn((uri: string | URL | Request, init?: RequestInit) => {
      if (String(uri).includes("/normal/")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          markNormalFetchStarted();
        });
      }
      return Promise.resolve(new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }));
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const sentStatusCodes: number[] = [];
    app.addHook("onSend", async (_request, reply) => {
      sentStatusCodes.push(reply.statusCode);
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Expected the API to listen on a TCP port");
    const base = `http://127.0.0.1:${address.port}/api/images/20000000-0000-4000-8000-000000000001`;

    // Positive control: a successful store goes through onSend with 200.
    const stored = await fetch(`${base}/-1/small`);
    expect(stored.status).toBe(200);
    await vi.waitFor(() => expect(sentStatusCodes).toContain(200));

    // The abort path must not attempt a 499 error write to the destroyed response.
    const clientAbort = new AbortController();
    const pending = fetch(`${base}/-1/normal`, { signal: clientAbort.signal }).catch(() => undefined);
    await normalFetchStarted;
    clientAbort.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sentStatusCodes).not.toContain(499);
  });

  it("serves a pre-seeded cache hit without touching the network", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-preseed-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const mediaRoot = join(directory, "media");
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7]);
    const seeder = new PrintingImageCache(
      mediaRoot,
      async () => new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }),
    );
    await seeder.fetchAndStore({
      printingId: "20000000-0000-4000-8000-000000000001",
      faceIndex: -1,
      size: "small",
      sourceUri: "https://cards.scryfall.io/small/fixture.jpg",
    });
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: mediaRoot,
      imageFetcher: async () => {
        throw new Error("the network must not be used for a verified cache hit");
      },
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-mtg-tool-image-cache"]).toBe("hit");
    expect(response.rawPayload).toEqual(Buffer.from(bytes));
  });

  it("keeps missing, unknown, offline, and disabled image states explicit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-states-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const offline = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: async () => {
        throw new Error("Fixture network offline");
      },
    });
    const headers = { host: "127.0.0.1:4310" };

    const missing = await offline.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/1/small",
      headers,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ state: "missing", reason: expect.any(String) });

    const unknown = await offline.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/0/normal",
      headers,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ state: "unknown", reason: "scryfall-missing", status: "lowres" });

    const miss = await offline.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers,
    });
    expect(miss.statusCode).toBe(502);
    expect(miss.json()).toEqual({ state: "unavailable", reason: "Fixture network offline", status: "highres_scan" });
    await offline.close();

    const providerError = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: async () => new Response("", { status: 503 }),
    });
    const failed = await providerError.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers,
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ state: "unavailable" });
    await providerError.close();

    const disabled = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: false,
    });
    const response = await disabled.inject({
      method: "GET",
      url: "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
      headers,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Local image cache is disabled" });
    await disabled.close();
  });

  it("rejects invalid printing IDs, faces, and sizes without touching files or the network", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-img-invalid-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedImageCatalog(databasePath);
    const fetcher = vi.fn();
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: join(directory, "media"),
      imageFetcher: fetcher as typeof fetch,
    });
    const headers = { host: "127.0.0.1:4310" };
    for (const url of [
      "/api/images/..%2F..%2Fetc/-1/small",
      "/api/images/not-a-uuid/-1/small",
      "/api/images/20000000-0000-4000-8000-000000000001/two/small",
      "/api/images/20000000-0000-4000-8000-000000000001/21/small",
      "/api/images/20000000-0000-4000-8000-000000000001/-1/huge",
    ]) {
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("serves rebuilt assets without restarting and never substitutes HTML for missing scripts or API routes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-static-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "index.html"), "<html>Offline test shell</html>");
    app = await buildApp({ catalogDatabasePath: false, webRoot: directory });
    await app.ready();
    await writeFile(join(directory, "new-build.js"), "export const newBuild = true;");
    const headers = { host: "localhost:4310" };
    const asset = await app.inject({ url: "/new-build.js", headers });
    expect(asset.headers["content-type"]).toContain("javascript");
    expect(asset.body).toContain("newBuild");
    expect((await app.inject({ url: "/api/does-not-exist", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/assets/old-build.js", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/cards", headers })).body).toContain("Offline test shell");
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function dateDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

async function setSymbolManifestPath(directory: string, setCode: string): Promise<string> {
  const symbolDirectory = join(directory, "v1", "sets", `set-${setCode}`);
  const files = await readdir(symbolDirectory);
  return join(symbolDirectory, files.find((name) => name.endsWith(".json"))!);
}

async function seedSetSymbolCache(
  directory: string,
  setCode: string,
  symbolSvg: string,
  fetchedAt: string,
): Promise<void> {
  const cache = new PrintingImageCache(
    directory,
    (async () => new Response(symbolSvg, { headers: { "content-type": "image/svg+xml" } })) as typeof fetch,
  );
  await cache.fetchAndStoreSetSymbol({ setCode });
  const manifestPath = await setSymbolManifestPath(directory, setCode);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, fetchedAt }));
}

async function readSetSymbolManifest(
  directory: string,
  setCode: string,
): Promise<{ fetchedAt: string; sha256: string; byteLength: number }> {
  return JSON.parse(await readFile(await setSymbolManifestPath(directory, setCode), "utf8"));
}

function seedSetReleaseCatalog(databasePath: string, sets: Array<{ code: string; releasedAt: string }>): void {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '30000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z',
        '${"a".repeat(64)}', 'api-set-symbol-fixture-v1', 'active'
      );
    `);
    const insert = connection.sqlite.prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES (?, NULL, 'unknown', 'fixture', ?, ?, ?, ?, 'en', ?, 'known', NULL, '["paper"]', 1,
        '30000000-0000-4000-8000-000000000001')
    `);
    for (const [index, set] of sets.entries()) {
      insert.run(
        randomUUID(),
        `${set.code.toUpperCase()} Fixture`,
        set.code,
        set.code.toUpperCase(),
        String(index + 1).padStart(3, "0"),
        set.releasedAt,
      );
    }
  } finally {
    connection.close();
  }
}

function seedImageCatalog(databasePath: string): void {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '30000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z',
        '${"a".repeat(64)}', 'api-image-fixture-v1', 'active'
      );
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES
        (
          '20000000-0000-4000-8000-000000000001', NULL, 'unknown', 'fixture', 'Complete Card',
          'tst', 'Test Set', '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1,
          '30000000-0000-4000-8000-000000000001'
        ),
        (
          '20000000-0000-4000-8000-000000000002', NULL, 'unknown', 'fixture', 'Unknown Image Card',
          'tst', 'Test Set', '002', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1,
          '30000000-0000-4000-8000-000000000001'
        );
      INSERT INTO printing_images (
        printing_id, face_index, image_status, small_uri, small_uri_state,
        small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason,
        source_snapshot_id
      ) VALUES
        (
          '20000000-0000-4000-8000-000000000001', -1, 'highres_scan',
          'https://cards.scryfall.io/small/fixture.jpg', 'known', NULL,
          'https://cards.scryfall.io/normal/fixture.jpg', 'known', NULL,
          '30000000-0000-4000-8000-000000000001'
        ),
        (
          '20000000-0000-4000-8000-000000000001', 0, 'lowres',
          'https://cards.scryfall.io/small/front.jpg', 'known', NULL,
          NULL, 'unknown', 'scryfall-missing',
          '30000000-0000-4000-8000-000000000001'
        ),
        (
          '20000000-0000-4000-8000-000000000002', -1, 'missing',
          NULL, 'unknown', 'provider-placeholder',
          NULL, 'unknown', 'provider-placeholder',
          '30000000-0000-4000-8000-000000000001'
        );
    `);
  } finally {
    connection.close();
  }
}

function deckPreferences() {
  const unknown = { state: "unknown", reason: "not-provided" } as const;
  return {
    schemaVersion: 1,
    budget: unknown,
    collectionMode: { state: "known", value: "owned-only" },
    availability: { state: "known", value: "preserve-assembled" },
    strategy: unknown,
    normalizedStrategyTags: unknown,
    powerIntent: unknown,
    complexity: unknown,
    proxies: { state: "known", value: "disallow" },
    infiniteCombos: unknown,
    tutors: unknown,
    reservedList: unknown,
    protectedCards: [],
    dislikedCards: [],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: { state: "known", value: ["en"] },
      allowedFinishes: unknown,
      conditions: unknown,
    },
    socialPolicy: neutralSocialPolicy(),
  };
}

function seedCatalog(databasePath: string): void {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '30000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z',
        '${"a".repeat(64)}', 'api-fixture-v1', 'active'
      );
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (
        '10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1,
        '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (
        '10000000-0000-4000-8000-000000000001', 'primary', -1,
        'Fixture Card', 'fixture card', '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000001', 'known', NULL, 'Fixture Card',
        'tst', 'Test Fixture Set', '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1,
        '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO printing_name_aliases (
        printing_id, name, normalized_name, language, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001', 'Fixture Card', 'fixture card', 'en',
        '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('20000000-0000-4000-8000-000000000001', 'nonfoil');
      INSERT INTO printing_images (
        printing_id, face_index, image_status, small_uri, small_uri_state,
        small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason,
        source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001', -1, 'highres_scan',
        'https://cards.scryfall.io/small/fixture.jpg', 'known', NULL,
        'https://cards.scryfall.io/normal/fixture.jpg', 'known', NULL,
        '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001', 'nonfoil', NULL, 'USD', '4.25',
        'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL,
        'unknown', NULL, 'not-provided', '2026-09-12T12:00:00.000Z',
        '30000000-0000-4000-8000-000000000001'
      );
    `);
  } finally {
    connection.close();
  }
}
