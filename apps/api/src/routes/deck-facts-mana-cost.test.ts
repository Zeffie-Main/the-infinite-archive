import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeck, migrateDatabase, openDatabase } from "@mtg-tool/data";
import {
  type DeckDocument,
  deckEntrySchema,
  deckIdSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

let app: FastifyInstance | undefined;
const directories: string[] = [];
afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const SNAPSHOT = "30000000-0000-4000-8000-000000000001";
const ORACLE = "10000000-0000-4000-8000-000000000001";
const PRINTING = "20000000-0000-4000-8000-000000000001";
const ENTRY = "30000000-0000-4000-8000-000000000011";
const DECK = deckIdSchema.parse("40000000-0000-4000-8000-000000000001");
const VERSION = deckVersionIdSchema.parse("50000000-0000-4000-8000-000000000001");
const unknown = { state: "unknown", reason: "not-provided" } as const;

function seed(databasePath: string, frontType = "Creature") {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES
        ('${SNAPSHOT}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known', NULL,
         '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${ORACLE}', 'Fixture Dawn // Fixture Dusk', 'transform', '["W"]', 1, '${SNAPSHOT}');
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
        VALUES ('${ORACLE}', 'primary', -1, 'Fixture Dawn // Fixture Dusk', 'fixture dawn fixture dusk', '${SNAPSHOT}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
        VALUES ('${PRINTING}', '${ORACLE}', 'known', 'Fixture Dawn // Fixture Dusk', 'tst', 'Test Fixture Set', '001',
          'en', '2024-01-01', 'known', '["paper"]', 1, '${SNAPSHOT}');
      INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
        VALUES ('${PRINTING}', 'Fixture Dawn // Fixture Dusk', 'fixture dawn fixture dusk', 'en', '${SNAPSHOT}');
      INSERT INTO printing_finishes (printing_id, finish) VALUES ('${PRINTING}', 'nonfoil');
      INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES
        ('${ORACLE}', 0, 'Fixture Dawn',
          '{"typeLine":{"state":"known","value":"${frontType}"},"manaCost":{"state":"known","value":"{2}{W}"}}'),
        ('${ORACLE}', 1, 'Fixture Dusk',
          '{"typeLine":{"state":"known","value":"Creature"},"manaCost":{"state":"known","value":""},"oracleText":{"state":"known","value":"Counter target spell."}}');
    `);
  } finally {
    connection.close();
  }
}

function deckDocument(): DeckDocument {
  const createdAt = "2026-12-10T12:00:00.000Z";
  return {
    schemaVersion: 1,
    deckId: DECK,
    createdAt,
    version: {
      versionId: VERSION,
      revision: 1,
      previousVersionId: null,
      createdAt,
      title: "Transform facts",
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
      entries: [
        deckEntrySchema.parse({
          entryId: ENTRY,
          name: "Fixture Dawn // Fixture Dusk",
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId: ORACLE },
          printing: { state: "printing", printingId: PRINTING, finish: { state: "exact", value: "nonfoil" } },
        }),
      ],
    },
  } as DeckDocument;
}

describe("deck facts mana cost (#1345)", () => {
  it("omits the separator when a transform back face has no mana cost", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-facts-mana-cost-"));
    directories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seed(databasePath);
    const connection = openDatabase(databasePath);
    try {
      createDeck(connection, deckDocument());
    } finally {
      connection.close();
    }
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, imageCacheDirectory: false });
    const host = "127.0.0.1:4310";
    const response = await app.inject({
      url: `/api/decks/${DECK}/versions/${VERSION}/facts`,
      headers: { host },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().facts[0].manaCost).toEqual({ state: "known", value: "{2}{W}" });
    // No Commander projection is staged, so the menu must receive no eligibility claim (D127).
    expect(response.json().facts[0].commanderEligibility).toEqual({ state: "unknown", reason: "not-in-source" });
  });
});

describe("deck facts role grouping", () => {
  async function setup(frontType?: string) {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-roles-"));
    directories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seed(databasePath, frontType);
    const document = deckDocument();
    const connection = openDatabase(databasePath);
    try {
      createDeck(connection, document);
    } finally {
      connection.close();
    }
    const server = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: false,
      deckKitCardDataDir: directory,
    });
    app = server;
    const host = "127.0.0.1:4310";
    const { writeToken } = (await server.inject({ url: "/api/health", headers: { host } })).json();
    const facts = async (draft = false) => {
      const response = await server.inject({
        url: `/api/decks/${DECK}/versions/${VERSION}/facts`,
        headers: { host, origin: `http://${host}`, "x-mtg-tool-write-token": writeToken },
        ...(draft ? { method: "POST", payload: { entries: document.version.entries } } : {}),
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().facts[0];
    };
    const tags = (contents: string) => writeFile(join(directory, "oracle-tags.json"), contents);
    return { facts, tags };
  }

  it("uses first-match precedence in saved and draft facts, then reloads changed tag files", async () => {
    const { facts, tags } = await setup();
    await tags(JSON.stringify({ tags: { sweeper: [ORACLE], counterspell: [ORACLE], draw: [ORACLE] } }));
    expect((await facts()).role).toBe("wipe");
    expect((await facts(true)).role).toBe("wipe");

    await tags(JSON.stringify({ tags: { counterspell: [], draw: [ORACLE] } }));
    expect((await facts()).role).toBe("counter");

    await tags(JSON.stringify({ tags: { counterspell: [SNAPSHOT], removal: [SNAPSHOT], draw: [ORACLE] } }));
    expect((await facts()).role).toBe("draw");

    await tags("{ broken");
    expect((await facts()).role).toBe("counter");
  });

  it("uses rules text from the back face when the tag file is missing", async () => {
    const { facts } = await setup();
    expect((await facts()).role).toBe("counter");
  });

  it("omits a role for a land even if it has a tag and matches rules text", async () => {
    const { facts, tags } = await setup("Land");
    await tags(JSON.stringify({ tags: { sweeper: [ORACLE] } }));
    expect(await facts()).not.toHaveProperty("role");
  });
});
