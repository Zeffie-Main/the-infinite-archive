import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMANDER_FACTS_SOURCE_SCHEMA,
  commanderRulesProfileArtifactSchema,
  createDeck,
  type DatabaseConnection,
  installCommanderRulesProfile,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import {
  type CommanderCatalogLegalityProjection,
  commanderCatalogContextResponseSchema,
  commanderCatalogLegalityProjectionSchema,
  commanderDeckLegalityResponseSchema,
  commanderDeckValidationResponseSchema,
  type DeckDocument,
  type DeckVersion,
  deckVersionSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { loadBundledCommanderRulesProfileArtifact } from "./bundled-commander-profile.js";

const ids = {
  snapshot: "10000000-0000-4000-8000-000000000001",
  legalCommander: "20000000-0000-4000-8000-000000000001",
  plains: "20000000-0000-4000-8000-000000000002",
  bannedCommander: "20000000-0000-4000-8000-000000000003",
  unknownCommander: "20000000-0000-4000-8000-000000000004",
  unsupportedCommander: "20000000-0000-4000-8000-000000000005",
  legalDeck: "30000000-0000-4000-8000-000000000001",
  illegalDeck: "30000000-0000-4000-8000-000000000002",
  unknownDeck: "30000000-0000-4000-8000-000000000003",
  unsupportedDeck: "30000000-0000-4000-8000-000000000004",
  legalVersion: "40000000-0000-4000-8000-000000000001",
  illegalVersion: "40000000-0000-4000-8000-000000000002",
  unknownVersion: "40000000-0000-4000-8000-000000000003",
  unsupportedVersion: "40000000-0000-4000-8000-000000000004",
  missingVersion: "40000000-0000-4000-8000-000000000099",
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

function projection(
  oracleId: string,
  englishName: string,
  typeLine: string,
  overrides: Partial<CommanderCatalogLegalityProjection> = {},
): CommanderCatalogLegalityProjection {
  const hasStats = /\b(?:Creature|Vehicle|Spacecraft)\b/.test(typeLine);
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
    colorIdentity: known(typeLine.includes("Plains") || englishName.includes("Commander") ? ["W"] : []),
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
    ...overrides,
  });
}

const projections = [
  projection(ids.legalCommander, "Legal Commander", "Legendary Creature — Human"),
  projection(ids.plains, "Plains", "Basic Land — Plains"),
  projection(ids.bannedCommander, "Banned Commander", "Sorcery"),
  projection(ids.unknownCommander, "Unknown Commander", "Legendary Creature — Human", {
    characteristicsComplete: {
      state: "unknown",
      reason: "not-in-source",
      detail: "The fixture omits required Commander characteristics.",
    },
  }),
  projection(ids.unsupportedCommander, "Unsupported Commander", "Legendary Creature — Human", {
    characteristicsComplete: {
      state: "unsupported",
      reason: "unmodeled-rule",
      detail: "The fixture uses a rule outside the pinned evaluator contract.",
    },
  }),
];

function deckVersion(versionId: string, commanderId: string, commanderName: string): DeckVersion {
  return deckVersionSchema.parse({
    versionId,
    revision: 1,
    previousVersionId: null,
    createdAt: timestamp,
    title: `${commanderName} fixture`,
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
        name: commanderName,
        identity: { state: "known", oracleId: commanderId },
        printing: { state: "unlocked" },
      },
      {
        entryId: "50000000-0000-4000-8000-000000000002",
        board: "mainboard",
        quantity: 99,
        name: "Plains",
        identity: { state: "known", oracleId: ids.plains },
        printing: { state: "unlocked" },
      },
    ],
  });
}

