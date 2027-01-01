import { readFileSync } from "node:fs";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";
import {
  type DeckPreferenceSnapshot,
  deckIdSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { createDeck, getActiveDeck } from "./deck-store.js";
import {
  type PrepareDeckFileImportInput,
  exportDeckCsv,
  exportManaBoxDeckText,
  mergeDeckFileImportEntries,
  prepareDeckFileImport,
  previewDeckFileImport,
  previewDeckFileImportProgressive,
} from "./deck-file-import.js";
import {
  MAX_PLAINTEXT_DECK_LINES,
  preparePlaintextDeckDocument,
  previewPlaintextDeckImport,
} from "./deck-import-preview.js";
import { previewDeckTextExport } from "./deck-text-export.js";
import { migrateDatabase } from "./migrations.js";

const ids = {
  oracleCommander: "10000000-0000-4000-8000-000000000001",
  oracleSpell: "10000000-0000-4000-8000-000000000002",
  oracleAmbiguous: "10000000-0000-4000-8000-000000000003",
} as const;

const connections: DatabaseConnection[] = [];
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

afterEach(() => {
  connections.splice(0).forEach((connection) => connection.close());
});

function fixtureDatabase(): DatabaseConnection {
  const connection = openDatabase(":memory:");
  connections.push(connection);
  migrateDatabase(connection);
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      'deck-import-snapshot', 'fixture', 'all-cards', '2026-09-16T12:00:00.000Z', 'known',
      NULL, '2026-09-16T12:00:01.000Z', '${"b".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.oracleCommander}', 'Fixture Commander', 'normal', '[]', 1, 'deck-import-snapshot'),
      ('${ids.oracleSpell}', 'Fixture Spell', 'normal', '[]', 1, 'deck-import-snapshot'),
      ('${ids.oracleAmbiguous}', 'Other Fixture Spell', 'normal', '[]', 1, 'deck-import-snapshot');
    INSERT INTO oracle_name_aliases (
      oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
    ) VALUES
      ('${ids.oracleCommander}', 'primary', -1, 'Fixture Commander', 'fixture commander', 'deck-import-snapshot'),
      ('${ids.oracleSpell}', 'primary', -1, 'Fixture Spell', 'fixture spell', 'deck-import-snapshot'),
      ('${ids.oracleAmbiguous}', 'primary', -1, 'Other Fixture Spell', 'other fixture spell', 'deck-import-snapshot');
  `);
  connection.sqlite.exec(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
      released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
    ) VALUES
      ('20000000-0000-4000-8000-000000000001', '${ids.oracleCommander}', 'known', 'Fixture Commander', 'tst', 'Test Set', '1', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot'),
      ('20000000-0000-4000-8000-000000000002', '${ids.oracleSpell}', 'known', 'Fixture Spell', 'tst', 'Test Set', '2', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot');
    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('20000000-0000-4000-8000-000000000001', 'foil'),
      ('20000000-0000-4000-8000-000000000002', 'nonfoil');
    -- Fixture Spell has a known earlier printing and a known newer printing, so
    -- the Cards-tab default (earliest release first) differs from the newest.
    UPDATE printings SET released_at = '2020-01-01', released_at_state = 'known', released_at_reason = NULL
    WHERE printing_id = '20000000-0000-4000-8000-000000000002';
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
      released_at, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
    ) VALUES (
      '20000000-0000-4000-8000-000000000004', '${ids.oracleSpell}', 'known', 'Fixture Spell', 'new',
      'New Set', '1', 'en', '2026-06-01', 'known', NULL, '["paper"]', 1, 'deck-import-snapshot'
    );
    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('20000000-0000-4000-8000-000000000004', 'nonfoil'),
      ('20000000-0000-4000-8000-000000000004', 'foil');
    INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id) VALUES
      ('20000000-0000-4000-8000-000000000001', 'Fixture Commander Alias', 'fixture commander alias', 'en', 'deck-import-snapshot'),
      ('20000000-0000-4000-8000-000000000002', 'Fixture Spell Alias', 'fixture spell alias', 'en', 'deck-import-snapshot');
  `);
  return connection;
}

/** Adds Island and marks Fixture Commander as a legal commander for round-trip tests. */
function commanderFixtureDatabase(): DatabaseConnection {
  const connection = fixtureDatabase();
  connection.sqlite.exec(`
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
    VALUES ('10000000-0000-4000-8000-000000000004', 'Island', 'normal', '[]', 1, 'deck-import-snapshot');
    INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
    VALUES ('10000000-0000-4000-8000-000000000004', 'primary', -1, 'Island', 'island', 'deck-import-snapshot');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
      released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
    ) VALUES (
      '20000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000004', 'known', 'Island',
      'tst', 'Test Set', '3', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot'
    );
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('20000000-0000-4000-8000-000000000005', 'nonfoil');
  `);
  connection.sqlite
    .prepare(
      "INSERT INTO source_snapshots SELECT '90000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards', provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, 'scryfall-card-object-v11', 'active' FROM source_snapshots WHERE id='deck-import-snapshot'",
    )
    .run();
  const card = JSON.parse(
    readFileSync(new URL("../../../data/fixtures/commander-legality/catalog-projection.json", import.meta.url), "utf8"),
  )[0].card;
  card.oracle_id = ids.oracleCommander;
  const projection = normalizeScryfallCommanderCatalogFacts(card, {
    schemaVersion: 1,
    snapshotId: "90000000-0000-4000-8000-000000000001",
    provider: "scryfall",
    feed: "all_cards",
    providerUpdatedAt: { state: "known", value: "2026-09-25T00:00:00.000Z" },
    retrievedAt: "2026-09-25T01:00:00.000Z",
    contentSha256: "a".repeat(64),
    sourceSchema: "scryfall-card-object-v11",
  });
  connection.sqlite
    .prepare("INSERT INTO commander_catalog_fact_snapshots VALUES ('90000000-0000-4000-8000-000000000001', 1, 1)")
    .run();
  connection.sqlite
    .prepare("INSERT INTO commander_catalog_facts VALUES ('90000000-0000-4000-8000-000000000001', ?, 1, ?)")
    .run(ids.oracleCommander, JSON.stringify(projection));
  return connection;
}

