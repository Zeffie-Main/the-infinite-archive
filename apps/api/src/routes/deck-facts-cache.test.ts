import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeck, migrateDatabase, openDatabase, readActiveCommanderCatalogFacts } from "@mtg-tool/data";
import {
  deckEntrySchema,
  deckIdSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
  type DeckDocument,
} from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { createComparisonRunner } from "../comparison-runner.js";
import { DeckImportPreviewCache } from "../deck-preview-cache.js";
import { registerDecksRoutes } from "./decks.js";

vi.mock("@mtg-tool/data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mtg-tool/data")>();
  return { ...actual, readActiveCommanderCatalogFacts: vi.fn(actual.readActiveCommanderCatalogFacts) };
});

let app: FastifyInstance | undefined;
const directories: string[] = [];
const factsComputations = () => vi.mocked(readActiveCommanderCatalogFacts).mock.calls.length;
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const SNAPSHOT = "30000000-0000-4000-8000-000000000001";
const SECOND_SNAPSHOT = "30000000-0000-4000-8000-000000000002";
const CARDS = 10;
const deckId = deckIdSchema.parse("10000000-0000-4000-8000-000000000001");
const firstVersionId = deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000001");
const secondVersionId = deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002");
const id = (kind: number, n: number) => `${kind}0000000-0000-4000-8000-${String(n * 10).padStart(12, "0")}`;
const name = (n: number) => `Cache Card ${String(n).padStart(2, "0")}`;

function seedCatalog(databasePath: string) {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES ('${SNAPSHOT}', 'scryfall',
      'all_cards', '2026-09-12T12:00:00.000Z', 'known', NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
    const oracle = connection.sqlite.prepare(
      "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
    );
    const alias = connection.sqlite.prepare(
      "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, ?)",
    );
    const printing =
      connection.sqlite.prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code,
      set_name, collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
      VALUES (?, ?, 'known', ?, 'cch', 'Cache Set', ?, 'en', '2024-01-01', 'known', '["paper"]', 1, ?)`);
    const finish = connection.sqlite.prepare(
      "INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')",
    );
    const price = connection.sqlite.prepare(`INSERT INTO price_observations (printing_id, finish, currency, amount_text,
      amount_state, provider, basis, availability_state, available, availability_reason, observed_at, source_snapshot_id)
      VALUES (?, 'nonfoil', 'USD', '1.00', 'known', 'scryfall', 'daily-estimate', 'unknown', NULL, 'not-provided',
      '2026-12-10T00:00:00.000Z', ?)`);
    const image =
      connection.sqlite.prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri,
      small_uri_state, normal_uri, normal_uri_state, source_snapshot_id) VALUES (?, -1, 'highres_scan', 'https://x/s.jpg', 'known', 'https://x/n.jpg', 'known', ?)`);
    connection.sqlite.exec("BEGIN");
    for (let n = 0; n < CARDS; n++) {
      oracle.run(id(1, n), name(n), SNAPSHOT);
      alias.run(id(1, n), name(n), name(n).toLowerCase(), SNAPSHOT);
      printing.run(id(2, n), id(1, n), name(n), String(n).padStart(2, "0"), SNAPSHOT);
      finish.run(id(2, n));
      price.run(id(2, n), SNAPSHOT);
      image.run(id(2, n), SNAPSHOT);
    }
    connection.sqlite.exec("COMMIT");
  } finally {
    connection.close();
  }
}

const unknown = { state: "unknown", reason: "not-provided" } as const;
function deckDocument(): DeckDocument {
  const createdAt = "2026-12-10T12:00:00.000Z";
  return {
    schemaVersion: 1,
    deckId,
    createdAt,
    version: {
      versionId: firstVersionId,
      revision: 1,
      previousVersionId: null,
      createdAt,
      title: "Facts cache",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
      entries: Array.from({ length: CARDS }, (_, n) =>
        deckEntrySchema.parse({
          entryId: id(3, n),
          name: name(n),
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId: id(1, n) },
          printing: { state: "printing", printingId: id(2, n), finish: { state: "exact", value: "nonfoil" } },
        }),
      ),
    },
  } as DeckDocument;
}

