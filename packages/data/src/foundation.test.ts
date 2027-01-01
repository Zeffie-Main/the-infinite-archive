import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { backupManifestPath, createVerifiedBackup, restoreVerifiedBackup, sha256File } from "./backup.js";
import { hasOpenDeckFormats } from "./catalog-reference-control.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS_FOLDER,
  getSchemaVersion,
  migrateDatabase,
  migrateSchema15Fixture,
} from "./migrations.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-p1-04-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function seedFoundation(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      'snapshot-1', 'fixture', 'all-cards', '2026-09-12T12:00:00.000Z', 'known',
      NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );

    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES (
      'oracle-1', 'Fixture Adept', 'normal', '["U"]', 1, 'snapshot-1'
    );

    INSERT INTO card_faces (oracle_id, face_index, name, facts_json)
    VALUES ('oracle-1', 0, 'Fixture Adept', '{"manaCost":"{1}{U}"}');

    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      collector_number, language, released_at, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    ) VALUES
      ('printing-1', 'oracle-1', 'known', NULL, 'Fixture Adept', 'TST', '001★', 'en',
       '2026-01-01', 'known', NULL, '["paper"]', 1, 'snapshot-1'),
      ('printing-2', 'oracle-1', 'known', NULL, 'Fixture Adept', 'TST', '002a', 'ja',
       NULL, 'unknown', 'not-in-source', '["paper"]', 1, 'snapshot-1');

    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('printing-1', 'nonfoil'),
      ('printing-1', 'foil'),
      ('printing-2', 'etched');

    INSERT INTO price_observations (
      printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
      provider, basis, provider_item_id, purchase_uri, availability_state, available,
      availability_reason, observed_at, source_snapshot_id
    ) VALUES (
      'printing-1', 'nonfoil', 'near-mint', 'USD', '12.3400', 'known', NULL,
      'fixture-market', 'daily-estimate', 'provider-item-1', NULL, 'unknown', NULL,
      'not-provided', '2026-09-12T12:01:00.000Z', 'snapshot-1'
    );

    INSERT INTO import_batches (
      id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at
    ) VALUES (
      'batch-1', 'fixture-collection', '${"b".repeat(64)}', 'fixture-v1', 'applied',
      '2026-09-12T12:02:00.000Z', '2026-09-12T12:03:00.000Z'
    );

    INSERT INTO import_rows (
      batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json,
      resolved_oracle_id, resolved_printing_id
    ) VALUES (
      'batch-1', 1, '{"quantity":"2"}', 'matched', '{"method":"printing-id"}',
      'oracle-1', 'printing-1'
    );

    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
      source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
      purchase_price_currency, acquired_at, created_at
    ) VALUES (
      'lot-1', 'oracle-1', 'printing-1', 'nonfoil', 'near-mint', 'en', 2, 'import',
      'fixture-collection', 'batch-1', 1, '4.50', 'USD', NULL,
      '2026-09-12T12:03:00.000Z'
    );
  `);
}

/** Apply the migrations through schema 16, the state before the import-batch index change. */
function migrateToSchema16(connection: DatabaseConnection): void {
  migrateSchema15Fixture(connection);
  const migration = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER })[15];
  if (!migration) throw new Error("Expected the schema-16 migration.");
  connection.sqlite
    .transaction(() => {
      for (const sql of migration.sql) connection.sqlite.exec(sql);
      connection.sqlite
        .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
        .run(migration.hash, migration.folderMillis);
    })
    .immediate();
  if (getSchemaVersion(connection) !== 16) throw new Error("Expected schema version 16.");
}

/** Apply the migrations through schema 17, the state before the deck-format check widened. */
function migrateToSchema17(connection: DatabaseConnection): void {
  migrateToSchema16(connection);
  const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER });
  // 0016_wishlist is additive and leaves the version at 16; 0017 raises it to 17.
  for (const index of [16, 17]) {
    const migration = migrations[index];
    if (!migration) throw new Error(`Expected migration ${index}.`);
    connection.sqlite
      .transaction(() => {
        for (const sql of migration.sql) connection.sqlite.exec(sql);
        connection.sqlite
          .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
          .run(migration.hash, migration.folderMillis);
      })
      .immediate();
  }
  if (getSchemaVersion(connection) !== 17) throw new Error("Expected schema version 17.");
}

function migrateToActivationJournalFixture(connection: DatabaseConnection, version: 18 | 19 | 28): void {
  migrateToSchema17(connection);
  const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(18, version + 1);
  connection.sqlite
    .transaction(() => {
      for (const migration of migrations) {
        for (const sql of migration.sql) connection.sqlite.exec(sql);
        connection.sqlite
          .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
          .run(migration.hash, migration.folderMillis);
      }
    })
    .immediate();
  if (getSchemaVersion(connection) !== version) throw new Error(`Expected schema version ${version}.`);
}

describe("Phase 1 database foundation", () => {
  it("adds the activation journal to schema 18 and rolls back both DDL and history if the version write fails", () => {
    const connection = openDatabase(":memory:");
    try {
      migrateToActivationJournalFixture(connection, 18);
      seedFoundation(connection);
      const journal = connection.sqlite.prepare("SELECT * FROM __drizzle_migrations ORDER BY created_at");
      const before = journal.all();
      const table = connection.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='commander_profile_activations'");
      connection.sqlite.exec(`
        CREATE TRIGGER refuse_schema_change BEFORE UPDATE ON app_metadata WHEN OLD.key='schema_version'
        BEGIN SELECT RAISE(ABORT, 'refused schema version change'); END;
      `);
      expect(getSchemaVersion(connection)).toBe(18);
      expect(() => migrateDatabase(connection)).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ message: "refused schema version change" }) }),
      );
      expect(getSchemaVersion(connection)).toBe(18);
      expect(journal.all()).toEqual(before);
      expect(table.get()).toBeUndefined();
      connection.sqlite.exec("DROP TRIGGER refuse_schema_change");
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(journal.all().slice(0, before.length)).toEqual(before);
      expect(connection.sqlite.prepare("SELECT count(*) FROM commander_profile_activations").pluck().get()).toBe(0);
      expect(connection.sqlite.prepare("SELECT id FROM inventory_lots").pluck().all()).toEqual(["lot-1"]);
    } finally {
      connection.close();
    }
  });

  it("adds nullable merged proxy state to schema 19 while preserving collection history and rolling back on failure", () => {
    const connection = openDatabase(":memory:");
    try {
      migrateToActivationJournalFixture(connection, 19);
      seedFoundation(connection);
      const timestamp = "2026-09-12T12:03:00.000Z";
      connection.sqlite.exec(`
        INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at)
        VALUES ('fixture-collection', 'import', '${timestamp}', '${timestamp}');
        INSERT INTO collection_snapshots (id, source_namespace, import_batch_id, operation, created_at)
        VALUES ('collection-1', 'fixture-collection', 'batch-1', 'import-replace', '${timestamp}');
        INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES ('collection-1', 'lot-1');
        INSERT INTO collection_source_heads (source_namespace, active_snapshot_id)
        VALUES ('fixture-collection', 'collection-1');
      `);
      const journal = connection.sqlite.prepare("SELECT * FROM __drizzle_migrations ORDER BY created_at");
      const historyBefore = journal.all();
      const lot = connection.sqlite.prepare("SELECT * FROM inventory_lots WHERE id='lot-1'");
      const lotBefore = lot.get() as Record<string, unknown>;
      const collectionHistory = [
        connection.sqlite.prepare("SELECT * FROM import_rows"),
        connection.sqlite.prepare("SELECT * FROM collection_snapshots"),
        connection.sqlite.prepare("SELECT * FROM collection_snapshot_lots"),
        connection.sqlite.prepare("SELECT * FROM collection_source_heads"),
      ];
      const collectionBefore = collectionHistory.map((statement) => statement.all());

      connection.sqlite.exec(`
        CREATE TRIGGER refuse_schema_change BEFORE UPDATE ON app_metadata WHEN OLD.key='schema_version'
        BEGIN SELECT RAISE(ABORT, 'refused schema version change'); END;
      `);
      expect(() => migrateDatabase(connection)).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ message: "refused schema version change" }) }),
      );
      expect(getSchemaVersion(connection)).toBe(19);
      expect(journal.all()).toEqual(historyBefore);
      expect(lot.get()).toEqual(lotBefore);
      expect(collectionHistory.map((statement) => statement.all())).toEqual(collectionBefore);

      connection.sqlite.exec("DROP TRIGGER refuse_schema_change");
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(journal.all().slice(0, historyBefore.length)).toEqual(historyBefore);
      expect(lot.get()).toEqual({
        ...lotBefore,
        merged_proxy_state: null,
        signed: null,
        altered: null,
        misprint: null,
      });
      expect(collectionHistory.map((statement) => statement.all())).toEqual(collectionBefore);
      expect(connection.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(
        Number(connection.sqlite.pragma("page_count", { simple: true })) *
          Number(connection.sqlite.pragma("page_size", { simple: true })),
      ).toBeLessThanOrEqual(1024 * 1024);
    } finally {
      connection.close();
    }
  });

  it("keeps Oracle identities, printings, finishes, and physical lots separate", async () => {
    const directory = await temporaryDirectory();
    const connection = openDatabase(join(directory, "foundation.sqlite"));
    try {
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      seedFoundation(connection);

      expect(connection.sqlite.prepare("select count(*) as count from oracle_cards").get()).toEqual({
        count: 1,
      });
      expect(connection.sqlite.prepare("select count(*) as count from printings").get()).toEqual({
        count: 2,
      });
      expect(connection.sqlite.prepare("select count(*) as count from printing_finishes").get()).toEqual({
        count: 3,
      });
      expect(connection.sqlite.prepare("select collector_number from printings order by printing_id").all()).toEqual([
        { collector_number: "001★" },
        { collector_number: "002a" },
      ]);
      expect(connection.sqlite.prepare("select quantity from inventory_lots").get()).toEqual({
        quantity: 2,
      });

      expect(() =>
        connection.sqlite
          .prepare(`
            INSERT INTO printings (
              printing_id, oracle_id, oracle_id_state, name, set_code, collector_number,
              language, released_at_state, released_at_reason, games_json, schema_version,
              source_snapshot_id
            ) VALUES (?, ?, 'known', ?, ?, ?, ?, 'unknown', 'not-in-source', '[]', 1, ?)
          `)
          .run("printing-with-missing-oracle", "missing-oracle", "Missing", "TST", "9", "en", "snapshot-1"),
      ).toThrow(/foreign key/i);

      expect(() =>
        connection.sqlite
          .prepare(`
            INSERT INTO inventory_lots (
              id, oracle_id, printing_id, finish, condition, quantity, source_kind,
              source_namespace, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'manual', 'manual', ?)
          `)
          .run("invalid-finish-lot", "oracle-1", "printing-2", "foil", "unknown", 1, "2026-09-12T12:04:00.000Z"),
      ).toThrow(/foreign key/i);

      connection.sqlite.exec(`
        INSERT INTO oracle_cards (
          oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
        ) VALUES ('oracle-2', 'Other Fixture', 'normal', '[]', 1, 'snapshot-1');
      `);
      expect(() =>
        connection.sqlite
          .prepare(`
            INSERT INTO inventory_lots (
              id, oracle_id, printing_id, finish, condition, quantity, source_kind,
              source_namespace, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'manual', 'manual', ?)
          `)
          .run(
            "mismatched-identity-lot",
            "oracle-2",
            "printing-1",
            "nonfoil",
            "unknown",
            1,
            "2026-09-12T12:04:00.000Z",
          ),
      ).toThrow(/foreign key/i);

      expect(() => connection.sqlite.prepare("delete from oracle_cards where oracle_id = ?").run("oracle-1")).toThrow(
        /foreign key/i,
      );
    } finally {
      connection.close();
    }
  });

  it("creates a verified backup and restores the exact pre-mutation state", async () => {
    const directory = await temporaryDirectory();
    const sourcePath = join(directory, "source.sqlite");
    const backupPath = join(directory, "backups", "foundation.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const source = openDatabase(sourcePath);
    try {
      migrateDatabase(source);
      seedFoundation(source);
      const backup = await createVerifiedBackup(source, backupPath, () => new Date("2026-09-12T13:00:00.000Z"));
      expect(backup.manifest).toMatchObject({
        formatVersion: 1,
        createdAt: "2026-09-12T13:00:00.000Z",
        schemaVersion: CURRENT_SCHEMA_VERSION,
        sourceSnapshotIds: ["snapshot-1"],
      });
      expect(backup.manifest.databaseSha256).toBe(await sha256File(backupPath));
      expect(JSON.parse(await readFile(backupManifestPath(backupPath), "utf8"))).toEqual(backup.manifest);

      source.sqlite.prepare("update inventory_lots set quantity = 9 where id = 'lot-1'").run();
      await restoreVerifiedBackup(backupPath, restoredPath);
    } finally {
      source.close();
    }

    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      expect(getSchemaVersion(restored)).toBe(CURRENT_SCHEMA_VERSION);
      expect(restored.sqlite.prepare("select quantity from inventory_lots where id = 'lot-1'").get()).toEqual({
        quantity: 2,
      });
      expect(restored.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      restored.close();
    }
  });

  it("rolls back a failing migration without changing the usable schema", async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, "migration-failure.sqlite");
    const failingMigrations = join(directory, "failing-migrations");
    const connection = openDatabase(databasePath);
    try {
      migrateDatabase(connection);
      connection.sqlite.prepare("insert into app_metadata (key, value) values ('marker', 'preserved')").run();

      await cp(DEFAULT_MIGRATIONS_FOLDER, failingMigrations, { recursive: true });
      const journalPath = join(failingMigrations, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
        entries: Array<{ when: number }>;
      };
      const previousEntry = journal.entries.at(-1);
      if (!previousEntry) throw new Error("Expected the foundation migration journal entry.");
      journal.entries.push({
        idx: journal.entries.length,
        version: "6",
        when: previousEntry.when + 1,
        tag: "0009_expected_failure",
        breakpoints: true,
      } as { when: number });
      await mkdir(join(failingMigrations, "meta"), { recursive: true });
      await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
      await writeFile(
        join(failingMigrations, "0009_expected_failure.sql"),
        [
          "CREATE TABLE migration_should_roll_back (id integer primary key);",
          "--> statement-breakpoint",
          "INSERT INTO table_that_does_not_exist (id) VALUES (1);",
        ].join("\n"),
        "utf8",
      );

      expect(() => migrateDatabase(connection, { migrationsFolder: failingMigrations })).toThrow(
        /table_that_does_not_exist/i,
      );
      expect(getSchemaVersion(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(connection.sqlite.prepare("select value from app_metadata where key = 'marker'").get()).toEqual({
        value: "preserved",
      });
      expect(
        connection.sqlite
          .prepare("select name from sqlite_master where type = 'table' and name = 'migration_should_roll_back'")
          .get(),
      ).toBeUndefined();
      expect(connection.sqlite.prepare("select count(*) as count from __drizzle_migrations").get()).toEqual({
        count: journal.entries.length - 1, // wishlist 0016 is additive: journal length, not schema version
      });
    } finally {
      connection.close();
    }
  });

  it("migrates import-batch hashes to a non-unique index, permits duplicates, refuses newer schemas and restores", async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, "import-batch-index.sqlite");
    const backupPath = join(directory, "backups", "import-batch-index.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    const connection = openDatabase(databasePath);
    const hash = "c".repeat(64);
    const insertBatch = (id: string) =>
      connection.sqlite
        .prepare(`
        INSERT INTO import_batches (
          id, source_namespace, content_sha256, adapter_version, status, created_at
        ) VALUES (?, 'fixture-collection', ?, 'fixture-v1', 'applied', '2026-09-12T12:02:00.000Z')
      `)
        .run(id, hash);
    const indexNames = () =>
      connection.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='import_batches' AND name LIKE 'import_batches_%' ORDER BY name",
        )
        .pluck()
        .all() as string[];
    try {
      migrateToSchema16(connection);
      seedFoundation(connection);
      expect(indexNames()).toEqual(["import_batches_source_hash_unique"]);
      insertBatch("batch-a");
      expect(() => insertBatch("batch-b")).toThrow(/UNIQUE/u);

      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(indexNames()).toEqual(["import_batches_source_hash_idx"]);
      insertBatch("batch-b");
      expect(
        connection.sqlite.prepare("SELECT count(*) FROM import_batches WHERE content_sha256=?").pluck().get(hash),
      ).toBe(2);

      await createVerifiedBackup(connection, backupPath, () => new Date("2026-09-12T13:00:00.000Z"));
      await restoreVerifiedBackup(backupPath, restoredPath);
      const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
      try {
        expect(getSchemaVersion(restored)).toBe(CURRENT_SCHEMA_VERSION);
        expect(
          restored.sqlite.prepare("SELECT count(*) FROM import_batches WHERE content_sha256=?").pluck().get(hash),
        ).toBe(2);
        expect(restored.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        restored.close();
      }

      connection.sqlite
        .prepare("UPDATE app_metadata SET value=? WHERE key='schema_version'")
        .run(String(CURRENT_SCHEMA_VERSION + 1));
      expect(() => migrateDatabase(connection)).toThrow(/newer/u);
    } finally {
      connection.close();
    }
  });

  it("rolls back a failing import-batch index migration without changing schema or data", async () => {
    const directory = await temporaryDirectory();
    const failingMigrations = join(directory, "failing-migrations");
    const connection = openDatabase(join(directory, "import-batch-rollback.sqlite"));
    try {
      migrateToSchema16(connection);
      connection.sqlite
        .prepare(`
        INSERT INTO import_batches (
          id, source_namespace, content_sha256, adapter_version, status, created_at
        ) VALUES ('batch-a', 'fixture-collection', ?, 'fixture-v1', 'applied', '2026-09-12T12:02:00.000Z')
      `)
        .run("c".repeat(64));

      await cp(DEFAULT_MIGRATIONS_FOLDER, failingMigrations, { recursive: true });
      await writeFile(
        join(failingMigrations, "0017_dark_lightspeed.sql"),
        [
          "DROP INDEX `import_batches_source_hash_unique`;",
          "--> statement-breakpoint",
          "CREATE TABLE migration_should_roll_back (id integer primary key);",
          "--> statement-breakpoint",
          "INSERT INTO table_that_does_not_exist (id) VALUES (1);",
        ].join("\n"),
        "utf8",
      );
      expect(() => migrateDatabase(connection, { migrationsFolder: failingMigrations })).toThrow(
        /table_that_does_not_exist/u,
      );
      expect(getSchemaVersion(connection)).toBe(16);
      expect(
        connection.sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='import_batches' AND name LIKE 'import_batches_%' ORDER BY name",
          )
          .pluck()
          .all(),
      ).toEqual(["import_batches_source_hash_unique"]);
      expect(
        connection.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migration_should_roll_back'")
          .get(),
      ).toBeUndefined();
      expect(connection.sqlite.prepare("SELECT count(*) FROM import_batches").pluck().get()).toBe(1);
    } finally {
      connection.close();
    }
  });

  it("rolls back the deck-format migration when a child row is already orphaned", async () => {
    const directory = await temporaryDirectory();
    const connection = openDatabase(join(directory, "deck-format-rollback.sqlite"));
    const triggerNames = () =>
      connection.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('deck_versions_immutable_update', 'deck_versions_immutable_delete', 'deck_entries_immutable_delete') ORDER BY name",
        )
        .pluck()
        .all() as string[];
    try {
      migrateToSchema17(connection);
      connection.sqlite.exec(`
        INSERT INTO decks (id, created_at, deleting) VALUES ('legacy-deck', '2026-09-12T12:02:00.000Z', 0);
        INSERT INTO deck_versions (
          id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json
        ) VALUES (
          'legacy-version', 'legacy-deck', 1, NULL, '2026-09-12T12:02:00.000Z', 'Legacy deck',
          'commander-paper-multiplayer', '', '{}'
        );
        INSERT INTO deck_heads (deck_id, active_version_id) VALUES ('legacy-deck', 'legacy-version');
      `);
      const historyBefore = connection.sqlite
        .prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id")
        .all();
      connection.sqlite.pragma("foreign_keys = OFF");
      try {
        connection.sqlite.exec(`
          INSERT INTO deck_entries (
            version_id, entry_id, board, quantity, name, identity_state, unresolved_id,
            unknown_reason, printing_state
          ) VALUES (
            'missing-version', 'entry-1', 'mainboard', 1, 'Unknown Card', 'unknown',
            'unresolved-1', 'not-in-catalog', 'unlocked'
          );
        `);
      } finally {
        connection.sqlite.pragma("foreign_keys = ON");
      }

      expect(() => migrateDatabase(connection)).toThrow(/__fk_guard/u);
      expect(getSchemaVersion(connection)).toBe(17);
      expect(connection.sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id").all()).toEqual(
        historyBefore,
      );
      expect(connection.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(triggerNames()).toEqual([
        "deck_entries_immutable_delete",
        "deck_versions_immutable_delete",
        "deck_versions_immutable_update",
      ]);
      expect(
        connection.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__new_deck_versions'")
          .get(),
      ).toBeUndefined();
      const deckVersionsSql = connection.sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deck_versions'")
        .pluck()
        .get() as string;
      expect(deckVersionsSql).toContain("= 'commander-paper-multiplayer'");
      expect(deckVersionsSql).not.toContain("no-format");
      expect(connection.sqlite.prepare("SELECT id, format FROM deck_versions").all()).toEqual([
        { id: "legacy-version", format: "commander-paper-multiplayer" },
      ]);
      expect(connection.sqlite.prepare("SELECT version_id, entry_id FROM deck_entries").all()).toEqual([
        { version_id: "missing-version", entry_id: "entry-1" },
      ]);
      expect(() =>
        connection.sqlite
          .prepare(`
            INSERT INTO deck_versions (
              id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json
            ) VALUES (
              'no-format-version', 'legacy-deck', 2, 'legacy-version', '2026-09-12T12:03:00.000Z',
              'No format', 'no-format', '', '{}'
            )
          `)
          .run(),
      ).toThrow(/CHECK/u);
      expect(() => connection.sqlite.prepare("UPDATE deck_versions SET title = 'mutated'").run()).toThrow(/immutable/u);
      expect(() => connection.sqlite.prepare("DELETE FROM deck_versions WHERE id = 'legacy-version'").run()).toThrow(
        /immutable/u,
      );

      connection.sqlite
        .prepare("UPDATE app_metadata SET value = ? WHERE key = 'schema_version'")
        .run(String(CURRENT_SCHEMA_VERSION + 1));
      expect(() => migrateDatabase(connection)).toThrow(/newer/u);
    } finally {
      connection.close();
    }
  });

  it("opens the deck format of a schema-28 store and keeps its versions, entries, heads and saved checks", () => {
    const connection = openDatabase(":memory:");
    const db = connection.sqlite;
    try {
      migrateToActivationJournalFixture(connection, 28);
      const insertVersion = (id: string, revision: number, previous: string | null, format: string) =>
        db
          .prepare(
            `INSERT INTO deck_versions (id,deck_id,revision,previous_version_id,created_at,title,format,notes,preferences_json,tokens_json)
             VALUES (?,'deck-1',?,?,'2026-12-23T12:00:00.000Z','Deck',?,'','{}','["token"]')`,
          )
          .run(id, revision, previous, format);
      db.exec("INSERT INTO decks (id,created_at,deleting) VALUES ('deck-1','2026-12-23T12:00:00.000Z',0)");
      insertVersion("version-1", 1, null, "no-format");
      insertVersion("version-2", 2, "version-1", "commander-paper-multiplayer");
      expect(() => insertVersion("version-3", 3, "version-2", "modern-paper")).toThrow(/deck_versions_format_check/u);
      db.exec(`
        INSERT INTO deck_heads (deck_id,active_version_id) VALUES ('deck-1','version-2');
        INSERT INTO deck_entries (version_id,entry_id,board,quantity,name,identity_state,unresolved_id,unknown_reason,printing_state)
          VALUES ('version-2','entry-1','mainboard',1,'Unknown Card','unknown','unresolved-1','not-in-catalog','unlocked');
        INSERT INTO deck_version_checks (deck_id,version_id,validation_json) VALUES ('deck-1','version-1','{}'),('deck-1','version-2','{}');
      `);
      const rows = () =>
        ["deck_versions", "deck_entries", "deck_heads", "deck_version_checks"].map((table) =>
          db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all(),
        );
      const objects = () =>
        db
          .prepare(
            "SELECT type,name,tbl_name FROM sqlite_master WHERE tbl_name IN ('deck_versions','deck_entries') ORDER BY type,name",
          )
          .all();
      const [beforeRows, beforeObjects] = [rows(), objects()];

      db.exec(`CREATE TRIGGER refuse_schema_change BEFORE UPDATE ON app_metadata WHEN OLD.key='schema_version'
        BEGIN SELECT RAISE(ABORT, 'refused schema version change'); END;`);
      expect(() => migrateDatabase(connection)).toThrow();
      expect(getSchemaVersion(connection)).toBe(28);
      expect(rows()).toEqual(beforeRows);
      expect(() => insertVersion("version-3", 3, "version-2", "modern-paper")).toThrow(/deck_versions_format_check/u);
      db.exec("DROP TRIGGER refuse_schema_change");

      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(rows()).toEqual(beforeRows);
      expect(objects()).toEqual(beforeObjects);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(hasOpenDeckFormats(db)).toBe(true);
      expect(() => insertVersion("version-3", 3, "version-2", "Modern Paper")).toThrow(/deck_versions_format_check/u);
      insertVersion("version-3", 3, "version-2", "modern-paper");
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(rows()[3]).toEqual(beforeRows[3]);
    } finally {
      connection.close();
    }
  });

  it("keeps the recreated deck immutability triggers after the deck-format migration", async () => {
    const directory = await temporaryDirectory();
    const connection = openDatabase(join(directory, "deck-format-triggers.sqlite"));
    try {
      migrateToSchema17(connection);
      connection.sqlite.exec(`
        INSERT INTO decks (id, created_at, deleting) VALUES ('deck-1', '2026-09-12T12:02:00.000Z', 0);
        INSERT INTO deck_versions (
          id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json
        ) VALUES (
          'version-1', 'deck-1', 1, NULL, '2026-09-12T12:02:00.000Z', 'Deck',
          'commander-paper-multiplayer', '', '{}'
        );
        INSERT INTO deck_heads (deck_id, active_version_id) VALUES ('deck-1', 'version-1');
        INSERT INTO deck_entries (
          version_id, entry_id, board, quantity, name, identity_state, unresolved_id,
          unknown_reason, printing_state
        ) VALUES (
          'version-1', 'entry-1', 'mainboard', 1, 'Unknown Card', 'unknown',
          'unresolved-1', 'not-in-catalog', 'unlocked'
        );
      `);

      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(() => connection.sqlite.prepare("UPDATE deck_versions SET title = 'mutated'").run()).toThrow(/immutable/u);
      expect(() => connection.sqlite.prepare("DELETE FROM deck_versions WHERE id = 'version-1'").run()).toThrow(
        /immutable/u,
      );
      expect(() => connection.sqlite.prepare("DELETE FROM deck_entries WHERE version_id = 'version-1'").run()).toThrow(
        /immutable/u,
      );
    } finally {
      connection.close();
    }
  });

  it("keeps one intact backup when two runs target the same path and leaves nothing after a failed run", async () => {
    const directory = await temporaryDirectory();
    const backupPath = join(directory, "verified.sqlite");
    const source = openDatabase(join(directory, "source.sqlite"));
    try {
      migrateDatabase(source);
      seedFoundation(source);
      const results = await Promise.allSettled([
        createVerifiedBackup(source, backupPath),
        createVerifiedBackup(source, backupPath),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((await readdir(directory)).filter((name) => name.startsWith("verified")).sort()).toEqual([
        "verified.sqlite",
        "verified.sqlite.manifest.json",
      ]);
      await restoreVerifiedBackup(backupPath, join(directory, "recovered.sqlite"));

      const failedPath = join(directory, "failed.sqlite");
      await expect(
        createVerifiedBackup(source, failedPath, () => {
          throw new Error("clock failure");
        }),
      ).rejects.toThrow("clock failure");
      expect((await readdir(directory)).filter((name) => name.startsWith("failed"))).toEqual([]);
    } finally {
      source.close();
    }
  });

  it("refuses corrupt backups, mismatched manifests, newer schemas, and existing restore targets", async () => {
    const directory = await temporaryDirectory();
    const backupPath = join(directory, "verified.sqlite");
    const destination = join(directory, "recovered.sqlite");
    const source = openDatabase(join(directory, "source.sqlite"));
    try {
      migrateDatabase(source);
      seedFoundation(source);
      const { manifest, manifestPath } = await createVerifiedBackup(source, backupPath);
      for (const change of [
        { databaseSha256: "0".repeat(64) },
        { schemaVersion: CURRENT_SCHEMA_VERSION + 1 },
        { sourceSnapshotIds: ["incorrect-snapshot"] },
      ]) {
        await writeFile(manifestPath, JSON.stringify({ ...manifest, ...change }));
        await expect(restoreVerifiedBackup(backupPath, destination)).rejects.toThrow(/does not match/);
      }
      await writeFile(manifestPath, JSON.stringify(manifest));
      await restoreVerifiedBackup(backupPath, destination);
      await expect(restoreVerifiedBackup(backupPath, destination)).rejects.toThrow(/overwrite/);
      source.sqlite
        .prepare("UPDATE app_metadata SET value = ? WHERE key = 'schema_version'")
        .run(String(CURRENT_SCHEMA_VERSION + 1));
      expect(() => migrateDatabase(source)).toThrow(/newer/);
      expect(source.sqlite.prepare("SELECT quantity FROM inventory_lots WHERE id = 'lot-1'").get()).toEqual({
        quantity: 2,
      });
    } finally {
      source.close();
    }
  });
});
