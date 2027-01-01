import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function setup(cache: "present" | "missing" | "invalid", format?: "no-format") {
  directory = await mkdtemp(join(tmpdir(), "mtg-deck-mana-"));
  if (cache === "present") {
    const cards = JSON.parse(
      await readFile(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url), "utf8"),
    );
    cards.push({
      name: "Fixture Filter",
      oracle_id: randomUUID(),
      type_line: "Land",
      cmc: 0,
      produced_mana: ["W"],
      oracle_text: "{1}, {T}: Add {W}{W}.",
    });
    await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
  } else if (cache === "invalid") {
    await writeFile(join(directory, "cards.json"), "{}");
  }
  app = await buildApp({
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: directory,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const created = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Mana", format },
  });
  expect(created.statusCode, created.body).toBe(201);
  const { document } = created.json<{ document: DeckDocument }>();
  return { document, headers, manaUrl: `/api/decks/${document.deckId}/mana` };
}

it("counts only modeled active sources, with commander and spell demand at their cast turns", async () => {
  const { document, headers, manaUrl } = await setup("present");
  const entry = (board: DeckBoard, name: string, quantity = 1) => ({
    entryId: randomUUID(),
    name,
    board,
    quantity,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
    printing: { state: "unlocked" },
  });
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${document.deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId: document.version.versionId,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: [
            entry("commander", "Atraxa, Grand Unifier"),
            entry("mainboard", "Plains", 8),
            entry("mainboard", "Arcane Signet"),
            entry("mainboard", "Fixture Filter"),
            entry("mainboard", "Wrath of God"),
            entry("mainboard", "Fixture Missing Card"),
            entry("maybeboard", "Command Tower"),
            entry("maybeboard", "Fixture Missing Maybeboard Card"),
          ],
        },
      },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const response = await app.inject(manaUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const result = response.json();
  expect(result).toMatchObject({
    status: "ok",
    ledger: {
      target: 0.9,
      identityKnown: true,
      model: expect.stringContaining("on the play"),
      unknownNames: ["Fixture Missing Card"],
      conditionalSources: ["Fixture Filter"],
      colors: {
        W: {
          landSources: 8,
          lands: [{ name: "Plains", quantity: 8 }],
          early: [{ name: "Arcane Signet", quantity: 1, mv: 2 }],
        },
      },
      by_cast_turn: {
        W: {
          1: {
            cards: [
              { name: "Atraxa, Grand Unifier", turn: 8 },
              { name: "Wrath of God", turn: 4 },
            ],
          },
          2: { cards: [{ name: "Wrath of God", turn: 4 }] },
        },
      },
    },
    pins: {
      kit: { libSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      cardData: { sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      profile: { id: "commander" },
    },
  });
  expect(Object.keys(result.ledger.colors)).toEqual(["W", "B", "G"]);
  expect(result.ledger.inputNames).not.toHaveProperty("Command Tower");
  const stale = await app.inject(`${manaUrl}?versionId=${document.version.versionId}`);
  expect(stale.statusCode, stale.body).toBe(409);
});

it("reports missing input, an absent deck, and invalid query or origin", async () => {
  const { manaUrl } = await setup("missing");
  const response = await app.inject(manaUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ status: "missing-card-cache" });
  const unknown = await app.inject(`/api/decks/${randomUUID()}/mana`);
  expect(unknown.statusCode, unknown.body).toBe(404);
  const invalid = await app.inject(`${manaUrl}?versionId=invalid`);
  expect(invalid.statusCode, invalid.body).toBe(400);
  const remote = await app.inject({ url: manaUrl, headers: { origin: "https://example.com" } });
  expect(remote.statusCode, remote.body).toBe(403);
});

it("reports an unsupported format even without card data", async () => {
  const { manaUrl } = await setup("missing", "no-format");
  const response = await app.inject(manaUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ status: "unsupported-profile" });
});

it("returns an unavailable response if the cache cannot be read", async () => {
  const { manaUrl } = await setup("invalid");
  const response = await app.inject(manaUrl);
  expect(response.statusCode, response.body).toBe(503);
});
