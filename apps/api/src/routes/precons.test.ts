import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DatabaseConnection, migrateDatabase, openDatabase } from "@mtg-tool/data";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { registerPreconsRoutes } from "./precons.js";

const detailCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("@mtg-tool/data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mtg-tool/data")>();
  return {
    ...actual,
    loadPreconDirectory: (...args: Parameters<typeof actual.loadPreconDirectory>) => {
      const directory = actual.loadPreconDirectory(...args);
      return {
        ...directory,
        detail: (...detailArgs: Parameters<typeof directory.detail>) => {
          detailCalls.count += 1;
          return directory.detail(...detailArgs);
        },
      };
    },
  };
});

const host = "127.0.0.1:4310";
const origin = "http://localhost:4311";
const ids = {
  source: "30000000-0000-4000-8000-000000000001",
  commanderOracle: "10000000-0000-4000-8000-000000000001",
  basicOracle: "10000000-0000-4000-8000-000000000002",
  commanderPrinting: "20000000-0000-4000-8000-000000000001",
  basicPrinting: "20000000-0000-4000-8000-000000000003",
  missingPrinting: "20000000-0000-4000-8000-000000000002",
  tokenPrinting: "20000000-0000-4000-8000-000000000004",
} as const;
const source = {
  name: "MTGJSON",
  url: "https://mtgjson.com/api/v5/DeckList.json",
  version: "authored-fixture",
  date: "2026-01-02",
  licence: "MIT",
  attribution: "Precon decklists from MTGJSON (mtgjson.com), MIT",
  sha256: "a".repeat(64),
  dedupeRule: "Authored fixture",
};
const commander = {
  name: "Example Commander",
  setCode: "TST",
  number: "012a",
  count: 1,
  scryfallId: ids.commanderPrinting,
};
const basic = { name: "Example Basic", setCode: "TST", number: "003", count: 99, scryfallId: ids.basicPrinting };
const unresolvedBasic = { ...basic, count: 2, scryfallId: ids.missingPrinting };
const completeDeck = {
  id: "complete_TST",
  name: "Complete Sample",
  setCode: "TST",
  releaseDate: "2026-01-02",
  type: "Commander Deck",
  commanders: [commander],
  mainBoard: [basic],
};
const unresolvedDeck = {
  ...completeDeck,
  id: "unresolved_TST",
  name: "Unresolved Sample",
  mainBoard: [{ ...basic, count: 97 }, unresolvedBasic],
};
const refusedDeck = {
  ...completeDeck,
  id: "refused_TST",
  name: "Refused Sample",
  commanders: [{ ...commander, scryfallId: ids.missingPrinting }],
};
const foilCommanderDeck = {
  ...completeDeck,
  id: "foil_commander_TST",
  name: "Foil Commander Sample",
  commanders: [{ ...commander, foil: true }],
};

let root: string;
let databasePath: string;
let app: FastifyInstance | undefined;
beforeEach(async () => {
  detailCalls.count = 0;
  root = await mkdtemp(join(tmpdir(), "archive-precon-api-"));
  databasePath = join(root, "catalog.sqlite");
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  await rm(root, { recursive: true, force: true });
});