describe("P2-01B plaintext deck import preview", () => {
  it("replaces a digital-only printing only when the named card has a paper printing", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000009', 'Digital Fixture', 'normal', '[]', 1, 'deck-import-snapshot');
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000009', 'primary', -1, 'Digital Fixture', 'digital fixture', 'deck-import-snapshot');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES
      ('20000000-0000-4000-8000-000000000007', '${ids.oracleSpell}', 'known', 'Fixture Spell', 'xyz', 'Digital', '7', 'en', 'unknown', 'not-in-source', '["mtgo"]', 1, 'deck-import-snapshot'),
      ('20000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000009', 'known', 'Digital Fixture', 'xyz', 'Digital', '9', 'en', 'unknown', 'not-in-source', '["mtgo"]', 1, 'deck-import-snapshot');
    `);
    const preview = previewDeckFileImport(
      connection,
      "1 Fixture Spell (XYZ) 7\n1 Digital Fixture (XYZ) 9\n1 Fixture Spell (XYZ) 8",
      "manabox-deck-text-v1",
    );
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      digitalPrintingReplaced: true,
      resolution: { printingId: "20000000-0000-4000-8000-000000000002" },
    });
    expect(preview.rows.slice(1)).toMatchObject([
      { state: "unresolved", resolution: { reason: "printing-reference-not-found" } },
      { state: "unresolved", resolution: { reason: "printing-reference-not-found" } },
    ]);
  });
  it("accounts for every non-comment line, applies explicit boards, and resolves only Oracle identities", () => {
    const preview = previewPlaintextDeckImport(
      fixtureDatabase(),
      [
        "# import comments are ignored",
        "[Commander]",
        "1 Fixture Commander",
        "[Mainboard]",
        "2x Fixture Spell",
        "[Considering]",
        "1 Fixture Spell",
      ].join("\r\n"),
    );

    expect(preview.state).toBe("ready");
    expect(preview.summary).toEqual({
      sourceRows: 3,
      parsedQuantity: 4,
      matchedRows: 3,
      matchedQuantity: 4,
      ambiguousRows: 0,
      unresolvedRows: 0,
      invalidRows: 0,
      reviewQuantity: 0,
    });
    expect(preview.rows).toEqual([
      expect.objectContaining({
        lineNumber: 3,
        value: { board: "commander", quantity: 1, name: "Fixture Commander" },
        resolution: expect.objectContaining({ oracleId: { state: "known", value: ids.oracleCommander } }),
      }),
      expect.objectContaining({
        lineNumber: 5,
        value: { board: "mainboard", quantity: 2, name: "Fixture Spell" },
        resolution: expect.objectContaining({ oracleId: { state: "known", value: ids.oracleSpell } }),
      }),
      expect.objectContaining({ lineNumber: 7, value: { board: "considering", quantity: 1, name: "Fixture Spell" } }),
    ]);
  });

  it("reads plain-text export sections, skips other // comments, and still refuses the sideboard", () => {
    const preview = previewPlaintextDeckImport(
      fixtureDatabase(),
      ["// COMMANDER", "1 Fixture Commander", "", "// MAINBOARD", "// Ramp", "2 Fixture Spell"].join("\n"),
    );
    expect(preview.state).toBe("ready");
    expect(preview.rows.map((row) => row.value?.board)).toEqual(["commander", "mainboard"]);
    const sideboard = previewPlaintextDeckImport(fixtureDatabase(), "// SIDEBOARD\n1 Fixture Spell");
    expect(sideboard.rows[0]?.resolution).toEqual(expect.objectContaining({ reason: "unsupported-section" }));
  });

  it("keeps unresolved and ambiguous names visible for review without fabricating an identity", () => {
    const connection = fixtureDatabase();
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'face', 0, 'Shared Alias', 'shared alias', 'deck-import-snapshot')
    `)
      .run(ids.oracleSpell);
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'face', 0, 'Shared Alias', 'shared alias', 'deck-import-snapshot')
    `)
      .run(ids.oracleAmbiguous);

    const preview = previewPlaintextDeckImport(connection, "1 Missing Fixture\n3 Shared Alias");

    expect(preview.state).toBe("needs-review");
    expect(preview.summary).toMatchObject({
      sourceRows: 2,
      parsedQuantity: 4,
      unresolvedRows: 1,
      ambiguousRows: 1,
      reviewQuantity: 4,
    });
    expect(preview.rows[0]).toMatchObject({
      state: "unresolved",
      resolution: { state: "unresolved", reason: "name-not-found" },
    });
    expect(preview.rows[1]).toMatchObject({
      state: "ambiguous",
      resolution: {
        state: "ambiguous",
        candidates: expect.arrayContaining([
          expect.objectContaining({ oracleId: ids.oracleSpell }),
          expect.objectContaining({ oracleId: ids.oracleAmbiguous }),
        ]),
      },
    });
  });

  it("pins a (SET) number line to its exact printing and reviews an unknown one without renaming the card (#810)", () => {
    const connection = fixtureDatabase();
    const text = "1 Fixture Spell (NEW) 1\n1 Fixture Spell (ZZZ) 999\n1 Fixture Spell (NEW) 2\n1 Fixture Spell";
    const preview = previewPlaintextDeckImport(connection, text);
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      value: { name: "Fixture Spell" },
      resolution: { printingId: "20000000-0000-4000-8000-000000000004" },
    });
    // An unknown set/number, and a number that exists in no such set, are review rows keeping the plain name.
    for (const row of preview.rows.slice(1, 3)) {
      expect(row).toMatchObject({
        state: "unresolved",
        value: { name: "Fixture Spell" },
        resolution: { reason: "printing-reference-not-found" },
      });
    }
    expect(preview.rows[3]?.resolution).not.toHaveProperty("printingId");

    let entryNumber = 0;
    const document = preparePlaintextDeckDocument(connection, {
      text,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [
        { lineNumber: 2, state: "unresolved" },
        { lineNumber: 3, state: "unresolved" },
      ],
      deckId: "70000000-0000-4000-8000-000000000002" as never,
      deckCreatedAt: "2026-09-16T12:10:00.000Z",
      versionId: "80000000-0000-4000-8000-000000000002" as never,
      versionCreatedAt: "2026-09-16T12:10:00.000Z",
      title: "Pinned import",
      notes: "",
      preferences,
      createEntryId: () => `90000000-0000-4000-8000-${String(++entryNumber).padStart(12, "0")}`,
      createUnresolvedId: () => `a0000000-0000-4000-8000-${String(++entryNumber).padStart(12, "0")}`,
    });
    expect(document.version.entries.map((entry) => [entry.name, entry.printing])).toEqual([
      [
        "Fixture Spell",
        { state: "printing", printingId: "20000000-0000-4000-8000-000000000004", finish: { state: "any" } },
      ],
      ["Fixture Spell", { state: "unlocked" }],
      ["Fixture Spell", { state: "unlocked" }],
      ["Fixture Spell", { state: "unlocked" }],
    ]);
  });

  it("rejects malformed quantities and unsupported sections without dropping their source lines", () => {
    const preview = previewPlaintextDeckImport(
      fixtureDatabase(),
      ["[Sideboard]", "0 Fixture Spell", "Fixture Commander"].join("\n"),
    );

    expect(preview.state).toBe("invalid");
    expect(preview.summary).toEqual(
      expect.objectContaining({
        sourceRows: 3,
        parsedQuantity: 0,
        invalidRows: 3,
      }),
    );
    expect(preview.rows.map((row) => row.resolution)).toEqual([
      expect.objectContaining({ reason: "unsupported-section" }),
      expect.objectContaining({ reason: "invalid-quantity" }),
      expect.objectContaining({ reason: "invalid-line" }),
    ]);
  });

  it("bounds non-comment input lines deterministically", () => {
    const preview = previewPlaintextDeckImport(
      fixtureDatabase(),
      Array.from({ length: MAX_PLAINTEXT_DECK_LINES + 1 }, () => "1 Fixture Spell").join("\n"),
    );

    expect(preview.state).toBe("invalid");
    expect(preview.rows).toHaveLength(MAX_PLAINTEXT_DECK_LINES + 1);
    expect(preview.rows.at(-1)).toMatchObject({
      state: "invalid",
      resolution: { reason: "too-many-lines" },
    });
  });

  it("converts only reviewed plaintext rows to the canonical immutable deck document", () => {
    const connection = fixtureDatabase();
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'face', 0, 'Shared Alias', 'shared alias', 'deck-import-snapshot')
    `)
      .run(ids.oracleSpell);
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'face', 0, 'Shared Alias', 'shared alias', 'deck-import-snapshot')
    `)
      .run(ids.oracleAmbiguous);
    const text = "[Commander]\n1 Fixture Commander\n[Mainboard]\n2 Shared Alias\n1 Missing Fixture";
    const preview = previewPlaintextDeckImport(connection, text);
    let entryNumber = 0;
    const document = preparePlaintextDeckDocument(connection, {
      text,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [
        { lineNumber: 4, state: "known", oracleId: ids.oracleSpell },
        { lineNumber: 5, state: "unresolved" },
      ],
      deckId: "70000000-0000-4000-8000-000000000001" as never,
      deckCreatedAt: "2026-09-16T12:10:00.000Z",
      versionId: "80000000-0000-4000-8000-000000000001" as never,
      versionCreatedAt: "2026-09-16T12:10:00.000Z",
      title: "Reviewed import",
      notes: "",
      preferences,
      createEntryId: () => `90000000-0000-4000-8000-${String(++entryNumber).padStart(12, "0")}`,
      createUnresolvedId: () => "a0000000-0000-4000-8000-000000000001",
    });

    expect(document.version.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          board: "commander",
          name: "Fixture Commander",
          identity: { state: "known", oracleId: ids.oracleCommander },
          printing: { state: "unlocked" },
        }),
        expect.objectContaining({
          board: "mainboard",
          quantity: 2,
          name: "Shared Alias",
          identity: { state: "known", oracleId: ids.oracleSpell },
        }),
        expect.objectContaining({
          name: "Missing Fixture",
          identity: {
            state: "unknown",
            unresolvedId: "a0000000-0000-4000-8000-000000000001",
            reason: "unresolved",
            detail: "name-not-found",
          },
        }),
      ]),
    );
  });

  it("refuses stale source/catalog previews and incomplete or invalid review choices", () => {
    const connection = fixtureDatabase();
    const preview = previewPlaintextDeckImport(connection, "1 Missing Fixture");
    const input = {
      text: "1 Missing Fixture",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [] as const,
      deckId: "70000000-0000-4000-8000-000000000001" as never,
      deckCreatedAt: "2026-09-16T12:10:00.000Z",
      versionId: "80000000-0000-4000-8000-000000000001" as never,
      versionCreatedAt: "2026-09-16T12:10:00.000Z",
      title: "Reviewed import",
      notes: "",
      preferences,
      createEntryId: () => "90000000-0000-4000-8000-000000000001",
      createUnresolvedId: () => "a0000000-0000-4000-8000-000000000001",
    };
    expect(() => preparePlaintextDeckDocument(connection, input)).toThrow("explicit unresolved choice");
    expect(() =>
      preparePlaintextDeckDocument(connection, {
        ...input,
        text: "1 Different source",
        choices: [{ lineNumber: 1, state: "unresolved" }],
      }),
    ).toThrow("changed after preview");
    expect(() =>
      preparePlaintextDeckDocument(connection, {
        ...input,
        expectedCatalogSnapshotId: "different-snapshot",
        choices: [{ lineNumber: 1, state: "unresolved" }],
      }),
    ).toThrow("Catalog changed after preview");
  });
});

describe("P2-01B.4 ManaBox and CSV deck files", () => {
  it("resolves flavor names and leaves shared or unknown names for review", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      UPDATE printings SET flavor_name = 'The Ball' WHERE printing_id = '20000000-0000-4000-8000-000000000002';
      UPDATE printings SET flavor_name = 'Shared Flavor' WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      UPDATE printings SET flavor_name = 'Shared Flavor' WHERE printing_id = '20000000-0000-4000-8000-000000000004';
    `);
    const preview = previewDeckFileImport(
      connection,
      "1 THE BALL\n1 Shared Flavor\n1 Missing Flavor",
      "manabox-deck-text-v1",
    );
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      resolution: {
        oracleId: { state: "known", value: ids.oracleSpell },
        printingId: "20000000-0000-4000-8000-000000000002",
      },
    });
    expect(preview.rows[1]).toMatchObject({ state: "ambiguous", resolution: { state: "ambiguous" } });
    expect(preview.rows[2]).toMatchObject({ state: "unresolved", resolution: { reason: "name-not-found" } });
  });

  it("checks flavor names against the selected printing in text and CSV imports", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      UPDATE printings SET flavor_name = 'The Ball' WHERE printing_id = '20000000-0000-4000-8000-000000000002';
      UPDATE printings SET flavor_name = 'Other Flavor' WHERE printing_id = '20000000-0000-4000-8000-000000000004';
    `);
    const text = previewDeckFileImport(
      connection,
      [
        "1 THE BALL (TST) 2",
        "1 Fixture Spell (TST) 2",
        "1 Wrong Name (TST) 2",
        "1 Other Flavor (TST) 2",
        "1 The Ball (TST) 2 *F*",
        "1 Other Flavor (NEW) 1 *F*",
      ].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(text.rows.slice(0, 2)).toMatchObject([
      { state: "matched", resolution: { printingId: "20000000-0000-4000-8000-000000000002" } },
      { state: "matched", resolution: { printingId: "20000000-0000-4000-8000-000000000002" } },
    ]);
    expect(text.rows.slice(2)).toMatchObject([
      { state: "invalid", resolution: { reason: "printing-name-conflict" } },
      { state: "invalid", resolution: { reason: "printing-name-conflict" } },
      { state: "invalid", resolution: { reason: "finish-not-available" } },
      { state: "matched", resolution: { printingId: "20000000-0000-4000-8000-000000000004", finish: "foil" } },
    ]);
    const csv = previewDeckFileImport(
      connection,
      "quantity,name,set_code,collector_number\n1,The Ball,TST,2\n1,Fixture Spell,TST,2\n1,Wrong Name,TST,2",
      "deck-csv-v1",
    );
    expect(csv.rows).toMatchObject([
      { state: "matched", resolution: { printingId: "20000000-0000-4000-8000-000000000002" } },
      { state: "matched", resolution: { printingId: "20000000-0000-4000-8000-000000000002" } },
      { state: "invalid", resolution: { reason: "printing-name-conflict" } },
    ]);
  });

  it("recognizes bare section headers without counting them as rows", async () => {
    const connection = fixtureDatabase();
    const content =
      "Commander:\n1 Fixture Commander\n\n1 Fixture Spell\nSIDEBOARD:\n1 Fixture Spell\nSideboard\n1 Sideboard: Foo\nDeck\n1 Fixture Spell";
    const progress: number[] = [];
    const preview = await previewDeckFileImportProgressive(
      connection,
      content,
      "manabox-deck-text-v1",
      undefined,
      ({ total }) => progress.push(total),
    );
    expect(preview.summary.sourceRows).toBe(5);
    expect(preview.rows.map((row) => row.value?.board)).toEqual([
      "commander",
      "mainboard",
      "sideboard",
      "sideboard",
      "mainboard",
    ]);
    expect(preview.rows[3]?.value?.name).toBe("Sideboard: Foo");
    expect(progress.every((total) => total === 5)).toBe(true);
  });

  it("prefers an exact punctuated canonical deck name before normalized ambiguity", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES
        ('10000000-0000-4000-8000-000000000010', 'Rampant Growth', 'normal', '[]', 1, 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000011', 'Rampant, Growth', 'normal', '[]', 1, 'deck-import-snapshot');
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES
        ('10000000-0000-4000-8000-000000000010', 'primary', -1, 'Rampant Growth', 'rampant growth', 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000011', 'primary', -1, 'Rampant, Growth', 'rampant growth', 'deck-import-snapshot');
    `);

    const preview = previewDeckFileImport(connection, "quantity,name\n1,Rampant Growth", "deck-csv-v1");
    expect(preview).toMatchObject({
      state: "ready",
      summary: { matchedRows: 1, ambiguousRows: 0, reviewQuantity: 0 },
      rows: [
        {
          state: "matched",
          resolution: {
            state: "matched",
            oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000010" },
            canonicalName: "Rampant Growth",
          },
        },
      ],
    });
    expect(preview.rows[0]?.resolution).not.toHaveProperty("printingId");
  });

  it("uses ManaBox blank-line boundaries to start the mainboard and preserves exact printing and finish", () => {
    const connection = fixtureDatabase();
    const preview = previewDeckFileImport(
      connection,
      [
        "// COMMANDER",
        "1 Fixture Commander (TST) 1 *F*",
        "",
        "",
        "2 Fixture Spell (tst) 2",
        "",
        "// SIDEBOARD",
        "1 Fixture Spell (TST) 2",
      ].join("\r\n"),
      "manabox-deck-text-v1",
    );
    expect(preview).toMatchObject({
      format: "manabox-deck-text-v1",
      state: "ready",
      summary: { sourceRows: 3, parsedQuantity: 4, matchedRows: 3 },
    });
    expect(preview.rows.map((row) => row.value)).toEqual([
      {
        board: "commander",
        quantity: 1,
        name: "Fixture Commander",
        setCode: "tst",
        collectorNumber: "1",
        finish: "foil",
      },
      {
        board: "mainboard",
        quantity: 2,
        name: "Fixture Spell",
        setCode: "tst",
        collectorNumber: "2",
        finish: "nonfoil",
      },
      {
        board: "sideboard",
        quantity: 1,
        name: "Fixture Spell",
        setCode: "tst",
        collectorNumber: "2",
        finish: "nonfoil",
      },
    ]);
    expect(preview.rows[0]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000001",
      finish: "foil",
    });
    expect(preview.rows[1]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
    });
    expect(preview.rows[2]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
    });
  });

  it("falls back to the Cards-tab default when no printing is priced", () => {
    const connection = fixtureDatabase();
    // Fixture Spell's newest catalog printing is NEW #1; the Cards tab shows the
    // earlier release, TST #2, which both binder and deck import must store.
    expect(
      connection.sqlite
        .prepare("SELECT printing_id FROM printings WHERE oracle_id = ? ORDER BY released_at DESC LIMIT 1")
        .get(ids.oracleSpell),
    ).toMatchObject({ printing_id: "20000000-0000-4000-8000-000000000004" });
    const content = "2 Fixture Spell\n1 Fixture Spell (NEW) 1";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.rows.map((row) => row.resolution)).toMatchObject([
      { state: "matched", printingId: "20000000-0000-4000-8000-000000000002" },
      { state: "matched", printingId: "20000000-0000-4000-8000-000000000004", finish: "nonfoil" },
    ]);
    expect(
      previewDeckFileImport(connection, "quantity,name\n1,Fixture Spell", "deck-csv-v1").rows[0]?.resolution,
    ).toMatchObject({ state: "matched", printingId: "20000000-0000-4000-8000-000000000002" });

    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: (() => {
        let index = 0;
        return () => `50000000-0000-4000-8000-${String(++index).padStart(12, "0")}`;
      })(),
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(document.version.entries.map((entry) => entry.printing)).toEqual([
      { state: "printing", printingId: "20000000-0000-4000-8000-000000000002", finish: { state: "any" } },
      {
        state: "printing",
        printingId: "20000000-0000-4000-8000-000000000004",
        finish: { state: "exact", value: "nonfoil" },
      },
    ]);
  });

  it("selects the cheapest priced nonfoil for a name while preserving explicit printings", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, provider_item_id, purchase_uri, availability_state, available,
        availability_reason, observed_at, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000004', 'nonfoil', NULL, 'USD', '4.25', 'known', NULL,
        'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL,
        '2026-12-13T12:00:00.000Z', NULL
      )
    `);
    const preview = previewDeckFileImport(
      connection,
      "1 Fixture Spell\n1 Fixture Spell (TST) 2",
      "manabox-deck-text-v1",
    );
    expect(preview.rows.map((row) => row.resolution)).toMatchObject([
      { state: "matched", printingId: "20000000-0000-4000-8000-000000000004" },
      { state: "matched", printingId: "20000000-0000-4000-8000-000000000002" },
    ]);
  });

  it("matches nothing for an unknown set-less deck name", () => {
    const connection = fixtureDatabase();
    const content = "1 Definitely Not A Real Card";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.rows[0]).toMatchObject({ state: "unresolved", resolution: { reason: "name-not-found" } });
    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => "50000000-0000-4000-8000-000000000099",
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(document.version.entries).toEqual([]);
  });

  it("keeps a finish only when the stored printing offers it and stays Oracle-only otherwise", () => {
    const connection = fixtureDatabase();
    const content = [
      "1 Fixture Commander Alias *F*", // printed alias: this printing offers foil
      "1 Fixture Spell Alias *F*", // printed alias: this printing has no foil
      "1 Fixture Commander *F*", // name-only: the Cards default offers foil
      "1 Fixture Spell *E*", // name-only: no eligible etched printing
      "1 Fixture Spell *F*", // name-only: a later printing has foil, but the default does not
    ].join("\n");
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.rows[0]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000001",
      finish: "foil",
    });
    expect(preview.rows[1]?.resolution).toMatchObject({ state: "matched" });
    expect(preview.rows[2]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000001",
      finish: "foil",
    });
    expect(preview.rows[3]?.resolution).toMatchObject({ state: "matched" });
    expect(preview.rows[4]?.resolution).toMatchObject({ state: "matched" });
    for (const row of [preview.rows[1]!, preview.rows[3]!, preview.rows[4]!]) {
      expect(row.resolution).not.toHaveProperty("printingId");
      expect(row.resolution).not.toHaveProperty("finish");
    }

    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: (() => {
        let index = 0;
        return () => `50000000-0000-4000-8000-${String(++index).padStart(12, "0")}`;
      })(),
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(document.version.entries.map((entry) => entry.printing)).toEqual([
      {
        state: "printing",
        printingId: "20000000-0000-4000-8000-000000000001",
        finish: { state: "exact", value: "foil" },
      },
      { state: "unlocked" },
      {
        state: "printing",
        printingId: "20000000-0000-4000-8000-000000000001",
        finish: { state: "exact", value: "foil" },
      },
      { state: "unlocked" },
      { state: "unlocked" },
    ]);
  });

  it("reads a trailing *E* as etched, case-insensitively, and keeps *F* and plain lines unchanged", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES ('10000000-0000-4000-8000-000000000030', 'Swords to Plowshares', 'normal', '[]', 1, 'deck-import-snapshot');
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES ('10000000-0000-4000-8000-000000000030', 'primary', -1, 'Swords to Plowshares', 'swords to plowshares', 'deck-import-snapshot');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
        released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES ('20000000-0000-4000-8000-000000000030', '10000000-0000-4000-8000-000000000030', 'known', 'Swords to Plowshares', 'sta', 'Strixhaven Mystical Archive', '10', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot');
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('20000000-0000-4000-8000-000000000030', 'etched'),
        ('20000000-0000-4000-8000-000000000030', 'foil');
    `);
    const preview = previewDeckFileImport(
      connection,
      [
        "1 Swords to Plowshares (STA) 10 *E*",
        "1 Swords to Plowshares (STA) 10 *e*",
        "1 Fixture Commander (TST) 1 *F*",
        "1 Fixture Spell (TST) 2",
      ].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.rows.map((row) => row.value?.finish)).toEqual(["etched", "etched", "foil", "nonfoil"]);
    expect(preview.rows[0]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000030",
      finish: "etched",
    });
    expect(preview.rows[2]?.resolution).toMatchObject({ state: "matched", finish: "foil" });
    expect(preview.rows[3]?.resolution).toMatchObject({
      state: "matched",
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
    });
  });

  it("refuses an *E* finish the printing lacks exactly like *F*, and still refuses *X*", () => {
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      ["1 Fixture Spell (TST) 2 *E*", "1 Fixture Spell (TST) 2 *F*", "1 Fixture Spell (TST) 2 *X*"].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.rows.map((row) => row.resolution)).toMatchObject([
      { state: "invalid", reason: "finish-not-available" },
      { state: "invalid", reason: "finish-not-available" },
      { state: "unresolved", reason: "name-not-found" },
    ]);
  });

  it("treats *E* without a printing like *F* without a printing", () => {
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      ["1 Fixture Commander *E*", "1 Fixture Commander *F*"].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.rows.map((row) => row.value)).toEqual([
      { board: "mainboard", quantity: 1, name: "Fixture Commander", finish: "etched" },
      { board: "mainboard", quantity: 1, name: "Fixture Commander", finish: "foil" },
    ]);
    expect(preview.rows.map((row) => row.resolution)).toMatchObject([{ state: "matched" }, { state: "matched" }]);
  });

  it("does not let an active digital-only set/collector collision make the paper printing ambiguous", () => {
    const connection = fixtureDatabase();
    connection.sqlite
      .prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES ('20000000-0000-4000-8000-000000000003', ?, 'known', 'Fixture Spell', 'tst', 'Test Set', '2', 'en', 'unknown', 'not-in-source', '["arena"]', 1, 'deck-import-snapshot')
    `)
      .run(ids.oracleSpell);
    const preview = previewDeckFileImport(connection, "1 Fixture Spell (TST) 2", "manabox-deck-text-v1");
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      value: { finish: "nonfoil" },
      resolution: { state: "matched", printingId: "20000000-0000-4000-8000-000000000002" },
    });
  });

  it("parses documented deck CSV columns independent of order and keeps omitted finish unknown", () => {
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      "Name,Collector number,Set code,Quantity,Board\r\nFixture Commander,1,TST,1,Commander",
      "deck-csv-v1",
    );
    expect(preview.state).toBe("ready");
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      value: { board: "commander", setCode: "tst", collectorNumber: "1" },
      resolution: { printingId: "20000000-0000-4000-8000-000000000001" },
    });
    expect(preview.rows[0]?.resolution).not.toHaveProperty("finish");
  });

  it("converts only the reviewed source into a canonical deck, retaining exact printing locks", () => {
    const connection = fixtureDatabase();
    const content = "// COMMANDER\n1 Fixture Commander (tst) 1 *F*";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => "50000000-0000-4000-8000-000000000099",
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(document.version.entries[0]).toMatchObject({
      identity: { state: "known", oracleId: ids.oracleCommander },
      printing: {
        state: "printing",
        printingId: "20000000-0000-4000-8000-000000000001",
        finish: { state: "exact", value: "foil" },
      },
    });
    expect(() =>
      prepareDeckFileImport(connection, {
        content: `${content}\n`,
        format: "manabox-deck-text-v1",
        sourceContentSha256: preview.sourceContentSha256,
        expectedCatalogSnapshotId: "deck-import-snapshot",
        choices: [],
        deckId: "10000000-0000-4000-8000-000000000099",
        deckCreatedAt: "2026-09-16T12:00:00.000Z",
        versionId: "10000000-0000-4000-8000-000000000098",
        versionCreatedAt: "2026-09-16T12:00:00.000Z",
        title: "Fixture",
        notes: "",
        preferences,
        createEntryId: () => "50000000-0000-4000-8000-000000000099",
        createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
      }),
    ).toThrow("changed after preview");
  });

  it("accounts for malformed CSV headers, invalid rows, and missing exact printing details", () => {
    const connection = fixtureDatabase();
    expect(
      previewDeckFileImport(connection, "quantity,name,name\n1,Fixture Commander,Fixture Commander", "deck-csv-v1")
        .state,
    ).toBe("invalid");
    expect(
      previewDeckFileImport(connection, "quantity,name,sideboard\n1,Fixture Commander,true", "deck-csv-v1").rows[0],
    ).toMatchObject({ state: "invalid", resolution: { reason: "unsupported-header" } });
    expect(
      previewDeckFileImport(connection, "quantity,name,set_code\n1,Fixture Commander,tst", "deck-csv-v1").rows[0],
    ).toMatchObject({ state: "invalid", resolution: { reason: "incomplete-printing-reference" } });
    expect(
      previewDeckFileImport(connection, "quantity,name\n0,Fixture Commander", "deck-csv-v1").rows[0],
    ).toMatchObject({ state: "invalid", resolution: { reason: "invalid-quantity" } });
  });

  it("retains sideboard as its own board from CSV", () => {
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      "quantity,name,board\n1,Fixture Spell,sideboard",
      "deck-csv-v1",
    );
    expect(preview.rows[0]).toMatchObject({ state: "matched", value: { board: "sideboard" } });
  });

  it("exports supported boards using ManaBox sections without losing exact printing or foil locks", () => {
    const connection = fixtureDatabase();
    const content = [
      "// COMMANDER",
      "1 Fixture Commander (TST) 1 *F*",
      "",
      "",
      "2 Fixture Spell (TST) 2",
      "",
      "// SIDEBOARD",
      "1 Fixture Spell (TST) 2",
    ].join("\n");
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: (() => {
        let index = 0;
        return () => `50000000-0000-4000-8000-${String(++index).padStart(12, "0")}`;
      })(),
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(exportManaBoxDeckText(connection, document)).toBe(
      [
        "// COMMANDER",
        "1 Fixture Commander (TST) 1 *F*",
        "",
        "2 Fixture Spell (TST) 2",
        "",
        "// SIDEBOARD",
        "1 Fixture Spell (TST) 2",
        "",
      ].join("\n"),
    );
    const before = structuredClone(document);
    const databaseBefore = connection.sqlite.serialize();
    for (const destination of ["manabox", "moxfield", "arena", "mtgo", "plain-text"] as const) {
      const result = previewDeckTextExport(connection, document, { destination, includePrintings: false });
      expect(result.state).toBe("available");
      if (result.state !== "available") throw new Error(result.detail);
      expect(result.versionId).toBe(document.version.versionId);
      expect(result.losses).toContainEqual(expect.objectContaining({ code: "printing-choices" }));
      if (destination === "manabox")
        expect(result.content).toBe(exportManaBoxDeckText(connection, document, { includePrintings: false }));
      else if (destination !== "plain-text") {
        const decoded = previewDeckFileImport(connection, result.content, "manabox-deck-text-v1");
        expect(decoded.summary.parsedQuantity).toBe(3);
        expect(decoded.rows.map((row) => row.value?.board)).toEqual(["mainboard", "mainboard"]);
        expect(result.losses).toContainEqual(expect.objectContaining({ code: "commander-placement" }));
        expect(result.losses).toContainEqual(expect.objectContaining({ code: "omitted-board" }));
      }
    }
    const exact = previewDeckTextExport(connection, document, { destination: "manabox", includePrintings: true });
    expect(exact).toMatchObject({
      state: "available",
      content: exportManaBoxDeckText(connection, document),
      losses: [],
    });
    expect(previewDeckTextExport(connection, document, { destination: "arena", includePrintings: true })).toMatchObject(
      { state: "unavailable" },
    );
    expect(connection.sqlite.serialize().equals(databaseBefore)).toBe(true);
    const namesOnly = exportManaBoxDeckText(connection, document, { includePrintings: false });
    expect(namesOnly).toBe("// COMMANDER\n1 Fixture Commander\n\n2 Fixture Spell\n\n// SIDEBOARD\n1 Fixture Spell\n");
    expect(document).toEqual(before);
    const restored = previewDeckFileImport(connection, namesOnly, "manabox-deck-text-v1");
    expect(restored.state).toBe("ready");
    expect(restored.summary).toMatchObject({ sourceRows: 3, parsedQuantity: 4 });
    expect(restored.rows.map((row) => row.value?.board)).toEqual(["commander", "mainboard", "sideboard"]);
    const commanderPrinting = before.version.entries[0]!.printing;
    if (commanderPrinting.state !== "printing") throw new Error("Fixture requires a printing");
    const omitted = structuredClone(document);
    omitted.version.entries[0]!.printing = {
      state: "printing",
      printingId: commanderPrinting.printingId,
      finish: { state: "exact", value: "etched" },
    };
    expect(exportManaBoxDeckText(connection, omitted)).toContain("Fixture Commander (TST) 1 *E*");
    expect(exportManaBoxDeckText(connection, omitted, { includePrintings: false })).toBe(namesOnly);
    omitted.version.entries[0]!.printing = {
      state: "printing",
      printingId: commanderPrinting.printingId,
      finish: { state: "any" },
    };
    expect(exportManaBoxDeckText(connection, omitted)).toContain("Fixture Commander (TST) 1 *F*");
    for (const entry of omitted.version.entries)
      if (entry.printing.state === "printing") entry.printing.finish = { state: "any" };
    for (const [format, content] of [
      ["manabox-deck-text-v1", exportManaBoxDeckText(connection, omitted)],
      ["deck-csv-v1", exportDeckCsv(connection, omitted)],
    ] as const) {
      const roundTrip = previewDeckFileImport(connection, content, format);
      expect(
        roundTrip.rows.map((row) => (row.resolution.state === "matched" ? row.resolution.printingId : null)),
      ).toEqual(
        omitted.version.entries.map((entry) =>
          entry.printing.state === "printing" ? entry.printing.printingId : null,
        ),
      );
    }
    connection.sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ?").run(commanderPrinting.printingId);
    expect(() => exportManaBoxDeckText(connection, omitted)).toThrow("Fixture Commander");
    expect(() => exportDeckCsv(connection, omitted)).toThrow("Fixture Commander");
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'etched')")
      .run(commanderPrinting.printingId);
    expect(exportManaBoxDeckText(connection, omitted)).toContain("Fixture Commander (TST) 1 *E*");
    expect(exportManaBoxDeckText(connection, omitted, { includePrintings: false })).toBe(namesOnly);
    omitted.version.entries[0]!.board = "maybeboard";
    expect(() => exportManaBoxDeckText(connection, omitted, { includePrintings: false })).toThrow();
    omitted.version.entries[0]!.board = "commander";
    omitted.version.entries[0]!.name = "Unsafe\nName";
    expect(() => exportManaBoxDeckText(connection, omitted, { includePrintings: false })).toThrow();
    omitted.version.entries[0]!.name = "Fixture Commander";
    omitted.version.entries[0]!.identity = {
      state: "unknown",
      reason: "unresolved",
      unresolvedId: unresolvedDeckIdentityIdSchema.parse("60000000-0000-4000-8000-000000000099"),
    };
    expect(() => exportManaBoxDeckText(connection, omitted, { includePrintings: false })).toThrow();
  });

  it("allows an ambiguous import row to remain an explicit unknown without choosing a candidate", () => {
    const connection = fixtureDatabase();
    for (const oracleId of [ids.oracleSpell, ids.oracleAmbiguous])
      connection.sqlite
        .prepare(`
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES (?, 'face', 0, 'Shared Alias', 'shared alias', 'deck-import-snapshot')
    `)
        .run(oracleId);
    const content = "quantity,name\n1,Shared Alias";
    const preview = previewDeckFileImport(connection, content, "deck-csv-v1");
    const document = prepareDeckFileImport(connection, {
      content,
      format: "deck-csv-v1",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [{ lineNumber: 2, state: "unresolved" }],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => "50000000-0000-4000-8000-000000000099",
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    expect(document.version.entries[0]).toMatchObject({
      name: "Shared Alias",
      identity: { state: "unknown", reason: "unresolved" },
      printing: { state: "unlocked" },
    });
  });
});

describe("P2-01B.4-R4 deterministic preview reuse (D080)", () => {
  function applyInput(
    content: string,
    format: "manabox-deck-text-v1" | "deck-csv-v1",
    sourceContentSha256: string,
    deckFormat?: "commander-paper-multiplayer" | "no-format",
  ): PrepareDeckFileImportInput {
    let entryIndex = 0;
    return {
      content,
      format,
      ...(deckFormat ? { deckFormat } : {}),
      sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: deckIdSchema.parse("10000000-0000-4000-8000-000000000099"),
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000098"),
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    };
  }

  it("keeps explicit No format and the Commander default for TXT and CSV", () => {
    const connection = fixtureDatabase();
    const cases = [
      {
        content: "// COMMANDER\n1 Fixture Commander\n\n1 Fixture Spell",
        format: "manabox-deck-text-v1" as const,
      },
      {
        content: "quantity,name,board\n1,Fixture Commander,commander\n1,Fixture Spell,mainboard",
        format: "deck-csv-v1" as const,
      },
    ];
    for (const { content, format } of cases) {
      const preview = previewDeckFileImport(connection, content, format, undefined, "no-format");
      expect(preview.state).toBe("ready");
      const noFormat = prepareDeckFileImport(
        connection,
        applyInput(content, format, preview.sourceContentSha256, "no-format"),
      );
      expect(noFormat.version.format).toBe("no-format");
      expect(noFormat.version.entries).toHaveLength(2);
      const defaulted = prepareDeckFileImport(connection, applyInput(content, format, preview.sourceContentSha256));
      expect(defaulted.version.format).toBe("commander-paper-multiplayer");
      const commander = prepareDeckFileImport(
        connection,
        applyInput(content, format, preview.sourceContentSha256, "commander-paper-multiplayer"),
      );
      expect(commander.version.format).toBe("commander-paper-multiplayer");
    }
  });

  it("uses one reviewed source for either format without re-interpreting unspecified previews", () => {
    const connection = fixtureDatabase();
    const content = "// COMMANDER\n1 Fixture Commander\n\n1 Fixture Spell";
    const preview = previewDeckFileImport(
      connection,
      content,
      "manabox-deck-text-v1",
      undefined,
      "commander-paper-multiplayer",
    );
    const noFormat = prepareDeckFileImport(
      connection,
      applyInput(content, "manabox-deck-text-v1", preview.sourceContentSha256, "no-format"),
      preview,
    );
    const commander = prepareDeckFileImport(
      connection,
      applyInput(content, "manabox-deck-text-v1", preview.sourceContentSha256, "commander-paper-multiplayer"),
      preview,
    );
    expect(noFormat.version.format).toBe("no-format");
    expect(commander.version.format).toBe("commander-paper-multiplayer");
    expect(noFormat.version.entries).toEqual(commander.version.entries);

    const unmarkedContent = "1 Fixture Commander";
    const unmarkedPreview = previewDeckFileImport(connection, unmarkedContent, "manabox-deck-text-v1");
    expect(unmarkedPreview.rows[0]?.value?.board).toBe("mainboard");
    const unmarkedNoFormat = prepareDeckFileImport(
      connection,
      applyInput(unmarkedContent, "manabox-deck-text-v1", unmarkedPreview.sourceContentSha256, "no-format"),
    );
    expect(unmarkedNoFormat.version.format).toBe("no-format");
    expect(unmarkedNoFormat.version.entries[0]?.board).toBe("mainboard");
  });

  it("reuses a cached preview to produce the identical canonical document", () => {
    const connection = fixtureDatabase();
    const content = "// COMMANDER\n1 Fixture Commander (tst) 1 *F*";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    const full = prepareDeckFileImport(
      connection,
      applyInput(content, "manabox-deck-text-v1", preview.sourceContentSha256),
    );
    const reused = prepareDeckFileImport(
      connection,
      applyInput(content, "manabox-deck-text-v1", preview.sourceContentSha256),
      preview,
    );
    expect(reused).toEqual(full);
  });

  it("rejects a cached preview whose source hash no longer matches the submitted content", () => {
    const connection = fixtureDatabase();
    const content = "// COMMANDER\n1 Fixture Commander (tst) 1 *F*";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(() =>
      prepareDeckFileImport(connection, applyInput(content, "manabox-deck-text-v1", "0".repeat(64)), preview),
    ).toThrow("changed after preview");
  });

  it("rejects a cached preview produced for a different file format", () => {
    const connection = fixtureDatabase();
    const manaboxPreview = previewDeckFileImport(
      connection,
      "// COMMANDER\n1 Fixture Commander (tst) 1 *F*",
      "manabox-deck-text-v1",
    );
    const csvContent = "quantity,name\n1,Fixture Commander";
    const csvPreview = previewDeckFileImport(connection, csvContent, "deck-csv-v1");
    expect(() =>
      prepareDeckFileImport(
        connection,
        applyInput(csvContent, "deck-csv-v1", csvPreview.sourceContentSha256),
        manaboxPreview,
      ),
    ).toThrow("format changed");
  });

  it("resolves duplicate name-only rows identically through the in-preview memo", () => {
    const connection = fixtureDatabase();
    const content = "quantity,name\n4,Fixture Commander\n2,Fixture Spell\n2,Fixture Commander";
    const preview = previewDeckFileImport(connection, content, "deck-csv-v1");
    expect(preview.state).toBe("ready");
    expect(preview.rows).toHaveLength(3);
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      resolution: { state: "matched", oracleId: { state: "known", value: ids.oracleCommander } },
    });
    expect(preview.rows[2]).toMatchObject({
      state: "matched",
      resolution: { state: "matched", oracleId: { state: "known", value: ids.oracleCommander } },
    });
  });

  it("locks the exact printing from a CSV scryfall_id row", () => {
    const connection = fixtureDatabase();
    const content =
      "quantity,name,scryfall_id,board,finish\n1,Fixture Spell,20000000-0000-4000-8000-000000000002,mainboard,nonfoil";
    const preview = previewDeckFileImport(connection, content, "deck-csv-v1");
    expect(preview.rows[0]).toMatchObject({
      state: "matched",
      resolution: { state: "matched", printingId: "20000000-0000-4000-8000-000000000002", finish: "nonfoil" },
    });
  });

  it("skips unmatched names without a review choice and still keeps an explicit unknown when asked", () => {
    const connection = fixtureDatabase();
    const content = "1 Fixture Commander\n1 Missing Fixture";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.summary).toMatchObject({ matchedRows: 1, unresolvedRows: 1 });
    let entryIndex = 0;
    const input = {
      content,
      format: "manabox-deck-text-v1" as const,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    };
    const matchedOnly = prepareDeckFileImport(connection, { ...input, choices: [] }, preview);
    expect(matchedOnly.version.entries).toHaveLength(1);
    expect(matchedOnly.version.entries[0]?.name).toBe("Fixture Commander");

    entryIndex = 0;
    const explicitUnknown = prepareDeckFileImport(
      connection,
      { ...input, choices: [{ lineNumber: 2, state: "unresolved" }] },
      preview,
    );
    expect(explicitUnknown.version.entries).toHaveLength(2);
    expect(explicitUnknown.version.entries[1]).toMatchObject({
      name: "Missing Fixture",
      identity: { state: "unknown", reason: "unresolved" },
      printing: { state: "unlocked" },
    });
  });

  it("skips per-line invalid failures but still refuses a structural file failure", () => {
    const connection = fixtureDatabase();
    const content = [
      "// Notes",
      "1 Fixture Spell (tst) 2 *F*",
      "not a card line",
      "1 Fixture Commander (tst) 1 *F*",
    ].join("\n");
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.state).toBe("needs-review");
    expect(preview.rows.map((row) => row.state)).toEqual(["invalid", "invalid", "matched"]);
    expect(preview.summary).toMatchObject({ matchedRows: 1, invalidRows: 2 });

    let entryIndex = 0;
    const input = {
      content,
      format: "manabox-deck-text-v1" as const,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    };
    const document = prepareDeckFileImport(connection, { ...input, choices: [] }, preview);
    expect(document.version.entries).toHaveLength(1);
    expect(document.version.entries[0]?.name).toBe("Fixture Commander");

    const allFailing = previewDeckFileImport(connection, "1 Missing Fixture", "manabox-deck-text-v1");
    const empty = prepareDeckFileImport(
      connection,
      {
        ...input,
        content: "1 Missing Fixture",
        sourceContentSha256: allFailing.sourceContentSha256,
        choices: [],
      },
      allFailing,
    );
    expect(empty.version.entries).toHaveLength(0);

    const tooLarge = "x".repeat(2 * 1024 * 1024 + 1);
    const blocked = previewDeckFileImport(connection, tooLarge, "manabox-deck-text-v1");
    expect(blocked.state).toBe("invalid");
    expect(() =>
      prepareDeckFileImport(
        connection,
        { ...input, content: tooLarge, sourceContentSha256: blocked.sourceContentSha256, choices: [] },
        blocked,
      ),
    ).toThrow("Invalid deck file");
  });

  it("ignores trailing comments and section markers after the card-row limit", () => {
    const content = Array.from({ length: 20_000 }, () => "1 Fixture Spell").join("\n");
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      `${content}\n// Notes\n// SIDEBOARD\n# More notes`,
      "manabox-deck-text-v1",
    );
    expect(preview.summary).toMatchObject({ sourceRows: 20_000, invalidRows: 0, matchedRows: 20_000 });
    const overflow = previewDeckFileImport(
      fixtureDatabase(),
      `${content}\n// Notes\n1 Fixture Spell`,
      "manabox-deck-text-v1",
    );
    expect(overflow.rows.at(-1)?.resolution).toMatchObject({ state: "invalid", reason: "too-many-rows" });
  });

  it("ignores unknown // comments without listing, counting, or resetting the board", () => {
    const connection = fixtureDatabase();
    const content = [
      "// COMMANDER",
      "1 Fixture Commander (tst) 1 *F*",
      "// Notes: keep the commander list together http://example.test",
      "1 Fixture Spell (tst) 2",
      "",
      "",
      "// SIDEBOARD",
      "1 Fixture Spell (tst) 2",
    ].join("\n");
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.state).toBe("ready");
    expect(preview.summary).toMatchObject({ sourceRows: 3, matchedRows: 3, invalidRows: 0 });
    expect(preview.rows.map((row) => row.value?.board)).toEqual(["commander", "commander", "sideboard"]);
    expect(preview.rows.some((row) => row.raw.includes("Notes"))).toBe(false);

    let entryIndex = 0;
    const document = prepareDeckFileImport(
      connection,
      {
        content,
        format: "manabox-deck-text-v1",
        sourceContentSha256: preview.sourceContentSha256,
        expectedCatalogSnapshotId: "deck-import-snapshot",
        choices: [],
        deckId: "10000000-0000-4000-8000-000000000099",
        deckCreatedAt: "2026-09-16T12:00:00.000Z",
        versionId: "10000000-0000-4000-8000-000000000098",
        versionCreatedAt: "2026-09-16T12:00:00.000Z",
        title: "Fixture",
        notes: "",
        preferences,
        createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
        createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
      },
      preview,
    );
    expect(document.version.entries.map((entry) => entry.board)).toEqual(["commander", "commander", "sideboard"]);
  });

  it("keeps a 15-card sideboard and every other board through save and reload", () => {
    const connection = fixtureDatabase();
    const content = [
      "// COMMANDER",
      "1 Fixture Commander",
      "// MAINBOARD",
      "99 Fixture Spell",
      "// SIDEBOARD",
      ...Array.from({ length: 15 }, () => "1 Other Fixture Spell"),
      "// CONSIDERING",
      "1 Fixture Spell",
      "// MAYBEBOARD",
      "1 Fixture Spell",
      "// COMPANION",
      "1 Fixture Spell",
    ].join("\n");
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(preview.state).toBe("ready");
    expect(preview.rows.map((row) => row.value?.board)).toEqual([
      "commander",
      "mainboard",
      ...Array.from({ length: 15 }, () => "sideboard"),
      "considering",
      "maybeboard",
      "companion",
    ]);

    let entryIndex = 0;
    const document = prepareDeckFileImport(
      connection,
      {
        content,
        format: "manabox-deck-text-v1",
        sourceContentSha256: preview.sourceContentSha256,
        expectedCatalogSnapshotId: "deck-import-snapshot",
        choices: [],
        deckId: "10000000-0000-4000-8000-000000000099",
        deckCreatedAt: "2026-09-16T12:00:00.000Z",
        versionId: "10000000-0000-4000-8000-000000000098",
        versionCreatedAt: "2026-09-16T12:00:00.000Z",
        title: "Fixture",
        notes: "",
        preferences,
        createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
        createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
      },
      preview,
    );
    const boardCounts = (entries: typeof document.version.entries) => {
      const counts = new Map<string, number>();
      for (const entry of entries) counts.set(entry.board, (counts.get(entry.board) ?? 0) + 1);
      return counts;
    };
    const expectedCounts = new Map([
      ["commander", 1],
      ["mainboard", 1],
      ["sideboard", 15],
      ["considering", 1],
      ["maybeboard", 1],
      ["companion", 1],
    ]);
    expect(boardCounts(document.version.entries)).toEqual(expectedCounts);

    const saved = createDeck(connection, document);
    expect(getActiveDeck(connection, saved.deckId)).toEqual(saved);
    expect(boardCounts(saved.version.entries)).toEqual(expectedCounts);
    expect(
      saved.version.entries
        .filter((entry) => entry.board === "sideboard")
        .every((entry) => entry.name === "Other Fixture Spell"),
    ).toBe(true);
  });

  it("keeps exact printing and finish refusals ahead of fuzzy name matching", () => {
    const preview = previewDeckFileImport(
      fixtureDatabase(),
      ["1 Fixture Spel (tst) 2 *F*", "1 Fixture Spell (tst) 2 *F*", "1 Fixture Spel (tst) 999"].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.rows.map((row) => row.resolution)).toMatchObject([
      { state: "invalid", reason: "printing-name-conflict" },
      { state: "invalid", reason: "finish-not-available" },
      { state: "unresolved", reason: "printing-reference-not-found" },
    ]);
  });

  it("auto-matches a misspelled name only when exactly one close catalog name exists", () => {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES
        ('10000000-0000-4000-8000-000000000020', 'Llanowar Elves', 'normal', '[]', 1, 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000021', 'Fixture Sped', 'normal', '[]', 1, 'deck-import-snapshot');
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES
        ('10000000-0000-4000-8000-000000000020', 'primary', -1, 'Llanowar Elves', 'llanowar elves', 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000021', 'primary', -1, 'Fixture Sped', 'fixture sped', 'deck-import-snapshot');
    `);
    const preview = previewDeckFileImport(
      connection,
      ["1 Llanowar Elvs", "1 Fixture Spel", "1 Galactic Banana Dragon", "1 Fixture Spell"].join("\n"),
      "manabox-deck-text-v1",
    );
    expect(preview.rows[0]?.resolution).toMatchObject({
      state: "matched",
      adaptedFrom: "Llanowar Elvs",
      canonicalName: "Llanowar Elves",
    });

    expect(preview.rows.map((row) => row.state)).toEqual(["matched", "unresolved", "unresolved", "matched"]);
    expect(preview.rows[0]).toMatchObject({
      value: { name: "Llanowar Elves" },
      resolution: {
        state: "matched",
        oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000020" },
      },
    });
    expect(preview.rows[1]?.resolution).toMatchObject({ state: "unresolved", reason: "name-not-found" });
    expect(preview.rows[2]?.resolution).toMatchObject({ state: "unresolved", reason: "name-not-found" });
    expect(preview.rows[3]?.resolution).toMatchObject({
      state: "matched",
      oracleId: { state: "known", value: ids.oracleSpell },
    });
    expect(preview.summary).toMatchObject({ matchedRows: 2, unresolvedRows: 2 });
  });

  it("adds an imported line's quantity to a matching existing deck line", () => {
    const connection = fixtureDatabase();
    const content = "1 Fixture Spell (tst) 2";
    const preview = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    let entryIndex = 0;
    const input = {
      content,
      format: "manabox-deck-text-v1" as const,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [] as const,
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    };
    const first = prepareDeckFileImport(connection, input, preview);
    const existingEntryId = first.version.entries[0]!.entryId;

    entryIndex = 0;
    const repeated = prepareDeckFileImport(
      connection,
      input,
      previewDeckFileImport(connection, content, "manabox-deck-text-v1"),
    );
    const merged = mergeDeckFileImportEntries(first.version.entries, repeated.version.entries);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ entryId: existingEntryId, quantity: 2 });

    const secondContent = "1 Fixture Commander (tst) 1 *F*";
    const secondPreview = previewDeckFileImport(connection, secondContent, "manabox-deck-text-v1");
    const appended = prepareDeckFileImport(
      connection,
      { ...input, content: secondContent, sourceContentSha256: secondPreview.sourceContentSha256 },
      secondPreview,
    );
    expect(
      mergeDeckFileImportEntries(merged, appended.version.entries).map((entry) => [entry.name, entry.quantity]),
    ).toEqual([
      ["Fixture Spell", 2],
      ["Fixture Commander", 1],
    ]);
  });

  it("classifies per-line conflicts and a structural row limit", () => {
    const connection = fixtureDatabase();
    let entryIndex = 0;
    const input = (content: string, preview: ReturnType<typeof previewDeckFileImport>) => ({
      content,
      format: "manabox-deck-text-v1" as const,
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    const cases = [
      { reason: "printing-name-conflict", content: "1 Fixture Commander (tst) 2", blocking: false },
      { reason: "finish-not-available", content: "1 Fixture Commander (tst) 1", blocking: false },
      {
        reason: "too-many-rows",
        content: Array.from({ length: 20_001 }, () => "1 Fixture Commander").join("\n"),
        blocking: true,
      },
    ] as const;

    for (const testCase of cases) {
      const preview = previewDeckFileImport(connection, testCase.content, "manabox-deck-text-v1");
      expect(preview.state, testCase.reason).toBe(testCase.blocking ? "invalid" : "needs-review");
      if (testCase.blocking) {
        expect(() => prepareDeckFileImport(connection, input(testCase.content, preview), preview)).toThrow(
          "Invalid deck file",
        );
        continue;
      }
      expect(preview.rows[0], testCase.reason).toMatchObject({
        state: "invalid",
        resolution: { state: "invalid", reason: testCase.reason },
      });
      expect(prepareDeckFileImport(connection, input(testCase.content, preview), preview).version.entries).toHaveLength(
        0,
      );
    }
  });

  it("resolves the progressive preview in monotonic batches with the same result", async () => {
    const connection = fixtureDatabase();
    const content = Array.from({ length: 120 }, () => "1 Fixture Commander").join("\n");
    const progress: Array<{ completed: number; total: number }> = [];
    const progressive = await previewDeckFileImportProgressive(
      connection,
      content,
      "manabox-deck-text-v1",
      undefined,
      (update) => progress.push(update),
    );
    const synchronous = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    expect(progressive).toEqual(synchronous);
    expect(progress[0]).toEqual({ completed: 0, total: 120 });
    expect(progress.length).toBeGreaterThan(2);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index]!.completed).toBeGreaterThanOrEqual(progress[index - 1]!.completed);
    }
    expect(progress.at(-1)).toEqual({ completed: 120, total: 120 });
  });
});

// #1550: the shapes Moxfield's Export dialog (Copy for Moxfield / Arena / MTGO / Plain Text, Download for
// MTGO) hands out, rebuilt from the test catalog's own cards. Every shape imports silently through the one
// text format; no picker, no error for a recognised variant.
describe("#1550 Moxfield, Arena and MTGO export shapes", () => {
  const importText = (connection: DatabaseConnection, content: string) =>
    previewDeckFileImport(connection, content, "manabox-deck-text-v1");
  const shape = (preview: ReturnType<typeof importText>) =>
    preview.rows.map((row) => `${row.value?.board}:${row.value?.quantity}:${row.value?.name}`);

  function extendedFixture(): DatabaseConnection {
    const connection = fixtureDatabase();
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000040', 'Fixture Front // Fixture Back', 'transform', '[]', 1, 'deck-import-snapshot');
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id) VALUES
        ('10000000-0000-4000-8000-000000000040', 'primary', -1, 'Fixture Front // Fixture Back', 'fixture front fixture back', 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000040', 'face', 0, 'Fixture Front', 'fixture front', 'deck-import-snapshot'),
        ('10000000-0000-4000-8000-000000000040', 'face', 1, 'Fixture Back', 'fixture back', 'deck-import-snapshot');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
        released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000000040', '10000000-0000-4000-8000-000000000040', 'known', 'Fixture Front // Fixture Back', 'tst', 'Test Set', '40', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot'),
        ('20000000-0000-4000-8000-000000000041', '${ids.oracleSpell}', 'known', 'Fixture Spell', 'plt', 'Test List', 'ABC-5', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-import-snapshot');
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('20000000-0000-4000-8000-000000000040', 'nonfoil'),
        ('20000000-0000-4000-8000-000000000041', 'nonfoil');
    `);
    return connection;
  }

  it("reads Copy for Moxfield: (SET) number, *F*, set-prefixed numbers, double-faced names and the SIDEBOARD: header", () => {
    const connection = extendedFixture();
    const preview = importText(
      connection,
      [
        "1 Fixture Commander (TST) 1 *F*",
        "1 Fixture Front / Fixture Back (TST) 40",
        "1x Fixture Spell (PLT) ABC-5",
        "3 Other Fixture Spell",
        "",
        "SIDEBOARD:",
        "1 Fixture Spell (TST) 2",
      ].join("\n"),
    );
    expect(preview.state).toBe("ready");
    expect(shape(preview)).toEqual([
      `mainboard:1:Fixture Commander`,
      `mainboard:1:Fixture Front / Fixture Back`,
      `mainboard:1:Fixture Spell`,
      `mainboard:3:Other Fixture Spell`,
      `sideboard:1:Fixture Spell`,
    ]);
    expect(preview.rows.map((row) => row.resolution.state)).toEqual([
      "matched",
      "matched",
      "matched",
      "matched",
      "matched",
    ]);
    expect(preview.rows[0]?.resolution).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000001",
      finish: "foil",
    });
    expect(preview.rows[2]?.resolution).toMatchObject({ printingId: "20000000-0000-4000-8000-000000000041" });
  });

  it("reads Copy for Arena: About/Name header lines are skipped, Commander/Deck/Sideboard sections keep their boards", async () => {
    const connection = extendedFixture();
    const content = [
      "About",
      "Name Fixture Deck Title",
      "",
      "Commander",
      "1 Fixture Commander",
      "",
      "Deck",
      "1 Fixture Spell",
      "2 Other Fixture Spell",
      "",
      "Sideboard",
      "1 Fixture Front // Fixture Back",
    ].join("\n");
    const totals: number[] = [];
    const progressive = await previewDeckFileImportProgressive(
      connection,
      content,
      "manabox-deck-text-v1",
      undefined,
      ({ total }) => totals.push(total),
    );
    expect(totals.every((total) => total === 4)).toBe(true);
    const preview = importText(connection, content);
    expect(progressive).toEqual(preview);
    expect(preview.state).toBe("ready");
    expect(preview.summary.invalidRows).toBe(0);
    expect(shape(preview)).toEqual([
      `commander:1:Fixture Commander`,
      `mainboard:1:Fixture Spell`,
      `mainboard:2:Other Fixture Spell`,
      `sideboard:1:Fixture Front // Fixture Back`,
    ]);
  });

  it("reads Copy for Arena without a Commander section (About, blank, Deck only)", () => {
    const preview = importText(fixtureDatabase(), "About\nName Fixture Deck Title\n\nDeck\n1 Fixture Spell\n");
    expect(preview.summary.invalidRows).toBe(0);
    expect(shape(preview)).toEqual([`mainboard:1:Fixture Spell`]);
  });

  it("does not swallow cards after an empty About header without a blank line", async () => {
    const connection = fixtureDatabase();
    const content = "About\nDeck\n1 Fixture Spell\n1 Definitely Not A Real Card";
    const preview = importText(connection, content);
    expect(shape(preview)).toEqual(["mainboard:1:Fixture Spell", "mainboard:1:Definitely Not A Real Card"]);
    expect(preview.rows[1]).toMatchObject({ state: "unresolved", resolution: { reason: "name-not-found" } });
    expect(await previewDeckFileImportProgressive(connection, content, "manabox-deck-text-v1")).toEqual(preview);
  });

  it("reads Copy for MTGO / Plain Text / Download: the unmarked trailing block after a 99-card main is the commander", () => {
    const connection = fixtureDatabase();
    const withSideboard = importText(
      connection,
      ["99 Other Fixture Spell", "", "SIDEBOARD:", "2 Fixture Spell", "", "1 Fixture Commander"].join("\n"),
    );
    expect(shape(withSideboard)).toEqual([
      `mainboard:99:Other Fixture Spell`,
      `sideboard:2:Fixture Spell`,
      `commander:1:Fixture Commander`,
    ]);
    const noSideboard = importText(connection, "99 Other Fixture Spell\n\n1 Fixture Commander\n");
    expect(shape(noSideboard)).toEqual([`mainboard:99:Other Fixture Spell`, `commander:1:Fixture Commander`]);
    // Two partner commanders leave a 98-card main.
    const partners = importText(connection, "98 Other Fixture Spell\n\n1 Fixture Commander\n1 Fixture Spell\n");
    expect(shape(partners)).toEqual([
      `mainboard:98:Other Fixture Spell`,
      `commander:1:Fixture Commander`,
      `commander:1:Fixture Spell`,
    ]);
  });

  it("keeps a trailing block in the main list when it cannot be a commander", () => {
    const connection = fixtureDatabase();
    // A 60-card main is not a Commander deck.
    expect(shape(importText(connection, "60 Other Fixture Spell\n\n1 Fixture Spell"))).toEqual([
      `mainboard:60:Other Fixture Spell`,
      `mainboard:1:Fixture Spell`,
    ]);
    // An explicit commander section wins over the trailing-block guess.
    expect(
      shape(importText(connection, "Commander\n1 Fixture Commander\n\n99 Other Fixture Spell\n\n1 Fixture Spell")),
    ).toEqual([`commander:1:Fixture Commander`, `mainboard:99:Other Fixture Spell`, `mainboard:1:Fixture Spell`]);
    // A trailing block of more than two cards is not a commander line.
    expect(
      shape(importText(connection, "97 Other Fixture Spell\n\n1 Fixture Commander\n1 Fixture Spell\n1 Fixture Spell")),
    ).toEqual([
      `mainboard:97:Other Fixture Spell`,
      `mainboard:1:Fixture Commander`,
      `mainboard:1:Fixture Spell`,
      `mainboard:1:Fixture Spell`,
    ]);
  });

  it("accepts CRLF, a BOM, trailing spaces, Considering and Maybeboard sections and etched finishes", () => {
    const connection = extendedFixture();
    connection.sqlite
      .prepare(
        "INSERT INTO printing_finishes (printing_id, finish) VALUES ('20000000-0000-4000-8000-000000000040', 'etched')",
      )
      .run();
    const preview = importText(
      connection,
      [
        "﻿Mainboard:  ",
        "1 Fixture Spell   ",
        "1 Fixture Front // Fixture Back (TST) 40 *E*  ",
        "",
        "Considering",
        "1 Other Fixture Spell",
        "",
        "Maybeboard:",
        "2 Fixture Spell",
      ].join("\r\n"),
    );
    expect(preview.summary.invalidRows).toBe(0);
    expect(shape(preview)).toEqual([
      `mainboard:1:Fixture Spell`,
      `mainboard:1:Fixture Front // Fixture Back`,
      `considering:1:Other Fixture Spell`,
      `maybeboard:2:Fixture Spell`,
    ]);
    expect(preview.rows[1]?.resolution).toMatchObject({ finish: "etched" });
  });

  it("keeps an unknown card in any shape as a visible unresolved row instead of dropping it", () => {
    const preview = importText(
      fixtureDatabase(),
      [
        "About",
        "Name Fixture Deck Title",
        "",
        "Deck",
        "1 Fixture Spell",
        "1 Definitely Not A Real Card",
        "garbage",
      ].join("\n"),
    );
    expect(preview.rows).toHaveLength(3);
    expect(preview.rows[1]).toMatchObject({ state: "unresolved", resolution: { reason: "name-not-found" } });
    expect(preview.rows[2]).toMatchObject({ state: "invalid", resolution: { reason: "invalid-line" } });
  });

  it("re-imports the app's own text exports (ManaBox, CSV and sectioned plain text) to the same boards, printings and finishes", () => {
    const connection = fixtureDatabase();
    const content = [
      "// COMMANDER",
      "1 Fixture Commander (TST) 1 *F*",
      "",
      "2 Fixture Spell (TST) 2",
      "",
      "// SIDEBOARD",
      "1 Fixture Spell (NEW) 1",
    ].join("\n");
    const source = previewDeckFileImport(connection, content, "manabox-deck-text-v1");
    const document = prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      sourceContentSha256: source.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: "10000000-0000-4000-8000-000000000099",
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: (() => {
        let index = 0;
        return () => `50000000-0000-4000-8000-${String(++index).padStart(12, "0")}`;
      })(),
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
    const summarize = (preview: ReturnType<typeof importText>) =>
      preview.rows.map((row) => [
        row.value?.board,
        row.value?.quantity,
        row.resolution.state === "matched" ? row.resolution.printingId : null,
        row.resolution.state === "matched" ? row.resolution.finish : null,
      ]);
    const expected = summarize(source);
    expect(expected.map((row) => row[0])).toEqual(["commander", "mainboard", "sideboard"]);
    expect(summarize(importText(connection, exportManaBoxDeckText(connection, document)))).toEqual(expected);
    expect(summarize(previewDeckFileImport(connection, exportDeckCsv(connection, document), "deck-csv-v1"))).toEqual(
      expected,
    );
    const plain = previewDeckTextExport(connection, document, { destination: "plain-text", includePrintings: false });
    if (plain.state !== "available") throw new Error("plain-text export must be available");
    expect(summarize(importText(connection, plain.content)).map((row) => row.slice(0, 2))).toEqual(
      expected.map((row) => row.slice(0, 2)),
    );
  });
});