async function fixture(now?: () => Date) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-facts-cache-"));
  directories.push(directory);
  const databasePath = join(directory, "catalog.sqlite");
  seedCatalog(databasePath);
  const connection = openDatabase(databasePath);
  try {
    createDeck(connection, deckDocument());
  } finally {
    connection.close();
  }
  app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: databasePath,
    imageCacheDirectory: false,
    ...(now ? { now } : {}),
  });
  const host = "127.0.0.1:4310";
  const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken;
  const facts = (versionId: string) =>
    app!.inject({
      url: `/api/decks/${deckId}/versions/${versionId}/facts`,
      headers: { host },
    });
  const appendVersion = async (document: DeckDocument, expectedVersionId: string) => {
    const response = await app!.inject({
      method: "POST",
      url: `/api/decks/${deckId}/versions`,
      headers: {
        host,
        origin: `http://${host}`,
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      },
      payload: { document, expectedActiveVersionId: expectedVersionId },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().document.version.versionId as string;
  };
  const addActiveSnapshot = () => {
    const db = openDatabase(databasePath);
    try {
      db.sqlite
        .prepare(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
          VALUES (?, 'scryfall', 'oracle_cards', '2026-09-13T12:00:00.000Z', 'known', NULL, '2026-09-13T12:01:00.000Z', ?, 'fixture', 'active')`)
        .run(SECOND_SNAPSHOT, "b".repeat(64));
    } finally {
      db.close();
    }
  };
  return { facts, appendVersion, addActiveSnapshot };
}

/** Registers the routes on their own connection so the price scan itself is countable. */
async function directFixture(now: () => Date) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-facts-price-"));
  directories.push(directory);
  const databasePath = join(directory, "catalog.sqlite");
  seedCatalog(databasePath);
  const connection = openDatabase(databasePath);
  createDeck(connection, deckDocument());
  const prepare = connection.sqlite.prepare.bind(connection.sqlite);
  let priceScans = 0;
  connection.sqlite.prepare = ((...args: Parameters<typeof prepare>) => {
    if (args[0].includes("min(observation.observed_at)")) priceScans += 1;
    return prepare(...args);
  }) as typeof prepare;
  const server = fastify();
  registerDecksRoutes(server, {
    catalog: connection,
    catalogForRequest: () => connection,
    comparisonRunner: createComparisonRunner(),
    now,
    previewCache: new DeckImportPreviewCache(),
  });
  return {
    facts: (versionId = firstVersionId) =>
      server.inject({ url: `/api/decks/${deckId}/versions/${versionId}/facts` }),
    priceScans: () => priceScans,
    addActiveSnapshot: () =>
      connection.sqlite
        .prepare(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
          VALUES (?, 'scryfall', 'oracle_cards', '2026-09-13T12:00:00.000Z', 'known', NULL, '2026-09-13T12:01:00.000Z', ?, 'fixture', 'active')`)
        .run(SECOND_SNAPSHOT, "b".repeat(64)),
    close: async () => {
      await server.close();
      connection.close();
    },
  };
}

describe("deck facts cache (#1328)", () => {
  it("serves the same version from the cache with identical bytes", async () => {
    const { facts } = await fixture();
    const first = await facts(firstVersionId);
    expect(first.statusCode, first.body).toBe(200);
    const computed = factsComputations();
    const second = await facts(firstVersionId);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toBe(first.body);
    expect(factsComputations()).toBe(computed);
  });

  it("recomputes after the catalog identity changes", async () => {
    const { facts, addActiveSnapshot } = await fixture();
    const first = await facts(firstVersionId);
    expect(first.statusCode, first.body).toBe(200);
    const computed = factsComputations();
    addActiveSnapshot();
    const changed = await facts(firstVersionId);
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.body).toBe(first.body);
    expect(factsComputations()).toBe(computed + 1);
  });

  it("recomputes when a price leaves its freshness window", async () => {
    let current = new Date("2026-12-10T12:00:00.000Z");
    const { facts } = await fixture(() => current);
    const first = await facts(firstVersionId);
    expect(first.statusCode, first.body).toBe(200);
    const computed = factsComputations();
    // Still inside 48 hours: the cached response applies.
    expect((await facts(firstVersionId)).statusCode).toBe(200);
    expect(factsComputations()).toBe(computed);
    current = new Date("2026-12-12T01:00:00.000Z");
    // Past the window a fresh computation can differ, so the cache must recompute.
    const changed = await facts(firstVersionId);
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.body).toBe(first.body);
    expect(factsComputations()).toBe(computed + 1);
  });

  it("clears the cache when a version is created", async () => {
    const { facts, appendVersion } = await fixture();
    const document = deckDocument();
    expect((await facts(firstVersionId)).statusCode).toBe(200);
    const computed = factsComputations();
    const createdVersionId = await appendVersion(
      {
        ...document,
        version: { ...document.version, versionId: secondVersionId, revision: 2, previousVersionId: firstVersionId },
      },
      firstVersionId,
    );
    // Creating a version invalidated the whole cache, so even the old version recomputes.
    expect((await facts(firstVersionId)).statusCode).toBe(200);
    expect((await facts(createdVersionId)).statusCode).toBe(200);
    expect(factsComputations()).toBe(computed + 2);
  });

  it("returns a failing computation's error without caching it", async () => {
    const { facts } = await fixture();
    vi.mocked(readActiveCommanderCatalogFacts).mockImplementationOnce(() => {
      throw new Error("catalog read failed");
    });
    const failed = await facts(firstVersionId);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toMatchObject({ error: "Internal Server Error", message: "catalog read failed" });
    const computed = factsComputations();
    // A later request computes again instead of serving a stored failure or an old success.
    const recovered = await facts(firstVersionId);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(factsComputations()).toBe(computed + 1);
  });

  it("returns the existing unavailable error when no catalog is present", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-facts-cache-empty-"));
    directories.push(directory);
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: false,
      imageCacheDirectory: false,
    });
    const response = await app.inject({
      url: `/api/decks/${deckId}/versions/${firstVersionId}/facts`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "Catalog unavailable" });
  });
});

