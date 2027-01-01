import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";
import { COMMANDER_FACTS_SOURCE_SCHEMA } from "./commander-facts-store.js";
import {
  type CommanderRulesProfileArtifact,
  commanderRulesProfileArtifactSchema,
  getActiveCommanderRulesProfile,
  hashCommanderRulesProfileArtifact,
  installCommanderRulesProfile,
  readActiveCommanderRulesProfileArtifact,
} from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { standardPaperArtifact } from "./rules-profile-format-fixture.js";

const snapshotId = "10000000-0000-4000-8000-000000000001";
const bannedOneId = "20000000-0000-4000-8000-000000000001";
const bannedTwoId = "20000000-0000-4000-8000-000000000002";
const lutriId = "20000000-0000-4000-8000-000000000003";
const timestamp = "2026-09-25T12:00:00.000Z";

const sources = [
  {
    kind: "commander-format-page",
    url: "https://magic.wizards.com/en/formats/commander",
    retrievedAt: timestamp,
    declaredEffectiveDate: "2026-09-25",
    contentSha256: "1".repeat(64),
  },
  {
    kind: "rules-index",
    url: "https://magic.wizards.com/en/rules",
    retrievedAt: timestamp,
    declaredEffectiveDate: "2026-09-25",
    contentSha256: "2".repeat(64),
  },
  {
    kind: "comprehensive-rules",
    url: "https://media.wizards.com/2026/downloads/MagicCompRules%2020260925.txt",
    retrievedAt: timestamp,
    declaredEffectiveDate: "2026-09-25",
    contentSha256: "3".repeat(64),
  },
  {
    kind: "banned-restricted-list",
    url: "https://magic.wizards.com/en/banned-restricted-list",
    retrievedAt: timestamp,
    declaredEffectiveDate: "2026-09-25",
    contentSha256: "4".repeat(64),
  },
] as const;

const artifact = commanderRulesProfileArtifactSchema.parse({
  schemaVersion: 1,
  profileId: "commander-test-2026-09-25-v1",
  format: "commander-paper-multiplayer",
  effectiveDate: "2026-09-25",
  updatePolicy: "new-profile-on-source-change",
  sources,
  bannedEnglishNames: ["Banned One", "Banned, Two"],
  conditionalRestrictions: [{ englishName: "Lutri, the Spellchaser", restriction: "companion-only" }],
});

function replacement(changes: Partial<CommanderRulesProfileArtifact> = {}): CommanderRulesProfileArtifact {
  return commanderRulesProfileArtifactSchema.parse({
    ...artifact,
    profileId: "commander-test-2026-09-25-v2",
    sources: artifact.sources.map((source, index) => ({
      ...source,
      contentSha256: String(index + 5).repeat(64),
    })),
    ...changes,
  });
}

function seedCatalog(connection: DatabaseConnection): void {
  connection.sqlite
    .prepare(
      "INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, source_schema, status) VALUES (?, 'fixture', 'all_cards', ?, 'known', NULL, ?, ?, 'scryfall-card-object-v11', 'active')",
    )
    .run(snapshotId, timestamp, timestamp, "a".repeat(64));
  const insertCard = connection.sqlite.prepare(
    "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, ?, 'normal', '[]', 1, ?)",
  );
  const insertFact = connection.sqlite.prepare(
    "INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, ?)",
  );
  connection.sqlite
    .prepare(
      "INSERT INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, 3)",
    )
    .run(snapshotId);
  for (const [oracleId, name] of [
    [bannedOneId, "Banned One"],
    [bannedTwoId, "Banned, Two"],
    [lutriId, "Lutri, the Spellchaser"],
  ] as const) {
    insertCard.run(oracleId, name, snapshotId);
    insertFact.run(snapshotId, oracleId, JSON.stringify({ oracleId, name }));
  }
}

const commanderRules = {
  deckSize: { state: "known", value: { exact: 100 } },
  copyLimit: { state: "known", value: 1 },
  sideboard: { state: "known", value: { kind: "not-allowed" } },
  commander: { state: "known", value: { required: true, min: 1, max: 2, colorIdentity: true } },
} as const;