function seed(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
    VALUES ('${ids.source}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
      '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
    VALUES ('${ids.commanderOracle}', 'Example Commander', 'normal', '["U"]', 1, '${ids.source}'),
      ('${ids.basicOracle}', 'Example Basic', 'normal', '["U"]', 1, '${ids.source}');
    INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
    VALUES ('${ids.commanderPrinting}', '${ids.commanderOracle}', 'known', NULL, 'Example Commander', 'tst', 'Test Set',
      '012a', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}'),
      ('${ids.basicPrinting}', '${ids.basicOracle}', 'known', NULL, 'Example Basic', 'tst', 'Test Set',
      '003', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}'),
      ('${ids.tokenPrinting}', NULL, 'unknown', 'not-provided', 'Example Token', 'ttst', 'Test Tokens',
      '004', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}');
    INSERT INTO printing_images (printing_id, face_index, image_status, small_uri_state,
      small_uri_reason, normal_uri, normal_uri_state, source_snapshot_id)
    VALUES ('${ids.tokenPrinting}', 0, 'highres_scan', 'unknown', 'not-provided',
      'https://cards.scryfall.io/normal/fixture.jpg', 'known', '${ids.source}');
    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('${ids.commanderPrinting}', 'nonfoil'),
      ('${ids.basicPrinting}', 'nonfoil'),
      ('${ids.basicPrinting}', 'foil');
  `);
}

async function fixture(contents: string | undefined, catalogAvailable = true, seeded = false) {
  const preconProjectionPath = join(root, "precons.json");
  if (contents !== undefined) await writeFile(preconProjectionPath, contents);
  if (catalogAvailable) {
    const connection = openDatabase(databasePath);
    migrateDatabase(connection);
    if (seeded) seed(connection);
    connection.close();
  }
  app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: catalogAvailable ? databasePath : false,
    imageCacheDirectory: false,
    preconProjectionPath,
  });
  return app;
}

async function writeHeaders(server: FastifyInstance) {
  const health = (await server.inject({ url: "/api/health", headers: { host } })).json();
  return {
    host,
    origin,
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.writeToken as string,
  };
}

function tableCounts(): { decks: number; versions: number } {
  const connection = openDatabase(databasePath);
  try {
    const decks = connection.sqlite.prepare("SELECT count(*) AS count FROM decks").get() as { count: number };
    const versions = connection.sqlite.prepare("SELECT count(*) AS count FROM deck_versions").get() as {
      count: number;
    };
    return { decks: decks.count, versions: versions.count };
  } finally {
    connection.close();
  }
}

async function copyDeck(server: FastifyInstance, preconId: string) {
  return server.inject({
    method: "POST",
    url: `/api/precons/${preconId}/copy`,
    headers: await writeHeaders(server),
    payload: {},
  });
}

describe("precon read routes", () => {
  it("returns only the precon's sourced token printings, including names without catalog images", async () => {
    const token = { name: "Example Token", scryfallId: ids.tokenPrinting, typeLine: "Token Creature — Beast" };
    const extra = { name: "Example Emblem", scryfallId: ids.missingPrinting, typeLine: "Emblem" };
    const precons = [{ ...completeDeck, tokens: [token, extra] }, unresolvedDeck];
    const server = await fixture(JSON.stringify({ source, precons }), true, true);
    const detail = (id: string) => server.inject({ url: `/api/precons/${id}`, headers: { host } });

    const known = await detail(completeDeck.id);
    expect(known.statusCode, known.body).toBe(200);
    expect(known.json()).toMatchObject({
      cardCount: 100,
      tokens: [
        {
          relatedScryfallId: token.scryfallId,
          name: token.name,
          typeLine: token.typeLine,
          image: { printingId: token.scryfallId, faceIndex: 0 },
        },
        { relatedScryfallId: extra.scryfallId, name: extra.name, typeLine: extra.typeLine },
      ],
    });
    expect(known.json().tokens[1]).not.toHaveProperty("image");
    expect((await detail(unresolvedDeck.id)).json().tokens).toEqual([]);
    expect((await detail("missing")).statusCode).toBe(404);
  });

  it("copies only finishes established by the source or a single catalog finish", async () => {
    const foilId = "20000000-0000-4000-8000-000000000005";
    const sample = {
      ...completeDeck,
      mainBoard: [
        { ...basic, count: 98 },
        { ...basic, name: "Foil Basic", count: 1, scryfallId: foilId },
      ],
    };
    const explicitNonfoil = {
      ...sample,
      id: "explicit_TST",
      name: "Explicit Nonfoil",
      mainBoard: [{ ...basic, foil: false }],
    };
    const server = await fixture(JSON.stringify({ source, precons: [sample, explicitNonfoil] }), true, true);
    const db = openDatabase(databasePath);
    db.sqlite.exec(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
      collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${foilId}', '${ids.basicOracle}', 'known', 'Foil Basic', 'tst', 'Test Set',
      '005', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}');
      INSERT INTO printing_finishes VALUES ('${foilId}', 'foil');`);
    db.close();
    const detail = (await server.inject({ url: `/api/precons/${sample.id}/facts`, headers: { host } })).json();
    const copied = await copyDeck(server, sample.id);
    expect(copied.statusCode, copied.body).toBe(201);
    const saved = (await server.inject({ url: `/api/decks/${copied.json().deckId}`, headers: { host } })).json();
    const finishes = (entries: Array<{ name: string; printing: { finish: unknown } }>) =>
      Object.fromEntries(entries.map((entry) => [entry.name, entry.printing.finish]));
    const expected = {
      "Example Commander": { state: "exact", value: "nonfoil" },
      "Example Basic": { state: "any" },
      "Foil Basic": { state: "exact", value: "foil" },
    };
    expect(finishes(detail.entries)).toEqual(expected);
    expect(finishes(saved.document.version.entries)).toEqual(expected);
    const explicit = (
      await server.inject({ url: `/api/precons/${explicitNonfoil.id}/facts`, headers: { host } })
    ).json();
    expect(finishes(explicit.entries)[basic.name]).toEqual({ state: "exact", value: "nonfoil" });
  });

  it("carries the cards' derived tokens in facts unless the precon stores its own", async () => {
    const token = { name: "Example Token", scryfallId: ids.tokenPrinting, typeLine: "Token Creature — Beast" };
    const stored = { ...completeDeck, id: "stored_token_TST", name: "Stored Token Sample", tokens: [token] };
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck, stored] }), true, true);
    const db = openDatabase(databasePath);
    db.sqlite.exec(`
      INSERT INTO card_relations (
        source_printing_id, related_scryfall_id, component, related_name, related_normalized_name,
        related_type_line, related_uri, related_printing_id, resolution_state, resolution_reason, source_snapshot_id
      ) VALUES
        ('${ids.commanderPrinting}', '${ids.tokenPrinting}', 'token', 'Example Token', 'example token',
         'Token Creature — Beast', NULL, '${ids.tokenPrinting}', 'resolved', NULL, '${ids.source}');
    `);
    db.close();

    const derived = (await server.inject({ url: `/api/precons/${completeDeck.id}/facts`, headers: { host } })).json();
    expect(derived.tokens).toEqual([
      {
        relatedScryfallId: ids.tokenPrinting,
        name: "Example Token",
        typeLine: "Token Creature — Beast",
        image: { printingId: ids.tokenPrinting, faceIndex: 0 },
        creators: [{ oracleId: ids.commanderOracle, name: "Example Commander" }],
      },
    ]);
    const storedFacts = (await server.inject({ url: `/api/precons/${stored.id}/facts`, headers: { host } })).json();
    expect(storedFacts.tokens).toEqual([]);
  });

  it("exports transient precon documents without writing a deck", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck] }), true, true);
    const before = tableCounts();
    const base = `/api/precons/${completeDeck.id}/export`;
    const txt = await server.inject({ url: `${base}?format=txt&includePrintings=false`, headers: { host } });
    expect(txt.statusCode, txt.body).toBe(200);
    expect(txt.body).toContain("// COMMANDER");
    expect(txt.headers["cache-control"]).toContain("no-store");
    const csv = await server.inject({ url: `${base}?format=csv&includePrintings=false`, headers: { host } });
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.body).toContain("quantity,name,board");
    expect((await server.inject({ url: `${base}?format=bad`, headers: { host } })).statusCode).toBe(400);
    expect((await server.inject({ url: "/api/precons/missing/export?format=txt", headers: { host } })).statusCode).toBe(
      404,
    );
    expect(tableCounts()).toEqual(before);
  });

  it("returns deterministic facts without saving, and refuses an unresolved commander", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [refusedDeck, unresolvedDeck] }), true, true);
    const url = `/api/precons/${unresolvedDeck.id}/facts`;
    const before = tableCounts();
    const first = await server.inject({ url, headers: { host } });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ entries: expect.any(Array), facts: expect.any(Array) });
    expect(first.json().entries).toHaveLength(3);
    expect(first.json().facts).toHaveLength(3);
    expect((await server.inject({ url, headers: { host } })).json()).toEqual(first.json());
    expect(tableCounts()).toEqual(before);
    expect((await server.inject({ url: "/api/precons/missing/facts", headers: { host } })).statusCode).toBe(404);
    expect((await server.inject({ url: `/api/precons/${refusedDeck.id}/facts`, headers: { host } })).statusCode).toBe(
      422,
    );
  });
  it("marks MTGJSON-stated foil cards as exact foil in the facts and in the copied deck", async () => {
    const foilDeck = {
      ...completeDeck,
      id: "foil_TST",
      name: "Foil Sample",
      mainBoard: [{ ...basic, foil: true }],
    };
    const server = await fixture(JSON.stringify({ source, precons: [foilDeck] }), true, true);
    const response = await server.inject({
      url: `/api/precons/${foilDeck.id}/facts`,
      headers: { host },
    });
    expect(response.statusCode, response.body).toBe(200);
    const entries = response.json().entries as Array<{ name: string; printing: unknown }>;
    expect(entries.find(({ name }) => name === basic.name)?.printing).toEqual({
      state: "printing",
      printingId: ids.basicPrinting,
      finish: { state: "exact", value: "foil" },
    });
    expect(entries.find(({ name }) => name === commander.name)?.printing).toEqual({
      state: "printing",
      printingId: ids.commanderPrinting,
      finish: { state: "exact", value: "nonfoil" },
    });
    const copied = await copyDeck(server, foilDeck.id);
    expect(copied.statusCode, copied.body).toBe(201);
    const active = (await server.inject({ url: `/api/decks/${copied.json().deckId}`, headers: { host } })).json() as {
      document: { version: { entries: Array<{ name: string; printing: unknown }> } };
    };
    expect(active.document.version.entries.find(({ name }) => name === basic.name)?.printing).toEqual({
      state: "printing",
      printingId: ids.basicPrinting,
      finish: { state: "exact", value: "foil" },
    });
  });

  it("returns a summary and complete detail, with unknown cards and a 404 for absent IDs", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [unresolvedDeck] }));
    const headers = { host, origin };
    const list = await server.inject({ url: "/api/precons", headers });
    expect(list.statusCode).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.json()).toEqual({
      precons: [expect.objectContaining({ id: unresolvedDeck.id, name: unresolvedDeck.name, setCode: "tst" })],
    });
    expect(list.json().precons[0]).not.toHaveProperty("cardCount");
    const detail = await server.inject({ url: `/api/precons/${unresolvedDeck.id}`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.json()).toMatchObject({
      type: unresolvedDeck.type,
      commanders: [{ ...commander, identity: "unknown" }],
      mainBoard: [
        expect.objectContaining({ name: basic.name, identity: "unknown" }),
        expect.objectContaining({ name: unresolvedBasic.name, identity: "unknown" }),
      ],
    });
    const missing = await server.inject({ url: "/api/precons/missing", headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
  });

  it("returns 200 for an empty pin and rejects requests outside the loopback boundary", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [] }));
    const url = "/api/precons";
    const empty = await server.inject({ url, headers: { host } });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ precons: [] });
    for (const [request, code] of [
      [{ url, headers: { host: "example.com" } }, 403],
      [{ url, headers: { host, origin: "https://example.com" } }, 403],
      [{ url: `${url}?q=one&q=two`, headers: { host } }, 400],
    ] as const) {
      const response = await server.inject(request);
      expect(response.statusCode).toBe(code);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it.each([undefined, "{"])("fails closed when the pin is missing or malformed (%s)", async (contents) => {
    const server = await fixture(contents);
    for (const url of ["/api/precons", `/api/precons/${completeDeck.id}`]) {
      const response = await server.inject({ url, headers: { host } });
      expect(response.statusCode).toBe(500);
      expect(response.json().message).toMatch(/Precon projection is missing or invalid/);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });

  it("returns 503 when there is no catalog", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck] }), false);
    const response = await server.inject({ url: "/api/precons", headers: { host } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Catalog unavailable" });
    expect((await server.inject({ url: `/api/precons/${completeDeck.id}/facts`, headers: { host } })).statusCode).toBe(
      503,
    );
    const copy = await copyDeck(server, completeDeck.id);
    expect(copy.statusCode).toBe(503);
    expect(copy.json()).toEqual({ error: "Catalog unavailable" });
  });

  it("keeps the reads GET-only and guards the copy write", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [] }), true, true);
    const headers = await writeHeaders(server);
    for (const url of ["/api/precons", "/api/precons/:preconId"]) {
      expect(server.hasRoute({ method: "GET", url })).toBe(true);
      for (const method of ["HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"] as const) {
        expect(server.hasRoute({ method, url })).toBe(false);
      }
      const response = await server.inject({
        method: "POST",
        url: url.replace(":preconId", completeDeck.id),
        headers,
        payload: {},
      });
      expect(response.statusCode).toBe(404);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(server.hasRoute({ method: "POST", url: "/api/precons/:preconId/copy" })).toBe(true);
    expect(server.hasRoute({ method: "GET", url: "/api/precons/:preconId/copy" })).toBe(false);
    for (const [requestHeaders, code] of [
      [{ host, origin, "content-type": "application/json" }, 403],
      [{ ...headers, origin: "https://example.com" }, 403],
    ] as const) {
      const response = await server.inject({
        method: "POST",
        url: `/api/precons/${completeDeck.id}/copy`,
        headers: requestHeaders,
        payload: {},
      });
      expect(response.statusCode, response.body).toBe(code);
    }
  });

  it("does not cache a failed list response", async () => {
    const projectionPath = join(root, "precons.json");
    await writeFile(projectionPath, "{");
    const server = await fixture(undefined);
    const failed = await server.inject({ url: "/api/precons", headers: { host } });
    expect(failed.statusCode).toBe(500);
    await writeFile(projectionPath, JSON.stringify({ source, precons: [completeDeck] }));
    const retried = await server.inject({ url: "/api/precons", headers: { host } });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json().precons).toHaveLength(1);
  });
});

