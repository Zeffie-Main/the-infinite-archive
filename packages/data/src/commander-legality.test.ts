import { readFileSync } from "node:fs";
import {
  type CommanderCatalogLegalityProjection,
  commanderCatalogLegalityProjectionSchema,
  type DeckDocument,
  type DeckVersion,
  deckVersionSchema,
  evaluateCommanderLegality,
  evaluateCommanderDeckValidation as evaluatePassiveValidation,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  commanderFilterSql,
  commanderOracleSetSql,
  resolveCommanderCatalogContext,
} from "./commander-catalog-filter.js";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";
import { evaluateCommanderDeckValidation } from "./commander-deck-validation.js";
import { COMMANDER_FACTS_SOURCE_SCHEMA } from "./commander-facts-store.js";
import {
  assembleActiveCommanderDeckFacts,
  commanderCardFactsFromCatalogProjection,
  evaluateCommanderDeckLegality,
} from "./commander-legality.js";
import {
  commanderRulesProfileArtifactSchema,
  getActiveCommanderRulesProfile,
  installCommanderRulesProfile,
} from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";
import { openDatabase } from "./database.js";
import { appendDeckVersion, createDeck } from "./deck-store.js";
import { CURRENT_SCHEMA_VERSION, DEFAULT_MIGRATIONS_FOLDER, getSchemaVersion, migrateDatabase } from "./migrations.js";

const ids = {
  snapshot: "10000000-0000-4000-8000-000000000001",
  commander: "20000000-0000-4000-8000-000000000001",
  plains: "20000000-0000-4000-8000-000000000002",
  banned: "20000000-0000-4000-8000-000000000003",
  missing: "20000000-0000-4000-8000-000000000004",
  companion: "20000000-0000-4000-8000-000000000005",
  offColor: "20000000-0000-4000-8000-000000000006",
  colorless: "20000000-0000-4000-8000-000000000007",
  unknownColor: "20000000-0000-4000-8000-000000000008",
  partner: "20000000-0000-4000-8000-000000000009",
  deck: "30000000-0000-4000-8000-000000000001",
  version: "40000000-0000-4000-8000-000000000001",
  version2: "40000000-0000-4000-8000-000000000002",
} as const;
const timestamp = "2026-09-25T12:00:00.000Z";

const known = <T>(value: T) => ({ state: "known" as const, value });
const notApplicable = { state: "unknown" as const, reason: "not-applicable" as const };
const unknownPreference = { state: "unknown" as const, reason: "not-provided" as const };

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
    colorIdentity: known(typeLine.includes("Plains") || englishName === "Fixture Commander" ? ["W"] : []),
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
  projection(ids.commander, "Fixture Commander", "Legendary Creature — Human", {
    pairing: known([{ kind: "partner" }]),
  }),
  projection(ids.plains, "Plains", "Basic Land — Plains"),
  projection(ids.banned, "Banned Fixture", "Sorcery"),
  projection(ids.companion, "Fixture Companion", "Legendary Creature — Beast", {
    companionPredicateInputs: {
      manaValue: known(3),
      manaCosts: known(["{2}{G}"]),
      typeLines: known(["Legendary Creature — Beast"]),
      oracleTexts: known(["Companion — Each creature card in your starting deck is a Beast card."]),
      companionCondition: known("Each creature card in your starting deck is a Beast card."),
    },
  }),
  projection(ids.offColor, "Night // Archive", "Creature — Spirit", {
    colorIdentity: known(["B"]),
    characteristics: [
      {
        faceIndex: 0,
        role: "front",
        englishName: "Night",
        manaCost: known("{B}"),
        manaValue: known(1),
        typeLine: known("Creature — Spirit"),
        oracleText: known(""),
        colors: known(["B"]),
        colorIndicator: known([]),
        power: known("1"),
        toughness: known("1"),
      },
      {
        faceIndex: 1,
        role: "back",
        englishName: "Archive",
        manaCost: known(""),
        manaValue: known(0),
        typeLine: known("Creature — Spirit"),
        oracleText: known(""),
        colors: known([]),
        colorIndicator: known([]),
        power: known("2"),
        toughness: known("2"),
      },
    ],
  }),
  projection(ids.colorless, "Colorless Fixture", "Artifact"),
  projection(ids.unknownColor, "Unknown Fixture", "Artifact", {
    colorIdentity: { state: "unknown", reason: "not-in-source" },
  }),
  projection(ids.partner, "Fixture Partner", "Legendary Creature — Wizard", {
    colorIdentity: known(["U"]),
    pairing: known([{ kind: "partner" }]),
  }),
];

function version(commanderId = ids.commander, includeCompanion = false): DeckVersion {
  return deckVersionSchema.parse({
    versionId: ids.version,
    revision: 1,
    previousVersionId: null,
    createdAt: timestamp,
    title: "Source-derived fixture",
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
        name: commanderId === ids.commander ? "Fixture Commander" : "Banned Fixture",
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
      ...(includeCompanion
        ? [
            {
              entryId: "50000000-0000-4000-8000-000000000003",
              board: "companion" as const,
              quantity: 1,
              name: "Fixture Companion",
              identity: { state: "known" as const, oracleId: ids.companion },
              printing: { state: "unlocked" as const },
            },
          ]
        : []),
    ],
  });
}

