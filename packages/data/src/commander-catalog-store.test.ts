import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { activateStagedCatalog } from "./catalog-activation.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { getActiveCommanderCatalogFactSnapshot, readActiveCommanderCatalogFacts } from "./commander-catalog-store.js";
import { openDatabase } from "./database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion, migrateDatabase, migrateSchema15Fixture } from "./migrations.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixturePath = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const temporaryDirectories: string[] = [];
const oracleId = "10000000-0000-4000-8000-000000000001";

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-tool-p2-02-3-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("P2-02.3 active Commander catalog fact storage", () => {
  it("keeps migrated legacy snapshots unavailable and enforces fact foreign keys", async () => {
    const directory = await temporaryDirectory();
    const connection = openDatabase(join(directory, "legacy.sqlite"));
    try {
      migrateSchema15Fixture(connection);
      connection.sqlite.exec(`
        DROP TABLE commander_rules_profile_heads;
        DROP TABLE commander_rules_profiles;
        DROP TABLE commander_catalog_facts;
        DROP TABLE commander_catalog_fact_snapshots;
        UPDATE app_metadata SET value = '13' WHERE key = 'schema_version';
        DELETE FROM __drizzle_migrations
        WHERE created_at IN (
          SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 2
        );
      `);
      connection.sqlite.exec(`
        INSERT INTO source_snapshots (
          id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status
        ) VALUES (
          '90000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards',
          '2026-09-24T00:00:00.000Z', 'known', NULL, '2026-09-24T01:00:00.000Z',
          '${"a".repeat(64)}', 'scryfall-card-object-v8', 'active'
        );
        INSERT INTO oracle_cards (
          oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
        ) VALUES (
          '${oracleId}', 'Legacy Fixture', 'normal', '[]', 1,
          '90000000-0000-4000-8000-000000000001'
        );
      `);

      expect(getSchemaVersion(connection)).toBe(13);
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);

      expect(getActiveCommanderCatalogFactSnapshot(connection)).toMatchObject({
        state: "unavailable",
        reason: "legacy-snapshot",
        snapshotId: "90000000-0000-4000-8000-000000000001",
      });
      expect(connection.sqlite.prepare("SELECT count(*) AS count FROM commander_catalog_facts").get()).toEqual({
        count: 0,
      });
      expect(() =>
        connection.sqlite
          .prepare(`
            INSERT INTO commander_catalog_fact_snapshots (
              source_snapshot_id, schema_version, fact_count
            ) VALUES ('missing-snapshot', 1, 0)
          `)
          .run(),
      ).toThrow(/foreign key/i);
      expect(connection.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      connection.close();
    }
  });

  it("stages, atomically activates, and reads one coherent projection snapshot", async () => {
    const directory = await temporaryDirectory();
    const staged = await stageFixture(directory, "first", (value) =>
      value.replaceAll('"color_identity":["W","B"],', '"color_identity":["W","B"],"mana_value":3,'),
    );
    expect(staged.report.commanderLegalityFacts).toBe(1);

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const activated = activateStagedCatalog(main, staged.path);
      expect(activated.commanderLegalityFacts).toBe(1);
      expect(getActiveCommanderCatalogFactSnapshot(main)).toEqual({
        state: "available",
        snapshotId: activated.snapshotId,
        provider: "scryfall",
        feed: "all_cards",
        sourceSchema: "scryfall-card-object-v11",
        schemaVersion: 1,
        factCount: 1,
      });

      const read = readActiveCommanderCatalogFacts(main, [oracleId, "10000000-0000-4000-8000-000000000099"]);
      expect(read).toMatchObject({
        state: "available",
        snapshotId: activated.snapshotId,
        unavailableOracleIds: ["10000000-0000-4000-8000-000000000099"],
      });
      if (read.state !== "available") throw new Error("Expected active Commander facts.");
      expect(read.projections).toHaveLength(1);
      expect(read.projections[0]).toMatchObject({
        oracleId,
        sourceSnapshotId: activated.snapshotId,
        englishName: "Fixture Dawn // Fixture Dusk",
        colorIdentity: { state: "known", value: ["W", "B"] },
      });
      expect(
        main.sqlite
          .prepare(`
            SELECT mana_value, mana_value_state, mana_value_reason
            FROM oracle_cards WHERE oracle_id = ?
          `)
          .get(oracleId),
      ).toEqual({ mana_value: 3, mana_value_state: "known", mana_value_reason: null });
      expect(main.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      main.close();
    }
  });

  it("uses complete v10 facts while leaving missing cards and older normalization versions unavailable", async () => {
    const directory = await temporaryDirectory();
    const staged = await stageFixture(directory, "v10");
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const { snapshotId } = activateStagedCatalog(main, staged.path);
      const setSourceSchema = main.sqlite.prepare("UPDATE source_snapshots SET source_schema = ? WHERE id = ?");
      setSourceSchema.run("scryfall-card-object-v10", snapshotId);
      const missingId = "10000000-0000-4000-8000-000000000099";
      expect(readActiveCommanderCatalogFacts(main, [oracleId, missingId])).toMatchObject({
        state: "available",
        snapshotId,
        projections: [{ oracleId }],
        unavailableOracleIds: [missingId],
      });

      setSourceSchema.run("scryfall-card-object-v9", snapshotId);
      expect(readActiveCommanderCatalogFacts(main, [oracleId])).toMatchObject({
        state: "unavailable",
        reason: "invalid-snapshot",
      });
    } finally {
      main.close();
    }
  });

  it("rejects invalid staged facts before switching away from the prior active snapshot", async () => {
    const directory = await temporaryDirectory();
    const firstStage = await stageFixture(directory, "first");
    const secondStage = await stageFixture(
      directory,
      "second",
      (value) => value.replace('"3.25"', '"3.26"'),
      "2026-09-25T02:00:00.000Z",
    );
    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      const first = activateStagedCatalog(main, firstStage.path);
      const corrupted = openDatabase(secondStage.path);
      try {
        corrupted.sqlite
          .prepare("UPDATE commander_catalog_facts SET facts_json = '{}' WHERE oracle_id = ?")
          .run(oracleId);
        corrupted.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        corrupted.close();
      }

      expect(() => activateStagedCatalog(main, secondStage.path)).toThrow();
      expect(getActiveCommanderCatalogFactSnapshot(main)).toMatchObject({
        state: "available",
        snapshotId: first.snapshotId,
      });
      const read = readActiveCommanderCatalogFacts(main, [oracleId]);
      expect(read).toMatchObject({ state: "available", snapshotId: first.snapshotId });
      expect(main.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      main.close();
    }
  });

  it("preserves the active fact snapshot through verified backup and restore", async () => {
    const directory = await temporaryDirectory();
    const staged = await stageFixture(directory, "first");
    const main = openDatabase(join(directory, "main.sqlite"));
    const backupPath = join(directory, "backup", "catalog.sqlite");
    const restoredPath = join(directory, "restored.sqlite");
    let snapshotId: string;
    try {
      migrateDatabase(main);
      snapshotId = activateStagedCatalog(main, staged.path).snapshotId;
      await createVerifiedBackup(main, backupPath);
      main.sqlite.prepare("UPDATE commander_catalog_facts SET facts_json = '{}' WHERE oracle_id = ?").run(oracleId);
      await restoreVerifiedBackup(backupPath, restoredPath);
    } finally {
      main.close();
    }

    const restored = openDatabase(restoredPath, { readonly: true, fileMustExist: true });
    try {
      const read = readActiveCommanderCatalogFacts(restored, [oracleId]);
      expect(read).toMatchObject({ state: "available", snapshotId });
      if (read.state !== "available") throw new Error("Expected restored Commander facts.");
      expect(read.projections[0]?.sourceSnapshotId).toBe(snapshotId);
      expect(restored.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      restored.close();
    }
  });
});

async function stageFixture(
  directory: string,
  name: string,
  transform: (value: string) => string = (value) => value,
  updatedAt = "2026-09-25T00:00:00.000Z",
) {
  const fixture = transform(await readFile(fixturePath, "utf8"));
  const compressed = await gzipAsync(fixture);
  const compressedPath = join(directory, `${name}.jsonl.gz`);
  const stagingPath = join(directory, `${name}.sqlite`);
  await writeFile(compressedPath, compressed);
  const report = await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: bulkItem(compressed.length, updatedAt),
  });
  return { path: stagingPath, report };
}

function bulkItem(compressedSize: number, updatedAt: string): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000002",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: updatedAt,
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}
