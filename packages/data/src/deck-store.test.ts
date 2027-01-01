import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeckDocument,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  deckTokenSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { DeckConflictError } from "./deck-conflict-error.js";
import {
  appendDeckVersion,
  createDeck,
  deleteDeck,
  getActiveDeck,
  getDeckIdState,
  getDeckVersion,
  listDeckArtOptions,
  listDecks,
  listDeckVersions,
  readDeckVersionChecks,
  saveDeckPresentation,
  saveDeckVersionCheck,
} from "./deck-store.js";
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS_FOLDER,
  getSchemaVersion,
  migrateDatabase,
  migrateSchema15Fixture,
} from "./migrations.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-p2-01a-"));
  temporaryDirectories.push(path);
  return path;
}

const ids = {
  deck: "10000000-0000-4000-8000-000000000001",
  deck2: "10000000-0000-4000-8000-000000000002",
  deck3: "10000000-0000-4000-8000-000000000003",
  version1: "20000000-0000-4000-8000-000000000001",
  version2: "20000000-0000-4000-8000-000000000002",
  version3: "20000000-0000-4000-8000-000000000003",
  entry1: "30000000-0000-4000-8000-000000000001",
  entry2: "30000000-0000-4000-8000-000000000002",
  entry3: "30000000-0000-4000-8000-000000000003",
  oracle1: "40000000-0000-4000-8000-000000000001",
  oracle2: "40000000-0000-4000-8000-000000000002",
  printing1: "50000000-0000-4000-8000-000000000001",
  printing2: "50000000-0000-4000-8000-000000000002",
  printing3: "50000000-0000-4000-8000-000000000003",
  unresolved1: "60000000-0000-4000-8000-000000000001",
} as const;