function seed(connection: DatabaseConnection): void {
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

  const sourceKinds = [
    "commander-format-page",
    "rules-index",
    "comprehensive-rules",
    "banned-restricted-list",
  ] as const;
  const artifact = commanderRulesProfileArtifactSchema.parse({
    schemaVersion: 1,
    profileId: "commander-source-derived-fixture-v1",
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
  });
  installCommanderRulesProfile(connection, {
    artifact,
    catalogSourceSnapshotId: ids.snapshot,
    installedAt: timestamp,
  });
}

const connections: DatabaseConnection[] = [];
/** A store as schema 26 left it, when both profile tables took Commander only. */
function migrateToSchema26(connection: DatabaseConnection): void {
  const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 27);
  connection.sqlite
    .transaction(() => {
      connection.sqlite.exec(
        'CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
      );
      for (const migration of migrations) {
        for (const sql of migration.sql) connection.sqlite.exec(sql);
        connection.sqlite
          .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
          .run(migration.hash, migration.folderMillis);
      }
    })
    .immediate();
}
function preparedDatabase(migrate: (connection: DatabaseConnection) => unknown = migrateDatabase): DatabaseConnection {
  const connection = openDatabase(":memory:");
  connections.push(connection);
  migrate(connection);
  seed(connection);
  return connection;
}

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
});