const connections: DatabaseConnection[] = [];
function preparedDatabase(): DatabaseConnection {
  const connection = openDatabase(":memory:");
  connections.push(connection);
  migrateDatabase(connection);
  seedCatalog(connection);
  return connection;
}

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
});

function frontFaceDatabase(
  independent: boolean,
  duplicateFront = false,
  incomplete = false,
  layout = "flip",
  invalidKey = false,
) {
  const connection = preparedDatabase();
  const raw = JSON.parse(
    readFileSync(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8").split(
      "\n",
    )[0]!,
  );
  if (independent)
    connection.sqlite
      .prepare(
        "INSERT INTO commander_fact_snapshots VALUES (?, 'scryfall', 'oracle_cards', ?, ?, ?, ?, 1, 3, 'active')",
      )
      .run(snapshotId, timestamp, timestamp, "a".repeat(64), COMMANDER_FACTS_SOURCE_SCHEMA);
  for (const [oracleId, name] of [
    [bannedOneId, "Banned One"],
    [bannedTwoId, "Banned, Two"],
    [lutriId, "Lutri, the Spellchaser"],
  ]) {
    const isFlip = oracleId === bannedOneId || (duplicateFront && oracleId === bannedTwoId);
    const canonicalName = isFlip ? `${name} // Reverse Face` : name;
    const projection = normalizeScryfallCommanderCatalogFacts(
      {
        ...raw,
        ...raw.card_faces[0],
        oracle_id: oracleId,
        name: canonicalName,
        layout: isFlip ? layout : "normal",
        ...(isFlip
          ? {
              card_faces: [
                { ...raw.card_faces[0], name: "Banned One" },
                { ...raw.card_faces[1], name: "Reverse Face" },
              ],
            }
          : { card_faces: undefined }),
      },
      {
        schemaVersion: 1,
        snapshotId,
        provider: "scryfall",
        feed: "oracle_cards",
        providerUpdatedAt: { state: "known", value: timestamp },
        retrievedAt: timestamp,
        contentSha256: "a".repeat(64),
        sourceSchema: COMMANDER_FACTS_SOURCE_SCHEMA,
      },
    )!;
    if (incomplete && isFlip) projection.characteristicsComplete = { state: "known", value: false };
    if (invalidKey && isFlip) projection.sourceSnapshotId = "10000000-0000-4000-8000-000000000002";
    connection.sqlite.prepare("UPDATE oracle_cards SET name=? WHERE oracle_id=?").run(canonicalName, oracleId);
    if (independent)
      connection.sqlite
        .prepare("INSERT INTO commander_facts VALUES (?, ?, ?, 1, ?)")
        .run(snapshotId, oracleId, canonicalName, JSON.stringify(projection));
    else
      connection.sqlite
        .prepare("UPDATE commander_catalog_facts SET facts_json=? WHERE oracle_id=?")
        .run(JSON.stringify(projection), oracleId);
  }
  return connection;
}

