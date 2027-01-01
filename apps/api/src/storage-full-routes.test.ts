// The write routes that catch their own errors must still answer a full disk
// with the one 507 body, after their transaction rolled back.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogReadLease,
  type CatalogReadStore,
  type CatalogUserWritePlan,
  type CatalogWriteStore,
  type DatabaseConnection,
  COMMANDER_FACTS_SOURCE_SCHEMA,
  commanderRulesProfileArtifactSchema,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  migrateSchema15Fixture,
  normalizeScryfallCommanderCatalogFacts,
  openDatabase,
} from "@mtg-tool/data";
import { compareDeckBuildability, normalizeCatalogName } from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { withFullDisk } from "../../../packages/data/src/full-disk-fixture.js";
import type { ComparisonRunner } from "./comparison-runner.js";
import type { CommanderProfileDeps } from "./routes/commander-profile.js";
import { registerCommanderProfileRoutes } from "./routes/commander-profile.js";
import type { DecksDeps } from "./routes/decks.js";
import { registerDecksRoutes } from "./routes/decks.js";
import { registerNamedCollectionRoutes } from "./routes/named-collections.js";
import { STORAGE_FULL_RESPONSE } from "./routes/shared.js";

const comparisonRunner = {
  busy: false,
  async run(input: unknown) {
    return compareDeckBuildability(input);
  },
  cancel() {},
} as unknown as ComparisonRunner;

const apps: FastifyInstance[] = [];
const connections: DatabaseConnection[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const connection of connections.splice(0)) if (connection.sqlite.open) connection.close();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-storage-full-routes-"));
  directories.push(directory);
  return directory;
}

function rowCount(connection: DatabaseConnection, table: string): number {
  return connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
}