describe("P2-02.5 snapshot-bound Commander facts", () => {
  it.each(["split", "adventure"])("uses known types for %s copy checks despite missing face colors", (layout) => {
    const projected = projection(ids.banned, "Two-face Fixture", "Sorcery");
    projected.layout = known(layout);
    projected.characteristicsComplete = known(false);
    projected.characteristics = [
      {
        ...projected.characteristics[0]!,
        role: layout === "split" ? "split-part" : "single",
        colors: { state: "unknown", reason: "not-in-source" },
      },
      {
        ...projected.characteristics[0]!,
        faceIndex: 1,
        role: layout === "split" ? "split-part" : "adventure",
        colors: { state: "unknown", reason: "not-in-source" },
      },
    ];
    const facts = commanderCardFactsFromCatalogProjection(projected);
    expect(facts.isBasicLand).toEqual(known(false));
    expect(facts.copyLimit).toEqual(known({ kind: "default" }));
    expect(facts.commanderEligibility.state).toBe("unknown");
    expect(projected.characteristics[0]!.colors.state).toBe("unknown");
    const deck = version();
    deck.entries[1]!.quantity = 98;
    deck.entries.push({
      ...deck.entries[1]!,
      entryId: "50000000-0000-4000-8000-000000000003",
      name: projected.englishName,
      quantity: 1,
      identity: { state: "known", oracleId: ids.banned },
    });
    const byId = new Map(projections.map((item) => [item.oracleId, commanderCardFactsFromCatalogProjection(item)]));
    byId.set(ids.banned, facts);
    expect(evaluatePassiveValidation(deck, byId).state).toBe("valid");
    deck.entries[1]!.quantity = 97;
    deck.entries[2]!.quantity = 2;
    expect(evaluatePassiveValidation(deck, byId).issues).toContain("duplicate-name");
    projected.characteristics[1]!.typeLine = { state: "unknown", reason: "not-in-source" };
    byId.set(ids.banned, commanderCardFactsFromCatalogProjection(projected));
    expect(evaluatePassiveValidation(deck, byId).issues).toContain("copy-facts-unknown");
  });

  it("knows prepare layout and card-level color completeness for projected cards", () => {
    const fixtures = JSON.parse(
      readFileSync(
        new URL("../../../data/fixtures/commander-legality/catalog-projection.json", import.meta.url),
        "utf8",
      ),
    ) as Array<{ case: string; card: unknown }>;
    const factsFor = (name: string) => {
      const input = fixtures.find((item) => item.case === name)?.card;
      if (!input) throw new Error(`Missing Commander catalog fixture: ${name}`);
      const projected = normalizeScryfallCommanderCatalogFacts(input, {
        schemaVersion: 1,
        snapshotId: ids.snapshot,
        provider: "scryfall",
        feed: "oracle_cards",
        providerUpdatedAt: { state: "known", value: "2026-09-25T00:00:00.000Z" },
        retrievedAt: "2026-09-25T01:00:00.000Z",
        contentSha256: "a".repeat(64),
        sourceSchema: "scryfall-card-object-v7",
      });
      if (!projected) throw new Error(`Fixture ${name} did not produce a projection`);
      return commanderCardFactsFromCatalogProjection(projected);
    };

    const prepare = factsFor("prepare-card");
    expect(prepare.isBasicLand).toEqual(known(false));
    expect(prepare.copyLimit).toEqual(known({ kind: "default" }));
    expect(prepare.commanderEligibility).toEqual(known(true));

    const adventure = factsFor("adventure-card-root-colors");
    expect(adventure.pairing.state).toBe("known");
    if (adventure.pairing.state === "known") {
      expect(adventure.pairing.value).toContainEqual({ kind: "doctors-companion" });
    }
    expect(adventure.commanderEligibility).toEqual(known(true));

    expect(factsFor("adventure-card-no-colors").commanderEligibility.state).toBe("unknown");
  });

  it("keeps unsupported layouts and absent copy permissions uncertain", () => {
    const projected = projection(ids.banned, "Incomplete Fixture", "Sorcery", {
      characteristicsComplete: { state: "unsupported", reason: "unsupported-card-type" },
      copyPermission: { state: "unknown", reason: "not-in-source" },
    });
    const facts = commanderCardFactsFromCatalogProjection(projected);
    expect(facts.isBasicLand.state).toBe("unsupported");
    expect(facts.copyLimit.state).toBe("unknown");
    projected.characteristicsComplete = known(false);
    projected.characteristics[0]!.typeLine = { state: "unknown", reason: "not-in-source" };
    expect(commanderCardFactsFromCatalogProjection(projected).isBasicLand.state).toBe("unknown");
  });

  it("separates passive active facts from immutable installed profile pins and full catalog provenance", () => {
    const connection = preparedDatabase();
    const first = "50000000-0000-4000-8000-000000000091";
    const second = "50000000-0000-4000-8000-000000000092";
    const publish = (snapshotId: string, unknownCommander: boolean) => {
      connection.sqlite.prepare("UPDATE commander_fact_snapshots SET status='superseded'").run();
      connection.sqlite
        .prepare("INSERT INTO commander_fact_snapshots VALUES(?, 'scryfall','oracle_cards',?,?,?, ?,1,?,'active')")
        .run(snapshotId, timestamp, timestamp, "c".repeat(64), COMMANDER_FACTS_SOURCE_SCHEMA, projections.length);
      for (const facts of projections) {
        const next = {
          ...facts,
          sourceSnapshotId: snapshotId,
          ...(unknownCommander && facts.oracleId === ids.commander
            ? { colorIdentity: { state: "unknown", reason: "not-in-source" } }
            : {}),
        };
        connection.sqlite
          .prepare("INSERT INTO commander_facts VALUES(?,?,?,1,?)")
          .run(snapshotId, facts.oracleId, facts.englishName, JSON.stringify(next));
      }
    };
    publish(first, false);
    expect(assembleActiveCommanderDeckFacts(connection, version())).toMatchObject({
      state: "available",
      catalogSnapshotId: ids.snapshot,
    });
    const artifact = JSON.parse(
      (
        connection.sqlite.prepare("SELECT source_artifact_json FROM commander_rules_profiles").get() as {
          source_artifact_json: string;
        }
      ).source_artifact_json,
    );
    installCommanderRulesProfile(connection, {
      artifact: { ...artifact, profileId: "separate-facts-fixture-v1" },
      catalogSourceSnapshotId: ids.snapshot,
      factsSourceSnapshotId: first,
      installedAt: timestamp,
    });
    publish(second, true);
    const pinned = assembleActiveCommanderDeckFacts(connection, version());
    expect(pinned).toMatchObject({ state: "available", factsSnapshotId: first, catalogSnapshotId: ids.snapshot });
    if (pinned.state === "available")
      expect(pinned.factsByOracleId.get(ids.commander)?.colorIdentity).toEqual(known(["W"]));
    const context = resolveCommanderCatalogContext(connection, { commanderOracleIds: [ids.commander] });
    expect(context).toMatchObject({
      state: "available",
      factsSnapshotId: first,
    });
    if (context.state === "available") {
      const filter = commanderFilterSql(
        "oracle.oracle_id",
        [{ kind: "commander-color", context: context.selection, match: "any", outcomes: ["within"] }],
        context,
      );
      const matches = connection.sqlite
        .prepare(`SELECT oracle.oracle_id FROM oracle_cards oracle WHERE 1=1 ${filter.clause}`)
        .all(...filter.parameters);
      expect(matches).toContainEqual({ oracle_id: ids.plains });
      expect(matches).not.toContainEqual({ oracle_id: ids.offColor });
    }
    createDeck(connection, { schemaVersion: 1, deckId: ids.deck, createdAt: timestamp, version: version() });
    expect(evaluateCommanderDeckValidation(connection, { deckId: ids.deck })).toMatchObject({
      state: "evaluated",
      factsSnapshotId: second,
      catalogSnapshotId: ids.snapshot,
    });
    connection.sqlite.prepare("UPDATE source_snapshots SET status='superseded'").run();
    expect(assembleActiveCommanderDeckFacts(connection, version())).toMatchObject({
      state: "available",
      factsSnapshotId: first,
    });
  });
  it("derives permissions and explicit pre-game uncertainty from projections", () => {
    const projected = projection(ids.commander, "Flexible Commander", "Legendary Creature — Human", {
      copyPermission: known({ kind: "up-to", maximum: 4, targetEnglishName: "Flexible Commander" }),
      preGameChoice: known({ kind: "choose-color", minimum: 1, maximum: 1 }),
    });
    const facts = commanderCardFactsFromCatalogProjection(projected);
    expect(facts.commanderEligibility).toEqual(known(true));
    expect(facts.copyLimit).toEqual(known({ kind: "explicit", maximum: 4 }));
    expect(facts.preGameChoice).toEqual(known("required"));
    expect(facts.companionPredicateInputs).toEqual(projected.companionPredicateInputs);
  });

  it("derives exact source-backed pairing roles without broadening the Doctor subtype rule", () => {
    const background = commanderCardFactsFromCatalogProjection(
      projection(ids.commander, "Fixture Background", "Legendary Enchantment — Background", {
        pairing: known([{ kind: "background" }]),
      }),
    );
    expect(background.pairing).toEqual(known([{ kind: "background" }]));

    const doctor = commanderCardFactsFromCatalogProjection(
      projection(ids.commander, "The Fixture Doctor", "Legendary Creature — Time Lord Doctor"),
    );
    expect(doctor.pairing).toEqual(known([{ kind: "doctor" }]));

    const extraCreatureType = commanderCardFactsFromCatalogProjection(
      projection(ids.commander, "Not Exactly the Doctor", "Legendary Creature — Time Lord Doctor Alien"),
    );
    expect(extraCreatureType.pairing).toEqual(known([]));

    const incomplete = commanderCardFactsFromCatalogProjection(
      projection(ids.commander, "Incomplete Partner", "Legendary Creature — Human", {
        characteristicsComplete: known(false),
        pairing: known([{ kind: "partner" }]),
      }),
    );
    expect(incomplete.pairing).toMatchObject({ state: "unknown", reason: "not-in-source" });
  });

  it("evaluates valid and invalid single-Commander decks without supplied booleans", () => {
    const connection = preparedDatabase();
    const valid = assembleActiveCommanderDeckFacts(connection, version());
    expect(valid).toMatchObject({
      state: "available",
      profileId: "commander-source-derived-fixture-v1",
      catalogSnapshotId: ids.snapshot,
    });
    if (valid.state !== "available") throw new Error("Expected assembled Commander facts.");
    expect(
      evaluateCommanderLegality(
        valid.installedProfile.profile,
        version(),
        valid.factsByOracleId,
        valid.catalogSnapshotId,
      ).state,
    ).toBe("legal");

    const invalidVersion = version(ids.banned);
    const invalid = assembleActiveCommanderDeckFacts(connection, invalidVersion);
    if (invalid.state !== "available") throw new Error("Expected assembled invalid-deck facts.");
    const result = evaluateCommanderLegality(
      invalid.installedProfile.profile,
      invalidVersion,
      invalid.factsByOracleId,
      invalid.catalogSnapshotId,
    );
    expect(result.state).toBe("illegal");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "commander-eligibility", oracleId: ids.banned }),
        expect.objectContaining({ state: "illegal", reason: "banned-card", oracleId: ids.banned }),
      ]),
    );
  });

  it("refuses a known playable identity missing from the pinned snapshot", () => {
    const connection = preparedDatabase();
    expect(assembleActiveCommanderDeckFacts(connection, version(ids.missing))).toMatchObject({
      state: "unavailable",
      reason: "missing-card-facts",
      unavailableOracleIds: [ids.missing],
      profileId: "commander-source-derived-fixture-v1",
      catalogSnapshotId: ids.snapshot,
    });
  });

  it("assembles the separately represented Companion identity from the pinned snapshot", () => {
    const connection = preparedDatabase();
    const assembled = assembleActiveCommanderDeckFacts(connection, version(ids.commander, true));
    expect(assembled.state).toBe("available");
    if (assembled.state !== "available") throw new Error("Expected assembled Companion facts.");
    expect(assembled.factsByOracleId.get(ids.companion)?.companionPredicateInputs.companionCondition).toEqual(
      known("Each creature card in your starting deck is a Beast card."),
    );
  });
});