describe("deck facts price-expiry key (#1321)", () => {
  it("scans prices once per catalog identity instead of on every cache hit", async () => {
    let current = new Date("2026-12-10T12:00:00.000Z");
    const fixture = await directFixture(() => current);
    try {
      const first = await fixture.facts();
      expect(first.statusCode, first.body).toBe(200);
      expect(fixture.priceScans()).toBe(1);

      const second = await fixture.facts();
      expect(second.statusCode, second.body).toBe(200);
      expect(second.body).toBe(first.body);
      expect(fixture.priceScans()).toBe(1);

      // Still inside the 48-hour window: the cached earliest observation holds.
      current = new Date("2026-12-11T12:00:00.000Z");
      expect((await fixture.facts()).statusCode).toBe(200);
      expect(fixture.priceScans()).toBe(1);

      // The earliest fresh observation crosses the cutoff, so the key must refresh.
      current = new Date("2026-12-12T01:00:00.000Z");
      const expired = await fixture.facts();
      expect(expired.statusCode, expired.body).toBe(200);
      expect(fixture.priceScans()).toBe(2);
    } finally {
      await fixture.close();
    }
  });

  it("scans again after the catalog snapshot changes", async () => {
    const fixture = await directFixture(() => new Date("2026-12-10T12:00:00.000Z"));
    try {
      expect((await fixture.facts()).statusCode).toBe(200);
      expect(fixture.priceScans()).toBe(1);
      fixture.addActiveSnapshot();
      expect((await fixture.facts()).statusCode).toBe(200);
      expect(fixture.priceScans()).toBe(2);
    } finally {
      await fixture.close();
    }
  });
});
