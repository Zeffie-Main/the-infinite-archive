import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogReadLease,
  type CatalogReadStore,
  type CatalogUserWritePlan,
  type CatalogWriteStore,
  commanderRulesProfileArtifactSchema,
  createDeck,
  migrateDatabase,
  openDatabase,
  readActiveCommanderRulesProfileArtifact,
  sha256File,
} from "@mtg-tool/data";
import {
  type CommanderCatalogLegalityProjection,
  commanderCatalogLegalityProjectionSchema,
  commanderDeckLegalityResponseSchema,
  commanderProfileCheckResponseSchema,
  commanderProfileSetupStatusSchema,
  type DeckDocument,
  type DeckVersion,
  deckVersionSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";

process.env.SQLITE_USE_URI = "1";

const snapshotId = "10000000-0000-4000-8000-000000000101";
const ids = {
  oldBanned: "20000000-0000-4000-8000-000000000101",
  newBanned: "20000000-0000-4000-8000-000000000102",
  legalCommander: "20000000-0000-4000-8000-000000000103",
  plains: "20000000-0000-4000-8000-000000000104",
  oldDeck: "30000000-0000-4000-8000-000000000101",
  newDeck: "30000000-0000-4000-8000-000000000102",
  oldVersion: "40000000-0000-4000-8000-000000000101",
  newVersion: "40000000-0000-4000-8000-000000000102",
} as const;
const timestamp = "2026-09-25T12:00:00.000Z";
const now = () => new Date("2027-01-05T12:00:00.000Z");
const host = "127.0.0.1:4310";
const known = <T>(value: T) => ({ state: "known" as const, value });
const notApplicable = { state: "unknown" as const, reason: "not-applicable" as const };
const unknownPreference = { state: "unknown" as const, reason: "not-provided" as const };

const apps: FastifyInstance[] = [];
const roots: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const originalForgeHome = process.env.FORGE_HOME;

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
  if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
  else process.env.FORGE_HOME = originalForgeHome;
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
    sourceSnapshotId: snapshotId,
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
    colorIdentity: known(["W"]),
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
  projection(ids.oldBanned, "Old Banned", "Legendary Creature — Human"),
  projection(ids.newBanned, "New Banned", "Legendary Creature — Human"),
  projection(ids.legalCommander, "Legal Commander", "Legendary Creature — Human"),
  projection(ids.plains, "Plains", "Basic Land — Plains"),
];

const cards = [
  { oracle_id: ids.oldBanned, name: "Old Banned", legalities: { commander: "legal" }, game_changer: null },
  { oracle_id: ids.newBanned, name: "New Banned", legalities: { commander: "banned" }, game_changer: false },
  { oracle_id: ids.legalCommander, name: "Legal Commander", legalities: { commander: "legal" }, game_changer: true },
  { oracle_id: ids.plains, name: "Plains", legalities: { commander: "legal" }, game_changer: null },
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
        entryId: "50000000-0000-4000-8000-000000000101",
        board: "commander",
        quantity: 1,
        name: commanderName,
        identity: { state: "known", oracleId: commanderId },
        printing: { state: "unlocked" },
      },
      {
        entryId: "50000000-0000-4000-8000-000000000102",
        board: "mainboard",
        quantity: 99,
        name: "Plains",
        identity: { state: "known", oracleId: ids.plains },
        printing: { state: "unlocked" },
      },
    ],
  });
}