describe("P2-02.8 Commander deck-legality application service", () => {
  function documentFor(versionInput: DeckVersion): DeckDocument {
    return {
      schemaVersion: 1,
      deckId: ids.deck,
      createdAt: timestamp,
      version: versionInput,
    };
  }

  it("evaluates the active version with stable deck/profile/catalog provenance", () => {
    const connection = preparedDatabase();
    const document = documentFor(version());
    createDeck(connection, document);

    const first = evaluateCommanderDeckLegality(connection, { deckId: ids.deck });
    const second = evaluateCommanderDeckLegality(connection, { deckId: ids.deck });

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      state: "evaluated",
      deckId: ids.deck,
      deckVersionId: ids.version,
      deckRevision: 1,
      profileId: "commander-source-derived-fixture-v1",
      effectiveDate: "2026-09-25",
      catalogSnapshotId: ids.snapshot,
      result: {
        state: "legal",
        profileId: "commander-source-derived-fixture-v1",
        catalogSnapshotId: ids.snapshot,
      },
    });
  });

  it("keeps the installed Commander profile and its deck legality through the per-format migration", () => {
    const connection = preparedDatabase(migrateToSchema26);
    expect(getSchemaVersion(connection)).toBe(26);
    createDeck(connection, documentFor(version()));
    const state = () => ({
      profiles: connection.sqlite.prepare("SELECT * FROM commander_rules_profiles").all(),
      heads: connection.sqlite.prepare("SELECT * FROM commander_rules_profile_heads").all(),
      active: getActiveCommanderRulesProfile(connection),
      legality: evaluateCommanderDeckLegality(connection, { deckId: ids.deck }),
    });
    const before = state();
    expect(before.legality).toMatchObject({ state: "evaluated", result: { state: "legal" } });
    const addStandard = () =>
      connection.sqlite.exec(`INSERT INTO commander_rules_profiles
        SELECT 'standard',schema_version,'standard-paper',effective_date,artifact_sha256,catalog_source_snapshot_id,
          source_artifact_json,installed_artifact_json,installed_at FROM commander_rules_profiles LIMIT 1;
        INSERT INTO commander_rules_profile_heads VALUES('standard-paper','standard','${timestamp}')`);
    expect(addStandard).toThrow(/commander_rules_profiles_format_check/);
    expect(() =>
      connection.sqlite.exec(
        "INSERT INTO commander_rules_profile_heads SELECT 'standard-paper',profile_id,updated_at FROM commander_rules_profile_heads",
      ),
    ).toThrow(/commander_rules_profile_heads_format_check/);

    expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
    expect(state()).toEqual(before);
    expect(connection.sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(() => connection.sqlite.exec("UPDATE commander_rules_profiles SET effective_date='2026-09-26'")).toThrow(
      /immutable/,
    );
    expect(() => connection.sqlite.exec("DELETE FROM commander_rules_profiles")).toThrow(/immutable/);

    const objects = () => connection.sqlite.prepare("SELECT * FROM sqlite_master ORDER BY type,name").all();
    const migrated = objects();
    const applied = connection.sqlite.prepare("SELECT count(*) FROM __drizzle_migrations").pluck();
    const count = applied.get();
    expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
    expect([objects(), applied.get(), state()]).toEqual([migrated, count, before]);
    addStandard();
    expect(state().legality).toEqual(before.legality);
  });

  it("refuses stale and unknown catalog versions instead of reusing legality", () => {
    const connection = preparedDatabase();
    createDeck(connection, documentFor(version()));
    expect(evaluateCommanderDeckLegality(connection, { deckId: ids.deck }).state).toBe("evaluated");
    for (const schema of ["scryfall-card-object-v9", "unknown"]) {
      connection.sqlite.prepare("UPDATE source_snapshots SET source_schema=? WHERE id=?").run(schema, ids.snapshot);
      expect(evaluateCommanderDeckLegality(connection, { deckId: ids.deck })).toMatchObject({
        state: "unavailable",
        reason: "profile-catalog-unavailable",
        catalogSnapshotId: ids.snapshot,
      });
      expect(evaluateCommanderDeckValidation(connection, { deckId: ids.deck })).toMatchObject({
        state: "evaluated",
        result: { state: "unknown" },
      });
    }
  });

  it("evaluates an explicitly selected historical immutable version", () => {
    const connection = preparedDatabase();
    const initial = documentFor(version());
    createDeck(connection, initial);
    const historical = documentFor({
      ...version(),
      versionId: ids.version2,
      revision: 2,
      previousVersionId: ids.version,
      title: "Second immutable version",
    });
    appendDeckVersion(connection, historical, ids.version);

    const active = evaluateCommanderDeckLegality(connection, { deckId: ids.deck });
    const selected = evaluateCommanderDeckLegality(connection, {
      deckId: ids.deck,
      versionId: ids.version,
    });

    expect(active).toMatchObject({ state: "evaluated", deckVersionId: ids.version2, deckRevision: 2 });
    expect(selected).toMatchObject({ state: "evaluated", deckVersionId: ids.version, deckRevision: 1 });
    if (active.state !== "evaluated" || selected.state !== "evaluated") {
      throw new Error("Expected both deck versions to evaluate.");
    }
    expect(active.result).toEqual(selected.result);
  });

  it("reports missing deck and historical version without touching storage", () => {
    const connection = preparedDatabase();
    expect(evaluateCommanderDeckLegality(connection, { deckId: ids.deck })).toMatchObject({
      state: "unavailable",
      reason: "deck-not-found",
      deckId: ids.deck,
    });

    createDeck(connection, documentFor(version()));
    expect(
      evaluateCommanderDeckLegality(connection, {
        deckId: ids.deck,
        versionId: ids.version2,
      }),
    ).toMatchObject({
      state: "unavailable",
      reason: "version-not-found",
      deckId: ids.deck,
      requestedVersionId: ids.version2,
    });
    expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_versions").get()).toEqual({ count: 1 });
  });

  it("reports no active installed profile", () => {
    const connection = preparedDatabase();
    createDeck(connection, documentFor(version()));
    connection.sqlite.prepare("DELETE FROM commander_rules_profile_heads").run();

    expect(evaluateCommanderDeckLegality(connection, { deckId: ids.deck })).toMatchObject({
      state: "unavailable",
      reason: "no-active-profile",
      deckId: ids.deck,
      deckVersionId: ids.version,
    });
  });

  it("reports a stale profile snapshot instead of mixing catalog inputs", () => {
    const connection = preparedDatabase();
    createDeck(connection, documentFor(version()));
    connection.sqlite.prepare("UPDATE source_snapshots SET status = 'superseded' WHERE id = ?").run(ids.snapshot);

    expect(evaluateCommanderDeckLegality(connection, { deckId: ids.deck })).toMatchObject({
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      deckId: ids.deck,
      deckVersionId: ids.version,
      profileId: "commander-source-derived-fixture-v1",
      catalogSnapshotId: ids.snapshot,
    });
  });

  it("reports missing or mixed pinned catalog facts as unavailable", () => {
    const missingFacts = preparedDatabase();
    createDeck(missingFacts, documentFor(version()));
    missingFacts.sqlite
      .prepare("DELETE FROM commander_catalog_fact_snapshots WHERE source_snapshot_id = ?")
      .run(ids.snapshot);
    expect(evaluateCommanderDeckLegality(missingFacts, { deckId: ids.deck })).toMatchObject({
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      catalogSnapshotId: ids.snapshot,
    });

    const mixedFacts = preparedDatabase();
    createDeck(mixedFacts, documentFor(version()));
    const stored = mixedFacts.sqlite
      .prepare("SELECT facts_json FROM commander_catalog_facts WHERE source_snapshot_id = ? AND oracle_id = ?")
      .get(ids.snapshot, ids.commander) as { facts_json: string };
    const facts = JSON.parse(stored.facts_json) as Record<string, unknown>;
    facts.sourceSnapshotId = "10000000-0000-4000-8000-000000000099";
    mixedFacts.sqlite
      .prepare("UPDATE commander_catalog_facts SET facts_json = ? WHERE source_snapshot_id = ? AND oracle_id = ?")
      .run(JSON.stringify(facts), ids.snapshot, ids.commander);
    expect(evaluateCommanderDeckLegality(mixedFacts, { deckId: ids.deck })).toMatchObject({
      state: "unavailable",
      reason: "profile-catalog-unavailable",
      catalogSnapshotId: ids.snapshot,
    });
  });
});