const unknown = { state: "unknown", reason: "not-provided" } as const;
const preferences: DeckPreferenceSnapshot = {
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

function seedCatalog(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      'p2-snapshot', 'fixture', 'all-cards', '2026-09-15T12:00:00.000Z', 'known',
      NULL, '2026-09-15T12:00:01.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );

    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.oracle1}', 'Fixture Commander', 'normal', '["U"]', 1, 'p2-snapshot'),
      ('${ids.oracle2}', 'Fixture Spell', 'normal', '["B","G"]', 1, 'p2-snapshot');

    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state,
      released_at_reason, rarity, rarity_state, rarity_reason, games_json,
      schema_version, source_snapshot_id
    ) VALUES
      ('${ids.printing1}', '${ids.oracle1}', 'known', NULL, 'Fixture Commander', 'tst',
       'Test Set', '1', 'en', '2026-01-01', 'known', NULL, 'rare', 'known', NULL,
       '["paper"]', 1, 'p2-snapshot'),
      ('${ids.printing2}', '${ids.oracle2}', 'known', NULL, 'Fixture Spell', 'tst',
       'Test Set', '2', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL,
       '["paper"]', 1, 'p2-snapshot'),
      ('${ids.printing3}', '${ids.oracle1}', 'known', NULL, 'Fixture Commander Alt', 'tst',
       'Test Set', '3', 'en', '2026-01-01', 'known', NULL, 'rare', 'known', NULL,
       '["paper"]', 1, 'p2-snapshot');

    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('${ids.printing1}', 'nonfoil'),
      ('${ids.printing1}', 'foil'),
      ('${ids.printing2}', 'nonfoil'),
      ('${ids.printing3}', 'nonfoil');

    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri, small_uri_state,
      small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason,
      source_snapshot_id
    ) VALUES
      ('${ids.printing1}', 0, 'highres_scan',
       'https://cards.scryfall.io/small/fixture.jpg', 'known', NULL,
       'https://cards.scryfall.io/normal/fixture.jpg', 'known', NULL, 'p2-snapshot'),
      ('${ids.printing1}', 1, 'highres_scan',
       'https://cards.scryfall.io/small/fixture-back.jpg', 'known', NULL,
       'https://cards.scryfall.io/normal/fixture-back.jpg', 'known', NULL, 'p2-snapshot'),
      ('${ids.printing2}', 0, 'highres_scan',
       NULL, 'unknown', 'fixture-missing',
       'https://cards.scryfall.io/normal/spell.jpg', 'known', NULL, 'p2-snapshot'),
      ('${ids.printing3}', 0, 'highres_scan',
       'https://cards.scryfall.io/small/alt.jpg', 'known', NULL,
       'https://cards.scryfall.io/normal/alt.jpg', 'known', NULL, 'p2-snapshot');
  `);
}

function document(overrides: Partial<DeckDocument["version"]> = {}, deckId = ids.deck): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-09-15T12:10:00.000Z",
    version: {
      versionId: ids.version1,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-09-15T12:10:00.000Z",
      title: "Fixture deck",
      format: "commander-paper-multiplayer",
      notes: "Initial version",
      preferences,
      entries: [
        {
          entryId: ids.entry1,
          board: "commander",
          quantity: 1,
          name: "Fixture Commander",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: {
            state: "printing",
            printingId: ids.printing1,
            finish: { state: "exact", value: "foil" },
          },
        },
        {
          entryId: ids.entry2,
          board: "considering",
          quantity: 1,
          name: "Unresolved import line",
          identity: {
            state: "unknown",
            unresolvedId: ids.unresolved1,
            reason: "unresolved",
          },
          printing: { state: "unlocked" },
        },
      ],
      ...overrides,
    },
  });
}

function openFixtureDatabase(): DatabaseConnection {
  const connection = openDatabase(":memory:");
  migrateDatabase(connection);
  seedCatalog(connection);
  return connection;
}

/** Seeds one version directly so tests can build stores at a schema before the current insert columns existed. */
function insertLegacyDeck(connection: DatabaseConnection, legacy: DeckDocument): void {
  connection.sqlite
    .prepare("INSERT OR IGNORE INTO decks (id, created_at) VALUES (?, ?)")
    .run(legacy.deckId, legacy.createdAt);
  connection.sqlite
    .prepare(`
      INSERT INTO deck_versions (
        id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      legacy.version.versionId,
      legacy.deckId,
      legacy.version.revision,
      legacy.version.previousVersionId,
      legacy.version.createdAt,
      legacy.version.title,
      legacy.version.format,
      legacy.version.notes,
      JSON.stringify(legacy.version.preferences),
    );
  const insertEntry = connection.sqlite.prepare(`
    INSERT INTO deck_entries (
      version_id, entry_id, board, quantity, name, identity_state, oracle_id,
      unresolved_id, unknown_reason, unknown_detail, printing_state, printing_id,
      finish_state, finish
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entry of legacy.version.entries) {
    insertEntry.run(
      legacy.version.versionId,
      entry.entryId,
      entry.board,
      entry.quantity,
      entry.name,
      entry.identity.state,
      entry.identity.state === "known" ? entry.identity.oracleId : null,
      entry.identity.state === "unknown" ? entry.identity.unresolvedId : null,
      entry.identity.state === "unknown" ? entry.identity.reason : null,
      entry.identity.state === "unknown" ? (entry.identity.detail ?? null) : null,
      entry.printing.state,
      entry.printing.state === "printing" ? entry.printing.printingId : null,
      entry.printing.state === "printing" ? entry.printing.finish.state : null,
      entry.printing.state === "printing" && entry.printing.finish.state === "exact"
        ? entry.printing.finish.value
        : null,
    );
  }
  connection.sqlite
    .prepare(`
      INSERT INTO deck_heads (deck_id, active_version_id) VALUES (?, ?)
      ON CONFLICT(deck_id) DO UPDATE SET active_version_id = excluded.active_version_id
    `)
    .run(legacy.deckId, legacy.version.versionId);
}

describe("P2-01A deck storage", () => {
  it("drops stored entry categories on read and in new revisions; restoring the pre-upgrade copy brings them back (#1105)", async () => {
    const directory = await temporaryDirectory();
    const beforeBackup = join(directory, "before.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const connection = openDatabase(join(directory, "store.sqlite"));
    try {
      migrateDatabase(connection);
      seedCatalog(connection);
      createDeck(connection, document());
      // A store that saved categories before they were removed: stamp the immutable rows directly.
      connection.sqlite.exec("DROP TRIGGER deck_entries_immutable_update");
      connection.sqlite.exec("UPDATE deck_entries SET category = 'Ramp'");
      await createVerifiedBackup(connection, beforeBackup);

      // Upgrade: every card is intact and no category is surfaced.
      expect(getActiveDeck(connection, ids.deck)).toStrictEqual(document());
      appendDeckVersion(
        connection,
        document({ versionId: ids.version2, revision: 2, previousVersionId: ids.version1 }),
        ids.version1,
      );
      expect(getActiveDeck(connection, ids.deck)?.version.entries).toStrictEqual(document().version.entries);
      expect(
        connection.sqlite
          .prepare("SELECT version_id, category FROM deck_entries ORDER BY version_id, entry_id")
          .all()
          .map((row) => (row as { version_id: string; category: string | null }).category),
      ).toStrictEqual(["Ramp", "Ramp", null, null]);
    } finally {
      connection.close();
    }

    await restoreVerifiedBackup(beforeBackup, restoredPath);
    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      expect(restored.sqlite.prepare("SELECT category FROM deck_entries").pluck().all()).toStrictEqual([
        "Ramp",
        "Ramp",
      ]);
      expect(getActiveDeck(restored, ids.deck)).toStrictEqual(document());
    } finally {
      restored.close();
    }
  });

  it("migrates a restored schema-22 backup and retains history in a new backup", async () => {
    const directory = await temporaryDirectory();
    const legacyBackup = join(directory, "legacy-backup.sqlite");
    const currentBackup = join(directory, "current-backup.sqlite");
    const migratedPath = join(directory, "migrated.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const source = openDatabase(join(directory, "source.sqlite"));
    try {
      const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 23);
      source.sqlite
        .transaction(() => {
          source.sqlite.exec(
            'CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
          );
          for (const migration of migrations) {
            for (const sql of migration.sql) source.sqlite.exec(sql);
            source.sqlite
              .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
              .run(migration.hash, migration.folderMillis);
          }
        })
        .immediate();
      expect(getSchemaVersion(source)).toBe(22);
      seedCatalog(source);
      insertLegacyDeck(source, document());
      await createVerifiedBackup(source, legacyBackup);
    } finally {
      source.close();
    }

    expect((await restoreVerifiedBackup(legacyBackup, migratedPath)).schemaVersion).toBe(22);
    const migrated = openDatabase(migratedPath, { fileMustExist: true });
    let categorized: DeckDocument;
    try {
      expect(getActiveDeck(migrated, ids.deck)).toStrictEqual(document());
      const history = migrated.sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id");
      const before = history.all();
      migrated.sqlite.exec(`CREATE TRIGGER refuse_version_bump BEFORE UPDATE ON app_metadata
        WHEN NEW.key = 'schema_version' BEGIN SELECT RAISE(ABORT, 'refused version bump'); END;`);
      expect(() => migrateDatabase(migrated)).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ message: "refused version bump" }) }),
      );
      expect(getSchemaVersion(migrated)).toBe(22);
      expect(history.all()).toEqual(before);
      expect(migrated.sqlite.prepare("SELECT * FROM deck_entries").get()).not.toHaveProperty("category");
      expect(getActiveDeck(migrated, ids.deck)).toStrictEqual(document());
      migrated.sqlite.exec("DROP TRIGGER refuse_version_bump");

      expect(migrateDatabase(migrated)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getActiveDeck(migrated, ids.deck)).toStrictEqual(document());
      expect(migrated.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(() => migrated.sqlite.exec("UPDATE deck_versions SET notes = 'changed'")).toThrow(/immutable/u);
      expect(() => migrated.sqlite.exec("DELETE FROM deck_entries")).toThrow(/immutable/u);
      categorized = appendDeckVersion(
        migrated,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          notes: "After migration",
        }),
        ids.version1,
      );
      await createVerifiedBackup(migrated, currentBackup);
    } finally {
      migrated.close();
    }

    expect((await restoreVerifiedBackup(currentBackup, restoredPath)).schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      expect(getActiveDeck(restored, ids.deck)).toStrictEqual(categorized);
      expect(getDeckVersion(restored, ids.deck, ids.version1)).toStrictEqual(document());
    } finally {
      restored.close();
    }
  });

  it("stores a revision's tokens and reads them back canonically", () => {
    const connection = openFixtureDatabase();
    try {
      const tokens = [
        deckTokenSchema.parse({
          relatedScryfallId: "80000000-0000-4000-8000-000000000002",
          name: "Zombie",
          typeLine: "Token Creature — Zombie",
        }),
        deckTokenSchema.parse({
          relatedScryfallId: "80000000-0000-4000-8000-000000000001",
          name: "Angel",
          typeLine: "Token Creature — Angel",
          image: { printingId: "80000000-0000-4000-8000-000000000001", faceIndex: -1 },
        }),
      ];
      const created = createDeck(connection, document({ tokens }));
      expect(getActiveDeck(connection, created.deckId)?.version.tokens.map((token) => token.name)).toEqual([
        "Angel",
        "Zombie",
      ]);
      expect(getActiveDeck(connection, created.deckId)?.version.tokens[0]?.image).toEqual({
        printingId: "80000000-0000-4000-8000-000000000001",
        faceIndex: -1,
      });
    } finally {
      connection.close();
    }
  });

  it("migrates a schema-24 deck with no inherited checks and restores both backup generations", async () => {
    const directory = await temporaryDirectory();
    const legacyBackup = join(directory, "schema-24-backup.sqlite");
    const migratedPath = join(directory, "schema-26.sqlite");
    const currentBackup = join(directory, "schema-26-backup.sqlite");
    const source = openDatabase(join(directory, "schema-24.sqlite"));
    try {
      const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 25);
      source.sqlite
        .transaction(() => {
          source.sqlite.exec(
            'CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
          );
          for (const migration of migrations) {
            for (const sql of migration.sql) source.sqlite.exec(sql);
            source.sqlite
              .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
              .run(migration.hash, migration.folderMillis);
          }
        })
        .immediate();
      expect(getSchemaVersion(source)).toBe(24);
      seedCatalog(source);
      const legacy = document();
      insertLegacyDeck(source, legacy);
      await createVerifiedBackup(source, legacyBackup);
    } finally {
      source.close();
    }

    expect((await restoreVerifiedBackup(legacyBackup, migratedPath)).schemaVersion).toBe(24);
    const migrated = openDatabase(migratedPath, { fileMustExist: true });
    try {
      expect(migrated.sqlite.prepare("SELECT * FROM deck_versions").get()).not.toHaveProperty("tokens_json");
      expect(migrateDatabase(migrated)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getSchemaVersion(migrated)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getActiveDeck(migrated, ids.deck)).toStrictEqual(document());
      expect(getActiveDeck(migrated, ids.deck)?.version.tokens).toEqual([]);
      expect(migrated.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(readDeckVersionChecks(migrated, ids.deck, ids.version1)).toBeUndefined();
      saveDeckVersionCheck(migrated, {
        kind: "bracket",
        deckId: ids.deck,
        versionId: ids.version1,
        json: '{"status":"ok"}',
        at: document().version.createdAt,
        identity: "fixture-identity",
        spellbookAttempted: true,
      });
      await createVerifiedBackup(migrated, currentBackup);
    } finally {
      migrated.close();
    }
    for (const [backup, expectedSchema, hasBracket] of [
      [legacyBackup, 24, false],
      [currentBackup, CURRENT_SCHEMA_VERSION, true],
    ] as const) {
      const path = join(directory, `restored-${expectedSchema}.sqlite`);
      expect((await restoreVerifiedBackup(backup, path)).schemaVersion).toBe(expectedSchema);
      const restored = openDatabase(path, { fileMustExist: true });
      try {
        expect(getActiveDeck(restored, ids.deck)).toEqual(document());
        const checks = readDeckVersionChecks(restored, ids.deck, ids.version1);
        expect(checks?.bracket_json).toBe(hasBracket ? '{"status":"ok"}' : undefined);
      } finally {
        restored.close();
      }
    }
  });

  it("stores an immutable first version with exact identities and an active head", () => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      expect(getActiveDeck(connection, created.deckId)).toEqual(created);
      expect(getDeckVersion(connection, created.deckId, created.version.versionId)).toEqual(created);
      expect(listDeckVersions(connection, created.deckId)).toEqual([
        {
          versionId: ids.version1,
          revision: 1,
          previousVersionId: null,
          createdAt: "2026-09-15T12:10:00.000Z",
          title: "Fixture deck",
          active: true,
        },
      ]);
      expect(listDecks(connection)).toEqual([
        expect.objectContaining({
          deckId: created.deckId,
          commanderColors: ["U"],
          commanderColorState: "known",
          artwork: { printingId: ids.printing1, faceIndex: 0 },
        }),
      ]);
      expect(() =>
        connection.sqlite.prepare("UPDATE deck_versions SET title = 'mutated' WHERE id = ?").run(ids.version1),
      ).toThrow(/immutable/i);
      expect(() =>
        connection.sqlite.prepare("DELETE FROM deck_entries WHERE version_id = ?").run(ids.version1),
      ).toThrow(/immutable/i);
      expect(() => connection.sqlite.prepare("DELETE FROM deck_versions WHERE id = ?").run(ids.version1)).toThrow(
        /immutable/i,
      );
    } finally {
      connection.close();
    }
  });

  it("reports the last saved version as updatedAt while keeping the deck createdAt", () => {
    const connection = openFixtureDatabase();
    try {
      const first = createDeck(connection, document());
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          notes: "Second version",
        }),
        first.version.versionId,
      );
      expect(listDecks(connection)[0]).toMatchObject({
        createdAt: "2026-09-15T12:10:00.000Z",
        updatedAt: "2026-09-15T12:20:00.000Z",
      });
    } finally {
      connection.close();
    }
  });

  it("summarizes the single Commander identity in WUBRG order", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(
        connection,
        document({
          entries: [
            {
              entryId: ids.entry1,
              board: "commander",
              quantity: 1,
              name: "Fixture Commander",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "unlocked" },
            },
          ],
        }),
      );
      expect(listDecks(connection)).toEqual([
        expect.objectContaining({
          commanderColors: ["U"],
          commanderColorState: "known",
        }),
      ]);
    } finally {
      connection.close();
    }
  });

  it("persists sideboard as a distinct deck board", () => {
    const connection = openFixtureDatabase();
    try {
      const expected = document({
        entries: [
          {
            entryId: ids.entry3,
            board: "sideboard",
            quantity: 2,
            name: "Fixture Spell",
            identity: { state: "known", oracleId: ids.oracle2 },
            printing: { state: "unlocked" },
          },
        ],
      });
      createDeck(connection, expected);
      expect(getActiveDeck(connection, expected.deckId)).toEqual(expected);
    } finally {
      connection.close();
    }
  });

  it("appends one monotonic version and rejects stale or invalid writes atomically", () => {
    const connection = openFixtureDatabase();
    try {
      const first = createDeck(connection, document());
      const second = document({
        versionId: ids.version2,
        revision: 2,
        previousVersionId: ids.version1,
        createdAt: "2026-09-15T12:20:00.000Z",
        notes: "Second version",
        entries: [
          {
            entryId: ids.entry3,
            board: "mainboard",
            quantity: 2,
            name: "Fixture Spell",
            identity: { state: "known", oracleId: ids.oracle2 },
            printing: { state: "unlocked" },
          },
        ],
      });
      appendDeckVersion(connection, second, first.version.versionId);
      expect(getActiveDeck(connection, first.deckId)?.version.versionId).toBe(ids.version2);
      expect(
        listDeckVersions(connection, first.deckId).map((version) => ({
          revision: version.revision,
          active: version.active,
        })),
      ).toEqual([
        { revision: 2, active: true },
        { revision: 1, active: false },
      ]);

      const stale = document({
        versionId: ids.version3,
        revision: 3,
        previousVersionId: ids.version2,
      });
      expect(() => appendDeckVersion(connection, stale, ids.version1)).toThrow(/changed after it was read/i);
      expect(() => appendDeckVersion(connection, stale, ids.version1)).toThrow(DeckConflictError);

      const invalid = document({
        versionId: ids.version3,
        revision: 3,
        previousVersionId: ids.version2,
        entries: [
          {
            entryId: ids.entry3,
            board: "mainboard",
            quantity: 1,
            name: "Unknown Oracle fixture",
            identity: {
              state: "known",
              oracleId: "40000000-0000-4000-8000-000000000099",
            },
            printing: { state: "unlocked" },
          },
        ],
      });
      expect(() => appendDeckVersion(connection, invalid, ids.version2)).toThrow(/unknown Oracle/i);
      expect(getActiveDeck(connection, first.deckId)?.version.versionId).toBe(ids.version2);
      expect(listDeckVersions(connection, first.deckId)).toHaveLength(2);
    } finally {
      connection.close();
    }
  });

  it("allows several single-copy Commanders but rejects a multi-copy Commander", () => {
    const connection = openFixtureDatabase();
    try {
      const commandEntry = {
        entryId: ids.entry3,
        board: "commander" as const,
        quantity: 1,
        name: "Fixture Spell",
        identity: { state: "known" as const, oracleId: ids.oracle2 },
        printing: { state: "unlocked" as const },
      };
      const duplicateCommanders = document({
        entries: [
          { ...commandEntry, entryId: ids.entry2 },
          { ...commandEntry, entryId: ids.entry3 },
        ],
      });
      expect(() =>
        createDeck(
          connection,
          document({
            entries: [{ ...commandEntry, quantity: 2 }],
          }),
        ),
      ).toThrow(/single copy/i);

      const first = createDeck(connection, duplicateCommanders);
      expect(first.version.entries).toHaveLength(2);
      const invalid = document({
        versionId: ids.version2,
        revision: 2,
        previousVersionId: ids.version1,
        entries: [{ ...commandEntry, entryId: ids.entry2, quantity: 2 }],
      });
      expect(() => appendDeckVersion(connection, invalid, first.version.versionId)).toThrow(/single copy/i);
      expect(getActiveDeck(connection, first.deckId)?.version.versionId).toBe(first.version.versionId);
      expect(listDeckVersions(connection, first.deckId)).toHaveLength(1);
    } finally {
      connection.close();
    }
  });

  it("rejects printing/Oracle mismatches and unavailable exact finishes", () => {
    const connection = openFixtureDatabase();
    try {
      const mismatch = document({
        entries: [
          {
            entryId: ids.entry1,
            board: "mainboard",
            quantity: 1,
            name: "Fixture Commander",
            identity: { state: "known", oracleId: ids.oracle1 },
            printing: {
              state: "printing",
              printingId: ids.printing2,
              finish: { state: "any" },
            },
          },
        ],
      });
      expect(() => createDeck(connection, mismatch)).toThrow(/does not match/i);
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM decks").get()).toEqual({ count: 0 });

      const unavailableFinish = document({
        entries: [
          {
            entryId: ids.entry1,
            board: "mainboard",
            quantity: 1,
            name: "Fixture Commander",
            identity: { state: "known", oracleId: ids.oracle1 },
            printing: {
              state: "printing",
              printingId: ids.printing1,
              finish: { state: "exact", value: "etched" },
            },
          },
        ],
      });
      expect(() => createDeck(connection, unavailableFinish)).toThrow(/not available/i);
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM decks").get()).toEqual({ count: 0 });
    } finally {
      connection.close();
    }
  });

  it("permanently deletes all deck history only after an expected-head check and rolls back failures", () => {
    const connection = openFixtureDatabase();
    try {
      const first = createDeck(connection, document());
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
        }),
        ids.version1,
      );

      expect(() => deleteDeck(connection, ids.deck, ids.version1)).toThrow(/changed after it was read/i);
      expect(() => deleteDeck(connection, ids.deck, ids.version1)).toThrow(DeckConflictError);
      expect(getActiveDeck(connection, ids.deck)?.version.versionId).toBe(ids.version2);
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(2);

      connection.sqlite.exec(`CREATE TRIGGER fixture_reject_deck_delete
        BEFORE DELETE ON decks WHEN OLD.id = '${ids.deck}'
        BEGIN SELECT RAISE(ABORT, 'fixture blocks final delete'); END;`);
      expect(() => deleteDeck(connection, ids.deck, ids.version2)).toThrow(/fixture blocks final delete/i);
      expect(getActiveDeck(connection, ids.deck)?.version.versionId).toBe(ids.version2);
      expect(connection.sqlite.prepare("SELECT deleting FROM decks WHERE id = ?").get(ids.deck)).toEqual({
        deleting: 0,
      });
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_entries").get()).toEqual({ count: 4 });
      connection.sqlite.exec("DROP TRIGGER fixture_reject_deck_delete");

      expect(deleteDeck(connection, ids.deck, ids.version2)).toBe(true);
      expect(deleteDeck(connection, ids.deck, ids.version2)).toBe(false);
      expect(getActiveDeck(connection, ids.deck)).toBeUndefined();
      expect(getDeckVersion(connection, ids.deck, ids.version1)).toBeUndefined();
      expect(listDeckVersions(connection, ids.deck)).toEqual([]);
      expect(listDecks(connection)).toEqual([]);
      for (const table of ["decks", "deck_heads", "deck_versions", "deck_entries"] as const) {
        expect(connection.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
      // Nothing survives a full deletion, so a later same-id create is allowed.
      expect(getDeckIdState(connection, ids.deck)).toBeUndefined();
      expect(first.deckId).toBe(ids.deck);
    } finally {
      connection.close();
    }
  });

  it("upgrades an existing v9 deck without rewriting its versions or weakening delete guards", () => {
    const connection = openFixtureDatabase();
    try {
      const first = createDeck(connection, document());
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          title: "Renamed fixture deck",
        }),
        ids.version1,
      );

      connection.sqlite.exec(`
        DROP TABLE wishlist_items;
        DROP TABLE wishlists;
        DROP TABLE commander_facts;
        DROP TABLE commander_fact_snapshots;
        DROP TABLE commander_profile_activations;
        DROP TABLE commander_rules_profile_heads;
        DROP TABLE commander_rules_profiles;
        DROP TABLE commander_catalog_facts;
        DROP TABLE commander_catalog_fact_snapshots;
        DROP TABLE printing_face_facts;
        DROP TABLE deck_version_checks;
        DROP TABLE trades;
        DROP TABLE deck_presentations;
        DROP TRIGGER deck_entries_immutable_delete;
        DROP TRIGGER deck_versions_immutable_delete;
        CREATE TRIGGER deck_entries_immutable_delete BEFORE DELETE ON deck_entries
        BEGIN SELECT RAISE(ABORT, 'deck entries are immutable'); END;
        CREATE TRIGGER deck_versions_immutable_delete BEFORE DELETE ON deck_versions
        BEGIN SELECT RAISE(ABORT, 'deck versions are immutable'); END;
        ALTER TABLE decks DROP COLUMN deleting;
        ALTER TABLE inventory_lots DROP COLUMN merged_proxy_state;
        ALTER TABLE inventory_lots DROP COLUMN signed;
        ALTER TABLE inventory_lots DROP COLUMN altered;
        ALTER TABLE inventory_lots DROP COLUMN misprint;
        ALTER TABLE deck_entries DROP COLUMN category;
        ALTER TABLE oracle_cards DROP COLUMN mana_value_reason;
        ALTER TABLE oracle_cards DROP COLUMN mana_value_state;
        ALTER TABLE oracle_cards DROP COLUMN mana_value;
        ALTER TABLE printings DROP COLUMN flavor_name;
        ALTER TABLE printings DROP COLUMN promo;
        ALTER TABLE printings DROP COLUMN promo_types_json;
        ALTER TABLE printings DROP COLUMN full_art;
        ALTER TABLE printings DROP COLUMN border_color;
        ALTER TABLE printings DROP COLUMN frame_effects_json;
        ALTER TABLE printings DROP COLUMN set_type;
        ALTER TABLE printings DROP COLUMN variation;
        UPDATE app_metadata SET value = '9' WHERE key = 'schema_version';
        DELETE FROM __drizzle_migrations
        WHERE created_at NOT IN (
          SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC LIMIT 9
        );
      `);

      expect(getSchemaVersion(connection)).toBe(9);
      migrateDatabase(connection);
      expect(getSchemaVersion(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getActiveDeck(connection, first.deckId)?.version.title).toBe("Renamed fixture deck");
      expect(listDeckVersions(connection, first.deckId)).toHaveLength(2);
      expect(connection.sqlite.prepare("SELECT deleting FROM decks WHERE id = ?").get(ids.deck)).toEqual({
        deleting: 0,
      });
      expect(() =>
        connection.sqlite.prepare("DELETE FROM deck_entries WHERE version_id = ?").run(ids.version1),
      ).toThrow(/immutable/i);
      expect(deleteDeck(connection, ids.deck, ids.version2)).toBe(true);
    } finally {
      connection.close();
    }
  });

  it("preserves the backed-up active deck version and history", async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, "deck.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const connection = openDatabase(databasePath);
    try {
      migrateDatabase(connection);
      seedCatalog(connection);
      const first = createDeck(connection, document());
      await createVerifiedBackup(connection, backupPath, () => new Date("2026-09-15T12:30:00.000Z"));
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
        }),
        ids.version1,
      );
      expect(getActiveDeck(connection, first.deckId)?.version.revision).toBe(2);
    } finally {
      connection.close();
    }

    await restoreVerifiedBackup(backupPath, restoredPath);
    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      const active = getActiveDeck(restored, ids.deck);
      expect(active?.version.revision).toBe(1);
      expect(listDeckVersions(restored, ids.deck)).toHaveLength(1);
    } finally {
      restored.close();
    }
  });

  it("keeps a schema-15 Commander deck unchanged and round-trips a no-format deck through backup and restore", async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, "deck-format.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const connection = openDatabase(databasePath);
    let commander: DeckDocument;
    let noFormat: DeckDocument;
    try {
      migrateSchema15Fixture(connection);
      seedCatalog(connection);
      commander = document();
      insertLegacyDeck(connection, commander);
      insertLegacyDeck(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          title: "Renamed fixture deck",
        }),
      );

      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getDeckVersion(connection, ids.deck, ids.version1)).toEqual(commander);
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(2);
      expect(connection.sqlite.prepare("SELECT format FROM deck_versions WHERE id = ?").pluck().get(ids.version2)).toBe(
        "commander-paper-multiplayer",
      );

      noFormat = createDeck(connection, document({ versionId: ids.version3, format: "no-format" }, ids.deck2));
      expect(getActiveDeck(connection, ids.deck2)).toEqual(noFormat);
      const unknown = { ...document(), deckId: ids.deck3, version: { ...document().version, format: "modern" } };
      expect(() => createDeck(connection, unknown as unknown as DeckDocument)).toThrow();
      expect(connection.sqlite.prepare("SELECT count(*) FROM decks").pluck().get()).toBe(2);

      await createVerifiedBackup(connection, backupPath, () => new Date("2026-09-15T12:30:00.000Z"));
    } finally {
      connection.close();
    }

    await restoreVerifiedBackup(backupPath, restoredPath);
    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      expect(getSchemaVersion(restored)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getDeckVersion(restored, ids.deck, ids.version1)).toEqual(commander!);
      expect(getActiveDeck(restored, ids.deck2)).toEqual(noFormat!);
    } finally {
      restored.close();
    }
  });

  it("upgrades an existing v10 deck without rewriting versions and starts presentation storage empty", () => {
    const connection = openFixtureDatabase();
    try {
      const first = createDeck(connection, document());
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          title: "Renamed fixture deck",
        }),
        ids.version1,
      );

      connection.sqlite.exec(`
        DROP TABLE wishlist_items;
        DROP TABLE wishlists;
        DROP TABLE commander_facts;
        DROP TABLE commander_fact_snapshots;
        DROP TABLE commander_profile_activations;
        DROP TABLE commander_rules_profile_heads;
        DROP TABLE commander_rules_profiles;
        DROP TABLE commander_catalog_facts;
        DROP TABLE commander_catalog_fact_snapshots;
        DROP TABLE printing_face_facts;
        DROP TABLE deck_version_checks;
        DROP TABLE trades;
        DROP TABLE deck_presentations;
        ALTER TABLE inventory_lots DROP COLUMN merged_proxy_state;
        ALTER TABLE inventory_lots DROP COLUMN signed;
        ALTER TABLE inventory_lots DROP COLUMN altered;
        ALTER TABLE inventory_lots DROP COLUMN misprint;
        ALTER TABLE deck_entries DROP COLUMN category;
        ALTER TABLE oracle_cards DROP COLUMN mana_value_reason;
        ALTER TABLE oracle_cards DROP COLUMN mana_value_state;
        ALTER TABLE oracle_cards DROP COLUMN mana_value;
        ALTER TABLE printings DROP COLUMN flavor_name;
        ALTER TABLE printings DROP COLUMN promo;
        ALTER TABLE printings DROP COLUMN promo_types_json;
        ALTER TABLE printings DROP COLUMN full_art;
        ALTER TABLE printings DROP COLUMN border_color;
        ALTER TABLE printings DROP COLUMN frame_effects_json;
        ALTER TABLE printings DROP COLUMN set_type;
        ALTER TABLE printings DROP COLUMN variation;
        UPDATE app_metadata SET value = '10' WHERE key = 'schema_version';
        DELETE FROM __drizzle_migrations
        WHERE created_at NOT IN (
          SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC LIMIT 10
        );
      `);

      expect(getSchemaVersion(connection)).toBe(10);
      migrateDatabase(connection);
      expect(getSchemaVersion(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getActiveDeck(connection, first.deckId)?.version.title).toBe("Renamed fixture deck");
      expect(listDeckVersions(connection, first.deckId)).toHaveLength(2);
      expect(listDecks(connection)[0]?.artwork).toBeNull();
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_presentations").get()).toEqual({ count: 0 });
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM printing_face_facts").get()).toEqual({
        count: 0,
      });
      expect(() =>
        connection.sqlite.prepare("DELETE FROM deck_entries WHERE version_id = ?").run(ids.version1),
      ).toThrow(/immutable/i);
    } finally {
      connection.close();
    }
  });
});

describe("P2-01B.6.1-R3 deck presentation save", () => {
  const art = (printingId = ids.printing1, faceIndex = 0) => ({ printingId, faceIndex });

  it("lists one batched set of exact in-deck printing faces with a sourced normal image", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(
        connection,
        document({
          entries: [
            {
              entryId: ids.entry1,
              board: "commander",
              quantity: 1,
              name: "Fixture Commander",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing1, finish: { state: "any" } },
            },
            {
              entryId: ids.entry2,
              board: "considering",
              quantity: 1,
              name: "Unresolved import line",
              identity: { state: "unknown", unresolvedId: ids.unresolved1, reason: "unresolved" },
              printing: { state: "unlocked" },
            },
            {
              entryId: ids.entry3,
              board: "mainboard",
              quantity: 1,
              name: "Fixture Spell",
              identity: { state: "known", oracleId: ids.oracle2 },
              printing: { state: "printing", printingId: ids.printing2, finish: { state: "any" } },
            },
            {
              entryId: "30000000-0000-4000-8000-000000000004",
              board: "mainboard",
              quantity: 1,
              name: "Fixture Commander Alt",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing3, finish: { state: "any" } },
            },
          ],
        }),
      );
      // An exact in-deck printing without a sourced normal image cannot be chosen.
      connection.sqlite
        .prepare(
          "UPDATE printing_images SET normal_uri_state='unknown', normal_uri=NULL, normal_uri_reason='fixture-missing' WHERE printing_id=?",
        )
        .run(ids.printing3);

      expect(listDeckArtOptions(connection, ids.version1)).toEqual([
        {
          printingId: ids.printing1,
          faceIndex: 0,
          canonicalName: "Fixture Commander",
          setCode: "tst",
          collectorNumber: "1",
          language: "en",
          smallImage: true,
        },
        {
          printingId: ids.printing1,
          faceIndex: 1,
          canonicalName: "Fixture Commander",
          setCode: "tst",
          collectorNumber: "1",
          language: "en",
          smallImage: true,
        },
        {
          printingId: ids.printing2,
          faceIndex: 0,
          canonicalName: "Fixture Spell",
          setCode: "tst",
          collectorNumber: "2",
          language: "en",
          smallImage: false,
        },
      ]);
      expect(listDeckArtOptions(connection, ids.version2)).toEqual([]);
    } finally {
      connection.close();
    }
  });

  it("orders art options by case-insensitive name, keeps paper faces only and de-duplicates printing faces", () => {
    const connection = openFixtureDatabase();
    try {
      connection.sqlite
        .prepare("UPDATE printings SET games_json = '[\"arena\"]' WHERE printing_id = ?")
        .run(ids.printing3);
      createDeck(
        connection,
        document({
          entries: [
            {
              entryId: ids.entry3,
              board: "mainboard",
              quantity: 1,
              name: "Banana",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing1, finish: { state: "any" } },
            },
            {
              entryId: ids.entry1,
              board: "mainboard",
              quantity: 1,
              name: "apple",
              identity: { state: "known", oracleId: ids.oracle2 },
              printing: { state: "printing", printingId: ids.printing2, finish: { state: "any" } },
            },
            {
              entryId: "30000000-0000-4000-8000-000000000004",
              board: "mainboard",
              quantity: 1,
              name: "Cherry",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing1, finish: { state: "any" } },
            },
            {
              entryId: "30000000-0000-4000-8000-000000000005",
              board: "mainboard",
              quantity: 1,
              name: "Zebra",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing3, finish: { state: "any" } },
            },
            {
              entryId: ids.entry2,
              board: "considering",
              quantity: 1,
              name: "Unresolved import line",
              identity: { state: "unknown", unresolvedId: ids.unresolved1, reason: "unresolved" },
              printing: { state: "unlocked" },
            },
          ],
        }),
      );
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          entries: [],
        }),
        ids.version1,
      );

      expect(listDeckArtOptions(connection, ids.version1)).toEqual([
        {
          printingId: ids.printing2,
          faceIndex: 0,
          canonicalName: "apple",
          setCode: "tst",
          collectorNumber: "2",
          language: "en",
          smallImage: false,
        },
        {
          printingId: ids.printing1,
          faceIndex: 0,
          canonicalName: "Banana",
          setCode: "tst",
          collectorNumber: "1",
          language: "en",
          smallImage: true,
        },
        {
          printingId: ids.printing1,
          faceIndex: 1,
          canonicalName: "Banana",
          setCode: "tst",
          collectorNumber: "1",
          language: "en",
          smallImage: true,
        },
      ]);
      expect(listDeckArtOptions(connection, ids.version2)).toEqual([]);
    } finally {
      connection.close();
    }
  });

  function presentation(overrides: Partial<Parameters<typeof saveDeckPresentation>[1]> = {}) {
    return {
      deckId: ids.deck,
      expectedActiveVersionId: ids.version1,
      title: "Fixture deck",
      artwork: null,
      versionId: ids.version2,
      versionCreatedAt: "2026-09-15T12:20:00.000Z",
      ...overrides,
    };
  }

  it("returns the artwork face's type line and null when the face fact is missing", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      expect(listDecks(connection)[0]?.artwork).toEqual(art(ids.printing1, 0));
      expect(listDecks(connection)[0]?.artworkTypeLine).toBeNull();

      const insertFace = connection.sqlite.prepare(
        "INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, ?, ?, ?)",
      );
      insertFace.run(
        ids.oracle1,
        0,
        "Fixture Commander",
        '{"typeLine":{"state":"known","value":"Legendary Planeswalker — Front"}}',
      );
      expect(listDecks(connection)[0]?.artworkTypeLine).toBe("Legendary Planeswalker — Front");

      insertFace.run(
        ids.oracle1,
        1,
        "Fixture Commander",
        '{"typeLine":{"state":"known","value":"Legendary Creature — Back"}}',
      );
      saveDeckPresentation(connection, presentation({ artwork: art(ids.printing1, 1) }));
      expect(listDecks(connection)[0]?.artworkTypeLine).toBe("Legendary Creature — Back");

      // A single-faced picture (-1) reads face 0.
      connection.sqlite
        .prepare(`
          INSERT INTO printing_images (
            printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
            normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
          ) VALUES (?, -1, 'highres_scan', NULL, 'unknown', 'fixture-missing',
            'https://cards.scryfall.io/normal/fixture.jpg', 'known', NULL, 'p2-snapshot')
        `)
        .run(ids.printing1);
      saveDeckPresentation(connection, presentation({ artwork: art(ids.printing1, -1) }));
      expect(listDecks(connection)[0]?.artworkTypeLine).toBe("Legendary Planeswalker — Front");

      connection.sqlite.prepare("DELETE FROM card_faces WHERE oracle_id = ? AND face_index = 0").run(ids.oracle1);
      expect(listDecks(connection)[0]?.artworkTypeLine).toBeNull();
    } finally {
      connection.close();
    }
  });

  it("defaults a scratch deck to the first exact printing added and keeps it stable", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document({ entries: [] }));
      expect(listDecks(connection)[0]?.artwork).toBeNull();

      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          entries: [
            {
              entryId: ids.entry2,
              board: "mainboard",
              quantity: 1,
              name: "Fixture Spell",
              identity: { state: "known", oracleId: ids.oracle2 },
              printing: { state: "printing", printingId: ids.printing2, finish: { state: "any" } },
            },
          ],
        }),
        ids.version1,
      );
      expect(listDecks(connection)[0]?.artwork).toEqual(art(ids.printing2, 0));

      appendDeckVersion(
        connection,
        document({
          versionId: ids.version3,
          revision: 3,
          previousVersionId: ids.version2,
          createdAt: "2026-09-15T12:30:00.000Z",
          entries: [
            {
              entryId: ids.entry1,
              board: "commander",
              quantity: 1,
              name: "Fixture Commander",
              identity: { state: "known", oracleId: ids.oracle1 },
              printing: { state: "printing", printingId: ids.printing1, finish: { state: "any" } },
            },
            {
              entryId: ids.entry2,
              board: "mainboard",
              quantity: 1,
              name: "Fixture Spell",
              identity: { state: "known", oracleId: ids.oracle2 },
              printing: { state: "printing", printingId: ids.printing2, finish: { state: "any" } },
            },
          ],
        }),
        ids.version2,
      );
      expect(listDecks(connection)[0]?.artwork).toEqual(art(ids.printing2, 0));
    } finally {
      connection.close();
    }
  });

  it("saves artwork only without appending a revision", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      const result = saveDeckPresentation(connection, presentation({ artwork: art() }));
      expect(result.artwork).toEqual(art());
      expect(result.document.version.versionId).toBe(ids.version1);
      expect(getActiveDeck(connection, ids.deck)?.version.revision).toBe(1);
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(1);
      expect(listDecks(connection)[0]?.artwork).toEqual(art());
    } finally {
      connection.close();
    }
  });

  it("renames with exactly one new revision and leaves artwork null", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      const result = saveDeckPresentation(connection, presentation({ title: "Renamed fixture deck" }));
      expect(result.document.version.revision).toBe(2);
      expect(result.document.version.title).toBe("Renamed fixture deck");
      expect(result.artwork).toBeNull();
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(2);
      expect(getActiveDeck(connection, ids.deck)?.version.versionId).toBe(ids.version2);
      expect(listDecks(connection)[0]?.artwork).toBeNull();
    } finally {
      connection.close();
    }
  });

  it("combines a rename and artwork change in one transaction", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      const result = saveDeckPresentation(
        connection,
        presentation({
          title: "Renamed fixture deck",
          artwork: art(ids.printing1, 1),
        }),
      );
      expect(result.document.version.revision).toBe(2);
      expect(result.artwork).toEqual(art(ids.printing1, 1));
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(2);
      expect(listDecks(connection)[0]?.artwork).toEqual(art(ids.printing1, 1));
    } finally {
      connection.close();
    }
  });

  it("treats an unchanged save as a no-op", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      const result = saveDeckPresentation(connection, presentation());
      expect(result.document.version.versionId).toBe(ids.version1);
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(1);
      expect(listDecks(connection)[0]?.artwork).toBeNull();
    } finally {
      connection.close();
    }
  });

  it("rejects a stale expected head and changes neither name nor art", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
        }),
        ids.version1,
      );
      expect(() =>
        saveDeckPresentation(
          connection,
          presentation({
            title: "Stale rename",
            artwork: art(),
            expectedActiveVersionId: ids.version1,
            versionId: ids.version3,
          }),
        ),
      ).toThrow(/changed after it was read/i);
      expect(getActiveDeck(connection, ids.deck)?.version.versionId).toBe(ids.version2);
      expect(getActiveDeck(connection, ids.deck)?.version.title).toBe("Fixture deck");
      expect(listDecks(connection)[0]?.artwork).toEqual(art());
    } finally {
      connection.close();
    }
  });

  it("rejects a blank or overlong title without changes", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      expect(() => saveDeckPresentation(connection, presentation({ title: "   " }))).toThrow(/blank/i);
      expect(() => saveDeckPresentation(connection, presentation({ title: "x".repeat(501) }))).toThrow(/500/);
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(1);
      expect(listDecks(connection)[0]?.artwork).toEqual(art());
    } finally {
      connection.close();
    }
  });

  it("rolls back the rename revision and head when the presentation write fails", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      connection.sqlite.exec(`CREATE TRIGGER fixture_reject_presentation
        BEFORE INSERT ON deck_presentations
        BEGIN SELECT RAISE(ABORT, 'fixture blocks presentation write'); END;`);
      expect(() =>
        saveDeckPresentation(
          connection,
          presentation({
            title: "Renamed fixture deck",
            artwork: art(),
          }),
        ),
      ).toThrow(/fixture blocks presentation write/);
      expect(getActiveDeck(connection, ids.deck)?.version.versionId).toBe(ids.version1);
      expect(getActiveDeck(connection, ids.deck)?.version.title).toBe("Fixture deck");
      expect(listDeckVersions(connection, ids.deck)).toHaveLength(1);
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_presentations").get()).toEqual({ count: 1 });
    } finally {
      connection.close();
    }
  });

  it("rejects artwork whose printing is absent from the active version", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      const initial = listDecks(connection)[0];
      expect(() =>
        saveDeckPresentation(connection, presentation({ title: "Rejected rename", artwork: art(ids.printing2, 0) })),
      ).toThrow(/not present in this deck version/i);
      expect(listDecks(connection)[0]).toEqual(initial);

      // Simulate a cover saved by the catalog-wide picker.
      connection.sqlite
        .prepare("UPDATE deck_presentations SET artwork_printing_id = ?, artwork_face_index = 0 WHERE deck_id = ?")
        .run(ids.printing2, ids.deck);
      expect(listDecks(connection)[0]?.artwork).toBeNull();
      expect(connection.sqlite.prepare("SELECT artwork_printing_id FROM deck_presentations").get()).toEqual({
        artwork_printing_id: ids.printing2,
      });
    } finally {
      connection.close();
    }
  });

  it("rejects a different printing of the same Oracle card and an unlocked Oracle row", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      expect(() => saveDeckPresentation(connection, presentation({ artwork: art(ids.printing3, 0) }))).toThrow(
        /not present in this deck version/i,
      );

      createDeck(
        connection,
        document(
          {
            versionId: ids.version3,
            entries: [
              {
                entryId: ids.entry2,
                board: "mainboard",
                quantity: 1,
                name: "Fixture Spell",
                identity: { state: "known", oracleId: ids.oracle2 },
                printing: { state: "unlocked" },
              },
            ],
          },
          ids.deck2,
        ),
      );
      expect(() =>
        saveDeckPresentation(
          connection,
          presentation({
            deckId: ids.deck2,
            expectedActiveVersionId: ids.version3,
            artwork: art(ids.printing2, 0),
          }),
        ),
      ).toThrow(/not present in this deck version/i);
    } finally {
      connection.close();
    }
  });

  it("rejects a face index with no sourced normal image", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      expect(() => saveDeckPresentation(connection, presentation({ artwork: art(ids.printing1, 2) }))).toThrow(
        /not available for this printing/i,
      );
    } finally {
      connection.close();
    }
  });

  it("falls back to the first remaining exact printing when a revision removes the cover", () => {
    const connection = openFixtureDatabase();
    try {
      createDeck(connection, document());
      saveDeckPresentation(connection, presentation({ artwork: art(ids.printing1, 0) }));
      appendDeckVersion(
        connection,
        document({
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
          createdAt: "2026-09-15T12:20:00.000Z",
          entries: [
            {
              entryId: ids.entry2,
              board: "mainboard",
              quantity: 1,
              name: "Fixture Spell",
              identity: { state: "known", oracleId: ids.oracle2 },
              printing: { state: "printing", printingId: ids.printing2, finish: { state: "exact", value: "nonfoil" } },
            },
          ],
        }),
        ids.version1,
      );
      expect(listDecks(connection)[0]?.artwork).toEqual(art(ids.printing2, 0));
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM deck_presentations").get()).toEqual({ count: 1 });
    } finally {
      connection.close();
    }
  });
});

describe("#467 social policy storage", () => {
  // The version rows are immutable, so a pre-#467 row is staged by rewriting its stored JSON in a fixture.
  function storeLegacyPreferences(connection: DatabaseConnection, socialPreferences: unknown) {
    const { socialPolicy: _policy, ...old } = preferences;
    connection.sqlite.exec("DROP TRIGGER deck_versions_immutable_update");
    connection.sqlite
      .prepare("UPDATE deck_versions SET preferences_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...old, socialPreferences }), ids.version1);
  }

  it("reads an old free-text value as a neutral policy plus the untouched legacy text", () => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      const text = "  friends dislike land destruction ";
      storeLegacyPreferences(connection, { state: "known", value: [text] });
      const read = getActiveDeck(connection, created.deckId)?.version.preferences;
      expect(read?.socialPolicy).toEqual(neutralSocialPolicy());
      expect(read?.legacySocialPreferences).toEqual({ state: "known", value: [text.trim()] });
      expect(read?.legacyParsed).toBe(false);
      expect(read).not.toHaveProperty("socialPreferences");
    } finally {
      connection.close();
    }
  });

  it("round-trips a structured policy and an appended version keeps a migrated legacy value", () => {
    const connection = openFixtureDatabase();
    try {
      const policy = {
        schemaVersion: 1 as const,
        state: "set" as const,
        massLandDenial: "avoid" as const,
        chainedExtraTurns: "prefer" as const,
        comboTolerance: "avoid" as const,
        saltFlags: { stax: "avoid" as const, freeInteraction: "prefer" as const },
        excludedCards: ["Armageddon", "Stasis"],
      };
      const created = createDeck(connection, document({ preferences: { ...preferences, socialPolicy: policy } }));
      expect(getActiveDeck(connection, created.deckId)?.version.preferences.socialPolicy).toEqual(policy);
      expect(created.version.preferences).not.toHaveProperty("legacySocialPreferences");
    } finally {
      connection.close();
    }
    const legacy = openFixtureDatabase();
    try {
      const created = createDeck(legacy, document());
      storeLegacyPreferences(legacy, { state: "known", value: ["no stax"] });
      const next = deckDocumentSchema.parse({
        ...getActiveDeck(legacy, created.deckId),
        version: {
          ...getActiveDeck(legacy, created.deckId)?.version,
          versionId: ids.version2,
          revision: 2,
          previousVersionId: ids.version1,
        },
      });
      appendDeckVersion(legacy, next, ids.version1);
      expect(getActiveDeck(legacy, created.deckId)?.version.preferences.legacySocialPreferences).toEqual({
        state: "known",
        value: ["no stax"],
      });
    } finally {
      legacy.close();
    }
  });

  it("reports malformed legacy preferences as an integrity error instead of dropping them", () => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      storeLegacyPreferences(connection, "no stax");
      expect(() => getActiveDeck(connection, created.deckId)).toThrow();
      const { socialPolicy: _policy, ...old } = preferences;
      connection.sqlite
        .prepare("UPDATE deck_versions SET preferences_json = ? WHERE id = ?")
        .run(`${JSON.stringify(old).slice(0, -1)}`, ids.version1);
      expect(() => getActiveDeck(connection, created.deckId)).toThrow(/not valid JSON/);
    } finally {
      connection.close();
    }
  });
});

describe("#1098 bracket target removal", () => {
  // The version rows are immutable, so a pre-#1098 row is staged by rewriting its stored JSON in a fixture.
  const storedTarget = { bracketTarget: { state: "set", value: 4 }, bracketNote: "casual" };
  function storeLegacy(connection: DatabaseConnection, extra: Record<string, unknown>) {
    connection.sqlite.exec("DROP TRIGGER IF EXISTS deck_versions_immutable_update");
    connection.sqlite
      .prepare("UPDATE deck_versions SET preferences_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...preferences, ...extra }), ids.version1);
  }
  const rawStored = (connection: DatabaseConnection, versionId: string) =>
    JSON.parse(
      (
        connection.sqlite.prepare("SELECT preferences_json FROM deck_versions WHERE id = ?").get(versionId) as {
          preferences_json: string;
        }
      ).preferences_json,
    ) as Record<string, unknown>;

  it.each([
    ["a stored target and note", storedTarget],
    ["the old free-text bracket", { bracket: { state: "known", value: "Bracket 2" } }],
    ["the old unknown bracket", { bracket: { state: "unknown", reason: "not-provided" } }],
  ])("drops %s on read and keeps the other preferences", (_label, extra) => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      storeLegacy(connection, extra);
      const read = getActiveDeck(connection, created.deckId)?.version.preferences;
      expect(read).toEqual(preferences);
      for (const key of ["bracket", "bracketTarget", "bracketNote"]) expect(read).not.toHaveProperty(key);
    } finally {
      connection.close();
    }
  });

  it("rolls back: the stored row still holds the target, and an appended version never carries it", () => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      storeLegacy(connection, storedTarget);
      const active = getActiveDeck(connection, created.deckId)!;
      appendDeckVersion(
        connection,
        deckDocumentSchema.parse({
          ...active,
          version: { ...active.version, versionId: ids.version2, revision: 2, previousVersionId: ids.version1 },
        }),
        ids.version1,
      );
      // An older build reads the untouched first row and gets its target back; the new row has none.
      expect(rawStored(connection, ids.version1)).toMatchObject(storedTarget);
      expect(rawStored(connection, ids.version2)).not.toHaveProperty("bracketTarget");
      expect(getActiveDeck(connection, created.deckId)?.version.preferences).toEqual(preferences);
    } finally {
      connection.close();
    }
  });

  it("migrates the legacy social field once and a malformed legacy bracket no longer matters", () => {
    const connection = openFixtureDatabase();
    try {
      const created = createDeck(connection, document());
      const { socialPolicy: _policy, ...old } = preferences;
      connection.sqlite.exec("DROP TRIGGER IF EXISTS deck_versions_immutable_update");
      connection.sqlite.prepare("UPDATE deck_versions SET preferences_json = ? WHERE id = ?").run(
        JSON.stringify({
          ...old,
          bracket: "Bracket 2",
          socialPreferences: { state: "known", value: ["no stax"] },
        }),
        ids.version1,
      );
      const read = getActiveDeck(connection, created.deckId)?.version.preferences;
      expect(read).not.toHaveProperty("bracket");
      expect(read?.legacySocialPreferences).toEqual({ state: "known", value: ["no stax"] });
    } finally {
      connection.close();
    }
  });
});
