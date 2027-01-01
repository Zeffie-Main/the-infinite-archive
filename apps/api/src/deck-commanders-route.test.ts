import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "./app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const snapshotId = "30000000-0000-4000-8000-000000000001";
const firstOracle = "10000000-0000-4000-8000-000000000001";
const secondOracle = "10000000-0000-4000-8000-000000000002";

async function setup() {
  directory = await mkdtemp(join(tmpdir(), "mtg-decks-commanders-"));
  const database = join(directory, "catalog.sqlite");
  const catalog = openDatabase(database);
  try {
    migrateDatabase(catalog);
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshotId}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${firstOracle}', 'Fixture Commander', 'normal', '[]', 1, '${snapshotId}'),
               ('${secondOracle}', 'Second Commander', 'normal', '[]', 1, '${snapshotId}');
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
        VALUES ('${firstOracle}', 'primary', -1, 'Fixture Commander', 'fixture commander', '${snapshotId}'),
               ('${secondOracle}', 'primary', -1, 'Second Commander', 'second commander', '${snapshotId}');
    `);
  } finally {
    catalog.close();
  }
  app = await buildApp({ serveWeb: false, catalogDatabasePath: database, imageCacheDirectory: false });
  const token = (await app.inject("/api/health")).json().writeToken as string;
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": token };
  return {
    headers,
    create: (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/decks", headers, payload }),
  };
}

function commanderEntry(oracleId: string, name: string, entryId = randomUUID()) {
  return {
    entryId,
    name,
    board: "commander",
    quantity: 1,
    identity: { state: "known" as const, oracleId },
    printing: { state: "unlocked" as const },
  };
}

it("creates decks with one or two commanders saved on the commander board", async () => {
  const { create } = await setup();
  const one = commanderEntry(firstOracle, "Fixture Commander");
  const createdOne = await create({ title: "One commander", commanders: [one] });
  expect(createdOne.statusCode, createdOne.body).toBe(201);
  expect(createdOne.json().document.version.entries).toEqual([one]);

  const two = [commanderEntry(firstOracle, "Fixture Commander"), commanderEntry(secondOracle, "Second Commander")];
  const createdTwo = await create({ title: "Two commanders", commanders: two });
  expect(createdTwo.statusCode, createdTwo.body).toBe(201);
  const saved = createdTwo.json().document;
  expect(saved.version.entries).toEqual(two);
  expect(saved.version.entries.every((entry: { board: string }) => entry.board === "commander")).toBe(true);
  const reloaded = await app.inject({ url: `/api/decks/${saved.deckId}` });
  expect(reloaded.statusCode, reloaded.body).toBe(200);
  expect(reloaded.json().document.version.entries).toEqual(two);
});

it("refuses a start with both an initial entry and commanders", async () => {
  const { create } = await setup();
  const response = await create({
    title: "Both starts",
    initialEntry: { ...commanderEntry(firstOracle, "Fixture Commander"), board: "mainboard" },
    commanders: [commanderEntry(secondOracle, "Second Commander")],
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json()).toEqual({ error: "Start with a card or with commanders, not both" });
});

it("refuses invalid commander entries with the commander message", async () => {
  const { create } = await setup();
  const valid = commanderEntry(firstOracle, "Fixture Commander");
  for (const invalid of [
    [{ ...valid, board: "mainboard" }],
    [{ ...valid, quantity: 2 }],
    [
      {
        ...valid,
        identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
        printing: { state: "unlocked" },
      },
    ],
    [],
    [
      valid,
      commanderEntry(secondOracle, "Second Commander"),
      commanderEntry(secondOracle, "Second Commander", randomUUID()),
    ],
  ]) {
    const response = await create({ title: "Invalid commanders", commanders: invalid });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({ error: "The commanders must be valid commander cards with a known identity" });
  }
});

it("refuses a repeated commander entry id with 409", async () => {
  const { create } = await setup();
  const entry = commanderEntry(firstOracle, "Fixture Commander");
  const first = await create({ title: "First", commanders: [entry] });
  expect(first.statusCode, first.body).toBe(201);
  const repeat = await create({ title: "Again", commanders: [entry] });
  expect(repeat.statusCode, repeat.body).toBe(409);
  expect(repeat.json()).toEqual({ error: "This add already created a deck. Check the saved result or open Decks." });
});