describe("P2-02.12 passive Commander deck validation service", () => {
  it("evaluates construction facts without an installed rules profile or storage mutation", () => {
    const connection = preparedDatabase();
    createDeck(connection, {
      schemaVersion: 1,
      deckId: ids.deck,
      createdAt: timestamp,
      version: version(),
    });
    connection.sqlite.prepare("DELETE FROM commander_rules_profile_heads").run();
    const before = connection.sqlite.prepare("SELECT count(*) AS count FROM deck_versions").get();

    expect(evaluateCommanderDeckValidation(connection, { deckId: ids.deck })).toMatchObject({
      state: "evaluated",
      deckVersionId: ids.version,
      deckRevision: 1,
      catalogSnapshotId: ids.snapshot,
      commanderPartnerHint: { kind: "partner" },
      result: { state: "valid", playableQuantity: 100 },
    });
    expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_versions").get()).toEqual(before);
  });

  it("returns incomplete construction state even when catalog facts are unavailable", () => {
    const connection = preparedDatabase();
    const incomplete = version();
    incomplete.entries[1]!.quantity = 10;
    createDeck(connection, {
      schemaVersion: 1,
      deckId: ids.deck,
      createdAt: timestamp,
      version: incomplete,
    });
    connection.sqlite.prepare("UPDATE source_snapshots SET status = 'superseded' WHERE id = ?").run(ids.snapshot);

    expect(evaluateCommanderDeckValidation(connection, { deckId: ids.deck })).toMatchObject({
      state: "evaluated",
      result: { state: "in-progress", playableQuantity: 11 },
    });
  });
});

