import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { CURRENT_SCHEMA_VERSION, DEFAULT_MIGRATIONS_FOLDER, getSchemaVersion, migrateDatabase } from "./migrations.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";
import { normalizeScryfallCard } from "./scryfall-normalize.js";

const gzipAsync = promisify(gzip);
const source = {
  schemaVersion: 1 as const,
  snapshotId: "90000000-0000-4000-8000-000000000001",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: { state: "known" as const, value: "2026-12-01T00:00:00.000Z" },
  retrievedAt: "2026-12-01T00:00:00.000Z",
  contentSha256: "a".repeat(64),
  sourceSchema: "scryfall-card-object-v7",
};
const oracleId = "90000000-0000-4000-8000-000000000003";
const imageUris = {
  small: "https://cards.scryfall.io/small/front/0/0/x.jpg",
  normal: "https://cards.scryfall.io/normal/front/0/0/x.jpg",
};
// A full Scryfall card object: promo/frame/border/full_art/variation are always present in the real feed.
const card = (suffix: string, fields: Record<string, unknown>) => ({
  object: "card",
  id: `90000000-0000-4000-8000-0000000001${suffix}`,
  oracle_id: oracleId,
  name: "Fixture Card",
  layout: "normal",
  color_identity: ["G"],
  image_status: "highres_scan",
  image_uris: imageUris,
  set: "tst",
  set_name: "Flag Fixture Set",
  collector_number: suffix,
  lang: "en",
  released_at: "2026-12-01",
  rarity: "common",
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: {},
  frame: "2015",
  promo: false,
  full_art: false,
  border_color: "black",
  variation: false,
  set_type: "expansion",
  ...fields,
});

const known = <T>(value: T) => ({ state: "known", value });
const unknown = { state: "unknown", reason: "not-in-source" };

describe("Scryfall printing flag normalization", () => {
  it.each([
    [
      "plain",
      card("01", {}),
      {
        promo: known(false),
        promoTypes: known([]),
        fullArt: known(false),
        borderColor: known("black"),
        frameEffects: known([]),
        setType: known("expansion"),
        variation: known(false),
      },
    ],
    [
      "promo",
      card("02", { promo: true, promo_types: ["prerelease", "datestamped"], set_type: "promo" }),
      { promo: known(true), promoTypes: known(["prerelease", "datestamped"]), setType: known("promo") },
    ],
    ["full-art", card("03", { full_art: true }), { fullArt: known(true) }],
    ["borderless", card("04", { border_color: "borderless" }), { borderColor: known("borderless") }],
    ["showcase", card("05", { frame_effects: ["showcase"] }), { frameEffects: known(["showcase"]) }],
    [
      "Secret Lair",
      card("06", { set: "sld", set_type: "box", promo_types: ["boosterfun"], variation: true, full_art: true }),
      { setType: known("box"), promoTypes: known(["boosterfun"]), variation: known(true), fullArt: known(true) },
    ],
  ])("keeps the %s printing's flags", (_name, raw, expected) => {
    const { printing } = normalizeScryfallCard(raw, source);
    expect(printing.flags).toMatchObject(expected);
  });

  it("stores every flag a Scryfall row omits as unknown, never false or empty", () => {
    const { printing } = normalizeScryfallCard(
      {
        ...card("07", {}),
        promo: undefined,
        full_art: undefined,
        border_color: undefined,
        frame: undefined,
        variation: undefined,
        set_type: undefined,
      },
      source,
    );
    expect(printing.flags).toEqual({
      promo: unknown,
      promoTypes: unknown,
      fullArt: unknown,
      borderColor: unknown,
      frameEffects: unknown,
      setType: unknown,
      variation: unknown,
    });
  });
});