function seedLegalityDatabase(databasePath: string, options: { installProfile?: boolean } = {}): void {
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
          profileId: "commander-api-fixture-v1",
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
          bannedEnglishNames: ["Banned Commander"],
          conditionalRestrictions: [],
        }),
        catalogSourceSnapshotId: ids.snapshot,
        installedAt: timestamp,
      });
    }

    const decks: DeckDocument[] = [
      {
        schemaVersion: 1,
        deckId: ids.legalDeck,
        createdAt: timestamp,
        version: deckVersion(ids.legalVersion, ids.legalCommander, "Legal Commander"),
      },
      {
        schemaVersion: 1,
        deckId: ids.illegalDeck,
        createdAt: timestamp,
        version: deckVersion(ids.illegalVersion, ids.bannedCommander, "Banned Commander"),
      },
      {
        schemaVersion: 1,
        deckId: ids.unknownDeck,
        createdAt: timestamp,
        version: deckVersion(ids.unknownVersion, ids.unknownCommander, "Unknown Commander"),
      },
      {
        schemaVersion: 1,
        deckId: ids.unsupportedDeck,
        createdAt: timestamp,
        version: deckVersion(ids.unsupportedVersion, ids.unsupportedCommander, "Unsupported Commander"),
      },
    ];
    for (const document of decks) createDeck(connection, document);
  } finally {
    connection.close();
  }
}

async function databasePath(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `mtg-tool-api-${name}-`));
  temporaryDirectories.push(directory);
  return join(directory, "catalog.sqlite");
}

function rowCounts(connection: DatabaseConnection) {
  return {
    deckVersions: connection.sqlite.prepare("SELECT count(*) AS count FROM deck_versions").get(),
    collectionLots: connection.sqlite.prepare("SELECT count(*) AS count FROM collection_snapshot_lots").get(),
  };
}

