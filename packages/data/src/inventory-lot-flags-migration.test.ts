import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { CURRENT_SCHEMA_VERSION, DEFAULT_MIGRATIONS_FOLDER, getSchemaVersion, migrateDatabase } from "./migrations.js";

const at = "2026-12-01T10:00:00.000Z";
const lotColumns = `id, oracle_id, printing_id, finish, condition, language, quantity,
  source_kind, source_namespace, import_batch_id, import_row_ordinal,
  purchase_price_amount, purchase_price_currency, acquired_at, created_at`;

function migrateToSchemaBeforeFlags(connection: DatabaseConnection): void {
  const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 22);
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

async function previousStore(): Promise<{ directory: string; user: DatabaseConnection }> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-lot-flags-migration-"));
  const user = openDatabase(join(directory, "store.sqlite"));
  migrateToSchemaBeforeFlags(user);
  expect(getSchemaVersion(user)).toBe(21);
  user.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      retrieved_at, content_sha256, source_schema, status
    ) VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known',
      '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1, 'catalog');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
      language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version,
      source_snapshot_id
    ) VALUES ('20000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000001', 'known',
      'Fixture Card', 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known', 'common', 'known',
      '["paper"]', 1, 'catalog');
    INSERT INTO printing_finishes VALUES ('20000000-0000-4000-8000-000000000011', 'nonfoil');
    INSERT INTO collection_sources VALUES ('collection-flags', 'import', '${at}', '${at}');
    INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
      VALUES ('batch-flags', 'collection-flags', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}', '${at}');
    INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json) VALUES
      ('batch-flags', 1, '{"signed":"true","altered":"false","misprint":"TRUE"}', 'matched', '{}'),
      ('batch-flags', 2, '{"signed":"false","altered":"true","misprint":"false"}', 'matched', '{}'),
      ('batch-flags', 3, '{"quantity":"1"}', 'matched', '{}'),
      ('batch-flags', 4, '{"signed":"yes","altered":"","misprint":null}', 'matched', '{}');
    INSERT INTO collection_snapshots VALUES ('snapshot-flags', 'collection-flags', NULL, 'batch-flags', 'import-replace', '${at}');
    INSERT INTO collection_source_heads VALUES ('collection-flags', 'snapshot-flags');
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal,
      purchase_price_amount, purchase_price_currency, acquired_at, created_at
    ) VALUES
      ('lot-1', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011',
        'nonfoil', 'near_mint', 'en', 1, 'import', 'collection-flags', 'batch-flags', 1, NULL, NULL, NULL, '${at}'),
      ('lot-2', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011',
        'nonfoil', 'near_mint', 'en', 2, 'import', 'collection-flags', 'batch-flags', 2, '1.50', 'USD', NULL, '${at}'),
      ('lot-3', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011',
        'nonfoil', 'near_mint', 'en', 3, 'import', 'collection-flags', 'batch-flags', 3, NULL, NULL, NULL, '${at}'),
      ('lot-4', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011',
        'nonfoil', 'near_mint', 'en', 4, 'import', 'collection-flags', 'batch-flags', 4, NULL, NULL, NULL, '${at}'),
      ('lot-5', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000011',
        'nonfoil', 'near_mint', 'en', 5, 'manual', 'collection-flags', NULL, NULL, NULL, NULL, NULL, '${at}');
    INSERT INTO collection_snapshot_lots VALUES
      ('snapshot-flags', 'lot-1'), ('snapshot-flags', 'lot-2'), ('snapshot-flags', 'lot-3'),
      ('snapshot-flags', 'lot-4'), ('snapshot-flags', 'lot-5');
  `);
  return { directory, user };
}

function lotState(user: DatabaseConnection) {
  return {
    columns: user.sqlite.prepare(`SELECT ${lotColumns} FROM inventory_lots ORDER BY id`).all(),
    flags: user.sqlite.prepare("SELECT id, signed, altered, misprint FROM inventory_lots ORDER BY id").all(),
    count: user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get(),
  };
}

describe("inventory lot signed, altered and misprint migration", () => {
  it("backfills supplied flags from each import row, keeps absent or unreadable values unknown, and only adds columns", async () => {
    const { directory, user } = await previousStore();
    try {
      const before = user.sqlite.prepare(`SELECT ${lotColumns} FROM inventory_lots ORDER BY id`).all();
      const count = user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get();
      expect(migrateDatabase(user)).toBe(CURRENT_SCHEMA_VERSION);
      expect(getSchemaVersion(user)).toBe(CURRENT_SCHEMA_VERSION);
      expect(user.sqlite.prepare(`SELECT ${lotColumns} FROM inventory_lots ORDER BY id`).all()).toEqual(before);
      expect(user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get()).toBe(count);
      expect(lotState(user).flags).toEqual([
        { id: "lot-1", signed: 1, altered: 0, misprint: 1 },
        { id: "lot-2", signed: 0, altered: 1, misprint: 0 },
        { id: "lot-3", signed: null, altered: null, misprint: null },
        { id: "lot-4", signed: null, altered: null, misprint: null },
        { id: "lot-5", signed: null, altered: null, misprint: null },
      ]);
    } finally {
      user.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reruns as a no-op", async () => {
    const { directory, user } = await previousStore();
    try {
      migrateDatabase(user);
      const migrated = lotState(user);
      expect(migrateDatabase(user)).toBe(CURRENT_SCHEMA_VERSION);
      expect(lotState(user)).toEqual(migrated);
    } finally {
      user.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