const directories: string[] = [];
async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "mtg-printing-flags-"));
  directories.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("printing flags through staging and activation", () => {
  it("fills the flag columns, with NULL for a flag the row omits", async () => {
    const directory = await temporaryDirectory();
    const rows = [
      card("11", {
        promo: true,
        promo_types: ["prerelease"],
        full_art: true,
        frame_effects: ["showcase"],
        set_type: "promo",
      }),
      { ...card("12", {}), promo: undefined, border_color: undefined, set_type: undefined },
    ];
    const compressed = await gzipAsync(rows.map((row) => JSON.stringify(row)).join("\n"));
    const compressedPath = join(directory, "all-cards.jsonl.gz");
    const stagingPath = join(directory, "catalog-staging.sqlite");
    await writeFile(compressedPath, compressed);
    const bulkItem: ScryfallBulkItem = {
      id: "40000000-0000-4000-8000-000000000002",
      type: "all_cards",
      name: "Synthetic All Cards",
      updated_at: "2026-12-01T00:00:00.000Z",
      jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
      compressed_size: compressed.length,
    };
    await stageScryfallCatalog({
      compressedFilePath: compressedPath,
      compressedSha256: createHash("sha256").update(compressed).digest("hex"),
      stagingDatabasePath: stagingPath,
      bulkItem,
      retrievedAt: "2026-12-01T00:01:00.000Z",
    });

    const main = openDatabase(join(directory, "main.sqlite"));
    try {
      migrateDatabase(main);
      activateStagedCatalog(main, stagingPath);
      expect(
        main.sqlite
          .prepare(
            `SELECT collector_number, promo, promo_types_json, full_art, border_color,
              frame_effects_json, set_type, variation FROM printings ORDER BY collector_number`,
          )
          .all(),
      ).toEqual([
        {
          collector_number: "11",
          promo: 1,
          promo_types_json: '["prerelease"]',
          full_art: 1,
          border_color: "black",
          frame_effects_json: '["showcase"]',
          set_type: "promo",
          variation: 0,
        },
        {
          collector_number: "12",
          promo: null,
          promo_types_json: null,
          full_art: 0,
          border_color: null,
          frame_effects_json: "[]",
          set_type: null,
          variation: 0,
        },
      ]);
    } finally {
      main.close();
    }
  });
});

describe("printing flags migration", () => {
  function storeBeforeFlags(path: string): DatabaseConnection {
    const connection = openDatabase(path);
    const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 24);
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
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status)
      VALUES ('catalog', 'fixture', 'all-cards', '2026-12-01T00:00:00.000Z', 'known',
        '2026-12-01T00:00:00.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active');
      INSERT INTO printings (printing_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
      VALUES ('20000000-0000-4000-8000-000000000011', 'unknown', 'not-in-source', 'Old Row', 'tst',
        'Test Set', '1', 'en', '2026-01-01', 'known', '["paper"]', 1, 'catalog');
    `);
    return connection;
  }
  const flagColumns = "promo, promo_types_json, full_art, border_color, frame_effects_json, set_type, variation";

  // Both migrations here use the repo's real previous-store shape: schema 23 with a printing already stored.
  it("adds the columns empty-unknown and keeps existing rows", async () => {
    const directory = await temporaryDirectory();
    const connection = storeBeforeFlags(join(directory, "store.sqlite"));
    try {
      expect(getSchemaVersion(connection)).toBe(23);
      expect(migrateDatabase(connection)).toBe(CURRENT_SCHEMA_VERSION);
      expect(connection.sqlite.prepare(`SELECT name, ${flagColumns} FROM printings`).all()).toEqual([
        {
          name: "Old Row",
          promo: null,
          promo_types_json: null,
          full_art: null,
          border_color: null,
          frame_effects_json: null,
          set_type: null,
          variation: null,
        },
      ]);
    } finally {
      connection.close();
    }
  });

  it("rolls back whole when the migration fails, and restores from a pre-migration copy", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "store.sqlite");
    const connection = storeBeforeFlags(path);
    try {
      const copyPath = join(directory, "pre-migration.sqlite");
      connection.sqlite.exec(`VACUUM INTO '${copyPath.replaceAll("'", "''")}'`);

      // A migrations folder whose flags migration ends in a failing statement.
      const brokenFolder = join(directory, "drizzle");
      await cp(DEFAULT_MIGRATIONS_FOLDER, brokenFolder, { recursive: true });
      const file = (await readdir(brokenFolder)).find((name) => name.includes("_printing_flags"));
      const sqlPath = join(brokenFolder, file ?? "missing");
      await writeFile(
        sqlPath,
        `${await readFile(sqlPath, "utf8")}\n--> statement-breakpoint\nSELECT * FROM no_such_table;`,
      );
      expect(() => migrateDatabase(connection, { migrationsFolder: brokenFolder })).toThrow();
      expect(getSchemaVersion(connection)).toBe(23);
      expect(() => connection.sqlite.prepare("SELECT promo FROM printings").get()).toThrow(/no such column/);
      connection.close();

      // Restore path: the pre-migration copy is a usable schema-23 store that migrates cleanly.
      const restored = openDatabase(copyPath);
      try {
        expect(getSchemaVersion(restored)).toBe(23);
        expect(restored.sqlite.prepare("SELECT count(*) FROM printings").pluck().get()).toBe(1);
        expect(migrateDatabase(restored)).toBe(CURRENT_SCHEMA_VERSION);
      } finally {
        restored.close();
      }
    } finally {
      if (connection.sqlite.open) connection.close();
    }
  });
});
