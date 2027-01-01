import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commanderRulesProfileArtifactSchema,
  createDeck,
  installCommanderRulesProfile,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import {
  type CommanderCatalogLegalityProjection,
  commanderCatalogLegalityProjectionSchema,
  type DeckDocument,
  type DeckVersion,
  deckValidationSnapshotResponseSchema,
  deckVersionSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

const ids = {
  snapshot: "10000000-0000-4000-8000-000000000001",
  commander: "20000000-0000-4000-8000-000000000001",
  banned: "20000000-0000-4000-8000-000000000002",
  plains: "20000000-0000-4000-8000-000000000003",
  missing: "20000000-0000-4000-8000-000000000004",
  bannedDeck: "30000000-0000-4000-8000-000000000001",
  cleanDeck: "30000000-0000-4000-8000-000000000002",
  missingDeck: "30000000-0000-4000-8000-000000000003",
  bannedVersion: "40000000-0000-4000-8000-000000000001",
  cleanVersion: "40000000-0000-4000-8000-000000000002",
  missingVersion: "40000000-0000-4000-8000-000000000003",
} as const;

const timestamp = "2026-09-25T12:00:00.000Z";
const host = "127.0.0.1:4310";
const headers = { host, origin: "http://localhost:4311" };
const known = <T>(value: T) => ({ state: "known" as const, value });
const notApplicable = { state: "unknown" as const, reason: "not-applicable" as const };
const unknownPreference = { state: "unknown" as const, reason: "not-provided" as const };

let app: FastifyInstance | undefined;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function projection(oracleId: string, englishName: string, typeLine: string): CommanderCatalogLegalityProjection {
  const hasStats = /\b(?:Creature|Vehicle|Spacecraft)\b/.test(typeLine);
  const white = typeLine.includes("Plains") || typeLine.startsWith("Legendary");
  return commanderCatalogLegalityProjectionSchema.parse({
    schemaVersion: 1,
    oracleId,
    sourceSnapshotId: ids.snapshot,
    englishName,
    layout: known("normal"),
    characteristics: [
      {
        faceIndex: 0,
        role: "single",
        englishName,
        manaCost: known(""),
        manaValue: known(0),
        typeLine: known(typeLine),
        oracleText: known(""),
        colors: known([]),
        colorIndicator: known([]),
        power: hasStats ? known("1") : notApplicable,
        toughness: hasStats ? known("1") : notApplicable,
      },
    ],
    characteristicsComplete: known(true),
    alternativeLinks: known([]),
    colorIdentity: known(white ? ["W"] : []),
    producedMana: known(typeLine.includes("Plains") ? ["W"] : []),
    preGameChoice: known({ kind: "none" }),
    interchangeableNames: known([englishName]),
    commanderPermissions: known([]),
    basicLandTypes: known(typeLine.includes("Plains") ? ["Plains"] : []),
    pairing: known([]),
    copyPermission: known({ kind: "default-single" }),
    companionPredicateInputs: {
      manaValue: known(0),
      manaCosts: known([""]),
      typeLines: known([typeLine]),
      oracleTexts: known([""]),
      companionCondition: known(null),
    },
  });
}

const projections = [
  projection(ids.commander, "Fixture Commander", "Legendary Creature — Human"),
  projection(ids.banned, "Banned Fixture", "Sorcery"),
  projection(ids.plains, "Plains", "Basic Land — Plains"),
];

function deckVersion(
  versionId: string,
  title: string,
  extra?: { oracleId: string; name: string; quantity: number },
): DeckVersion {
  const extraEntries = extra
    ? [
        {
          entryId: "50000000-0000-4000-8000-000000000002",
          board: "mainboard" as const,
          quantity: extra.quantity,
          name: extra.name,
          identity: { state: "known" as const, oracleId: extra.oracleId },
          printing: { state: "unlocked" as const },
        },
      ]
    : [];
  return deckVersionSchema.parse({
    versionId,
    revision: 1,
    previousVersionId: null,
    createdAt: timestamp,
    title,
    format: "commander-paper-multiplayer",
    notes: "",
    preferences: {
      schemaVersion: 1,
      budget: unknownPreference,
      collectionMode: known("unrestricted-catalog"),
      availability: known("preserve-assembled"),
      strategy: unknownPreference,
      normalizedStrategyTags: unknownPreference,
      powerIntent: unknownPreference,
      complexity: unknownPreference,
      proxies: known("disallow"),
      infiniteCombos: unknownPreference,
      tutors: unknownPreference,
      reservedList: unknownPreference,
      protectedCards: [],
      dislikedCards: [],
      printingChoices: {
        gameMedium: "paper",
        preferredLanguages: known(["en"]),
        allowedFinishes: unknownPreference,
        conditions: unknownPreference,
      },
      socialPolicy: neutralSocialPolicy(),
    },
    entries: [
      {
        entryId: "50000000-0000-4000-8000-000000000001",
        board: "commander",
        quantity: 1,
        name: "Fixture Commander",
        identity: { state: "known", oracleId: ids.commander },
        printing: { state: "unlocked" },
      },
      ...extraEntries,
      {
        entryId: "50000000-0000-4000-8000-000000000003",
        board: "mainboard",
        quantity: 99 - (extra?.quantity ?? 0),
        name: "Plains",
        identity: { state: "known", oracleId: ids.plains },
        printing: { state: "unlocked" },
      },
    ],
  });
}

function seedDatabase(databasePath: string, options: { installProfile?: boolean } = {}): void {
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite
      .prepare(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, 'scryfall', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')
    `)
      .run(ids.snapshot, timestamp, timestamp, "a".repeat(64));
    const insertCard = connection.sqlite.prepare(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'normal', '[]', 1, ?)
    `);
    const insertFacts = connection.sqlite.prepare(`
      INSERT INTO commander_catalog_facts (
        source_snapshot_id, oracle_id, schema_version, facts_json
      ) VALUES (?, ?, 1, ?)
    `);
    connection.sqlite
      .prepare(`
      INSERT INTO commander_catalog_fact_snapshots (
        source_snapshot_id, schema_version, fact_count
      ) VALUES (?, 1, ?)
    `)
      .run(ids.snapshot, projections.length);
    for (const facts of projections) {
      insertCard.run(facts.oracleId, facts.englishName, ids.snapshot);
      insertFacts.run(ids.snapshot, facts.oracleId, JSON.stringify(facts));
    }
    // A known Oracle identity with no Commander fact projection: the deck is
    // validly saved, but its validation facts are missing and stay unknown.
    insertCard.run(ids.missing, "Missing Fixture", ids.snapshot);

    if (options.installProfile ?? true) {
      const sourceKinds = [
        "commander-format-page",
        "rules-index",
        "comprehensive-rules",
        "banned-restricted-list",
      ] as const;
      installCommanderRulesProfile(connection, {
        artifact: commanderRulesProfileArtifactSchema.parse({
          schemaVersion: 1,
          profileId: "commander-snapshot-fixture-v1",
          format: "commander-paper-multiplayer",
          effectiveDate: "2026-09-25",
          updatePolicy: "new-profile-on-source-change",
          sources: sourceKinds.map((kind, index) => ({
            kind,
            url: `https://rules.example.test/${kind}`,
            retrievedAt: timestamp,
            declaredEffectiveDate: "2026-09-25",
            contentSha256: String(index + 1).repeat(64),
          })),
          bannedEnglishNames: ["Banned Fixture"],
          conditionalRestrictions: [],
        }),
        catalogSourceSnapshotId: ids.snapshot,
        installedAt: timestamp,
      });
    }

    const decks: DeckDocument[] = [
      {
        schemaVersion: 1,
        deckId: ids.bannedDeck,
        createdAt: timestamp,
        version: deckVersion(ids.bannedVersion, "Banned Deck", {
          oracleId: ids.banned,
          name: "Banned Fixture",
          quantity: 1,
        }),
      },
      {
        schemaVersion: 1,
        deckId: ids.cleanDeck,
        createdAt: timestamp,
        version: deckVersion(ids.cleanVersion, "Clean Deck"),
      },
      {
        schemaVersion: 1,
        deckId: ids.missingDeck,
        createdAt: timestamp,
        version: deckVersion(ids.missingVersion, "Missing Deck", {
          oracleId: ids.missing,
          name: "Missing Fixture",
          quantity: 1,
        }),
      },
    ];
    for (const document of decks) createDeck(connection, document);
  } finally {
    connection.close();
  }
}