describe("P2-02.9 Commander legality route", () => {
  it("returns strict legal, illegal, unknown, and unsupported evaluations without writes", async () => {
    const path = await databasePath("p2-02-9-states");
    seedLegalityDatabase(path);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    for (const [deckId, versionId, expectedState] of [
      [ids.legalDeck, ids.legalVersion, "legal"],
      [ids.illegalDeck, ids.illegalVersion, "illegal"],
      [ids.unknownDeck, ids.unknownVersion, "unknown"],
      [ids.unsupportedDeck, ids.unsupportedVersion, "unsupported"],
    ] as const) {
      const response = await app.inject({
        method: "GET",
        url: `/api/decks/${deckId}/legality?versionId=${versionId}`,
        headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = commanderDeckLegalityResponseSchema.parse(response.json());
      expect(body).toMatchObject({
        state: "evaluated",
        deckId,
        deckVersionId: versionId,
        deckRevision: 1,
        profileId: "commander-api-fixture-v1",
        effectiveDate: "2026-09-25",
        catalogSnapshotId: ids.snapshot,
        result: { state: expectedState },
      });
    }

    await app.close();
    app = undefined;
    const connection = openDatabase(path);
    try {
      expect(rowCounts(connection)).toEqual({
        deckVersions: { count: 4 },
        collectionLots: { count: 0 },
      });
    } finally {
      connection.close();
    }
  });

  it("preserves explicit missing-resource states and rejects malformed or non-loopback requests", async () => {
    const path = await databasePath("p2-02-9-request");
    seedLegalityDatabase(path);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const missingDeck = await app.inject({
      method: "GET",
      url: "/api/decks/30000000-0000-4000-8000-000000000099/legality",
      headers,
    });
    expect(missingDeck.statusCode).toBe(200);
    expect(missingDeck.json()).toMatchObject({
      state: "unavailable",
      reason: "deck-not-found",
    });

    const missingVersion = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.legalDeck}/legality?versionId=${ids.missingVersion}`,
      headers,
    });
    expect(missingVersion.statusCode).toBe(200);
    expect(missingVersion.json()).toMatchObject({
      state: "unavailable",
      reason: "version-not-found",
      requestedVersionId: ids.missingVersion,
    });

    for (const url of [
      "/api/decks/not-a-uuid/legality",
      `/api/decks/${ids.legalDeck}/legality?versionId=not-a-uuid`,
      `/api/decks/${ids.legalDeck}/legality?unexpected=true`,
      `/api/decks/${ids.legalDeck}/legality?versionId=${ids.legalVersion}&versionId=${ids.legalVersion}`,
    ]) {
      expect((await app.inject({ method: "GET", url, headers })).statusCode, url).toBe(400);
    }

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/decks/${ids.legalDeck}/legality`,
          headers: { host: "example.com" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/decks/${ids.legalDeck}/legality`,
          headers: { host, origin: "https://example.com" },
        })
      ).statusCode,
    ).toBe(403);

    const writeToken = (await app.inject({ method: "GET", url: "/api/health", headers })).json().writeToken as string;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/decks/${ids.legalDeck}/legality`,
          headers: {
            host,
            origin: `http://${host}`,
            "content-type": "application/json",
            "x-mtg-tool-write-token": writeToken,
          },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
  });

  it("tells the card view about a ban only when the rules profile knows it", async () => {
    const read = async (path: string, oracleId: string) => {
      app = await buildApp({ serveWeb: false, catalogDatabasePath: path });
      const response = await app.inject({ url: `/api/cards/printing-picker?oracleId=${oracleId}`, headers });
      expect(response.statusCode, response.body).toBe(200);
      await app.close();
      app = undefined;
      return response.json().commanderBanned;
    };
    const known = await databasePath("card-view-ban");
    seedLegalityDatabase(known);
    expect(await read(known, ids.bannedCommander)).toBe(true);
    expect(await read(known, ids.legalCommander)).toBe(false);
    const unknown = await databasePath("card-view-no-profile");
    seedLegalityDatabase(unknown, { installProfile: false });
    expect(await read(unknown, ids.bannedCommander)).toBeUndefined();
  });

  it("returns explicit missing-profile and missing-catalog states", async () => {
    const profilePath = await databasePath("p2-02-9-profile");
    seedLegalityDatabase(profilePath, { installProfile: false });
    app = await buildApp({ serveWeb: false, catalogDatabasePath: profilePath });
    const noProfile = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.legalDeck}/legality`,
      headers,
    });
    expect(noProfile.statusCode).toBe(200);
    expect(noProfile.headers["cache-control"]).toBe("no-store");
    expect(noProfile.json()).toMatchObject({
      state: "unavailable",
      reason: "no-active-profile",
      deckVersionId: ids.legalVersion,
    });
    commanderDeckLegalityResponseSchema.parse(noProfile.json());
    await app.close();
    app = undefined;

    const catalogPath = await databasePath("p2-02-9-catalog");
    seedLegalityDatabase(catalogPath);
    const connection = openDatabase(catalogPath);
    try {
      connection.sqlite
        .prepare("DELETE FROM commander_catalog_fact_snapshots WHERE source_snapshot_id = ?")
        .run(ids.snapshot);
    } finally {
      connection.close();
    }
    app = await buildApp({ serveWeb: false, catalogDatabasePath: catalogPath });
    const noCatalogFacts = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.legalDeck}/legality`,
      headers,
    });
    expect(noCatalogFacts.statusCode).toBe(200);
    expect(noCatalogFacts.headers["cache-control"]).toBe("no-store");
    expect(noCatalogFacts.json()).toMatchObject({
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      profileId: "commander-api-fixture-v1",
      catalogSnapshotId: ids.snapshot,
    });
    commanderDeckLegalityResponseSchema.parse(noCatalogFacts.json());
  });

  it("reports a disabled catalog database as a no-store service failure", async () => {
    app = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    const response = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.legalDeck}/legality`,
      headers,
    });
    expect(response.statusCode).toBe(503);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ error: "Catalog unavailable" });
  });
});

describe("Saved Commander validation route", () => {
  it("stays profile-independent and does not treat a banned card as a construction failure", async () => {
    const path = await databasePath("p2-02-12-passive");
    seedLegalityDatabase(path, { installProfile: false });
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const { writeToken } = (await app.inject("/api/health")).json();
    for (const [deckId, versionId, expectedState] of [
      [ids.legalDeck, ids.legalVersion, "valid"],
      [ids.illegalDeck, ids.illegalVersion, "valid"],
      [ids.unknownDeck, ids.unknownVersion, "unknown"],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: `/api/decks/${deckId}/validation`,
        headers: { ...headers, "x-mtg-tool-write-token": writeToken },
        payload: { versionId },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(commanderDeckValidationResponseSchema.parse(response.json())).toMatchObject({
        state: "evaluated",
        deckId,
        deckVersionId: versionId,
        catalogSnapshotId: ids.snapshot,
        result: { state: expectedState, playableQuantity: 100 },
      });
    }
  });

  it("rejects malformed requests and preserves missing-version identity", async () => {
    const path = await databasePath("p2-02-12-request");
    seedLegalityDatabase(path);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: path });

    const missing = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.legalDeck}/validation?versionId=${ids.missingVersion}`,
      headers,
    });
    expect(missing.statusCode).toBe(200);
    expect(commanderDeckValidationResponseSchema.parse(missing.json())).toMatchObject({
      state: "unavailable",
      reason: "version-not-found",
      requestedVersionId: ids.missingVersion,
    });
    for (const url of [
      "/api/decks/not-a-uuid/validation",
      `/api/decks/${ids.legalDeck}/validation?versionId=not-a-uuid`,
      `/api/decks/${ids.legalDeck}/validation?unexpected=true`,
    ]) {
      expect((await app.inject({ method: "GET", url, headers })).statusCode, url).toBe(400);
    }
  });
});