function seedDatabase(path: string): void {
  const connection = openDatabase(path);
  try {
    migrateDatabase(connection);
    connection.sqlite
      .prepare(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (?, 'scryfall', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')
    `)
      .run(snapshotId, timestamp, timestamp, "a".repeat(64));
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, ?)",
      )
      .run(snapshotId, projections.length);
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
    for (const facts of projections) {
      insertCard.run(facts.oracleId, facts.englishName, snapshotId);
      insertFacts.run(snapshotId, facts.oracleId, JSON.stringify(facts));
    }
    const decks: DeckDocument[] = [
      {
        schemaVersion: 1,
        deckId: ids.oldDeck,
        createdAt: timestamp,
        version: deckVersion(ids.oldVersion, ids.oldBanned, "Old Banned"),
      },
      {
        schemaVersion: 1,
        deckId: ids.newDeck,
        createdAt: timestamp,
        version: deckVersion(ids.newVersion, ids.newBanned, "New Banned"),
      },
    ];
    for (const document of decks) createDeck(connection, document);
  } finally {
    connection.close();
  }
}

function setupStores(path: string, activeSnapshot: { id: string }) {
  const writerConnection = openDatabase(path);
  cleanups.push(() => writerConnection.close());
  const reader: CatalogReadStore = {
    async acquire(): Promise<CatalogReadLease> {
      const connection = openDatabase(path, { readonly: true, fileMustExist: true });
      Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
      connection.sqlite.exec("BEGIN");
      let released = false;
      return {
        connection,
        storeId: "authored",
        generationId: "fixture",
        dependencySetId: "fixture",
        activationSequence: "1",
        referenceEpoch: "0",
        gateRevision: "0",
        sourceSnapshotId: activeSnapshot.id,
        retainedGenerationIds: ["fixture"],
        release() {
          if (released) return;
          released = true;
          try {
            connection.sqlite.exec("ROLLBACK");
          } finally {
            connection.close();
          }
        },
      };
    },
  };
  const writer: CatalogWriteStore = {
    async apply<T>(_lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T> {
      return writerConnection.sqlite.transaction(() => plan.apply(writerConnection)).immediate() as T;
    },
  };
  return { reader, writer, writerConnection };
}

const bundledArtifact = commanderRulesProfileArtifactSchema.parse({
  schemaVersion: 1,
  profileId: "commander-card-update-fixture-v1",
  format: "commander-paper-multiplayer",
  effectiveDate: "2026-09-25",
  updatePolicy: "new-profile-on-source-change",
  sources: (["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"] as const).map(
    (kind, index) => ({
      kind,
      url: `https://rules.example.test/${kind}`,
      retrievedAt: timestamp,
      declaredEffectiveDate: "2026-09-25",
      contentSha256: String(index + 1).repeat(64),
    }),
  ),
  bannedEnglishNames: ["Old Banned"],
  conditionalRestrictions: [],
});

async function setupHarness() {
  const root = await mkdtemp(join(tmpdir(), "mtg-commander-card-update-"));
  roots.push(root);
  process.env.FORGE_HOME = join(root, "forge");
  const path = join(root, "catalog.sqlite");
  seedDatabase(path);
  const activeSnapshot = { id: snapshotId };
  const stores = setupStores(path, activeSnapshot);
  const deckKitCardDataDir = join(root, "deck-kit");
  const create = async () => {
    const app = await buildApp({
      serveWeb: false,
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      catalogMaintenanceStore: {
        status: async () => ({ active: null }),
        refresh: async () => ({ snapshotId: activeSnapshot.id, reusedActiveSnapshot: false }),
      } as never,
      backupDirectory: join(root, "backups"),
      commanderRulesProfileArtifact: bundledArtifact,
      deckKitCardDataDir,
      now,
    });
    apps.push(app);
    const { writeToken } = (await app.inject({ url: "/api/health", headers: { host } })).json();
    const headers = {
      host,
      origin: `http://${host}`,
      "content-type": "application/json",
      "x-mtg-tool-write-token": writeToken as string,
    };
    return { app, headers };
  };
  const status = async (app: FastifyInstance) =>
    commanderProfileSetupStatusSchema.parse(
      (await app.inject({ url: "/api/commander-profile/status", headers: { host } })).json(),
    );
  const readArtifact = () => readActiveCommanderRulesProfileArtifact(stores.writerConnection);
  const legality = async (app: FastifyInstance, deckId: string) => {
    const response = await app.inject({ url: `/api/decks/${deckId}/legality`, headers: { host } });
    expect(response.statusCode, response.body).toBe(200);
    return commanderDeckLegalityResponseSchema.parse(response.json());
  };
  const check = async (app: FastifyInstance, headers: Record<string, string>) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/commander-profile/check",
      headers,
      payload: {},
    });
    return { response, body: commanderProfileCheckResponseSchema.parse(response.json()) };
  };
  const refresh = async (app: FastifyInstance, headers: Record<string, string>) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/catalog/refresh",
      headers,
      payload: {},
    });
    expect(response.statusCode, response.body).toBe(202);
    let refreshState: { state: string; deckData?: { state: string } } = { state: "running" };
    await vi.waitFor(
      async () => {
        const statusResponse = await app.inject({ url: "/api/catalog/status", headers: { host } });
        refreshState = statusResponse.json().refresh;
        expect(refreshState.state).not.toBe("running");
      },
      { timeout: 10_000 },
    );
    return refreshState;
  };
  /** A card update that replaces the catalog version but carries the same Commander facts. */
  const replaceCatalogVersion = (id: string) => {
    const { sqlite } = stores.writerConnection;
    sqlite.transaction(() => {
      sqlite.prepare("UPDATE source_snapshots SET status = 'superseded' WHERE id = ?").run(activeSnapshot.id);
      sqlite
        .prepare(`
        INSERT INTO source_snapshots (
          id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status
        ) VALUES (?, 'scryfall', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')
      `)
        .run(id, timestamp, timestamp, "b".repeat(64));
      sqlite
        .prepare(
          "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, ?)",
        )
        .run(id, projections.length);
      sqlite
        .prepare(`
        INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json)
        SELECT ?, oracle_id, schema_version, replace(facts_json, ?, ?)
        FROM commander_catalog_facts WHERE source_snapshot_id = ?
      `)
        .run(id, activeSnapshot.id, id, activeSnapshot.id);
      sqlite.prepare("UPDATE oracle_cards SET source_snapshot_id = ?").run(id);
    })();
    activeSnapshot.id = id;
  };
  return {
    deckKitCardDataDir,
    create,
    status,
    readArtifact,
    legality,
    check,
    refresh,
    replaceCatalogVersion,
    stores,
  };
}

