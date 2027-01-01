import {
  type DeckBoard,
  type DeckDocument,
  type DeckEntry,
  type DeckPreferenceSnapshot,
  type Finish,
  neutralSocialPolicy,
  unresolvedDeckIdentityIdSchema,
} from "@mtg-tool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { exportDeckCsv, previewDeckFileImport } from "./deck-file-import.js";
import { migrateDatabase } from "./migrations.js";

const ids = {
  oracleCommander: "10000000-0000-4000-8000-000000000001",
  oracleSpell: "10000000-0000-4000-8000-000000000002",
  printingCommander: "20000000-0000-4000-8000-000000000001",
  printingSpell: "20000000-0000-4000-8000-000000000002",
  missingPrinting: "20000000-0000-4000-8000-000000000099",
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
      'deck-csv-export-snapshot', 'fixture', 'all-cards', '2026-10-23T12:00:00.000Z', 'known',
      NULL, '2026-10-23T12:00:01.000Z', '${"c".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.oracleCommander}', 'Fixture Commander', 'normal', '[]', 1, 'deck-csv-export-snapshot'),
      ('${ids.oracleSpell}', 'Fixture Spell', 'normal', '[]', 1, 'deck-csv-export-snapshot');
    INSERT INTO oracle_name_aliases (
      oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
    ) VALUES
      ('${ids.oracleCommander}', 'primary', -1, 'Fixture Commander', 'fixture commander', 'deck-csv-export-snapshot'),
      ('${ids.oracleSpell}', 'primary', -1, 'Fixture Spell', 'fixture spell', 'deck-csv-export-snapshot');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
      released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.printingCommander}', '${ids.oracleCommander}', 'known', 'Fixture Commander', 'tst', 'Test Set', '1', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-csv-export-snapshot'),
      ('${ids.printingSpell}', '${ids.oracleSpell}', 'known', 'Fixture Spell', 'tst', 'Test Set', '2', 'en', 'unknown', 'not-in-source', '["paper"]', 1, 'deck-csv-export-snapshot');
    INSERT INTO printing_name_aliases (
      printing_id, name, normalized_name, language, source_snapshot_id
    ) VALUES
      ('${ids.printingCommander}', 'Fixture Commander', 'fixture commander', 'en', 'deck-csv-export-snapshot'),
      ('${ids.printingSpell}', 'Fixture Spell', 'fixture spell', 'en', 'deck-csv-export-snapshot');
    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('${ids.printingCommander}', 'nonfoil'),
      ('${ids.printingCommander}', 'foil'),
      ('${ids.printingSpell}', 'nonfoil'),
      ('${ids.printingSpell}', 'etched');
  `);
  return connection;
}

let entryNumber = 0;
function entry(
  board: DeckBoard,
  quantity: number,
  name: string,
  identity: DeckEntry["identity"],
  printing: DeckEntry["printing"] = { state: "unlocked" },
): DeckEntry {
  return {
    entryId: `90000000-0000-4000-8000-${String(++entryNumber).padStart(12, "0")}`,
    board,
    quantity,
    name,
    identity,
    printing,
  };
}

const known = (oracleId: string) => ({ state: "known" as const, oracleId: oracleId as never });
const unknownIdentity = () => ({
  state: "unknown" as const,
  unresolvedId: unresolvedDeckIdentityIdSchema.parse(
    `a0000000-0000-4000-8000-${String(++entryNumber).padStart(12, "0")}`,
  ),
  reason: "unresolved" as const,
});
const locked = (printingId: string, finish?: Finish): DeckEntry["printing"] => ({
  state: "printing",
  printingId: printingId as never,
  finish: finish ? { state: "exact", value: finish } : { state: "any" },
});

function documentWith(entries: DeckEntry[]): DeckDocument {
  return {
    schemaVersion: 1,
    deckId: "70000000-0000-4000-8000-000000000001" as never,
    createdAt: "2026-10-23T12:10:00.000Z",
    version: {
      versionId: "80000000-0000-4000-8000-000000000001" as never,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-10-23T12:10:00.000Z",
      title: "CSV export fixture",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: entries as never,
    },
  };
}

describe("exportDeckCsv headers", () => {
  it("writes the full printing header by default and the three-column header when printings are excluded", () => {
    const connection = fixtureDatabase();
    const document = documentWith([entry("mainboard", 1, "Fixture Spell", known(ids.oracleSpell))]);

    expect(exportDeckCsv(connection, document).split("\r\n")[0]).toBe(
      "quantity,name,board,set_code,collector_number,scryfall_id,finish",
    );
    expect(exportDeckCsv(connection, document, { includePrintings: false }).split("\r\n")[0]).toBe(
      "quantity,name,board",
    );
    expect(exportDeckCsv(connection, document).endsWith("\r\n")).toBe(true);
  });

  it("quotes fields containing commas and quotes and doubles embedded quotes", () => {
    const connection = fixtureDatabase();
    const document = documentWith([
      entry("mainboard", 2, 'Fblthp, "the Lost"', unknownIdentity()),
      entry("commander", 1, "Fixture Commander", known(ids.oracleCommander)),
    ]);

    const csv = exportDeckCsv(connection, document);
    expect(csv).toContain('2,"Fblthp, ""the Lost""",mainboard,,,,');
    expect(csv).toContain("1,Fixture Commander,commander,,,,");

    const preview = previewDeckFileImport(connection, csv, "deck-csv-v1");
    expect(preview.rows.map((row) => row.value?.name)).toEqual(['Fblthp, "the Lost"', "Fixture Commander"]);
  });
});

describe("exportDeckCsv boards and printings", () => {
  it("emits every supported board marker in the document's entry order", () => {
    const connection = fixtureDatabase();
    const boards: DeckBoard[] = ["commander", "mainboard", "sideboard", "companion", "considering", "maybeboard"];
    const document = documentWith(boards.map((board) => entry(board, 1, "Fixture Spell", known(ids.oracleSpell))));

    const lines = exportDeckCsv(connection, document, { includePrintings: false }).trim().split("\r\n").slice(1);
    expect(lines.map((line) => line.split(",")[2])).toEqual(boards);
  });

  it("writes lowercase set/collector plus the printing id and exact or any finish", () => {
    const connection = fixtureDatabase();
    const document = documentWith([
      entry("mainboard", 1, "Fixture Commander", known(ids.oracleCommander), locked(ids.printingCommander, "nonfoil")),
      entry("mainboard", 2, "Fixture Commander", known(ids.oracleCommander), locked(ids.printingCommander, "foil")),
      entry("mainboard", 3, "Fixture Spell", known(ids.oracleSpell), locked(ids.printingSpell, "etched")),
      entry("mainboard", 4, "Fixture Commander", known(ids.oracleCommander), locked(ids.printingCommander)),
      entry("mainboard", 5, "Fixture Spell", known(ids.oracleSpell)),
    ]);

    expect(exportDeckCsv(connection, document).trim().split("\r\n").slice(1)).toEqual([
      `1,Fixture Commander,mainboard,tst,1,${ids.printingCommander},nonfoil`,
      `2,Fixture Commander,mainboard,tst,1,${ids.printingCommander},foil`,
      `3,Fixture Spell,mainboard,tst,2,${ids.printingSpell},etched`,
      `4,Fixture Commander,mainboard,tst,1,${ids.printingCommander},`,
      "5,Fixture Spell,mainboard,,,,",
    ]);
  });

  it("throws when an exact printing is no longer in the active paper catalog unless printings are excluded", () => {
    const connection = fixtureDatabase();
    const document = documentWith([
      entry("mainboard", 1, "Fixture Commander", known(ids.oracleCommander), locked(ids.missingPrinting, "nonfoil")),
    ]);

    expect(() => exportDeckCsv(connection, document)).toThrow(
      "An exact deck printing is no longer available in the active paper catalog.",
    );
    expect(exportDeckCsv(connection, document, { includePrintings: false })).toBe(
      "quantity,name,board\r\n1,Fixture Commander,mainboard\r\n",
    );
  });

  it("refuses card names containing CR or LF", () => {
    const connection = fixtureDatabase();
    for (const name of ["Unsafe\nName", "Unsafe\rName"]) {
      expect(() => exportDeckCsv(connection, documentWith([entry("mainboard", 1, name, unknownIdentity())]))).toThrow(
        "A card name cannot be represented on one CSV export row.",
      );
    }
  });
});

describe("exportDeckCsv round trip", () => {
  it("refuses a digital-only name and gives it no printing, because every deck is a paper deck (#463)", () => {
    const connection = fixtureDatabase();
    connection.sqlite
      .prepare("UPDATE printings SET games_json = '[\"arena\"]' WHERE printing_id = ?")
      .run(ids.printingSpell);
    const preview = previewDeckFileImport(
      connection,
      "quantity,name,board\n1,Fixture Spell,mainboard\n",
      "deck-csv-v1",
    );
    expect(preview.rows[0]).toMatchObject({
      state: "unresolved",
      resolution: { state: "unresolved", reason: "no-paper-printing" },
    });
    expect(preview.rows[0]!.resolution).not.toHaveProperty("printingId");
  });

  it("keeps exact printings and finishes, and gives name-only rows the Cards-tab default printing", () => {
    const connection = fixtureDatabase();
    const commander = locked(ids.printingCommander, "foil");
    const anyFinish = locked(ids.printingCommander);
    const etched = locked(ids.printingSpell, "etched");
    const sources = [
      entry("commander", 1, "Fixture Commander", known(ids.oracleCommander), commander),
      entry("mainboard", 4, "Fixture Spell", known(ids.oracleSpell), locked(ids.printingSpell, "nonfoil")),
      entry("sideboard", 2, "Fixture Spell", known(ids.oracleSpell), etched),
      entry("companion", 1, "Fixture Commander", known(ids.oracleCommander), anyFinish),
      entry("considering", 3, "Fixture Spell", known(ids.oracleSpell)),
      entry("maybeboard", 5, "Fixture Commander", known(ids.oracleCommander)),
    ];
    const document = documentWith(sources);
    const csv = exportDeckCsv(connection, document);
    const preview = previewDeckFileImport(connection, csv, "deck-csv-v1");

    expect(preview.format).toBe("deck-csv-v1");
    expect(preview.state).toBe("ready");
    expect(preview.rows).toHaveLength(sources.length);
    for (const [index, source] of sources.entries()) {
      const row = preview.rows[index]!;
      expect(row.value).toMatchObject({
        quantity: source.quantity,
        board: source.board,
        name: source.name,
      });
      if (source.printing.state === "printing") {
        expect(row.resolution).toMatchObject({
          state: "matched",
          printingId: source.printing.printingId,
        });
        if (source.printing.finish.state === "exact")
          expect(row.resolution).toMatchObject({ finish: source.printing.finish.value });
        else expect(row.resolution).not.toHaveProperty("finish");
      } else {
        // An exported unlocked row has empty printing columns, so it re-imports
        // with the Cards-tab default printing (D110) rather than staying unlocked.
        expect(row.resolution).toMatchObject({
          state: "matched",
          printingId:
            source.identity.state === "known" && source.identity.oracleId === ids.oracleCommander
              ? ids.printingCommander
              : ids.printingSpell,
        });
        expect(row.resolution).not.toHaveProperty("finish");
      }
    }
  });
});