describe("unmarked Commander file imports", () => {
  it("infers only an eligible single first card for text and CSV", () => {
    const db = fixtureDatabase();
    db.sqlite
      .prepare(
        "INSERT INTO source_snapshots SELECT '90000000-0000-4000-8000-000000000001', 'scryfall', 'all_cards', provider_updated_at, provider_updated_state, provider_updated_reason, retrieved_at, content_sha256, 'scryfall-card-object-v11', 'active' FROM source_snapshots WHERE id='deck-import-snapshot'",
      )
      .run();
    const card = JSON.parse(
      readFileSync(
        new URL("../../../data/fixtures/commander-legality/catalog-projection.json", import.meta.url),
        "utf8",
      ),
    )[0].card;
    card.oracle_id = ids.oracleCommander;
    const projection = normalizeScryfallCommanderCatalogFacts(card, {
      schemaVersion: 1,
      snapshotId: "90000000-0000-4000-8000-000000000001",
      provider: "scryfall",
      feed: "all_cards",
      providerUpdatedAt: { state: "known", value: "2026-09-25T00:00:00.000Z" },
      retrievedAt: "2026-09-25T01:00:00.000Z",
      contentSha256: "a".repeat(64),
      sourceSchema: "scryfall-card-object-v11",
    });
    db.sqlite
      .prepare("INSERT INTO commander_catalog_fact_snapshots VALUES ('90000000-0000-4000-8000-000000000001', 1, 1)")
      .run();
    db.sqlite
      .prepare("INSERT INTO commander_catalog_facts VALUES ('90000000-0000-4000-8000-000000000001', ?, 1, ?)")
      .run(ids.oracleCommander, JSON.stringify(projection));
    for (const [content, format] of [
      ["1 Fixture Commander\n1 Fixture Spell", "manabox-deck-text-v1"],
      ["Name,Quantity\nFixture Commander,1\nFixture Spell,1", "deck-csv-v1"],
    ] as const) {
      const result = previewDeckFileImport(db, content, format, undefined, "commander-paper-multiplayer");
      expect(result.rows[0]?.value?.board).toBe("commander");
      expect(result.notes).toEqual([
        "No commander was marked; the first line (Fixture Commander) was set as the commander.",
      ]);
    }
    for (const content of [
      "1 Fixture Spell\n1 Fixture Commander",
      "2 Fixture Commander",
      "1 Missing Card\n1 Fixture Commander",
    ]) {
      const result = previewDeckFileImport(
        db,
        content,
        "manabox-deck-text-v1",
        undefined,
        "commander-paper-multiplayer",
      );
      expect(result.rows.every((row) => row.value?.board !== "commander")).toBe(true);
      expect(result.notes?.[0]).toContain("first line is not a legal commander");
    }
    const explicit = previewDeckFileImport(
      db,
      "Commander\n1 Fixture Commander\nDeck\n1 Fixture Spell",
      "manabox-deck-text-v1",
      undefined,
      "commander-paper-multiplayer",
    );
    expect(explicit.rows[0]?.value?.board).toBe("commander");
    expect(explicit.notes).toEqual([]);
    for (const format of [undefined, "no-format"] as const) {
      const result = previewDeckFileImport(db, "1 Fixture Commander", "manabox-deck-text-v1", undefined, format);
      expect(result.rows[0]?.value?.board).toBe("mainboard");
      expect(result.notes).toEqual([]);
    }
  });
});