describe.each([false, true])("exact sourced front-face profile resolution (independent=%s)", (independent) => {
  const install = (connection: DatabaseConnection, names = artifact.bannedEnglishNames) =>
    installCommanderRulesProfile(connection, {
      artifact: { ...artifact, bannedEnglishNames: names },
      catalogSourceSnapshotId: snapshotId,
      ...(independent ? { factsSourceSnapshotId: snapshotId } : {}),
      installedAt: timestamp,
    });
  it.each(["flip", "transform", "modal_dfc"])(
    "resolves an official front name for %s and retains the official name",
    (layout) => {
      const installed = install(frontFaceDatabase(independent, false, false, layout));
      expect(installed.bannedCards[0]).toEqual({ englishName: "Banned One", oracleId: bannedOneId });
      expect(installed.profile.bannedOracleIds).toEqual({ state: "known", value: [bannedOneId, bannedTwoId] });
    },
  );
  it.each(["Reverse Face", "banned one", "Banned On"])(
    "refuses back or approximate name %s without installing",
    (name) => {
      const connection = frontFaceDatabase(independent);
      expect(() => install(connection, [name])).toThrow(/missing/i);
      expect(getActiveCommanderRulesProfile(connection)).toBeUndefined();
    },
  );
  it("refuses duplicate front identities without installing", () => {
    const connection = frontFaceDatabase(independent, true);
    expect(() => install(connection)).toThrow(/ambiguous/i);
    expect(getActiveCommanderRulesProfile(connection)).toBeUndefined();
  });
  it("resolves complete sourced identity while retaining incomplete gameplay facts", () => {
    const connection = frontFaceDatabase(independent, false, true);
    expect(install(connection).bannedCards[0]?.oracleId).toBe(bannedOneId);
    const table = independent ? "commander_facts" : "commander_catalog_facts";
    const row = connection.sqlite
      .prepare(`SELECT facts_json FROM ${table} WHERE source_snapshot_id=? AND oracle_id=?`)
      .get(snapshotId, bannedOneId) as { facts_json: string };
    expect(JSON.parse(row.facts_json).characteristicsComplete).toEqual({ state: "known", value: false });
  });
  it("refuses mismatched front-face storage keys without installing", () => {
    const connection = frontFaceDatabase(independent, false, false, "flip", true);
    expect(() => install(connection)).toThrow(/invalid facts/i);
    expect(getActiveCommanderRulesProfile(connection)).toBeUndefined();
  });
});

