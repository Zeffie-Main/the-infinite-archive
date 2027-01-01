import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogReadView } from "./catalog-read-view.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { buildPreconCopyDocument, loadPreconDirectory, PreconCopyRefusedError } from "./precon-directory.js";

const printingId = "20000000-0000-4000-8000-000000000001";
const missingId = "20000000-0000-4000-8000-000000000002";
const tokenPrintingId = "20000000-0000-4000-8000-000000000004";
const missingTokenId = "20000000-0000-4000-8000-000000000005";
const oracleId = "10000000-0000-4000-8000-000000000001";
const sourceId = "30000000-0000-4000-8000-000000000001";
const commander = { name: "Example Commander", setCode: "TST", number: "001", count: 1, scryfallId: printingId };
const missing = { ...commander, number: "002a", count: 2, scryfallId: missingId };
const deck = {
  id: "sample_TST",
  name: "Sample",
  setCode: "TST",
  releaseDate: "2026-01-02",
  type: "Commander Deck",
  commanders: [commander],
  mainBoard: [missing],
};
const source = {
  name: "MTGJSON",
  url: "https://mtgjson.com/api/v5/DeckList.json",
  version: "authored-fixture",
  date: "2026-01-02",
  licence: "MIT",
  attribution: "Precon decklists from MTGJSON (mtgjson.com), MIT",
  sha256: "a".repeat(64),
  dedupeRule: "Authored fixture",
};

let root: string;
let catalog: DatabaseConnection;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archive-precons-"));
  catalog = openDatabase(":memory:");
  migrateDatabase(catalog);
});
afterEach(() => {
  catalog.close();
  rmSync(root, { recursive: true, force: true });
});

function writeProjection(precons: unknown[]) {
  const filename = join(root, "precons.json");
  writeFileSync(filename, JSON.stringify({ source, precons }));
  return filename;
}