describe("P2-02.11 Commander-context catalog filters", () => {
  it("resolves one explicit Commander against the pinned profile and classifies candidates", () => {
    const connection = preparedDatabase();
    const resolved = resolveCommanderCatalogContext(connection, {
      commanderOracleIds: [ids.commander],
    });
    expect(resolved).toMatchObject({
      state: "available",
      profileId: "commander-source-derived-fixture-v1",
      catalogSnapshotId: ids.snapshot,
      commanders: [{ oracleId: ids.commander, englishName: "Fixture Commander" }],
      colorIdentity: ["W"],
      pairing: "single",
    });
    if (resolved.state !== "available") throw new Error("Expected an available Commander context");

    const select = (filters: Parameters<typeof commanderFilterSql>[1]) => {
      const sql = commanderFilterSql("oracle.oracle_id", filters, resolved);
      return (
        connection.sqlite
          .prepare(`
        SELECT oracle.oracle_id
        FROM oracle_cards oracle
        WHERE 1 = 1 ${sql.clause}
        ORDER BY oracle.oracle_id
      `)
          .all(...sql.parameters) as Array<{ oracle_id: string }>
      ).map((row) => row.oracle_id);
    };

    const within = select([
      {
        kind: "commander-color",
        context: resolved.selection,
        match: "any",
        outcomes: ["within"],
      },
    ]);
    expect(within).toContain(ids.plains);
    expect(within).toContain(ids.colorless);
    expect(within).not.toContain(ids.offColor);
    expect(within).not.toContain(ids.unknownColor);

    expect(
      select([
        {
          kind: "commander-color",
          context: resolved.selection,
          match: "any",
          outcomes: ["outside"],
        },
      ]),
    ).toEqual([ids.offColor, ids.partner]);
    expect(
      select([
        {
          kind: "commander-color",
          context: resolved.selection,
          match: "any",
          outcomes: ["unknown"],
        },
      ]),
    ).toEqual([ids.unknownColor]);

    const legal = select([
      {
        kind: "commander-legality",
        context: resolved.selection,
        match: "any",
        outcomes: ["legal"],
      },
    ]);
    expect(legal).toContain(ids.plains);
    expect(legal).toContain(ids.colorless);
    // A catalog legality facet classifies one identity; it does not infer the
    // deck's singleton quantity or buildability from the selected Commander.
    expect(legal).toContain(ids.commander);
    expect(legal).not.toContain(ids.banned);
    expect(legal).not.toContain(ids.offColor);

    expect(
      select([
        {
          kind: "commander-legality",
          context: resolved.selection,
          match: "any",
          outcomes: ["unknown", "unsupported"],
        },
      ]),
    ).toEqual([ids.unknownColor]);
  });

  it("selects the same Oracle ids with the correlated and set Commander predicates", () => {
    const connection = preparedDatabase();
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, 'Missing Facts Fixture', 'normal', '[]', 1, ?)`,
      )
      .run(ids.missing, ids.snapshot);
    const resolved = resolveCommanderCatalogContext(connection, { commanderOracleIds: [ids.commander] });
    if (resolved.state !== "available") throw new Error("Expected an available Commander context");
    const colorless = {
      ...resolved,
      selection: { commanderOracleIds: [ids.colorless] },
      commanders: [{ oracleId: ids.colorless, englishName: "Colorless Fixture" }],
      colorIdentity: [],
    };
    const select = (sql: ReturnType<typeof commanderFilterSql>) =>
      (
        connection.sqlite
          .prepare(`
        SELECT oracle.oracle_id
        FROM oracle_cards oracle
        WHERE 1 = 1 ${sql.clause}
        ORDER BY oracle.oracle_id
      `)
          .all(...sql.parameters) as Array<{ oracle_id: string }>
      ).map((row) => row.oracle_id);
    const compare = (
      context: Parameters<typeof commanderOracleSetSql>[2],
      filters: Parameters<typeof commanderOracleSetSql>[1],
    ) => {
      const actual = select(commanderOracleSetSql("oracle.oracle_id", filters, context));
      expect(actual).toEqual(select(commanderFilterSql("oracle.oracle_id", filters, context)));
      return actual;
    };
    const colorOutcomes = ["within", "outside", "unknown", "unsupported"] as const;
    const legalityOutcomes = ["legal", "illegal", "unknown", "unsupported"] as const;
    for (const context of [resolved, colorless]) {
      for (const outcome of colorOutcomes) {
        const result = compare(context, [
          { kind: "commander-color", context: context.selection, match: "any", outcomes: [outcome] },
        ]);
        expect(result.includes(ids.missing)).toBe(outcome === "unknown");
      }
      for (const outcome of legalityOutcomes) {
        const result = compare(context, [
          { kind: "commander-legality", context: context.selection, match: "any", outcomes: [outcome] },
        ]);
        expect(result.includes(ids.missing)).toBe(outcome === "unknown");
      }
      for (const color of colorOutcomes) {
        for (const legality of legalityOutcomes) {
          const result = compare(context, [
            { kind: "commander-color", context: context.selection, match: "any", outcomes: [color] },
            { kind: "commander-legality", context: context.selection, match: "any", outcomes: [legality] },
          ]);
          expect(result.includes(ids.missing)).toBe(color === "unknown" && legality === "unknown");
        }
      }
    }
    const filters: Parameters<typeof commanderOracleSetSql>[1] = [
      { kind: "commander-color", context: resolved.selection, match: "any", outcomes: ["within"] },
    ];
    expect(commanderOracleSetSql("oracle.oracle_id", [], resolved)).toEqual({ clause: "", parameters: [] });
    expect(() => commanderOracleSetSql("oracle.oracle_id", filters, undefined)).toThrow(
      "Resolved Commander context is required for Commander filters.",
    );
  });

  it("filters at Oracle identity while preserving every printing, finish, language, and lot row", () => {
    const connection = preparedDatabase();
    const resolved = resolveCommanderCatalogContext(connection, {
      commanderOracleIds: [ids.commander],
    });
    if (resolved.state !== "available") throw new Error("Expected an available Commander context");
    connection.sqlite.exec(`
      CREATE TEMP TABLE candidate_rows (
        row_id TEXT PRIMARY KEY,
        oracle_id TEXT NOT NULL,
        printing_id TEXT NOT NULL,
        finish TEXT NOT NULL,
        language TEXT NOT NULL,
        lot_id TEXT NOT NULL
      );
    `);
    const insert = connection.sqlite.prepare(`
      INSERT INTO candidate_rows (row_id, oracle_id, printing_id, finish, language, lot_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insert.run("row-a", ids.plains, "printing-a", "nonfoil", "en", "lot-a");
    insert.run("row-b", ids.plains, "printing-a", "foil", "en", "lot-b");
    insert.run("row-c", ids.plains, "printing-b", "nonfoil", "ja", "lot-c");
    insert.run("row-d", ids.offColor, "printing-c", "nonfoil", "en", "lot-d");

    const filter = commanderFilterSql(
      "candidate_rows.oracle_id",
      [
        {
          kind: "commander-color",
          context: resolved.selection,
          match: "any",
          outcomes: ["within"],
        },
      ],
      resolved,
    );
    const rows = connection.sqlite
      .prepare(`
      SELECT row_id, oracle_id, printing_id, finish, language, lot_id
      FROM candidate_rows
      WHERE 1 = 1 ${filter.clause}
      ORDER BY row_id
    `)
      .all(...filter.parameters);

    expect(rows).toEqual([
      {
        row_id: "row-a",
        oracle_id: ids.plains,
        printing_id: "printing-a",
        finish: "nonfoil",
        language: "en",
        lot_id: "lot-a",
      },
      {
        row_id: "row-b",
        oracle_id: ids.plains,
        printing_id: "printing-a",
        finish: "foil",
        language: "en",
        lot_id: "lot-b",
      },
      {
        row_id: "row-c",
        oracle_id: ids.plains,
        printing_id: "printing-b",
        finish: "nonfoil",
        language: "ja",
        lot_id: "lot-c",
      },
    ]);
  });

  it("resolves a supported explicit pair and combines its pinned color identities", () => {
    const connection = preparedDatabase();
    expect(
      resolveCommanderCatalogContext(connection, {
        commanderOracleIds: [ids.commander, ids.partner],
      }),
    ).toMatchObject({
      state: "available",
      selection: { commanderOracleIds: [ids.commander, ids.partner] },
      commanders: [
        { oracleId: ids.commander, englishName: "Fixture Commander" },
        { oracleId: ids.partner, englishName: "Fixture Partner" },
      ],
      colorIdentity: ["W", "U"],
      pairing: "partner",
      profileId: "commander-source-derived-fixture-v1",
      catalogSnapshotId: ids.snapshot,
    });
  });

  it("rejects an invalid pair and reports absent profile context", () => {
    const connection = preparedDatabase();
    expect(
      resolveCommanderCatalogContext(connection, {
        commanderOracleIds: [ids.commander, ids.companion],
      }),
    ).toMatchObject({ state: "unavailable", reason: "invalid-pair" });

    connection.sqlite.prepare("DELETE FROM commander_rules_profile_heads").run();
    expect(
      resolveCommanderCatalogContext(connection, {
        commanderOracleIds: [ids.commander],
      }),
    ).toEqual({
      state: "unavailable",
      selection: { commanderOracleIds: [ids.commander] },
      reason: "no-active-profile",
      detail: "No active installed Commander rules profile is available.",
    });
  });
});

