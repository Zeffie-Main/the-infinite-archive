import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCatalogReadView } from "./catalog-read-view.js";
import { createFuzzyCanonicalNameLookup, normalizeCatalogName, resolveCatalogReference } from "./catalog-search.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { previewDeckFileImport } from "./deck-file-import.js";
import { migrateDatabase } from "./migrations.js";

const connections: DatabaseConnection[] = [];
const snapshot = "fuzzy-test-snapshot";
const catalogNames = Array.from({ length: 2_000 }, (_, index) => `Fixture Card ${String(index + 1).padStart(6, "0")}`);

afterEach(() => {
  connections.splice(0).forEach((connection) => connection.close());
});

function fixtureDatabase(): DatabaseConnection {
  const connection = openDatabase(":memory:");
  connections.push(connection);
  migrateDatabase(connection);
  connection.sqlite
    .prepare(
      `INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, 'fixture', 'all-cards', '2026-11-02T00:00:00.000Z', 'known', NULL,
        '2026-11-02T00:00:01.000Z', ?, 'fixture-v1', 'active')`,
    )
    .run(snapshot, "c".repeat(64));
  const insertOracle = connection.sqlite.prepare(
    "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
  );
  const insertAlias = connection.sqlite.prepare(
    "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, ?)",
  );
  const names = [...catalogNames, "Llanowar Elves", "Fixture Spell", "Fixture Sped", "Fog", "Opt", "Oat", "X"];
  connection.sqlite.transaction(() => {
    names.forEach((name, index) => {
      const oracleId = `50000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
      insertOracle.run(oracleId, name, snapshot);
      insertAlias.run(oracleId, name, name.toLocaleLowerCase("en-US"), snapshot);
    });
  })();
  return connection;
}

function countCatalogReads(connection: DatabaseConnection): () => number {
  let reads = 0;
  const originalPrepare = connection.sqlite.prepare.bind(connection.sqlite);
  connection.sqlite.prepare = ((sql: string) => {
    const statement = originalPrepare(sql);
    if (
      sql.includes("alias.normalized_name") &&
      sql.includes("alias.alias_kind = 'primary'") &&
      !sql.includes("normalized_name = ?")
    ) {
      const all = statement.all.bind(statement);
      statement.all = ((...params: unknown[]) => {
        reads++;
        return all(...params);
      }) as typeof statement.all;
    }
    return statement;
  }) as typeof connection.sqlite.prepare;
  return () => reads;
}

describe("fuzzy canonical name lookup", () => {
  it("keeps unique, ambiguous, none and normalization semantics", () => {
    const lookup = createFuzzyCanonicalNameLookup(fixtureDatabase());
    expect(lookup("Llanowar—Elvs").map((match) => match.canonicalName)).toEqual(["Llanowar Elves"]);
    expect(lookup("Fixture Spel")).toHaveLength(2);
    expect(lookup("Galactic Banana Dragon")).toEqual([]);
    expect(lookup("Foh").map((match) => match.canonicalName)).toEqual(["Fog"]);
    expect(lookup("Oit")).toHaveLength(2);
    expect(lookup("")).toEqual([]);
    expect(lookup(".")).toEqual([]);
    expect(lookup("1")).toEqual([]);
    expect(lookup("Y").map((match) => match.canonicalName)).toEqual(["X"]);
  });

  it("reads the active primary names once for many distinct misses", () => {
    const connection = fixtureDatabase();
    const lookup = createFuzzyCanonicalNameLookup(connection);
    const catalogReads = countCatalogReads(connection);
    const misses = Array.from({ length: 200 }, (_, index) => `Missing Card ${String(index + 1).padStart(6, "0")}`);
    for (const name of misses) expect(lookup(name)).toEqual([]);
    expect(catalogReads()).toBe(1);
  });

  it("shares that single name read across one preview's distinct unresolved lines", () => {
    const connection = fixtureDatabase();
    const catalogReads = countCatalogReads(connection);
    const misses = Array.from({ length: 200 }, (_, index) => `Missing Card ${String(index + 1).padStart(6, "0")}`);
    const preview = previewDeckFileImport(
      connection,
      misses.map((name) => `1 ${name}`).join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.summary.unresolvedRows).toBe(200);
    expect(catalogReads()).toBe(1);
  });

  it("adapts only active names on a split catalog and keeps exact retained fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "catalog-split-fuzzy-"));
    const activeSource = "split-active-source";
    const activePath = join(root, "active.sqlite");
    const historicalPath = join(root, "historical.sqlite");
    seedSplitComponent(
      activePath,
      [{ id: activeSource, status: "active" }],
      [{ oracleId: "10000000-0000-4000-8000-000000000001", name: "Llanowar Elves", sourceId: activeSource }],
    );
    seedSplitComponent(
      historicalPath,
      [
        { id: "legacy-source", status: "superseded" },
        { id: activeSource, status: "superseded" },
      ],
      [
        // A retained component can carry a row whose source is the active one;
        // exact keys still fall back to it, but a typo must not scan it.
        { oracleId: "10000000-0000-4000-8000-000000000010", name: "Only Old Fixture", sourceId: activeSource },
      ],
    );
    const mainPath = join(root, "user.sqlite");
    const main = openDatabase(mainPath);
    migrateDatabase(main);
    main.close();
    const user = openDatabase(mainPath, { readonly: true, fileMustExist: true });
    const view = createCatalogReadView(
      user.sqlite,
      [
        { generationId: "active", path: activePath, sourceSnapshotIds: [activeSource] },
        { generationId: "historical", path: historicalPath, sourceSnapshotIds: ["legacy-source"] },
      ],
      activeSource,
    );
    try {
      const lookup = createFuzzyCanonicalNameLookup(view);
      expect(lookup("Llanowar Elvs").map((match) => match.canonicalName)).toEqual(["Llanowar Elves"]);
      expect(lookup("Galactic Banana Dragon")).toEqual([]);
      expect(lookup("Only Old Fixtur")).toEqual([]);
      expect(resolveCatalogReference(view, { name: "Only Old Fixture" })).toMatchObject({
        state: "resolved",
        canonicalName: "Only Old Fixture",
      });
    } finally {
      view.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

function seedSplitComponent(
  path: string,
  sources: Array<{ id: string; status: string }>,
  cards: Array<{ oracleId: string; name: string; sourceId: string }>,
): void {
  const connection = openDatabase(path);
  try {
    migrateDatabase(connection);
    const insertSource = connection.sqlite.prepare(
      `INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, 'fixture', 'all-cards', '2026-11-07T00:00:00.000Z', 'known', NULL,
        '2026-11-07T00:00:01.000Z', ?, 'fixture-v1', ?)`,
    );
    for (const source of sources) insertSource.run(source.id, "c".repeat(64), source.status);
    const insertOracle = connection.sqlite.prepare(
      "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
    );
    const insertAlias = connection.sqlite.prepare(
      "INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES (?, 'primary', -1, ?, ?, ?)",
    );
    for (const card of cards) {
      insertOracle.run(card.oracleId, card.name, card.sourceId);
      insertAlias.run(card.oracleId, card.name, normalizeCatalogName(card.name), card.sourceId);
    }
  } finally {
    connection.close();
  }
}