describe("precon list cache", () => {
  it("serves the cached list unchanged and recomputes after a catalog write", async () => {
    const projectionPath = join(root, "precons.json");
    await writeFile(projectionPath, JSON.stringify({ source, precons: [completeDeck] }));
    const connection = openDatabase(databasePath);
    migrateDatabase(connection);
    seed(connection);
    const prepare = connection.sqlite.prepare.bind(connection.sqlite);
    let prepares = 0;
    connection.sqlite.prepare = ((...args: Parameters<typeof prepare>) => {
      prepares += 1;
      return prepare(...args);
    }) as typeof prepare;
    const server = fastify();
    registerPreconsRoutes(server, {
      catalogForRequest: () => connection,
      catalogReviewForRequest: () => ({
        version: 1,
        storeId: "fixture-store",
        generationId: "fixture-generation",
        dependencySetId: "fixture-dependencies",
        activationSequence: "1",
        referenceEpoch: "fixture-epoch",
        gateRevision: "fixture-gate",
        sourceSnapshotId: ids.source,
      }),
      projectionPath,
      now: () => new Date("2026-01-02T00:00:00.000Z"),
    });
    try {
      const first = await server.inject({ url: "/api/precons" });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().precons[0]).toMatchObject({ id: completeDeck.id, setName: "Test Set" });
      const computedPrepares = prepares;
      expect(computedPrepares).toBeGreaterThan(0);

      const second = await server.inject({ url: "/api/precons" });
      expect(second.body).toBe(first.body);
      expect(prepares).toBe(computedPrepares);

      const writer = openDatabase(databasePath);
      writer.sqlite.exec("UPDATE printings SET set_name = 'Renamed Set' WHERE set_code = 'tst'");
      writer.close();
      const third = await server.inject({ url: "/api/precons" });
      expect(third.statusCode, third.body).toBe(200);
      expect(third.json().precons[0].setName).toBe("Renamed Set");
      expect(prepares).toBeGreaterThan(computedPrepares);
    } finally {
      await server.close();
      connection.close();
    }
  });
});

