import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNamedCollectionFixture } from "../scripts/named-collection-api-fixture.js";
import type { CatalogReadLease } from "./catalog-read-store.js";
import type { CatalogUserWritePlan } from "./catalog-user-writes.js";
import {
  activateCommanderProfile,
  CommanderProfileSetupError,
  prepareCommanderProfileAdvanceUserWrite,
  readCommanderProfileSetupStatus,
  reconcileCommanderProfileActivation,
  reviewCommanderProfileAdvance,
} from "./commander-profile-setup.js";
import {
  commanderRulesProfileArtifactSchema,
  getActiveCommanderRulesProfile,
  installCommanderRulesProfile,
  readActiveCommanderRulesProfileArtifact,
} from "./commander-rules-profile-store.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { standardPaperArtifact } from "./rules-profile-format-fixture.js";

it("reads the Commander profile status from the named-collection fixture", async () => {
  const fixture = await createNamedCollectionFixture();
  try {
    await fixture.withLease((lease) => {
      const snapshotId = lease.connection.sqlite
        .prepare("SELECT catalog_source_snapshot_id FROM commander_rules_profiles WHERE profile_id='fixture-profile'")
        .pluck()
        .get();
      const status = readCommanderProfileSetupStatus(lease.connection, {
        artifact: undefined,
        catalogSourceSnapshotId: snapshotId,
      });
      expect(status).toMatchObject({
        state: "unavailable",
        reason: "candidate-unavailable",
        installed: { profile: { profileId: "fixture-profile" } },
      });
    });
  } finally {
    await fixture.dispose();
  }
}, 120_000);

describe("Commander profile setup unavailable state", () => {
  const connections: ReturnType<typeof openDatabase>[] = [];
  afterEach(() => {
    for (const connection of connections.splice(0)) connection.close();
  });
  const db = () => {
    const connection = openDatabase(":memory:");
    connections.push(connection);
    return connection;
  };
  const input = { artifact: undefined, catalogSourceSnapshotId: "10000000-0000-4000-8000-000000000001" };
  it("reports absent profile storage without fabricating a candidate", () => {
    const status = readCommanderProfileSetupStatus(db(), input);
    expect(status).toMatchObject({
      state: "unavailable",
      reason: "schema-unavailable",
      ready: false,
      installed: null,
      expectedProfileHead: null,
      artifactSha256: null,
    });
    expect(Object.isFrozen(status)).toBe(true);
  });
  it("refuses a partial schema rather than treating it as empty storage", () => {
    const connection = db();
    connection.sqlite.exec("CREATE TABLE commander_rules_profiles(profile_id TEXT)");
    expect(() => readCommanderProfileSetupStatus(connection, input)).toThrow(CommanderProfileSetupError);
  });
  it("checks malformed raw head before missing trusted candidate", () => {
    const connection = db();
    connection.sqlite.exec(
      "CREATE TABLE commander_rules_profiles(profile_id TEXT); CREATE TABLE commander_rules_profile_heads(format TEXT,profile_id TEXT,updated_at TEXT); INSERT INTO commander_rules_profile_heads VALUES('commander-paper-multiplayer','historical','')",
    );
    expect(() => readCommanderProfileSetupStatus(connection, input)).toThrow(
      expect.objectContaining({ code: "malformed-stored-profile", status: 500 }),
    );
  });
  it("preserves a date-only raw head then fails closed on its missing profile", () => {
    const connection = db();
    connection.sqlite.exec(
      "CREATE TABLE commander_rules_profiles(profile_id TEXT); CREATE TABLE commander_rules_profile_heads(format TEXT,profile_id TEXT,updated_at TEXT); INSERT INTO commander_rules_profile_heads VALUES('commander-paper-multiplayer','historical','2026-09-28')",
    );
    expect(() => readCommanderProfileSetupStatus(connection, input)).toThrow(
      expect.objectContaining({
        code: "malformed-stored-profile",
        status: 500,
        cause: expect.objectContaining({ message: "Head references a missing profile." }),
      }),
    );
  });
});