describe("P2-02.4 Commander rules profile artifact", () => {
  it("pins source hashes, effective date, flat bans, and Lutri's conditional restriction", async () => {
    const path = fileURLToPath(new URL("../../../data/rules-profiles/commander-2026-09-25-v1.json", import.meta.url));
    const pinned = commanderRulesProfileArtifactSchema.parse(JSON.parse(await readFile(path, "utf8")));

    expect(pinned.profileId).toBe("commander-2026-09-25-v1");
    expect(pinned.effectiveDate).toBe("2026-09-25");
    expect(pinned.updatePolicy).toBe("new-profile-on-source-change");
    expect(pinned.sources.map((source) => source.contentSha256)).toEqual([
      "d848454e1c6ce46f045099c820e3bb80cb8bd545109f0693e3aaaf370860b802",
      "4eaaf6eefcc63046d23a8282b1bf7f619626707005063c6c29b5062f83d337c7",
      "8d860e451f20f38865b725b42d82feb714c725373dd8f3b32b8652b3eeb070ca",
      "8d66dd6963693a87c1147cb6792e98103ec2ce4d0c9fe1c21a873ae82d23a2fb",
    ]);
    expect(pinned.bannedEnglishNames).toHaveLength(83);
    expect(pinned.bannedEnglishNames).not.toContain("Lutri, the Spellchaser");
    expect(pinned.conditionalRestrictions).toEqual([
      {
        englishName: "Lutri, the Spellchaser",
        restriction: "companion-only",
      },
    ]);
    expect(hashCommanderRulesProfileArtifact(pinned)).toBe(
      "9758bca458c1d03f9135822abdd6a0cafc98a6674c240e93344b0542fa71860c",
    );
  });

  it("resolves exact Oracle identities and activates a valid immutable replacement", () => {
    const connection = preparedDatabase();
    const first = installCommanderRulesProfile(connection, {
      artifact,
      catalogSourceSnapshotId: snapshotId,
      installedAt: timestamp,
    });

    expect(first.bannedCards).toEqual([
      { englishName: "Banned One", oracleId: bannedOneId },
      { englishName: "Banned, Two", oracleId: bannedTwoId },
    ]);
    expect(first.conditionalRestrictions[0]?.oracleId).toBe(lutriId);
    expect(first.profile.companionBannedOracleIds).toEqual({
      state: "known",
      value: [lutriId],
    });
    expect(first.profile.bannedOracleIds).toEqual({
      state: "known",
      value: [bannedOneId, bannedTwoId],
    });
    expect(() =>
      connection.sqlite.prepare("UPDATE commander_rules_profiles SET effective_date = '2026-09-26'").run(),
    ).toThrow(/immutable/i);
    expect(() => connection.sqlite.prepare("DELETE FROM commander_rules_profiles").run()).toThrow(/immutable/i);

    const second = installCommanderRulesProfile(connection, {
      artifact: replacement(),
      catalogSourceSnapshotId: snapshotId,
      installedAt: "2026-09-25T13:00:00.000Z",
    });
    expect(getActiveCommanderRulesProfile(connection)?.profile.profileId).toBe(second.profile.profileId);
    expect(connection.sqlite.prepare("SELECT count(*) AS count FROM commander_rules_profiles").get()).toEqual({
      count: 2,
    });
  });

  it("bundles a version-2 artifact that only writes out the version-1 rules", () => {
    const read = (version: string) =>
      JSON.parse(
        readFileSync(
          new URL(`../../../data/rules-profiles/commander-2026-09-25-${version}.json`, import.meta.url),
          "utf8",
        ),
      ) as Record<string, unknown>;
    expect(commanderRulesProfileArtifactSchema.parse(read("v2"))).toEqual({
      ...read("v1"),
      schemaVersion: 2,
      profileId: "commander-2026-09-25-v2",
      ...commanderRules,
    });
  });

  it("completes a version-1 artifact and refuses a version-2 artifact that omits a rule", () => {
    const connection = preparedDatabase();
    const install = (candidate: unknown) =>
      installCommanderRulesProfile(connection, {
        artifact: candidate as CommanderRulesProfileArtifact,
        catalogSourceSnapshotId: snapshotId,
        installedAt: timestamp,
      });
    expect(install(artifact).profile).toMatchObject(commanderRules);

    const v2 = { ...artifact, schemaVersion: 2, profileId: "commander-test-v2", ...commanderRules };
    for (const rule of Object.keys(commanderRules)) {
      expect(() => install({ ...v2, [rule]: undefined }), rule).toThrow();
    }
    expect(getActiveCommanderRulesProfile(connection)?.profile.profileId).toBe(artifact.profileId);

    const unknownSize = { state: "unknown", reason: "not-in-source" };
    expect(install({ ...v2, deckSize: unknownSize }).profile.deckSize).toEqual(unknownSize);
  });

  it("completes a stored row with no rule block on read without rewriting its bytes", () => {
    const connection = preparedDatabase();
    const { profile, ...rest } = installCommanderRulesProfile(connection, {
      artifact,
      catalogSourceSnapshotId: snapshotId,
      installedAt: timestamp,
    });
    const storedRow = (rules: object) => {
      const legacy = Object.fromEntries(Object.entries(profile).filter(([key]) => !(key in commanderRules)));
      const json = JSON.stringify({ ...rest, profile: { ...legacy, ...rules } });
      connection.sqlite.exec("DROP TRIGGER IF EXISTS commander_rules_profiles_immutable_update");
      connection.sqlite.prepare("UPDATE commander_rules_profiles SET installed_artifact_json = ?").run(json);
      return json;
    };
    const json = storedRow({});
    expect(getActiveCommanderRulesProfile(connection)?.profile).toEqual(profile);
    expect(connection.sqlite.prepare("SELECT installed_artifact_json FROM commander_rules_profiles").get()).toEqual({
      installed_artifact_json: json,
    });

    // A row that states some rules is not a version-1 row: its silent rules stay unknown.
    storedRow({ copyLimit: commanderRules.copyLimit });
    expect(getActiveCommanderRulesProfile(connection)?.profile.deckSize.state).toBe("unknown");
  });

  it("gives every format its own head and leaves the Commander head where it was", () => {
    const connection = preparedDatabase();
    const install = (candidate: CommanderRulesProfileArtifact, installedAt = timestamp) =>
      installCommanderRulesProfile(connection, {
        artifact: candidate,
        format: candidate.format,
        catalogSourceSnapshotId: snapshotId,
        installedAt,
      });
    const heads = () =>
      connection.sqlite.prepare("SELECT format,profile_id,updated_at FROM commander_rules_profile_heads").all();
    install(artifact);
    const [commanderHead] = heads();
    const standard = standardPaperArtifact(["Banned One"]);
    const installed = install(standard, "2026-09-25T13:00:00.000Z");

    expect(heads()).toEqual([
      commanderHead,
      { format: "standard-paper", profile_id: standard.profileId, updated_at: "2026-09-25T13:00:00.000Z" },
    ]);
    expect(installed.profile.deckSize).toEqual({ state: "known", value: { min: 60, max: null } });
    expect(getActiveCommanderRulesProfile(connection, "standard-paper")).toEqual(installed);
    expect(readActiveCommanderRulesProfileArtifact(connection, "standard-paper")).toEqual(standard);
    expect(getActiveCommanderRulesProfile(connection)?.profile.profileId).toBe(artifact.profileId);
    expect(readActiveCommanderRulesProfileArtifact(connection)).toEqual(artifact);
    expect(getActiveCommanderRulesProfile(connection, "modern-paper")).toBeUndefined();

    // Only the format's own head moves, and installed profiles of any format stay immutable.
    const next = install({ ...standard, profileId: "standard-paper-fixture-v2" });
    expect(getActiveCommanderRulesProfile(connection, "standard-paper")).toEqual(next);
    expect(heads()[0]).toEqual(commanderHead);
    expect(() =>
      connection.sqlite.exec("UPDATE commander_rules_profiles SET format='x' WHERE format='standard-paper'"),
    ).toThrow(/immutable/i);
    expect(() => connection.sqlite.exec("DELETE FROM commander_rules_profiles WHERE format='standard-paper'")).toThrow(
      /immutable/i,
    );

    // The tables allow a head on another format's profile, so reading refuses it.
    connection.sqlite.exec(
      `UPDATE commander_rules_profile_heads SET profile_id='${artifact.profileId}' WHERE format='standard-paper'`,
    );
    expect(() => getActiveCommanderRulesProfile(connection, "standard-paper")).toThrow(/standard-paper rules head/);
  });

  it("refuses an artifact of another format than the install asks for and writes nothing", () => {
    const connection = preparedDatabase();
    const install = (candidate: CommanderRulesProfileArtifact, format?: string) =>
      installCommanderRulesProfile(connection, {
        artifact: candidate,
        catalogSourceSnapshotId: snapshotId,
        ...(format === undefined ? {} : { format }),
      });
    install(artifact);
    const rows = () =>
      ["commander_rules_profiles", "commander_rules_profile_heads"].map((table) =>
        connection.sqlite.prepare(`SELECT * FROM ${table}`).all(),
      );
    const before = rows();
    expect(() => install(standardPaperArtifact(["Banned One"]))).toThrow(/is for standard-paper, not commander/);
    expect(() => install(replacement(), "standard-paper")).toThrow(/is for commander-paper-multiplayer, not standard/);
    // Version 1 carries Commander's own rules, so it never states another format.
    expect(() =>
      install({ ...artifact, format: "standard-paper" } as CommanderRulesProfileArtifact, "standard-paper"),
    ).toThrow();
    expect(rows()).toEqual(before);
  });

  it("refuses a malformed format in both profile tables", () => {
    const connection = preparedDatabase();
    installCommanderRulesProfile(connection, { artifact, catalogSourceSnapshotId: snapshotId });
    const insertProfile = connection.sqlite.prepare(`INSERT INTO commander_rules_profiles
      SELECT 'copy',schema_version,?,effective_date,artifact_sha256,catalog_source_snapshot_id,source_artifact_json,
        installed_artifact_json,installed_at FROM commander_rules_profiles LIMIT 1`);
    const insertHead = connection.sqlite.prepare("INSERT INTO commander_rules_profile_heads VALUES (?,?,?)");
    for (const format of ["", "Standard-paper", "a".repeat(101), "standard paper"]) {
      expect(() => insertProfile.run(format), format).toThrow(/commander_rules_profiles_format_check/);
      expect(() => insertHead.run(format, artifact.profileId, timestamp), format).toThrow(
        /commander_rules_profile_heads_format_check/,
      );
    }
    expect(insertProfile.run("a".repeat(100)).changes).toBe(1);
  });

  it("preserves the old head when candidate validation or installation fails", () => {
    const connection = preparedDatabase();
    installCommanderRulesProfile(connection, {
      artifact,
      catalogSourceSnapshotId: snapshotId,
      installedAt: timestamp,
    });
    const assertPreserved = () =>
      expect(getActiveCommanderRulesProfile(connection)?.profile.profileId).toBe(artifact.profileId);

    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: replacement({ bannedEnglishNames: ["Missing Card"] }),
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow(/missing/i);
    assertPreserved();

    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: {
          ...replacement(),
          sources: replacement().sources.slice(0, 3),
        },
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow();
    assertPreserved();

    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: {
          ...replacement(),
          sources: replacement().sources.map((source, index) =>
            index === 0 ? { ...source, declaredEffectiveDate: "2026-09-24" } : source,
          ),
        },
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow(/effective date/i);
    assertPreserved();

    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: { ...artifact, sources: replacement().sources },
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow(/immutable/i);
    assertPreserved();

    connection.sqlite.prepare("UPDATE source_snapshots SET status = 'superseded' WHERE id = ?").run(snapshotId);
    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: replacement(),
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow(/stale/i);
    assertPreserved();
    connection.sqlite.prepare("UPDATE source_snapshots SET status = 'active' WHERE id = ?").run(snapshotId);

    const duplicateId = "20000000-0000-4000-8000-000000000004";
    connection.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Banned One', 'normal', '[]', 1, ?)",
      )
      .run(duplicateId, snapshotId);
    connection.sqlite
      .prepare(
        "INSERT INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, '{}')",
      )
      .run(snapshotId, duplicateId);
    connection.sqlite
      .prepare("UPDATE commander_catalog_fact_snapshots SET fact_count = 4 WHERE source_snapshot_id = ?")
      .run(snapshotId);
    expect(() =>
      installCommanderRulesProfile(connection, {
        artifact: replacement(),
        catalogSourceSnapshotId: snapshotId,
      }),
    ).toThrow(/ambiguous/i);
    assertPreserved();
  });

  it("installs the bundled Modern rules beside Commander, with no ban list and no commander rule", () => {
    const connection = preparedDatabase();
    installCommanderRulesProfile(connection, { artifact, catalogSourceSnapshotId: snapshotId });
    const commander = getActiveCommanderRulesProfile(connection);
    const modern = commanderRulesProfileArtifactSchema.parse(
      JSON.parse(
        readFileSync(new URL("../../../data/rules-profiles/modern-2026-09-25-v1.json", import.meta.url), "utf8"),
      ),
    );
    installCommanderRulesProfile(connection, {
      artifact: modern,
      format: "modern-paper",
      catalogSourceSnapshotId: snapshotId,
    });
    const installed = getActiveCommanderRulesProfile(connection, "modern-paper");
    expect(installed).toMatchObject({
      bannedCards: [],
      profile: {
        effectiveDate: "2026-09-25",
        bannedOracleIds: { state: "unknown", reason: "not-in-source" },
        deckSize: { state: "known", value: { min: 60, max: null } },
        copyLimit: { state: "known", value: 4 },
        sideboard: { state: "known", value: { kind: "allowed", maximum: 15 } },
      },
    });
    expect(installed?.profile).not.toHaveProperty("commander");
    expect(getActiveCommanderRulesProfile(connection)).toEqual(commander);
  });

  it("still refuses Commander rules without four sources, a ban list or a commander rule", () => {
    const bundled = JSON.parse(
      readFileSync(new URL("../../../data/rules-profiles/commander-2026-09-25-v2.json", import.meta.url), "utf8"),
    ) as Record<string, unknown> & { sources: unknown[] };
    const issues = (candidate: unknown) =>
      commanderRulesProfileArtifactSchema.safeParse(candidate).error?.issues.map((issue) => issue.path[0]);
    expect(issues(bundled)).toBeUndefined();
    expect(issues({ ...bundled, sources: bundled.sources.slice(0, 3) })).toContain("sources");
    expect(issues({ ...bundled, bannedEnglishNames: [] })).toEqual(["bannedEnglishNames"]);
    expect(issues({ ...bundled, commander: undefined })).toEqual(["commander"]);
    expect(issues({ ...artifact, bannedEnglishNames: [] })).toContain("bannedEnglishNames");
  });
});