describe("precon detail and facts cache", () => {
  it("reuses the cached detail for facts and invalidates on a new snapshot or catalog write", async () => {
    const projectionPath = join(root, "precons.json");
    await writeFile(projectionPath, JSON.stringify({ source, precons: [completeDeck] }));
    const connection = openDatabase(databasePath);
    migrateDatabase(connection);
    seed(connection);
    let review = {
      version: 1,
      storeId: "fixture-store",
      generationId: "fixture-generation",
      dependencySetId: "fixture-dependencies",
      activationSequence: "1",
      referenceEpoch: "fixture-epoch",
      gateRevision: "fixture-gate",
      sourceSnapshotId: ids.source,
    };
    const server = fastify();
    registerPreconsRoutes(server, {
      catalogForRequest: () => connection,
      catalogReviewForRequest: () => review,
      projectionPath,
      now: () => new Date("2026-01-02T00:00:00.000Z"),
    });
    try {
      const detailUrl = `/api/precons/${completeDeck.id}`;
      const factsUrl = `${detailUrl}/facts`;
      const firstDetail = await server.inject({ url: detailUrl, headers: { host } });
      expect(firstDetail.statusCode, firstDetail.body).toBe(200);
      const firstFacts = await server.inject({ url: factsUrl, headers: { host } });
      expect(firstFacts.statusCode, firstFacts.body).toBe(200);
      // Facts reused the detail the detail route had just cached.
      expect(detailCalls.count).toBe(1);

      // The second open reuses both caches instead of walking the detail again.
      const secondFacts = await server.inject({ url: factsUrl, headers: { host } });
      expect(secondFacts.body).toBe(firstFacts.body);
      expect(detailCalls.count).toBe(1);

      review = { ...review, activationSequence: "2", sourceSnapshotId: "30000000-0000-4000-8000-000000000099" };
      const afterSnapshot = await server.inject({ url: factsUrl, headers: { host } });
      expect(afterSnapshot.statusCode, afterSnapshot.body).toBe(200);
      expect(afterSnapshot.body).toBe(firstFacts.body);
      expect(detailCalls.count).toBe(2);

      // A catalog write is a new read identity too, and the detail reflects it.
      const writer = openDatabase(databasePath);
      writer.sqlite.exec("UPDATE printings SET set_name = 'Renamed Set' WHERE set_code = 'tst'");
      writer.close();
      const afterWrite = await server.inject({ url: detailUrl, headers: { host } });
      expect(afterWrite.statusCode, afterWrite.body).toBe(200);
      expect(afterWrite.json().setName).toBe("Renamed Set");
      expect(detailCalls.count).toBe(3);
      expect((await server.inject({ url: factsUrl, headers: { host } })).statusCode).toBe(200);
      // The facts recompute for the new identity still reused that detail read.
      expect(detailCalls.count).toBe(3);

      // Unknown precons stay a miss and a 404, never a cached entry.
      expect((await server.inject({ url: "/api/precons/missing/facts", headers: { host } })).statusCode).toBe(404);
    } finally {
      await server.close();
      connection.close();
    }
  });
});