describe("pinned precon directory", () => {
  it("resolves exact active printing IDs and preserves unmatched printed details and counts", () => {
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
        '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', '${commander.name}', 'normal', '["U","W"]', 1, '${sourceId}');
      INSERT INTO card_faces (oracle_id, face_index, name, facts_json)
      VALUES ('${oracleId}', 0, '${commander.name}',
        '{"typeLine":{"state":"known","value":"Legendary Planeswalker — Fixture"}}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', '${commander.name}', 'tst', 'Test Set',
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri_state,
        small_uri_reason, normal_uri, normal_uri_state, source_snapshot_id)
      VALUES ('${printingId}', 0, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/fixture.jpg', 'known', '${sourceId}');
    `);
    const directory = loadPreconDirectory(writeProjection([deck]));
    expect(directory.list(catalog)).toEqual([
      {
        id: deck.id,
        name: deck.name,
        setCode: "tst",
        setName: "Test Set",
        releaseDate: deck.releaseDate,
        commanderName: commander.name,
        commanderImage: { printingId, faceIndex: 0 },
        commanderTypeLine: "Legendary Planeswalker — Fixture",
        colorIdentity: ["W", "U"],
      },
    ]);
    expect(directory.detail(catalog, deck.id)).toMatchObject({
      commanders: [{ ...commander, identity: "known", printingId, oracleId }],
      mainBoard: [{ ...missing, identity: "unknown" }],
    });
    catalog.sqlite.exec("UPDATE source_snapshots SET status = 'superseded'");
    expect(directory.detail(catalog, deck.id)?.commanders).toEqual([{ ...commander, identity: "unknown" }]);
  });

  it("returns the same list and detail through a multi-component read view with bounded lookups", async () => {
    const unnamedPrintingId = "20000000-0000-4000-8000-000000000004";
    const unnamedOracleId = "10000000-0000-4000-8000-000000000004";
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
        '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', '${commander.name}', 'normal', '["U","W"]', 1, '${sourceId}'),
        ('${unnamedOracleId}', 'Unnamed Commander', 'normal', '["G"]', 1, '${sourceId}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', '${commander.name}', 'tst', 'Test Set',
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}'),
        ('${unnamedPrintingId}', '${unnamedOracleId}', 'known', 'Unnamed Commander', 'non', NULL,
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri_state,
        small_uri_reason, normal_uri, normal_uri_state, source_snapshot_id)
      VALUES ('${printingId}', 0, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/fixture.jpg', 'known', '${sourceId}');
    `);
    const unnamedDeck = {
      ...deck,
      id: "unnamed_NON",
      name: "Unnamed",
      setCode: "NON",
      commanders: [{ ...commander, name: "Unnamed Commander", setCode: "NON", scryfallId: unnamedPrintingId }],
    };
    const directory = loadPreconDirectory(writeProjection([deck, unnamedDeck]));
    const expected = directory.list(catalog);
    const component = join(root, "component.sqlite");
    await catalog.sqlite.backup(component);
    const duplicate = join(root, "component-duplicate.sqlite");
    copyFileSync(component, duplicate);
    const readonly = openDatabase(component, { readonly: true });
    const view = createCatalogReadView(
      readonly.sqlite,
      [
        { generationId: "fixture-0", path: component, sourceSnapshotIds: [sourceId] },
        { generationId: "fixture-1", path: duplicate, sourceSnapshotIds: [sourceId] },
      ],
      sourceId,
    );
    try {
      const prepare = view.sqlite.prepare.bind(view.sqlite);
      const statements: string[] = [];
      const spy = vi.spyOn(view.sqlite, "prepare").mockImplementation((sql) => {
        statements.push(sql);
        return prepare(sql);
      });
      const actual = (() => {
        try {
          return directory.list(view);
        } finally {
          spy.mockRestore();
        }
      })();
      expect(statements).toHaveLength(5); // printings, oracle colours, face type lines, images, set names: one batch each, never per deck
      // Joining the union views auto-indexes every card on each call (~480 ms on the real catalog, #1548).
      expect(statements.filter((sql) => /JOIN\s+(oracle_cards|card_faces)\b/i.test(sql))).toEqual([]);
      expect(actual).toEqual(expected);
      expect(actual).toContainEqual(expect.objectContaining({ id: deck.id, setName: "Test Set" }));
      expect(actual).toContainEqual(
        expect.objectContaining({ id: unnamedDeck.id, setName: null, commanderTypeLine: null }),
      );
      expect(directory.detail(view, deck.id)).toEqual(directory.detail(catalog, deck.id));
      expect(directory.detail(view, deck.id)?.mainBoard).toEqual([{ ...missing, identity: "unknown" }]);
      expect(directory.detail(view, unnamedDeck.id)?.setName).toBeNull();
    } finally {
      view.close();
    }
  });

  it("builds a revision-1 Commander copy with exact printings, finishes, boards, quantities and title", () => {
    const secondPrinting = "20000000-0000-4000-8000-000000000003";
    const secondOracle = "10000000-0000-4000-8000-000000000002";
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
        '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', 'Example Commander', 'normal', '["U"]', 1, '${sourceId}'),
        ('${secondOracle}', 'Example Spell', 'normal', '["U"]', 1, '${sourceId}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', 'Example Commander', 'tst', 'Test Set',
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}'),
        ('${secondPrinting}', '${secondOracle}', 'known', 'Example Spell', 'tst', 'Test Set',
        '002', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${tokenPrintingId}', NULL, 'unknown', 'not-provided', 'Clue', 'tst', 'Test Set',
        '004', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
    `);
    const complete = {
      ...deck,
      mainBoard: [
        { ...commander, name: "Example Spell", number: "002", count: 2, scryfallId: secondPrinting, foil: true },
      ],
      tokens: [
        { name: "Clue", scryfallId: tokenPrintingId, typeLine: "Token Artifact — Clue" },
        { name: "Missing Token", scryfallId: missingTokenId, typeLine: "Token Creature — Missing" },
      ],
    };
    const detail = loadPreconDirectory(writeProjection([complete])).detail(catalog, complete.id)!;
    expect(detail.tokens).toEqual([
      {
        relatedScryfallId: tokenPrintingId,
        name: "Clue",
        typeLine: "Token Artifact — Clue",
        printingResolved: true,
      },
      {
        relatedScryfallId: missingTokenId,
        name: "Missing Token",
        typeLine: "Token Creature — Missing",
        printingResolved: false,
      },
    ]);
    const built = buildPreconCopyDocument(
      detail,
      {
        deckId: "40000000-0000-4000-8000-000000000001",
        versionId: "40000000-0000-4000-8000-000000000002",
        createdAt: "2026-12-03T21:00:00-05:00",
        createEntryId: (() => {
          let next = 16;
          return () => `40000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;
        })(),
        createUnresolvedId: () => "50000000-0000-4000-8000-000000000001",
      },
      () => true,
    );
    expect(built.copied).toBe(3);
    expect(built.unresolved).toBe(0);
    expect(built.document.version.tokens).toEqual([
      { relatedScryfallId: tokenPrintingId, name: "Clue", typeLine: "Token Artifact — Clue" },
    ]);
    expect(built.document.version).toMatchObject({
      revision: 1,
      previousVersionId: null,
      title: "Sample",
      format: "commander-paper-multiplayer",
      notes: "",
    });
    expect(
      built.document.version.entries
        .map(({ board, quantity, name, identity, printing }) => ({ board, quantity, name, identity, printing }))
        .sort((left, right) => left.board.localeCompare(right.board)),
    ).toEqual([
      {
        board: "commander",
        quantity: 1,
        name: "Example Commander",
        identity: { state: "known", oracleId },
        printing: { state: "printing", printingId, finish: { state: "any" } },
      },
      {
        board: "mainboard",
        quantity: 2,
        name: "Example Spell",
        identity: { state: "known", oracleId: secondOracle },
        printing: { state: "printing", printingId: secondPrinting, finish: { state: "exact", value: "foil" } },
      },
    ]);
  });

  it("keeps finish any, without throwing, when a foil-flagged printing has no catalog foil finish", () => {
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
        '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', 'Example Commander', 'normal', '["U"]', 1, '${sourceId}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', 'Example Commander', 'tst', 'Test Set',
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
    `);
    const foilCommanderDeck = { ...deck, id: "foil_TST", commanders: [{ ...commander, foil: true }] };
    const detail = loadPreconDirectory(writeProjection([foilCommanderDeck])).detail(catalog, foilCommanderDeck.id)!;
    const built = buildPreconCopyDocument(
      detail,
      {
        deckId: "40000000-0000-4000-8000-000000000001",
        versionId: "40000000-0000-4000-8000-000000000002",
        createdAt: "2026-12-03T21:00:00-05:00",
        createEntryId: (() => {
          let next = 20;
          return () => `40000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;
        })(),
        createUnresolvedId: () => "50000000-0000-4000-8000-000000000001",
      },
      () => false,
    );
    expect(built.copied).toBe(1);
    expect(built.document.version.notes).toBe("");
    expect(built.document.version.entries.find(({ board }) => board === "commander")?.printing).toEqual({
      state: "printing",
      printingId,
      finish: { state: "any" },
    });
  });

  it("keeps an unresolved non-commander card as an explicit counted unknown entry", () => {
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
        '2026-01-02T12:00:00-05:00', '${source.sha256}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', 'Example Commander', 'normal', '["U"]', 1, '${sourceId}');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', 'Example Commander', 'tst', 'Test Set',
        '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
    `);
    const detail = loadPreconDirectory(writeProjection([deck])).detail(catalog, deck.id)!;
    const built = buildPreconCopyDocument(
      detail,
      {
        deckId: "40000000-0000-4000-8000-000000000001",
        versionId: "40000000-0000-4000-8000-000000000002",
        createdAt: "2026-12-03T21:00:00-05:00",
        createEntryId: (() => {
          let next = 10;
          return () => `40000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;
        })(),
        createUnresolvedId: () => "50000000-0000-4000-8000-000000000001",
      },
      () => false,
    );
    expect(built.copied).toBe(1);
    expect(built.unresolved).toBe(2);
    expect(built.document.version.entries).toContainEqual(
      expect.objectContaining({
        board: "mainboard",
        quantity: 2,
        name: missing.name,
        identity: {
          state: "unknown",
          unresolvedId: "50000000-0000-4000-8000-000000000001",
          reason: "unresolved",
        },
        printing: { state: "unlocked" },
      }),
    );
  });

  it("refuses a copy whose commander has no catalog identity and names it", () => {
    const unresolvedDeck = { ...deck, id: "unresolved_TST", commanders: [missing] };
    const detail = loadPreconDirectory(writeProjection([unresolvedDeck])).detail(catalog, unresolvedDeck.id)!;
    expect(() =>
      buildPreconCopyDocument(
        detail,
        {
          deckId: "40000000-0000-4000-8000-000000000001",
          versionId: "40000000-0000-4000-8000-000000000002",
          createdAt: "2026-12-03T21:00:00-05:00",
          createEntryId: () => "40000000-0000-4000-8000-000000000010",
          createUnresolvedId: () => "50000000-0000-4000-8000-000000000001",
        },
        () => false,
      ),
    ).toThrow(PreconCopyRefusedError);
    try {
      buildPreconCopyDocument(
        detail,
        {
          deckId: "40000000-0000-4000-8000-000000000001",
          versionId: "40000000-0000-4000-8000-000000000002",
          createdAt: "2026-12-03T21:00:00-05:00",
          createEntryId: () => "40000000-0000-4000-8000-000000000010",
          createUnresolvedId: () => "50000000-0000-4000-8000-000000000001",
        },
        () => false,
      );
    } catch (error) {
      expect(error).toMatchObject({ code: "precon-commander-unresolved" });
      expect((error as Error).message).toContain(missing.name);
    }
  });

  it("loads the full projection once and preserves release and name ordering", () => {
    const second = { ...deck, id: "z_TST", name: "Zebra" };
    const older = { ...deck, id: "older_TST", name: "An older deck", releaseDate: "2026-01-01" };
    const filename = writeProjection([deck, second, older]);
    const directory = loadPreconDirectory(filename);
    writeProjection([]);
    expect(directory.list(catalog).map(({ id }) => id)).toEqual([deck.id, second.id, older.id]);
    expect(loadPreconDirectory(filename).list(catalog)).toEqual([]);
    expect(directory.detail(catalog, "missing")).toBeUndefined();
    expect(() => loadPreconDirectory(writeProjection([second, deck]))).toThrow(/projection order/);
  });

  it("rejects missing, malformed, partially invalid and duplicate-id projections", () => {
    const filename = join(root, "precons.json");
    expect(() => loadPreconDirectory(filename)).toThrow(/Precon projection is missing or invalid/);
    writeFileSync(filename, "{");
    expect(() => loadPreconDirectory(filename)).toThrow(/Precon projection is missing or invalid/);
    expect(() =>
      loadPreconDirectory(writeProjection([deck, { ...deck, mainBoard: [{ ...missing, count: 0 }] }])),
    ).toThrow(/Precon projection is missing or invalid/);
    expect(() => loadPreconDirectory(writeProjection([deck, deck]))).toThrow(/duplicate id/);
  });

  it("accepts the whole committed pin with unique, ordered IDs and retained card counts", () => {
    const directory = loadPreconDirectory();
    const items = directory.list(catalog);
    expect(items).toHaveLength(178);
    expect(new Set(items.map(({ id }) => id)).size).toBe(items.length);
    expect(items).toEqual(
      [...items].sort(
        (a, b) => b.releaseDate.localeCompare(a.releaseDate) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      ),
    );
    expect(items).toContainEqual(expect.objectContaining({ id: "GuidedByNature_C14" }));
    expect(items).not.toContainEqual(expect.objectContaining({ id: "GuidedByNature_CMA" }));
    for (const { id } of items) {
      const detail = directory.detail(catalog, id)!;
      expect([...detail.commanders, ...detail.mainBoard].reduce((sum, entry) => sum + entry.count, 0)).toBe(
        detail.cardCount,
      );
    }
  });
});
