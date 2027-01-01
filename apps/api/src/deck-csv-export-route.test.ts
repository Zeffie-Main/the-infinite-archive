// Authored deck CSV export route fixture: real API app, native URI child.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeckDocument, DeckEntry, DeckPreferenceSnapshot } from "@mtg-tool/shared";
import { neutralSocialPolicy } from "@mtg-tool/shared";

const childFlag = "--authored-deck-csv-export-child";

async function runChild() {
  const { buildApp } = await import("./app.js");
  const { createDeck, migrateDatabase, openDatabase } = await import("@mtg-tool/data");
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-csv-export-"));
  const databasePath = join(directory, "catalog.sqlite");
  const printingId = "20000000-0000-4000-8000-000000000001";
  const oracleCommander = "10000000-0000-4000-8000-000000000001";
  const oracleSpell = "10000000-0000-4000-8000-000000000002";
  const host = "127.0.0.1:4310";
  const createdAt = "2026-10-23T12:00:00.000Z";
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

  const seed = openDatabase(databasePath);
  try {
    migrateDatabase(seed);
    seed.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '30000000-0000-4000-8000-000000000001', 'fixture', 'all-cards',
        '2026-10-23T11:00:00.000Z', 'known', NULL, '2026-10-23T11:00:01.000Z',
        '${"d".repeat(64)}', 'fixture-v1', 'active'
      );
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES
        ('${oracleCommander}', 'Fixture Commander', 'normal', '[]', 1, '30000000-0000-4000-8000-000000000001'),
        ('${oracleSpell}', 'Fixture Spell', 'normal', '[]', 1, '30000000-0000-4000-8000-000000000001');
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES
        ('${oracleCommander}', 'primary', -1, 'Fixture Commander', 'fixture commander', '30000000-0000-4000-8000-000000000001'),
        ('${oracleSpell}', 'primary', -1, 'Fixture Spell', 'fixture spell', '30000000-0000-4000-8000-000000000001');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
        released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (
        '${printingId}', '${oracleCommander}', 'known', 'Fixture Commander', 'tst', 'Test Set', '1', 'en',
        'unknown', 'not-in-source', '["paper"]', 1, '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO printing_name_aliases (
        printing_id, name, normalized_name, language, source_snapshot_id
      ) VALUES (
        '${printingId}', 'Fixture Commander', 'fixture commander', 'en', '30000000-0000-4000-8000-000000000001'
      );
      INSERT INTO printing_finishes (printing_id, finish) VALUES ('${printingId}', 'nonfoil');
    `);
  } finally {
    seed.close();
  }

  const entry = (
    entryId: string,
    board: DeckEntry["board"],
    quantity: number,
    name: string,
    identity: DeckEntry["identity"],
    printing: DeckEntry["printing"] = { state: "unlocked" },
  ): DeckEntry => ({ entryId: entryId as never, board, quantity, name, identity, printing });
  const unknownEntry = (entryId: string, board: DeckEntry["board"], name: string): DeckEntry =>
    entry(entryId, board, 1, name, {
      state: "unknown",
      unresolvedId: randomUUID() as never,
      reason: "unresolved",
    });
  const document: DeckDocument = {
    schemaVersion: 1,
    deckId: randomUUID() as never,
    createdAt,
    version: {
      versionId: randomUUID() as never,
      revision: 1,
      previousVersionId: null,
      createdAt,
      title: "CSV Fixture Deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        entry(
          "90000000-0000-4000-8000-000000000001",
          "commander",
          1,
          "Fixture Commander",
          {
            state: "known",
            oracleId: oracleCommander as never,
          },
          {
            state: "printing",
            printingId: printingId as never,
            finish: { state: "exact", value: "nonfoil" },
          },
        ),
        unknownEntry("90000000-0000-4000-8000-000000000002", "mainboard", 'Quoted, "Card"'),
        entry("90000000-0000-4000-8000-000000000003", "sideboard", 1, "Fixture Spell", {
          state: "known",
          oracleId: oracleSpell as never,
        }),
        unknownEntry("90000000-0000-4000-8000-000000000004", "companion", "Companion Placeholder"),
        unknownEntry("90000000-0000-4000-8000-000000000005", "considering", "Considering Placeholder"),
        unknownEntry("90000000-0000-4000-8000-000000000006", "maybeboard", "Maybeboard Placeholder"),
      ],
    },
  };

  const writer = openDatabase(databasePath);
  let created: DeckDocument;
  try {
    created = createDeck(writer, document);
  } finally {
    writer.close();
  }
  assert.equal(created.version.entries.length, 6);

  const app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: databasePath,
    imageCacheDirectory: false,
  });
  try {
    const deckId = created.deckId as string;
    const versionId = created.version.versionId as string;
    const response = await app.inject({ url: `/api/decks/${deckId}/export/deck.csv`, headers: { host } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["content-type"], "text/csv; charset=utf-8");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-mtg-tool-deck-version-id"], versionId);
    assert.equal(response.headers["content-disposition"], 'attachment; filename="csv-fixture-deck.csv"');
    const expectedLines = [
      "quantity,name,board,set_code,collector_number,scryfall_id,finish",
      `1,Fixture Commander,commander,tst,1,${printingId},nonfoil`,
      '1,"Quoted, ""Card""",mainboard,,,,',
      "1,Fixture Spell,sideboard,,,,",
      "1,Companion Placeholder,companion,,,,",
      "1,Considering Placeholder,considering,,,,",
      "1,Maybeboard Placeholder,maybeboard,,,,",
      "",
    ];
    assert.equal(response.body, expectedLines.join("\r\n"));

    const namesOnly = await app.inject({
      url: `/api/decks/${deckId}/export/deck.csv?includePrintings=false`,
      headers: { host },
    });
    assert.equal(namesOnly.statusCode, 200, namesOnly.body);
    assert.equal(namesOnly.body.split("\r\n")[0], "quantity,name,board");
    assert(!namesOnly.body.includes("set_code"));
    assert(namesOnly.body.includes('1,"Quoted, ""Card""",mainboard'));
    assert.equal(namesOnly.headers["cache-control"], "no-store");

    const stale = await app.inject({
      url: `/api/decks/${deckId}/export/deck.csv?expectedActiveVersionId=${randomUUID()}`,
      headers: { host },
    });
    assert.equal(stale.statusCode, 409, stale.body);

    const missing = await app.inject({
      url: `/api/decks/${randomUUID()}/export/deck.csv`,
      headers: { host },
    });
    assert.equal(missing.statusCode, 404, missing.body);

    const badQuery = await app.inject({
      url: `/api/decks/${deckId}/export/deck.csv?includePrintings=yes`,
      headers: { host },
    });
    assert.equal(badQuery.statusCode, 400, badQuery.body);

    const badVersion = await app.inject({
      url: `/api/decks/${deckId}/export/deck.csv?expectedActiveVersionId=not-a-uuid`,
      headers: { host },
    });
    assert.equal(badVersion.statusCode, 400, badVersion.body);

    // The loopback guard is inherited from the app.
    const nonLoopback = await app.inject({
      url: `/api/decks/${deckId}/export/deck.csv`,
      headers: { host: "example.com" },
    });
    assert.equal(nonLoopback.statusCode, 403);

    process.stdout.write(
      JSON.stringify({
        passed: true,
        headers: true,
        body: true,
        namesOnly: true,
        stale409: true,
        missing404: true,
        badQuery400: true,
      }),
    );
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv.includes(childFlag)) await runChild();
else {
  const { it, expect } = await import("vitest");
  it("exports an authored deck as RFC-4180 CSV with guarded errors and no-store", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 178000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      passed: true,
      headers: true,
      body: true,
      stale409: true,
      missing404: true,
      badQuery400: true,
    });
  }, 180000);
}