describe("precon copy route", () => {
  it("creates one editable revision-1 deck with the precon's exact printings and title", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck] }), true, true);
    const copy = await copyDeck(server, completeDeck.id);
    expect(copy.statusCode, copy.body).toBe(201);
    const body = copy.json() as { deckId: string; copied: number; unresolved: number };
    expect(body).toMatchObject({ copied: 100, unresolved: 0 });
    expect(tableCounts()).toEqual({ decks: 1, versions: 1 });

    const active = (await server.inject({ url: `/api/decks/${body.deckId}`, headers: { host } })).json() as {
      document: {
        createdAt: string;
        version: {
          versionId: string;
          revision: number;
          previousVersionId: null;
          title: string;
          format: string;
          entries: Array<{
            board: string;
            quantity: number;
            name: string;
            identity: unknown;
            printing: unknown;
          }>;
        };
      };
    };
    expect(active.document.version).toMatchObject({
      revision: 1,
      previousVersionId: null,
      title: completeDeck.name,
      format: "commander-paper-multiplayer",
      notes: "",
    });
    expect(
      active.document.version.entries
        .map(({ board, quantity, name, identity, printing }) => ({ board, quantity, name, identity, printing }))
        .sort((left, right) => left.board.localeCompare(right.board)),
    ).toEqual([
      {
        board: "commander",
        quantity: 1,
        name: commander.name,
        identity: { state: "known", oracleId: ids.commanderOracle },
        printing: {
          state: "printing",
          printingId: ids.commanderPrinting,
          finish: { state: "exact", value: "nonfoil" },
        },
      },
      {
        board: "mainboard",
        quantity: 99,
        name: basic.name,
        identity: { state: "known", oracleId: ids.basicOracle },
        printing: { state: "printing", printingId: ids.basicPrinting, finish: { state: "any" } },
      },
    ]);

    const edited = await server.inject({
      method: "POST",
      url: `/api/decks/${body.deckId}/versions`,
      headers: await writeHeaders(server),
      payload: {
        document: {
          ...active.document,
          version: { ...active.document.version, title: "Edited Sample" },
        },
        expectedActiveVersionId: active.document.version.versionId,
      },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().document.version).toMatchObject({ revision: 2, title: "Edited Sample" });
    expect(tableCounts()).toEqual({ decks: 1, versions: 2 });
  });

  it("copies a foil-flagged commander whose printing has no foil finish with finish any", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [foilCommanderDeck] }), true, true);
    const copy = await copyDeck(server, foilCommanderDeck.id);
    expect(copy.statusCode, copy.body).toBe(201);
    const active = (await server.inject({ url: `/api/decks/${copy.json().deckId}`, headers: { host } })).json() as {
      document: { version: { notes: string; entries: Array<{ name: string; printing: unknown }> } };
    };
    expect(active.document.version.notes).toBe("");
    expect(active.document.version.entries.find(({ name }) => name === commander.name)?.printing).toEqual({
      state: "printing",
      printingId: ids.commanderPrinting,
      finish: { state: "any" },
    });
  });

  it("creates two independent decks from two calls with the same contents", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck] }), true, true);
    const first = await copyDeck(server, completeDeck.id);
    const second = await copyDeck(server, completeDeck.id);
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    expect(first.json().deckId).not.toBe(second.json().deckId);
    expect(tableCounts()).toEqual({ decks: 2, versions: 2 });
    const load = async (deckId: string) =>
      (await server.inject({ url: `/api/decks/${deckId}`, headers: { host } })).json() as {
        document: { version: { entries: Array<Record<string, unknown>> } };
      };
    const contents = (entries: Array<Record<string, unknown>>) =>
      entries.map(({ entryId: _entryId, identity, ...entry }) => ({
        ...entry,
        identity:
          (identity as { state: string }).state === "known"
            ? identity
            : { state: "unknown", reason: (identity as { reason: string }).reason },
      }));
    const firstDocument = await load(first.json().deckId);
    const secondDocument = await load(second.json().deckId);
    expect(contents(secondDocument.document.version.entries)).toEqual(contents(firstDocument.document.version.entries));
  });

  it("stores an unresolved non-commander card as a counted unknown entry and keeps every card", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [unresolvedDeck] }), true, true);
    const copy = await copyDeck(server, unresolvedDeck.id);
    expect(copy.statusCode, copy.body).toBe(201);
    expect(copy.json()).toMatchObject({ copied: 98, unresolved: 2 });
    const active = (await server.inject({ url: `/api/decks/${copy.json().deckId}`, headers: { host } })).json() as {
      document: { version: { entries: Array<Record<string, unknown>> } };
    };
    const entries = active.document.version.entries;
    expect(entries.reduce((sum, entry) => sum + (entry.quantity as number), 0)).toBe(100);
    expect(entries).toContainEqual(
      expect.objectContaining({
        board: "mainboard",
        quantity: 2,
        name: unresolvedBasic.name,
        identity: expect.objectContaining({ state: "unknown", reason: "unresolved" }),
        printing: { state: "unlocked" },
      }),
    );
  });

  it("refuses an unresolved commander with a 422 naming it and writes nothing", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [refusedDeck] }), true, true);
    const copy = await copyDeck(server, refusedDeck.id);
    expect(copy.statusCode, copy.body).toBe(422);
    expect(copy.json()).toMatchObject({ code: "precon-commander-unresolved" });
    expect(copy.json().error).toContain(commander.name);
    expect(tableCounts()).toEqual({ decks: 0, versions: 0 });
  });

  it("returns 404 for an unknown precon and writes nothing", async () => {
    const server = await fixture(JSON.stringify({ source, precons: [completeDeck] }), true, true);
    const copy = await copyDeck(server, "missing_precon");
    expect(copy.statusCode).toBe(404);
    expect(copy.json()).toEqual({ error: "Precon not found" });
    expect(tableCounts()).toEqual({ decks: 0, versions: 0 });
  });
});
