import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckBoard, DeckDocument } from "@mtg-tool/shared";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "../app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup(cache: "present" | "missing" | "unconfigured") {
  directory = await mkdtemp(join(tmpdir(), "mtg-deck-checks-"));
  if (cache === "present") {
    await copyFile(
      new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url),
      join(directory, "cards.json"),
    );
  }
  app = await buildApp({
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    serveWeb: false,
    imageCacheDirectory: false,
    ...(cache === "unconfigured" ? {} : { deckKitCardDataDir: directory }),
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  return { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
}

async function createDeck(headers: Awaited<ReturnType<typeof setup>>, format?: "no-format") {
  const created = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Checks", format },
  });
  expect(created.statusCode, created.body).toBe(201);
  return created.json<{ document: DeckDocument }>().document;
}

it("checks the active Commander revision, counting only the commander and mainboard", async () => {
  const headers = await setup("present");
  const deck = await createDeck(headers);
  const checksUrl = `/api/decks/${deck.deckId}/checks`;
  const entry = (board: DeckBoard, name: string, quantity: number) => ({
    entryId: randomUUID(),
    name,
    board,
    quantity,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
    printing: { state: "unlocked" },
  });
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${deck.deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId: deck.version.versionId,
      document: {
        ...deck,
        version: {
          ...deck.version,
          entries: [
            entry("commander", "Atraxa, Grand Unifier", 1),
            entry("mainboard", "Sol Ring", 2),
            ...(["sideboard", "companion", "maybeboard", "considering"] as const).map((board) =>
              entry(board, "Command Tower", 5),
            ),
          ],
        },
      },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const response = await app.inject(checksUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toMatchObject({
    status: "ok",
    analysis: {
      total: 3,
      commanders: ["Atraxa, Grand Unifier"],
      precon: { metrics: expect.arrayContaining([expect.objectContaining({ key: "ramp", status: "unreviewed" })]) },
    },
    pins: {
      kit: { libSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      cardData: { sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      profile: { id: "commander" },
    },
  });
  const stale = await app.inject(`${checksUrl}?versionId=${deck.version.versionId}`);
  expect(stale.statusCode, stale.body).toBe(409);
});

it.each(["missing", "unconfigured"] as const)("handles a %s cache and an unknown deck", async (cache) => {
  const headers = await setup(cache);
  const deck = await createDeck(headers);
  const missing = await app.inject(`/api/decks/${deck.deckId}/checks`);
  expect(missing.statusCode, missing.body).toBe(200);
  expect(missing.json()).toEqual({ status: "missing-card-cache" });
  const unknown = await app.inject(`/api/decks/${randomUUID()}/checks`);
  expect(unknown.statusCode, unknown.body).toBe(404);
});

it("reports an unsupported format even without a card cache", async () => {
  const headers = await setup("unconfigured");
  const deck = await createDeck(headers, "no-format");
  const response = await app.inject(`/api/decks/${deck.deckId}/checks`);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ status: "unsupported-profile" });
});

it.each(["oracle-tags.json", "forge-lists.json"] as const)("returns 503 when %s is corrupt", async (file) => {
  const headers = await setup("present");
  await writeFile(join(directory, file), "{ not json");
  const deck = await createDeck(headers);
  const response = await app.inject(`/api/decks/${deck.deckId}/checks`);
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json()).toEqual({ error: "Deck checks could not be completed." });
});