async function databasePath(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `mtg-tool-snapshot-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "catalog.sqlite");
}

describe("saved-deck validation snapshot route", () => {
  it("names banned and unfound cards without inventing a clean result", async () => {
    const path = await databasePath("checked");
    seedDatabase(path);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const response = await app.inject({ method: "GET", url: "/api/decks/validation-snapshot", headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = deckValidationSnapshotResponseSchema.parse(response.json());
    expect(body.decks).toHaveLength(3);

    const banned = body.decks.find((deck) => deck.deckId === ids.bannedDeck);
    expect(banned).toMatchObject({
      title: "Banned Deck",
      deckVersionId: ids.bannedVersion,
      check: {
        state: "checked",
        validation: { state: "valid" },
        cards: [{ oracleId: ids.banned, name: "Banned Fixture", status: "banned" }],
      },
    });

    const clean = body.decks.find((deck) => deck.deckId === ids.cleanDeck);
    expect(clean?.check).toMatchObject({ state: "checked", validation: { state: "valid" }, cards: [] });

    const missing = body.decks.find((deck) => deck.deckId === ids.missingDeck);
    expect(missing?.check).toMatchObject({
      state: "checked",
      validation: { state: "unknown", issues: expect.arrayContaining(["card-facts-missing"]) },
      cards: [{ oracleId: ids.missing, name: "Missing Fixture", status: "card-facts-missing" }],
    });
  });

  it("does not call a card in a Modern deck banned from the Commander list", async () => {
    const path = await databasePath("modern");
    seedDatabase(path);
    const connection = openDatabase(path);
    const card = { oracleId: ids.banned, name: "Banned Fixture", quantity: 1 };
    const deckId = "50000000-0000-4000-8000-0000000000a1";
    createDeck(connection, {
      schemaVersion: 1,
      deckId,
      createdAt: timestamp,
      version: {
        ...deckVersion("50000000-0000-4000-8000-0000000000a2", "Modern Deck", card),
        format: "modern-paper",
      },
    });
    connection.close();
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const response = await app.inject({ method: "GET", url: "/api/decks/validation-snapshot", headers });
    const body = deckValidationSnapshotResponseSchema.parse(response.json());
    expect(body.decks.find((deck) => deck.deckId === deckId)?.check).toMatchObject({
      state: "checked",
      validation: { state: "unknown", format: "modern-paper" },
      cards: [],
    });
  });

  it("reports every deck as unknown when the rules profile is unavailable", async () => {
    const path = await databasePath("no-profile");
    seedDatabase(path, { installProfile: false });
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const response = await app.inject({ method: "GET", url: "/api/decks/validation-snapshot", headers });
    expect(response.statusCode, response.body).toBe(200);
    const body = deckValidationSnapshotResponseSchema.parse(response.json());
    expect(body.decks).toHaveLength(3);
    for (const deck of body.decks) expect(deck.check).toMatchObject({ state: "unknown" });
  });
});