describe("Commander profile advance to a refreshed catalog", () => {
  const snapshotA = "10000000-0000-4000-8000-00000000000a";
  const snapshotB = "10000000-0000-4000-8000-00000000000b";
  const timestamp = "2026-09-25T12:00:00.000Z";
  const bannedId = "20000000-0000-4000-8000-000000000001";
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
  const connections: ReturnType<typeof openDatabase>[] = [];
  const directories: string[] = [];
  afterEach(() => {
    for (const connection of connections.splice(0)) connection.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  // The guarded catalog view is a readonly connection to the same file as the writer.
  const catalogView = (path: string) => {
    const view = openDatabase(path, { readonly: true, fileMustExist: true });
    connections.push(view);
    Object.defineProperty(view, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    return view;
  };

  function pinnedToA(install = true) {
    const directory = mkdtempSync(join(tmpdir(), "mtg-profile-advance-"));
    directories.push(directory);
    const path = join(directory, "main.sqlite");
    const connection = openDatabase(path);
    connections.push(connection);
    migrateDatabase(connection);
    connection.sqlite
      .prepare(
        "INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES (?, 'fixture', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')",
      )
      .run(snapshotA, timestamp, timestamp, "a".repeat(64));
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, 1)",
      )
      .run(snapshotA);
    connection.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Banned One', 'normal', '[]', 1, ?)",
      )
      .run(bannedId, snapshotA);
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, ?)",
      )
      .run(snapshotA, bannedId, JSON.stringify({ oracleId: bannedId, name: "Banned One" }));
    if (install) installCommanderRulesProfile(connection, { artifact, catalogSourceSnapshotId: snapshotA });
    return { user: connection, path };
  }

  function refreshToB(connection: ReturnType<typeof openDatabase>): void {
    connection.sqlite.prepare("UPDATE source_snapshots SET status='superseded' WHERE id=?").run(snapshotA);
    connection.sqlite
      .prepare(
        "INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES (?, 'fixture', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')",
      )
      .run(snapshotB, timestamp, timestamp, "b".repeat(64));
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, 1)",
      )
      .run(snapshotB);
    connection.sqlite
      .prepare("UPDATE oracle_cards SET source_snapshot_id=? WHERE oracle_id=?")
      .run(snapshotB, bannedId);
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, ?)",
      )
      .run(snapshotB, bannedId, JSON.stringify({ oracleId: bannedId, name: "Banned One" }));
  }

  const advanceInput = (connection: ReturnType<typeof openDatabase>, overrides: Record<string, unknown> = {}) => ({
    artifact,
    catalogSourceSnapshotId: snapshotB,
    factsSourceSnapshotId: null,
    expectedProfileHead: connection.sqlite
      .prepare("SELECT profile_id AS profileId, updated_at AS updatedAt FROM commander_rules_profile_heads")
      .get(),
    ...overrides,
  });

  it("re-pins the selected profile to the refreshed catalog after review and confirmation", () => {
    const { user: connection, path } = pinnedToA();
    refreshToB(connection);
    const catalog = catalogView(path);
    expect(getActiveCommanderRulesProfile(catalog)?.catalogSourceSnapshotId).toBe(snapshotA);
    const input = advanceInput(connection);
    const review = reviewCommanderProfileAdvance(catalog, input);
    expect(review.previousCatalogSourceSnapshotId).toBe(snapshotA);
    const plan = prepareCommanderProfileAdvanceUserWrite(catalog, {
      ...input,
      artifactSha256: review.artifactSha256,
      fingerprint: review.fingerprint,
    });
    connection.sqlite.transaction(() => plan.apply(connection)).immediate();
    const active = getActiveCommanderRulesProfile(connection)!;
    expect(active.catalogSourceSnapshotId).toBe(snapshotB);
    expect(active.profile.profileId).toBe(review.profileId);
    expect(active.bannedCards.map((card) => card.oracleId)).toEqual([bannedId]);
  });

  it("refuses unreviewed, stale, changed-rules and already-current re-pins without changing anything", () => {
    const { user: connection, path } = pinnedToA();
    expect(() =>
      reviewCommanderProfileAdvance(
        catalogView(path),
        advanceInput(connection, { catalogSourceSnapshotId: snapshotA }),
      ),
    ).toThrow(/already matches/);
    refreshToB(connection);
    const catalog = catalogView(path);
    const input = advanceInput(connection);
    const review = reviewCommanderProfileAdvance(catalog, input);
    const code = (action: () => unknown) => {
      try {
        action();
      } catch (error) {
        return (error as CommanderProfileSetupError).code;
      }
      return "no-error";
    };
    const apply = (overrides: Record<string, unknown>) =>
      prepareCommanderProfileAdvanceUserWrite(catalog, {
        ...input,
        artifactSha256: review.artifactSha256,
        fingerprint: review.fingerprint,
        ...overrides,
      });
    expect(code(() => apply({ fingerprint: "0".repeat(64) }))).toBe("review-stale");
    expect(
      code(() =>
        apply({ expectedProfileHead: { profileId: "commander-test-v1", updatedAt: "2000-01-01T00:00:00.000Z" } }),
      ),
    ).toBe("review-stale");
    expect(
      code(() =>
        reviewCommanderProfileAdvance(catalog, {
          ...input,
          artifact: { ...artifact, bannedEnglishNames: ["Banned One", "Banned Two"] },
        }),
      ),
    ).toBe("profile-content-differs");
    expect(getActiveCommanderRulesProfile(connection)?.catalogSourceSnapshotId).toBe(snapshotA);
  });
  it("refuses a replayed plan and an over-long derived profile ID", () => {
    const { user: connection, path } = pinnedToA();
    refreshToB(connection);
    const catalog = catalogView(path);
    const long = { ...artifact, profileId: "x".repeat(95) };
    expect(() => reviewCommanderProfileAdvance(catalog, { ...advanceInput(connection), artifact: long })).toThrow(
      /too long/,
    );
    const input = advanceInput(connection);
    const review = reviewCommanderProfileAdvance(catalog, input);
    const plan = prepareCommanderProfileAdvanceUserWrite(catalog, {
      ...input,
      artifactSha256: review.artifactSha256,
      fingerprint: review.fingerprint,
    });
    connection.sqlite.transaction(() => plan.apply(connection)).immediate();
    expect(() => connection.sqlite.transaction(() => plan.apply(connection)).immediate()).toThrow(
      /changed at write time/,
    );
  });

  function activationFixture(install = true) {
    const { user, path } = pinnedToA(install);
    user.sqlite.exec(`
      INSERT INTO decks (id, created_at) VALUES ('fixture-deck', '2026-09-25');
      INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
        VALUES ('fixture-version', 'fixture-deck', 1, '2026-09-25', 'Fixture', 'commander-paper-multiplayer', '', '{}');
      INSERT INTO deck_heads (deck_id, active_version_id) VALUES ('fixture-deck', 'fixture-version');
    `);
    const reader = {
      async acquire(): Promise<CatalogReadLease> {
        const connection = catalogView(path);
        connection.sqlite.exec("BEGIN");
        const sourceSnapshotId = connection.sqlite
          .prepare("SELECT id FROM source_snapshots WHERE status='active'")
          .pluck()
          .get() as string;
        return {
          connection,
          sourceSnapshotId,
          storeId: "authored",
          generationId: "fixture",
          dependencySetId: "fixture",
          activationSequence: "1",
          referenceEpoch: "0",
          gateRevision: "0",
          retainedGenerationIds: ["fixture"],
          release: () => connection.sqlite.exec("ROLLBACK"),
        };
      },
    };
    const writer = {
      async apply<T>(_lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T> {
        return user.sqlite.transaction(() => plan.apply(user)).immediate();
      },
    };
    const candidate = {
      artifact,
      catalogSourceSnapshotId: install ? snapshotB : snapshotA,
      factsSourceSnapshotId: null,
      evaluatorVersion: "commander-legality-v1",
    };
    if (install) refreshToB(user);
    const counts = () =>
      user.sqlite
        .prepare(`SELECT
      (SELECT count(*) FROM commander_rules_profiles) AS editions,
      (SELECT count(*) FROM commander_profile_activations) AS attempts,
      (SELECT count(*) FROM commander_profile_activations WHERE receipt IS NOT NULL) AS receipts`)
        .get();
    return { user, path, stores: { reader, writer }, candidate, counts };
  }

  const clock = () => new Date("2026-10-01T12:00:00.000-04:00");

  it("installs a first edition and refuses future, unresolved and backward-clock candidates without writes", async () => {
    const { user, stores, candidate, counts } = activationFixture(false);
    await expect(
      activateCommanderProfile(stores, [candidate], {
        clock: () => new Date("2026-09-24T19:59:59.999-04:00"),
      }),
    ).resolves.toMatchObject({ decision: "pending" });
    await expect(
      activateCommanderProfile(
        stores,
        [
          {
            ...candidate,
            artifact: { ...artifact, bannedEnglishNames: ["Unknown"] },
          },
        ],
        { clock },
      ),
    ).rejects.toMatchObject({ code: "resolution-unavailable" });
    expect(counts()).toEqual({ editions: 0, attempts: 0, receipts: 0 });
    const result = await activateCommanderProfile(stores, [candidate], {
      clock: () => new Date("2026-09-24T20:00:00.000-04:00"),
    });
    expect(result).toMatchObject({ decision: "applied" });
    expect(getActiveCommanderRulesProfile(user)).toMatchObject({
      profile: { profileId: "editionId" in result && result.editionId },
      catalogSourceSnapshotId: snapshotA,
      bannedCards: [{ oracleId: bannedId }],
    });
    await expect(activateCommanderProfile(stores, [candidate], { clock })).resolves.toMatchObject({
      decision: "no-op",
    });
    await expect(
      activateCommanderProfile(stores, [candidate], {
        clock: () => new Date("2026-09-24T19:59:59.999-04:00"),
      }),
    ).resolves.toEqual({ decision: "clock-invalid", reason: "backward-clock" });
    expect(counts()).toEqual({ editions: 1, attempts: 1, receipts: 1 });
  });

  it("installs a dated profile derived from one Scryfall bulk source", async () => {
    const { user, stores } = activationFixture(false);
    const scryfallArtifact = commanderRulesProfileArtifactSchema.parse({
      schemaVersion: 1,
      profileId: "commander-scryfall-oracle-cards-v1",
      format: "commander-paper-multiplayer",
      effectiveDate: "2026-09-26",
      updatePolicy: "new-profile-on-source-change",
      sources: [
        {
          kind: "scryfall-oracle-cards",
          url: "https://api.scryfall.com/bulk-data",
          retrievedAt: "2026-09-26T12:00:00.000Z",
          declaredEffectiveDate: "2026-09-26",
          contentSha256: "f".repeat(64),
        },
      ],
      bannedEnglishNames: ["Banned One"],
      gameChangerEnglishNames: ["Changer One"],
      conditionalRestrictions: [],
    });
    const result = await activateCommanderProfile(
      stores,
      [
        {
          artifact: scryfallArtifact,
          catalogSourceSnapshotId: snapshotA,
          factsSourceSnapshotId: null,
          evaluatorVersion: "commander-legality-v1",
        },
      ],
      { clock },
    );
    expect(result).toMatchObject({ decision: "applied" });
    expect(getActiveCommanderRulesProfile(user)).toMatchObject({
      profile: {
        effectiveDate: "2026-09-26",
        sources: scryfallArtifact.sources,
        bannedOracleIds: { state: "known", value: [bannedId] },
      },
      bannedCards: [{ oracleId: bannedId }],
      catalogSourceSnapshotId: snapshotA,
    });
    expect(readActiveCommanderRulesProfileArtifact(user)?.gameChangerEnglishNames).toEqual(["Changer One"]);
  });

  it.each(["after-intent", "before-commit", "after-commit"] as const)(
    "reconciles interruption at %s with the exact prior and replacement pins",
    async (stopAt) => {
      const { user, stores, candidate, counts } = activationFixture();
      const prior = user.sqlite.prepare("SELECT * FROM commander_rules_profiles").get();
      const deck = user.sqlite.prepare("SELECT * FROM deck_versions").all();
      await expect(
        activateCommanderProfile(stores, [candidate], {
          clock,
          fault: (point) => {
            if (point === stopAt) throw new Error("interrupted");
          },
        }),
      ).rejects.toThrow("interrupted");
      const committed = stopAt === "after-commit";
      const head = getActiveCommanderRulesProfile(user);
      expect(head?.catalogSourceSnapshotId).toBe(committed ? snapshotB : snapshotA);
      expect(counts()).toEqual({ editions: committed ? 2 : 1, attempts: 1, receipts: 0 });
      await expect(reconcileCommanderProfileActivation(stores)).resolves.toMatchObject({
        decision: committed ? "already-applied" : "not-applied",
      });
      await expect(reconcileCommanderProfileActivation(stores)).resolves.toBeNull();
      expect(counts()).toEqual({ editions: committed ? 2 : 1, attempts: 1, receipts: 1 });
      expect(getActiveCommanderRulesProfile(user)).toEqual(head);
      expect(
        user.sqlite.prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?").get(artifact.profileId),
      ).toEqual(prior);
      expect(user.sqlite.prepare("SELECT * FROM deck_versions").all()).toEqual(deck);
    },
  );

  it("reads and activates each format on its own head", async () => {
    const { user, path, stores, candidate, counts } = activationFixture();
    const format = "standard-paper";
    const standard = { ...candidate, artifact: standardPaperArtifact(["Banned One"]) };
    const status = (artifact: unknown, asked?: string) =>
      readCommanderProfileSetupStatus(catalogView(path), {
        artifact,
        catalogSourceSnapshotId: snapshotB,
        ...(asked === undefined ? {} : { format: asked }),
      });
    const heads = () =>
      user.sqlite.prepare("SELECT * FROM commander_rules_profile_heads ORDER BY format").all() as object[];
    const [commanderHead] = heads();
    const before = counts();

    // Neither format takes the other's artifact, and a refusal writes nothing.
    for (const [wrong, asked] of [
      [standard, undefined],
      [candidate, format],
    ] as const) {
      expect(status(wrong.artifact, asked)).toMatchObject({ ready: false, reason: "candidate-invalid" });
      expect(() =>
        reviewCommanderProfileAdvance(catalogView(path), {
          ...advanceInput(user),
          artifact: wrong.artifact,
          format: asked,
        }),
      ).toThrow(expect.objectContaining({ code: "malformed-input", status: 400 }));
      await expect(activateCommanderProfile(stores, [wrong], { clock, format: asked })).resolves.toEqual({
        decision: "refuse",
        reason: "candidate-invalid",
      });
    }
    expect([heads(), counts()]).toEqual([[commanderHead], before]);

    expect(status(standard.artifact, format)).toMatchObject({ expectedProfileHead: null, installed: null });
    const result = await activateCommanderProfile(stores, [standard], { clock, format });
    expect(result).toMatchObject({ decision: "applied" });
    expect(heads()).toEqual([commanderHead, expect.objectContaining({ format })]);
    expect(status(undefined, format).installed?.profile).toMatchObject({
      format,
      profileId: "editionId" in result && result.editionId,
    });
    expect(status(undefined).installed?.profile.profileId).toBe(artifact.profileId);
    await expect(activateCommanderProfile(stores, [standard], { clock, format })).resolves.toMatchObject({
      decision: "no-op",
    });
  });

  it("installs the bundled Modern rules and moves them to new card data without touching Commander", async () => {
    const { user, stores, candidate } = activationFixture(false);
    await activateCommanderProfile(stores, [candidate], { clock });
    const commander = () =>
      user.sqlite.prepare("SELECT * FROM commander_rules_profile_heads WHERE format NOT IN ('modern-paper')").all();
    const before = commander();
    const modern = {
      ...candidate,
      artifact: commanderRulesProfileArtifactSchema.parse(
        JSON.parse(
          readFileSync(new URL("../../../data/rules-profiles/modern-2026-09-25-v1.json", import.meta.url), "utf8"),
        ),
      ),
    };
    const options = { clock, format: "modern-paper" };
    await expect(activateCommanderProfile(stores, [modern], options)).resolves.toMatchObject({ decision: "applied" });
    await expect(activateCommanderProfile(stores, [modern], options)).resolves.toMatchObject({ decision: "no-op" });
    refreshToB(user);
    await expect(
      activateCommanderProfile(stores, [{ ...modern, catalogSourceSnapshotId: snapshotB }], options),
    ).resolves.toMatchObject({ decision: "applied" });
    expect(getActiveCommanderRulesProfile(user, "modern-paper")).toMatchObject({
      catalogSourceSnapshotId: snapshotB,
      profile: { format: "modern-paper", deckSize: { state: "known", value: { min: 60, max: null } } },
    });
    expect(commander()).toEqual(before);
  });

  it("refuses a competing activation and commits exactly one edition", async () => {
    const { stores, candidate, counts } = activationFixture();
    const attempts = await Promise.allSettled([
      activateCommanderProfile(stores, [candidate], { clock }),
      activateCommanderProfile(stores, [candidate], { clock }),
    ]);
    expect(attempts).toContainEqual({ status: "fulfilled", value: expect.objectContaining({ decision: "applied" }) });
    expect(attempts).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining({ code: "activation-pending" }),
    });
    expect(counts()).toEqual({ editions: 2, attempts: 1, receipts: 1 });
  });

  it("refuses a stale head and UTC rollback after the intent", async () => {
    const { user, stores, candidate, counts } = activationFixture();
    const changedAt = "2026-10-02T12:00:00.000-04:00";
    await expect(
      activateCommanderProfile(stores, [candidate], {
        clock,
        fault: (point) => {
          if (point === "after-intent")
            user.sqlite.prepare("UPDATE commander_rules_profile_heads SET updated_at=?").run(changedAt);
        },
      }),
    ).rejects.toMatchObject({ code: "activation-stale" });
    await reconcileCommanderProfileActivation(stores);
    let currentClock = clock;
    await expect(
      activateCommanderProfile(stores, [candidate], {
        clock: () => currentClock(),
        fault: (point) => {
          if (point === "after-intent") currentClock = () => new Date("2026-09-30T12:00:00.000-04:00");
        },
      }),
    ).resolves.toEqual({ decision: "clock-invalid", reason: "backward-clock" });
    expect(counts()).toEqual({ editions: 1, attempts: 2, receipts: 1 });
    expect(user.sqlite.prepare("SELECT updated_at FROM commander_rules_profile_heads").pluck().get()).toBe(changedAt);
  });

  it("requires the journal, then fails closed on a mismatched stored fingerprint", async () => {
    const { user, stores, candidate, counts } = activationFixture(false);
    await expect(
      activateCommanderProfile(stores, [candidate], {
        clock,
        fault: (point) => {
          if (point === "after-commit") throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    user.sqlite
      .prepare("UPDATE commander_profile_activations SET intent_json=json_set(intent_json,'$.fingerprint',?)")
      .run("0".repeat(64));
    await expect(reconcileCommanderProfileActivation(stores)).rejects.toMatchObject({
      code: "activation-evidence-invalid",
    });
    expect(counts()).toEqual({ editions: 1, attempts: 1, receipts: 0 });
    const head = getActiveCommanderRulesProfile(user);
    user.sqlite.exec("DROP TABLE commander_profile_activations");
    await expect(activateCommanderProfile(stores, [candidate], { clock })).rejects.toMatchObject({
      code: "activation-upgrade-required",
    });
    expect(getActiveCommanderRulesProfile(user)).toEqual(head);
  });
});