function stubCardFetch(contents: unknown[], options: { cardsStatus?: number; updatedAt?: string } = {}) {
  const bulkUrl = "https://api.scryfall.com/bulk-data";
  const downloadUrl = "https://fixture.test/oracle-cards.json";
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === bulkUrl)
      return Response.json({
        data: [
          {
            type: "oracle_cards",
            download_uri: downloadUrl,
            updated_at: options.updatedAt ?? "2026-12-22T00:00:00Z",
          },
        ],
      });
    if (url === downloadUrl)
      return (options.cardsStatus ?? 200) === 200
        ? new Response(`${contents.map((card) => JSON.stringify(card)).join("\n")}\n`, {
            headers: { "content-type": "application/json" },
          })
        : new Response(null, { status: options.cardsStatus ?? 500 });
    return new Response(null, { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Commander profile card-data updates", () => {
  it("installs a changed list after a card update without a click, follows it in deck checks, and treats the same list as a no-op", async () => {
    const harness = await setupHarness();
    const { app, headers } = await harness.create();

    const initial = await harness.check(app, headers);
    expect(initial.response.statusCode, initial.response.body).toBe(200);
    expect(initial.body.outcome).toBe("applied");
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-09-25");
    expect(harness.readArtifact()?.bannedEnglishNames).toEqual(["Old Banned"]);

    expect(await harness.legality(app, ids.oldDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "illegal" },
    });
    expect(await harness.legality(app, ids.newDeck)).toMatchObject({ state: "evaluated", result: { state: "legal" } });

    stubCardFetch(cards);
    const refreshState = await harness.refresh(app, headers);
    expect(refreshState).toMatchObject({ state: "succeeded", deckData: { state: "done" } });

    const afterUpdate = await harness.status(app);
    expect(afterUpdate.active).toMatchObject({
      effectiveDate: "2026-12-22",
      bannedCardCount: 1,
      sources: [
        expect.objectContaining({
          kind: "scryfall-oracle-cards",
          declaredEffectiveDate: "2026-12-22",
          contentSha256: await sha256File(join(harness.deckKitCardDataDir, "cards.json")),
        }),
      ],
    });
    expect(harness.readArtifact()).toMatchObject({
      bannedEnglishNames: ["New Banned"],
      gameChangerEnglishNames: ["Legal Commander"],
    });
    expect(await harness.legality(app, ids.oldDeck)).toMatchObject({ state: "evaluated", result: { state: "legal" } });
    expect(await harness.legality(app, ids.newDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "illegal" },
    });

    const profilesBefore = harness.stores.writerConnection.sqlite
      .prepare("SELECT count(*) AS count FROM commander_rules_profiles")
      .get();
    stubCardFetch(cards);
    const secondRefresh = await harness.refresh(app, headers);
    expect(secondRefresh.state).toBe("succeeded");
    expect((await harness.status(app)).activation?.outcome).toBe("no-op");
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-12-22");
    expect(
      harness.stores.writerConnection.sqlite.prepare("SELECT count(*) AS count FROM commander_rules_profiles").get(),
    ).toEqual(profilesBefore);
  });

  it("follows a new card version when the list did not change and the store has no separate facts", async () => {
    const harness = await setupHarness();
    const { app, headers } = await harness.create();
    stubCardFetch(cards);
    expect((await harness.refresh(app, headers)).state).toBe("succeeded");
    const before = (await harness.status(app)).active;
    expect(before).toMatchObject({ catalogSourceSnapshotId: snapshotId, factsSourceSnapshotId: null });

    const nextSnapshotId = "10000000-0000-4000-8000-000000000102";
    harness.replaceCatalogVersion(nextSnapshotId);
    expect((await harness.status(app)).activation?.advanceAvailable).toBe(true);
    stubCardFetch(cards);
    expect((await harness.refresh(app, headers)).state).toBe("succeeded");

    const after = await harness.status(app);
    expect(after.active).toMatchObject({
      catalogSourceSnapshotId: nextSnapshotId,
      factsSourceSnapshotId: null,
      effectiveDate: "2026-12-22",
      sources: before?.sources,
    });
    expect(after.activation).toMatchObject({ reason: null, advanceAvailable: false });
    expect(harness.readArtifact()?.bannedEnglishNames).toEqual(["New Banned"]);
    expect(await harness.legality(app, ids.newDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "illegal" },
    });

    stubCardFetch(cards);
    expect((await harness.refresh(app, headers)).state).toBe("succeeded");
    expect((await harness.status(app)).activation?.outcome).toBe("no-op");
  });

  it("keeps the old list on a failed card file fetch and on a damaged card file", async () => {
    const harness = await setupHarness();
    const { app, headers } = await harness.create();
    await harness.check(app, headers);
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-09-25");

    stubCardFetch(cards, { cardsStatus: 500 });
    const failedFetch = await harness.refresh(app, headers);
    expect(failedFetch).toMatchObject({
      state: "succeeded",
      deckData: { state: "done" },
    });
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-09-25");
    expect(harness.readArtifact()?.bannedEnglishNames).toEqual(["Old Banned"]);
    expect(await harness.legality(app, ids.oldDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "illegal" },
    });

    stubCardFetch(cards);
    expect((await harness.refresh(app, headers)).state).toBe("succeeded");
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-12-22");
    const profilesBefore = harness.stores.writerConnection.sqlite
      .prepare("SELECT count(*) AS count FROM commander_rules_profiles")
      .get();

    await writeFile(join(harness.deckKitCardDataDir, "cards.json"), "{ not json");
    const damaged = await harness.check(app, headers);
    expect(damaged.response.statusCode, damaged.response.body).toBe(200);
    expect(damaged.body).toMatchObject({ outcome: "failed", reason: "scryfall-archive-invalid" });
    expect((await harness.status(app)).active?.effectiveDate).toBe("2026-12-22");
    expect(harness.readArtifact()?.bannedEnglishNames).toEqual(["New Banned"]);
    expect(
      harness.stores.writerConnection.sqlite.prepare("SELECT count(*) AS count FROM commander_rules_profiles").get(),
    ).toEqual(profilesBefore);
  });

  it("does not read the card file on app open and keeps the newer dated list over the older bundled one", async () => {
    const harness = await setupHarness();
    const first = await harness.create();
    await harness.check(first.app, first.headers);
    stubCardFetch(cards);
    expect((await harness.refresh(first.app, first.headers)).state).toBe("succeeded");
    expect((await harness.status(first.app)).active?.effectiveDate).toBe("2026-12-22");
    await first.app.close();
    apps.splice(apps.indexOf(first.app), 1);

    await writeFile(
      join(harness.deckKitCardDataDir, "cards.json"),
      JSON.stringify(
        cards.map((card) => ({ ...card, legalities: { commander: card.name === "Old Banned" ? "banned" : "legal" } })),
      ),
    );
    await writeFile(
      join(harness.deckKitCardDataDir, "meta.json"),
      JSON.stringify({ updated_at: "2026-12-30T00:00:00.000Z", fetched_at: "2026-12-30T12:00:00.000Z" }),
    );

    const reopened = await harness.create();
    await reopened.app.listen({ host: "127.0.0.1", port: 0 });
    let openedStatus = await harness.status(reopened.app);
    await vi.waitFor(
      async () => {
        openedStatus = await harness.status(reopened.app);
        expect(openedStatus.activation?.lastCheckedAt).toBeTruthy();
      },
      { timeout: 10_000 },
    );
    expect(openedStatus.activation?.outcome).toBe("older");
    expect(openedStatus.active?.effectiveDate).toBe("2026-12-22");
    expect(harness.readArtifact()?.bannedEnglishNames).toEqual(["New Banned"]);
    expect(await harness.legality(reopened.app, ids.oldDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "legal" },
    });
    expect(await harness.legality(reopened.app, ids.newDeck)).toMatchObject({
      state: "evaluated",
      result: { state: "illegal" },
    });
  });
});