describe("TXT round trips with an empty commander section (#1656)", () => {
  function commanderDocument(
    connection: DatabaseConnection,
    content: string,
  ): ReturnType<typeof prepareDeckFileImport> {
    const preview = previewDeckFileImport(
      connection,
      content,
      "manabox-deck-text-v1",
      undefined,
      "commander-paper-multiplayer",
    );
    let entryIndex = 0;
    return prepareDeckFileImport(connection, {
      content,
      format: "manabox-deck-text-v1",
      deckFormat: "commander-paper-multiplayer",
      sourceContentSha256: preview.sourceContentSha256,
      expectedCatalogSnapshotId: "deck-import-snapshot",
      choices: [],
      deckId: deckIdSchema.parse("10000000-0000-4000-8000-000000000099"),
      deckCreatedAt: "2026-09-16T12:00:00.000Z",
      versionId: "10000000-0000-4000-8000-000000000098",
      versionCreatedAt: "2026-09-16T12:00:00.000Z",
      title: "Fixture",
      notes: "",
      preferences,
      createEntryId: () => `50000000-0000-4000-8000-${String(++entryIndex).padStart(12, "0")}`,
      createUnresolvedId: () => "60000000-0000-4000-8000-000000000099",
    });
  }

  function roundTrip(connection: DatabaseConnection, content: string, includePrintings: boolean) {
    const document = commanderDocument(connection, content);
    const exported = exportManaBoxDeckText(connection, document, { includePrintings });
    const preview = previewDeckFileImport(
      connection,
      exported,
      "manabox-deck-text-v1",
      undefined,
      "commander-paper-multiplayer",
    );
    return { exported, preview };
  }

  function shape(preview: ReturnType<typeof previewDeckFileImport>) {
    return preview.rows.map((row) => [row.value?.board, row.value?.quantity, row.value?.name]);
  }

  it("keeps a main-only deck's 20 Island on the mainboard with zero commander rows", () => {
    const connection = commanderFixtureDatabase();
    for (const includePrintings of [true, false]) {
      const { exported, preview } = roundTrip(connection, "20 Island (TST) 3", includePrintings);
      expect(exported.startsWith("// COMMANDER\n\n20 Island")).toBe(true);
      expect(shape(preview)).toEqual([["mainboard", 20, "Island"]]);
      expect(preview.rows.some((row) => row.value?.board === "commander")).toBe(false);
      expect(preview.notes).toEqual([]);
    }
  });

  it("keeps mainboard and sideboard separate when the commander section is empty", () => {
    const connection = commanderFixtureDatabase();
    for (const includePrintings of [true, false]) {
      const { preview } = roundTrip(
        connection,
        "20 Island (TST) 3\n\n// SIDEBOARD\n3 Fixture Spell (TST) 2",
        includePrintings,
      );
      expect(shape(preview)).toEqual([
        ["mainboard", 20, "Island"],
        ["sideboard", 3, "Fixture Spell"],
      ]);
      expect(preview.notes).toEqual([]);
    }
  });

  it("does not run the commander fallback when an empty commander section was explicit", () => {
    const connection = commanderFixtureDatabase();
    for (const includePrintings of [true, false]) {
      const { exported, preview } = roundTrip(
        connection,
        "// COMMANDER\n\n1 Fixture Commander (TST) 1 *F*\n19 Island (TST) 3",
        includePrintings,
      );
      expect(exported.startsWith("// COMMANDER\n\n1 Fixture Commander")).toBe(true);
      expect(shape(preview)).toEqual([
        ["mainboard", 1, "Fixture Commander"],
        ["mainboard", 19, "Island"],
      ]);
      expect(preview.notes).toEqual([]);
    }
  });

  it("keeps a real commander in the commander board on round trip", () => {
    const connection = commanderFixtureDatabase();
    for (const includePrintings of [true, false]) {
      const { preview } = roundTrip(
        connection,
        "// COMMANDER\n1 Fixture Commander (TST) 1 *F*\n\n3 Island (TST) 3",
        includePrintings,
      );
      expect(shape(preview)).toEqual([
        ["commander", 1, "Fixture Commander"],
        ["mainboard", 3, "Island"],
      ]);
      expect(preview.notes).toEqual([]);
    }
  });

  it("still falls back on a headerless file whose first card is a legal commander", () => {
    const connection = commanderFixtureDatabase();
    const preview = previewDeckFileImport(
      connection,
      "1 Fixture Commander (TST) 1 *F*\n3 Island (TST) 3",
      "manabox-deck-text-v1",
      undefined,
      "commander-paper-multiplayer",
    );
    expect(shape(preview)).toEqual([
      ["commander", 1, "Fixture Commander"],
      ["mainboard", 3, "Island"],
    ]);
    expect(preview.notes).toEqual([
      "No commander was marked; the first line (Fixture Commander) was set as the commander.",
    ]);
  });
});