function rows(connection: DatabaseConnection, table: string) {
  return connection.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

/**
 * The page cap only fails a write that must grow the file. VACUUM removes the
 * free pages left by the schema, so a write into an empty table has to grow.
 */
function vacuum(connection: DatabaseConnection) {
  connection.sqlite.exec("VACUUM");
}

function isFullDisk(error: unknown): boolean {
  return (error as { code?: unknown }).code === "SQLITE_FULL";
}

/** Fill one table's page until only less than a short row fits there. */
function fillPage(insert: { run(...params: unknown[]): unknown }, values: (index: number) => unknown[]) {
  try {
    for (let index = 0; ; index += 1) insert.run(...values(index));
  } catch (error) {
    if (!isFullDisk(error)) throw error;
  }
}

// Deck save: the create catch maps a full disk before its existing 400.
describe("deck save on a full disk", () => {
  async function start() {
    const connection = openDatabase(join(await temporaryDirectory(), "decks.sqlite"));
    connections.push(connection);
    migrateSchema15Fixture(connection);
    const app = Fastify({ logger: false });
    apps.push(app);
    registerDecksRoutes(app, {
      catalog: connection,
      catalogForRequest: () => connection,
      comparisonRunner,
      now: () => new Date("2026-12-01T15:00:00.000Z"),
    } as unknown as DecksDeps);
    await app.ready();
    return { app, connection };
  }

  function deckState(connection: DatabaseConnection) {
    return {
      decks: rows(connection, "decks"),
      versions: rows(connection, "deck_versions"),
      heads: rows(connection, "deck_heads"),
    };
  }

  it("answers 507 for a deck create and keeps every deck row unchanged", async () => {
    const { app, connection } = await start();
    vacuum(connection);
    let before = deckState(connection);
    const response = await withFullDisk(connection.sqlite, () => {
      fillPage(connection.sqlite.prepare("INSERT INTO decks (id, created_at) VALUES (?, ?)"), (index) => [
        `f${index}`,
        "2026-12-01T15:00:00.000Z",
      ]);
      before = deckState(connection);
      return app.inject({ method: "POST", url: "/api/decks", payload: { title: "Disk full deck" } });
    });
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(deckState(connection)).toEqual(before);
  });
});

// Named collections: create, import apply and lot correction share sendNamedError.
describe("binder writes on a full disk", () => {
  const ids = {
    oracle: "10000000-0000-4000-8000-000000000001",
    printing: "20000000-0000-4000-8000-000000000011",
    otherPrinting: "20000000-0000-4000-8000-000000000012",
  } as const;
  const at = "2026-12-01T10:00:00.000Z";
  const collectionId = randomUUID();
  const namespace = `collection-${randomUUID()}`;
  const snapshotId = randomUUID();
  const lotId = randomUUID();

  async function start(seedBinder: boolean) {
    const path = join(await temporaryDirectory(), "store.sqlite");
    const setup = openDatabase(path);
    connections.push(setup);
    migrateDatabase(setup);
    setup.sqlite.pragma("recursive_triggers=ON");
    setup.sqlite.transaction(() => {
      setup.sqlite.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(setup.sqlite);
      installRegisteredDeckSchema(setup.sqlite);
      setup.sqlite.exec(`
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status) VALUES ('catalog', 'fixture', 'all_cards',
          '${at}', 'known', '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('${ids.oracle}', 'Fixture Card A', 'normal', '[]', 1, 'catalog');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
          VALUES ('${ids.printing}', '${ids.oracle}', 'known', 'Fixture Card A', 'tst', 'Test Set', '1', 'en',
            '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
            ('${ids.otherPrinting}', '${ids.oracle}', 'known', 'Fixture Card A', 'tst', 'Test Set', '2', 'en',
            '2026-01-01', 'known', 'rare', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES ('${ids.printing}', 'nonfoil'), ('${ids.otherPrinting}', 'nonfoil');
        INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
          VALUES ('${ids.oracle}', 'primary', -1, 'Fixture Card A', '${normalizeCatalogName("Fixture Card A")}', 'catalog');
      `);
      if (!seedBinder) return;
      setup.sqlite.exec(`
        INSERT INTO collection_sources VALUES ('${namespace}', 'import', '${at}', '${at}');
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
          VALUES ('batch-fixture', '${namespace}', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}', '${at}');
        INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
          VALUES ('batch-fixture', 1, '{}', 'matched', '{}');
        INSERT INTO collection_snapshots VALUES ('${snapshotId}', '${namespace}', NULL, 'batch-fixture',
          'import-replace', '${at}');
        INSERT INTO collection_source_heads VALUES ('${namespace}', '${snapshotId}');
        INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
          VALUES ('${collectionId}', '${namespace}', 'Alpha', 'alpha', '${at}', '${at}');
        INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
          source_namespace, import_batch_id, import_row_ordinal, acquired_at, created_at)
          VALUES ('${lotId}', '${ids.oracle}', '${ids.printing}', 'nonfoil', 'near_mint', 'en', 3, 'import',
            '${namespace}', 'batch-fixture', 1, '${at}', '${at}');
        INSERT INTO collection_snapshot_lots VALUES ('${snapshotId}', '${lotId}');
      `);
    })();
    vacuum(setup);
    setup.close();

    const user = openDatabase(path);
    connections.push(user);
    user.sqlite.pragma("foreign_keys=ON");
    user.sqlite.pragma("recursive_triggers=ON");
    const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    connections.push(catalog);
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    const app = Fastify({ logger: false });
    apps.push(app);
    registerNamedCollectionRoutes(app, {
      catalog,
      catalogForRequest: () => catalog,
      catalogReviewForRequest: () => ({
        version: 1,
        storeId: randomUUID(),
        generationId: randomUUID(),
        dependencySetId: "c".repeat(64),
        activationSequence: "1",
        referenceEpoch: "2",
        gateRevision: "0",
        sourceSnapshotId: randomUUID(),
      }),
      applyCatalogUserWrite: async <T>(_request: unknown, _review: unknown, plan: CatalogUserWritePlan<T>) =>
        user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
      now: () => new Date("2026-12-01T15:00:00.000Z"),
    });
    await app.ready();
    return { app, user };
  }

  function state(user: DatabaseConnection) {
    return {
      collections: rowCount(user, "named_collections"),
      sources: rowCount(user, "collection_sources"),
      snapshots: rowCount(user, "collection_snapshots"),
      heads: rowCount(user, "collection_source_heads"),
      lots: rowCount(user, "inventory_lots"),
      snapshotLots: rowCount(user, "collection_snapshot_lots"),
      batches: rowCount(user, "import_batches"),
      importRows: rowCount(user, "import_rows"),
    };
  }

  /** Fill the table the lot correction writes first, so its insert needs a new page. */
  function fillSnapshotPage(sqlite: DatabaseConnection["sqlite"]) {
    const insert = sqlite.prepare(`
      INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
      VALUES (?, ?, NULL, 'batch-fixture', 'import-replace', ?)
    `);
    try {
      for (;;) insert.run(randomUUID(), namespace, at);
    } catch (error) {
      if (!isFullDisk(error)) throw error;
    }
  }

  /** Fill the table the binder write inserts first, so that insert needs a new page. */
  function fillSourcePage(sqlite: DatabaseConnection["sqlite"]) {
    fillPage(
      sqlite.prepare(
        "INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at) VALUES (?, 'manual', ?, ?)",
      ),
      (index) => [`f${index}`, at, at],
    );
  }

  it("answers 507 for a binder create and keeps every binder row unchanged", async () => {
    const { app, user } = await start(false);
    let before = state(user);
    const response = await withFullDisk(user.sqlite, () => {
      fillSourcePage(user.sqlite);
      before = state(user);
      return app.inject({
        method: "POST",
        url: "/api/collection/named/collections",
        payload: { displayName: "Full Disk" },
      });
    });
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(state(user)).toEqual(before);
  });

  it("answers 507 for a binder import apply and keeps every import row unchanged", async () => {
    const { app, user } = await start(false);
    const csv = `quantity,name,scryfall_id\n2,Fixture Card A,${ids.printing}\n`;
    const preview = await app.inject({
      method: "POST",
      url: "/api/collection/named/import/preview",
      payload: { csv, destination: { kind: "new", name: "Imported Binder" }, format: "auto" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const reviewed = preview.json();
    let before = state(user);
    const response = await withFullDisk(user.sqlite, () => {
      fillSourcePage(user.sqlite);
      before = state(user);
      return app.inject({
        method: "POST",
        url: "/api/collection/named/import/apply",
        payload: {
          csv,
          destination: reviewed.destination,
          contentSha256: reviewed.preview.contentSha256,
          sourceContentSha256: reviewed.preview.sourceContentSha256,
          destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
          expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
          expectedCatalogReview: reviewed.expectedCatalogReview,
          format: "auto",
        },
      });
    });
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(state(user)).toEqual(before);
  });

  it("answers 507 for a lot correction and keeps every lot row unchanged", async () => {
    const { app, user } = await start(true);
    let before = state(user);
    const response = await withFullDisk(user.sqlite, () => {
      fillSnapshotPage(user.sqlite);
      before = state(user);
      return app.inject({
        method: "POST",
        url: `/api/collection/named/collections/${collectionId}/lots/${lotId}/correction`,
        payload: { printingId: ids.otherPrinting, finish: "nonfoil", expectedActiveSnapshotId: snapshotId },
      });
    });
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect(state(user)).toEqual(before);
  });

  it("keeps today's status and message for a non-disk lot correction failure", async () => {
    const { app } = await start(true);
    const response = await app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${collectionId}/lots/${lotId}/correction`,
      payload: { printingId: ids.otherPrinting, finish: "nonfoil", expectedActiveSnapshotId: randomUUID() },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({
      error: "This binder changed in another window. Reload it and try again.",
      code: "stale-source-head",
    });
  });
});

// Rules install: the automatic check installs a profile edition, and its catch
// maps a full disk before the generic 500.
describe("Commander rules install on a full disk", () => {
  const snapshotId = "10000000-0000-4000-8000-00000000000a";
  const oracleId = "20000000-0000-4000-8000-000000000001";
  const timestamp = "2026-09-25T12:00:00.000Z";
  const artifact = commanderRulesProfileArtifactSchema.parse({
    schemaVersion: 1,
    profileId: "commander-test-v1",
    format: "commander-paper-multiplayer",
    effectiveDate: "2026-09-25",
    updatePolicy: "new-profile-on-source-change",
    sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map(
      (kind, index) => ({
        kind,
        url: `https://magic.wizards.com/en/${kind}`,
        retrievedAt: timestamp,
        declaredEffectiveDate: "2026-09-25",
        contentSha256: String(index + 1).repeat(64),
      }),
    ),
    bannedEnglishNames: ["Banned One"],
    conditionalRestrictions: [],
  });

  async function start() {
    const path = join(await temporaryDirectory(), "store.sqlite");
    const user = openDatabase(path);
    connections.push(user);
    migrateDatabase(user);
    user.sqlite
      .prepare(
        "INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES (?, 'fixture', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')",
      )
      .run(snapshotId, timestamp, timestamp, "a".repeat(64));
    user.sqlite
      .prepare(
        "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, 1)",
      )
      .run(snapshotId);
    const factsSnapshotId = "30000000-0000-4000-8000-000000000001";
    user.sqlite
      .prepare(
        "INSERT INTO commander_fact_snapshots VALUES (?, 'scryfall', 'oracle_cards', ?, ?, ?, ?, 1, 1, 'active')",
      )
      .run(factsSnapshotId, timestamp, timestamp, "a".repeat(64), COMMANDER_FACTS_SOURCE_SCHEMA);
    const raw = JSON.parse(
      (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")).split(
        "\n",
      )[0]!,
    );
    const projection = normalizeScryfallCommanderCatalogFacts(
      {
        ...raw,
        ...raw.card_faces[0],
        oracle_id: oracleId,
        name: "Banned One",
        layout: "normal",
        card_faces: undefined,
      },
      {
        schemaVersion: 1,
        snapshotId: factsSnapshotId,
        provider: "scryfall",
        feed: "oracle_cards",
        providerUpdatedAt: { state: "known", value: timestamp },
        retrievedAt: timestamp,
        contentSha256: "a".repeat(64),
        sourceSchema: COMMANDER_FACTS_SOURCE_SCHEMA,
      },
    );
    if (!projection) throw new Error("Authored Commander facts projection is required");
    user.sqlite
      .prepare("INSERT INTO commander_facts VALUES (?, ?, ?, 1, ?)")
      .run(factsSnapshotId, oracleId, "Banned One", JSON.stringify(projection));
    user.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Banned One', 'normal', '[]', 1, ?)",
      )
      .run(oracleId, snapshotId);
    user.sqlite
      .prepare(
        "INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, ?)",
      )
      .run(snapshotId, oracleId, JSON.stringify({ oracleId, name: "Banned One" }));
    vacuum(user);
    const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    connections.push(catalog);
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    const lease: CatalogReadLease = {
      connection: catalog,
      storeId: "authored",
      generationId: "fixture",
      dependencySetId: "fixture",
      activationSequence: "1",
      referenceEpoch: "0",
      gateRevision: "0",
      sourceSnapshotId: snapshotId,
      retainedGenerationIds: ["fixture"],
      release() {},
    };
    const readStore: CatalogReadStore = { acquire: async () => lease };
    const writeStore: CatalogWriteStore = {
      async apply<T>(_lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T> {
        return user.sqlite.transaction(() => plan.apply(user)).immediate() as T;
      },
    };
    const app = Fastify({ logger: false });
    apps.push(app);
    registerCommanderProfileRoutes(app, {
      catalog,
      catalogForRequest: () => catalog,
      catalogReviewForRequest: () => ({
        version: 1,
        storeId: lease.storeId,
        generationId: lease.generationId,
        dependencySetId: lease.dependencySetId,
        activationSequence: lease.activationSequence,
        referenceEpoch: lease.referenceEpoch,
        gateRevision: lease.gateRevision,
        sourceSnapshotId: lease.sourceSnapshotId,
      }),
      applyCatalogUserWrite: async <T>(_request: unknown, _review: unknown, plan: CatalogUserWritePlan<T>) =>
        user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
      readStore,
      writeStore,
      artifact,
      now: () => new Date("2026-10-01T12:00:00.000Z"),
    } as unknown as CommanderProfileDeps);
    await app.ready();
    return { app, user };
  }

  it("answers 507 for a rules install and keeps every profile row unchanged", async () => {
    const { app, user } = await start();
    let before = { profiles: 0, activations: 0, heads: 0 };
    const response = await withFullDisk(user.sqlite, () => {
      fillPage(
        user.sqlite.prepare(
          "INSERT INTO commander_profile_activations (attempt_id, intent_json, committed_date, receipt) VALUES (?, '{}', '2000-01-01', 'applied')",
        ),
        (index) => [randomUUID()],
      );
      before = {
        profiles: rowCount(user, "commander_rules_profiles"),
        activations: rowCount(user, "commander_profile_activations"),
        heads: rowCount(user, "commander_rules_profile_heads"),
      };
      return app.inject({ method: "POST", url: "/api/commander-profile/check", payload: {} });
    });
    expect(response.statusCode, response.body).toBe(507);
    expect(response.json()).toEqual(STORAGE_FULL_RESPONSE);
    expect({
      profiles: rowCount(user, "commander_rules_profiles"),
      activations: rowCount(user, "commander_profile_activations"),
      heads: rowCount(user, "commander_rules_profile_heads"),
    }).toEqual(before);
  });
});