describe("P2-02.11 Commander-context catalog filter API", () => {
  it("resolves pinned context for Cards and accepts the same typed filter on Collection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p2-02-11-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedLegalityDatabase(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });

    const selection = { commanderOracleIds: [ids.legalCommander] };
    const context = await app.inject({
      method: "GET",
      url: `/api/cards/commander-context?commanders=${encodeURIComponent(JSON.stringify(selection))}`,
      headers,
    });
    expect(context.statusCode, context.body).toBe(200);
    expect(commanderCatalogContextResponseSchema.parse(context.json())).toMatchObject({
      state: "available",
      profileId: "commander-api-fixture-v1",
      commanders: [{ oracleId: ids.legalCommander, englishName: "Legal Commander" }],
      colorIdentity: ["W"],
    });
    expect(context.headers["cache-control"]).toBe("no-store");

    const filters = [
      {
        kind: "commander-legality",
        context: selection,
        match: "any",
        outcomes: ["legal", "unknown"],
      },
    ];
    const encoded = encodeURIComponent(JSON.stringify(filters));
    const cards = await app.inject({
      method: "GET",
      url: `/api/cards/directory?filters=${encoded}`,
      headers,
    });
    expect(cards.statusCode).toBe(200);
    expect(cards.headers["cache-control"]).toBe("no-store");
    const collection = await app.inject({
      method: "GET",
      url: `/api/collection?filters=${encoded}`,
      headers,
    });
    expect(collection.statusCode).toBe(200);
    expect(collection.json()).toMatchObject({ matchingLots: 0, items: [] });
  });

  it("rejects malformed, mixed, invalid, and unavailable Commander contexts without guessing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-p2-02-11-invalid-"));
    temporaryDirectories.push(directory);
    const databasePath = join(directory, "catalog.sqlite");
    seedLegalityDatabase(databasePath);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath });

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/cards/commander-context?commanders=not-json",
          headers,
        })
      ).statusCode,
    ).toBe(400);

    const mixed = [
      {
        kind: "commander-color",
        context: { commanderOracleIds: [ids.legalCommander] },
        match: "any",
        outcomes: ["within"],
      },
      {
        kind: "commander-legality",
        context: { commanderOracleIds: [ids.plains] },
        match: "any",
        outcomes: ["legal"],
      },
    ];
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/cards/directory?filters=${encodeURIComponent(JSON.stringify(mixed))}`,
          headers,
        })
      ).statusCode,
    ).toBe(400);

    const invalid = [
      {
        kind: "commander-legality",
        context: { commanderOracleIds: [ids.plains] },
        match: "any",
        outcomes: ["legal"],
      },
    ];
    const invalidResponse = await app.inject({
      method: "GET",
      url: `/api/cards/directory?filters=${encodeURIComponent(JSON.stringify(invalid))}`,
      headers,
    });
    expect(invalidResponse.statusCode).toBe(422);
    expect(invalidResponse.json()).toMatchObject({
      commanderContext: { state: "unavailable", reason: "invalid-commander" },
    });

    await app.close();
    app = undefined;
    const withoutProfilePath = join(directory, "no-profile.sqlite");
    seedLegalityDatabase(withoutProfilePath, { installProfile: false });
    app = await buildApp({ serveWeb: false, catalogDatabasePath: withoutProfilePath });
    const unavailable = await app.inject({
      method: "GET",
      url: `/api/cards/directory?filters=${encodeURIComponent(
        JSON.stringify([
          {
            ...invalid[0],
            context: { commanderOracleIds: [ids.legalCommander] },
          },
        ]),
      )}`,
      headers,
    });
    expect(unavailable.statusCode).toBe(422);
    expect(unavailable.json()).toMatchObject({
      commanderContext: { state: "unavailable", reason: "no-active-profile" },
    });
  });
});

describe("Modern legality route", () => {
  const facts = "50000000-0000-4000-8000-000000000093";

  /** The deck builder's installed card file, which alone holds the Modern legality. */
  async function modernStore(options: { profile: boolean; cardData: boolean; factsRow?: boolean }) {
    const path = await databasePath("modern-legality");
    seedLegalityDatabase(path);
    const modern = { [ids.legalCommander]: "legal", [ids.plains]: "legal", [ids.bannedCommander]: "banned" };
    const connection = openDatabase(path);
    try {
      if (options.factsRow ?? true) {
        connection.sqlite
          .prepare("INSERT INTO commander_fact_snapshots VALUES(?,'scryfall','oracle_cards',?,?,?,?,1,?,'active')")
          .run(facts, timestamp, timestamp, "d".repeat(64), COMMANDER_FACTS_SOURCE_SCHEMA, projections.length);
        for (const item of projections)
          connection.sqlite
            .prepare("INSERT INTO commander_facts VALUES(?,?,?,1,?)")
            .run(facts, item.oracleId, item.englishName, JSON.stringify({ ...item, sourceSnapshotId: facts }));
      }
      if (options.profile)
        installCommanderRulesProfile(connection, {
          artifact: (await loadBundledCommanderRulesProfileArtifact("modern-2026-09-25-v1.json"))!,
          format: "modern-paper",
          catalogSourceSnapshotId: ids.snapshot,
          ...((options.factsRow ?? true) ? { factsSourceSnapshotId: facts } : {}),
          installedAt: timestamp,
        });
    } finally {
      connection.close();
    }
    let cardDataDir: string | undefined;
    if (options.cardData) {
      cardDataDir = await mkdtemp(join(tmpdir(), "mtg-tool-api-modern-cards-"));
      temporaryDirectories.push(cardDataDir);
      await writeFile(
        join(cardDataDir, "cards.json"),
        JSON.stringify(
          projections.map(({ oracleId }) => ({ oracle_id: oracleId, legalities: { modern: modern[oracleId] } })),
        ),
      );
      await writeFile(join(cardDataDir, "meta.json"), JSON.stringify({ updated_at: timestamp }));
    }
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: path,
      ...(cardDataDir ? { deckKitCardDataDir: cardDataDir } : {}),
    });
    const health = await app.inject({ url: "/api/health", headers });
    const writeHeaders = { ...headers, "x-mtg-tool-write-token": health.json().writeToken as string };
    const legality = async (deckId: string) => {
      const response = await app!.inject({ url: `/api/decks/${deckId}/legality`, headers });
      expect(response.statusCode, response.body).toBe(200);
      return commanderDeckLegalityResponseSchema.parse(response.json());
    };
    const save = async (deckId: string, change: Partial<DeckVersion>) => {
      const { document } = (await app!.inject({ url: `/api/decks/${deckId}`, headers })).json() as {
        document: DeckDocument;
      };
      const response = await app!.inject({
        method: "POST",
        url: `/api/decks/${deckId}/versions`,
        headers: writeHeaders,
        payload: {
          expectedActiveVersionId: document.version.versionId,
          document: { ...document, version: { ...document.version, ...change } },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      return (response.json() as { document: DeckDocument }).document;
    };
    return { legality, save, writeHeaders };
  }

  it("creates a Modern deck, checks both boards and names the card a problem is about", async () => {
    const { legality, save, writeHeaders } = await modernStore({ profile: true, cardData: true });
    const created = await app!.inject({
      method: "POST",
      url: "/api/decks",
      headers: writeHeaders,
      payload: { title: "Modern deck", format: "modern-paper" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { deckId } = (created.json() as { document: DeckDocument }).document;
    const [first, plains] = deckVersion(ids.legalVersion, ids.legalCommander, "Legal Commander").entries;
    const main = { ...plains!, quantity: 60 };

    await save(deckId, { entries: [main, { ...first!, board: "sideboard", quantity: 4 }] });
    expect(await legality(deckId)).toMatchObject({
      state: "evaluated",
      profileId: "modern-2026-09-25-v1",
      result: { state: "legal", cardDataDate: "2026-09-25" },
    });

    const banned = { state: "known" as const, oracleId: ids.bannedCommander };
    await save(deckId, {
      entries: [main, { ...first!, board: "sideboard", quantity: 1, name: "Banned Commander", identity: banned }],
    });
    const illegal = await legality(deckId);
    expect(illegal).toMatchObject({ state: "evaluated", result: { state: "illegal" } });
    if (illegal.state === "evaluated")
      expect(illegal.result.findings.filter(({ state }) => state !== "legal").map(({ detail }) => detail)).toEqual([
        "Banned Commander is banned in Modern.",
      ]);
  });

  it("switches a Commander deck to Modern and back without changing its cards", async () => {
    const { legality, save } = await modernStore({ profile: true, cardData: true });
    const before = await legality(ids.legalDeck);
    const modern = await save(ids.legalDeck, { format: "modern-paper" });
    expect(await legality(ids.legalDeck)).toMatchObject({ state: "evaluated", profileId: "modern-2026-09-25-v1" });
    const back = await save(ids.legalDeck, { format: "commander-paper-multiplayer" });
    expect(back.version.entries).toEqual(modern.version.entries);
    expect(back.version.revision).toBe(3);
    const after = await legality(ids.legalDeck);
    expect({ ...after, deckVersionId: "", deckRevision: 0 }).toEqual({ ...before, deckVersionId: "", deckRevision: 0 });
  });

  it("never passes a Modern deck without the Modern rules or the card data", async () => {
    const withoutRules = await modernStore({ profile: false, cardData: true });
    await withoutRules.save(ids.legalDeck, { format: "modern-paper" });
    expect(await withoutRules.legality(ids.legalDeck)).toMatchObject({
      state: "unavailable",
      reason: "no-active-profile",
    });
    await app!.close();
    const withoutData = await modernStore({ profile: true, cardData: false });
    await withoutData.save(ids.legalDeck, { format: "modern-paper" });
    expect(await withoutData.legality(ids.legalDeck)).toMatchObject({
      state: "evaluated",
      result: {
        state: "unknown",
        findings: expect.arrayContaining([expect.objectContaining({ reason: "card-legality-unknown" })]),
      },
    });
  });

  it("evaluates Modern from the catalog facts when no independent facts snapshot row exists", async () => {
    const { legality, save, writeHeaders } = await modernStore({ profile: true, cardData: true, factsRow: false });
    const created = await app!.inject({
      method: "POST",
      url: "/api/decks",
      headers: writeHeaders,
      payload: { title: "Modern catalog-facts deck", format: "modern-paper" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { deckId } = (created.json() as { document: DeckDocument }).document;
    const [first, plains] = deckVersion(ids.legalVersion, ids.legalCommander, "Legal Commander").entries;
    const main = { ...plains!, quantity: 60 };

    await save(deckId, { entries: [main, { ...first!, board: "sideboard", quantity: 4 }] });
    expect(await legality(deckId)).toMatchObject({
      state: "evaluated",
      profileId: "modern-2026-09-25-v1",
      result: { state: "legal" },
    });

    await save(deckId, {
      entries: [
        main,
        {
          ...first!,
          board: "sideboard",
          quantity: 1,
          name: "Banned Commander",
          identity: { state: "known", oracleId: ids.bannedCommander },
        },
      ],
    });
    const illegal = await legality(deckId);
    expect(illegal).toMatchObject({ state: "evaluated", result: { state: "illegal" } });
    if (illegal.state === "evaluated")
      expect(illegal.result.findings.filter(({ state }) => state !== "legal").map(({ detail }) => detail)).toEqual([
        "Banned Commander is banned in Modern.",
      ]);
  });
});