describe("Modern deck legality", () => {
  const facts = "50000000-0000-4000-8000-000000000093";
  const contentSha256 = "d".repeat(64);
  const legalities = (values: Record<string, string>) => ({
    dataDate: "2026-12-20T10:00:00.000Z",
    values: new Map(Object.entries(values)),
  });
  const allLegal = { [ids.plains]: "legal", [ids.colorless]: "legal" };
  const modernVersion = () => {
    const base = version();
    return deckVersionSchema.parse({
      ...base,
      format: "modern-paper",
      entries: [
        { ...base.entries[1]!, quantity: 60 },
        {
          ...base.entries[0]!,
          board: "sideboard",
          quantity: 4,
          name: "Colorless Fixture",
          identity: { state: "known", oracleId: ids.colorless },
        },
      ],
    });
  };
  const modernDatabase = (install = true) => {
    const connection = preparedDatabase();
    connection.sqlite
      .prepare("INSERT INTO commander_fact_snapshots VALUES(?, 'scryfall','oracle_cards',?,?,?, ?,1,?,'active')")
      .run(facts, timestamp, timestamp, contentSha256, COMMANDER_FACTS_SOURCE_SCHEMA, projections.length);
    for (const item of projections)
      connection.sqlite
        .prepare("INSERT INTO commander_facts VALUES(?,?,?,1,?)")
        .run(facts, item.oracleId, item.englishName, JSON.stringify({ ...item, sourceSnapshotId: facts }));
    if (install)
      installCommanderRulesProfile(connection, {
        artifact: JSON.parse(
          readFileSync(new URL("../../../data/rules-profiles/modern-2026-09-25-v1.json", import.meta.url), "utf8"),
        ),
        format: "modern-paper",
        catalogSourceSnapshotId: ids.snapshot,
        factsSourceSnapshotId: facts,
        installedAt: timestamp,
      });
    createDeck(connection, { schemaVersion: 1, deckId: ids.deck, createdAt: timestamp, version: modernVersion() });
    return connection;
  };
  const check = (connection: DatabaseConnection, cardLegalities?: ReturnType<typeof legalities>) =>
    evaluateCommanderDeckLegality(connection, { deckId: ids.deck, ...(cardLegalities ? { cardLegalities } : {}) });

  it("checks main deck and sideboard against the Modern profile and the card data's own legality", () => {
    const connection = modernDatabase();
    expect(check(connection, legalities(allLegal))).toMatchObject({
      state: "evaluated",
      profileId: "modern-2026-09-25-v1",
      factsSnapshotId: facts,
      result: { state: "legal", cardDataDate: "2026-12-20" },
    });
    const banned = check(connection, legalities({ ...allLegal, [ids.colorless]: "banned" }));
    expect(banned).toMatchObject({ state: "evaluated", result: { state: "illegal" } });
    if (banned.state === "evaluated")
      expect(banned.result.findings).toContainEqual(
        expect.objectContaining({ reason: "banned-card", detail: "Colorless Fixture is banned in Modern." }),
      );
  });

  it("stays unknown without card legalities or without a Modern profile", () => {
    const connection = modernDatabase();
    expect(check(connection)).toMatchObject({ state: "evaluated", result: { state: "unknown" } });
    expect(check(modernDatabase(false), legalities(allLegal))).toMatchObject({
      state: "unavailable",
      reason: "no-active-profile",
    });
  });

  it("gives the previous Commander result back after a switch to Modern and back", () => {
    const connection = modernDatabase();
    const legality = () => {
      const result = evaluateCommanderDeckLegality(connection, { deckId: ids.deck });
      return result.state === "evaluated" ? result.result : result;
    };
    const append = (versionId: string, revision: number, previousVersionId: string, format: string) =>
      appendDeckVersion(
        connection,
        {
          schemaVersion: 1,
          deckId: ids.deck,
          createdAt: timestamp,
          version: deckVersionSchema.parse({ ...version(), versionId, revision, previousVersionId, format }),
        },
        previousVersionId,
      );
    const third = "40000000-0000-4000-8000-000000000003";
    const fourth = "40000000-0000-4000-8000-000000000004";
    append(ids.version2, 2, ids.version, "commander-paper-multiplayer");
    const before = legality();
    append(third, 3, ids.version2, "modern-paper");
    expect(legality()).toMatchObject({ profileId: "modern-2026-09-25-v1" });
    append(fourth, 4, third, "commander-paper-multiplayer");
    expect(legality()).toEqual(before);
    expect(before).toMatchObject({ state: "legal", profileId: "commander-source-derived-fixture-v1" });
  });
});
