import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckBoard, DeckDocument, SocialPolicy } from "@mtg-tool/shared";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "../app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const policy = (patch: Partial<SocialPolicy> = {}): SocialPolicy => ({
  schemaVersion: 1,
  state: "set",
  massLandDenial: "neutral",
  chainedExtraTurns: "neutral",
  comboTolerance: "neutral",
  saltFlags: { stax: "neutral", freeInteraction: "neutral" },
  excludedCards: [],
  ...patch,
});
const entry = (board: DeckBoard, name: string) => ({
  entryId: randomUUID(),
  name,
  board,
  quantity: 1,
  identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
  printing: { state: "unlocked" },
});

async function setup(cache: "present" | "missing") {
  directory = await mkdtemp(join(tmpdir(), "mtg-deck-table-fit-"));
  if (cache === "present") {
    const cards = JSON.parse(
      await readFile(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url), "utf8"),
    );
    cards.push({
      ...cards.find((card: { name: string }) => card.name === "Sol Ring"),
      oracle_id: "00000000-0000-0000-0000-0000000000a1",
      name: "Armageddon",
      type_line: "Sorcery",
      oracle_text: "Destroy all lands.",
      produced_mana: null,
    });
    await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
  }
  app = await buildApp({
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: directory,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const created = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Table fit" } });
  expect(created.statusCode, created.body).toBe(201);
  const { document } = created.json<{ document: DeckDocument }>();
  const save = (version: Partial<DeckDocument["version"]>, base = document, expected = base.version.versionId) =>
    app.inject({
      method: "POST",
      url: `/api/decks/${document.deckId}/versions`,
      headers,
      payload: { expectedActiveVersionId: expected, document: { ...base, version: { ...base.version, ...version } } },
    });
  const read = async () =>
    (await app.inject(`/api/decks/${document.deckId}`)).json<{ document: DeckDocument }>().document;
  return { document, save, read, url: `/api/decks/${document.deckId}/table-fit` };
}

const withPolicy = (document: DeckDocument, socialPolicy: unknown) => ({
  preferences: { ...document.version.preferences, socialPolicy },
});
const entries = [entry("commander", "Atraxa, Grand Unifier"), entry("mainboard", "Armageddon")];

it("names Armageddon as a mass-land-denial conflict under an avoid policy, and keeps timing and combos unknown", async () => {
  const { document, save, url } = await setup("present");
  const saved = await save({
    entries,
    ...withPolicy(document, policy({ massLandDenial: "avoid", comboTolerance: "avoid" })),
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const { status, tableFit } = response.json();
  expect(status).toBe("ok");
  expect(tableFit.areas.find((row: { area: string }) => row.area === "massLandDenial")).toMatchObject({
    preference: "avoid",
    status: "conflict",
    count: 1,
    cards: [{ name: "Armageddon", quantity: 1 }],
  });
  expect(tableFit.areas.find((row: { area: string }) => row.area === "combos")).toMatchObject({
    status: "unknown",
    count: null,
  });
  expect(tableFit.timing.longTurns.status).toBe("unknown");
  expect(tableFit.timing.earlyCombo.status).toBe("unknown");
  expect(tableFit.excluded).toEqual([]);
});

it("treats a neutral policy as advisory evidence and flags an excluded card present in the deck", async () => {
  const { document, save, url } = await setup("present");
  await save({ entries });
  const neutral = (await app.inject(url)).json();
  expect(neutral.tableFit.areas.find((row: { area: string }) => row.area === "massLandDenial")).toMatchObject({
    status: "neutral",
    count: 1,
  });
  const base = (await app.inject(`/api/decks/${document.deckId}`)).json<{ document: DeckDocument }>().document;
  const excluded = await save(withPolicy(base, policy({ excludedCards: ["armageddon", "Not In Deck"] })), base);
  expect(excluded.statusCode, excluded.body).toBe(200);
  expect((await app.inject(url)).json().tableFit.excluded).toEqual(["Armageddon"]);
});

it("rejects an invalid policy with 400 and saves nothing", async () => {
  const { document, save, read } = await setup("present");
  for (const bad of [
    policy({ massLandDenial: "hate" as never }),
    policy({ state: "neutral", massLandDenial: "avoid" }),
    policy({ excludedCards: Array.from({ length: 1_001 }, (_, index) => `Card ${index}`) }),
  ]) {
    const response = await save(withPolicy(document, bad));
    expect(response.statusCode, response.body).toBe(400);
  }
  expect((await read()).version.versionId).toBe(document.version.versionId);
});

it("refuses a stale head with 409 and saves nothing", async () => {
  const { document, save, read, url } = await setup("present");
  const first = await save(withPolicy(document, policy({ massLandDenial: "avoid" })));
  expect(first.statusCode, first.body).toBe(200);
  const stale = await save(withPolicy(document, policy({ massLandDenial: "prefer" })));
  expect(stale.statusCode, stale.body).toBe(409);
  const current = await read();
  expect(current.version.revision).toBe(2);
  expect(current.version.preferences.socialPolicy.massLandDenial).toBe("avoid");
  expect((await app.inject(`${url}?versionId=${document.version.versionId}`)).statusCode).toBe(409);
  expect((await app.inject(`${url}?versionId=invalid`)).statusCode).toBe(400);
});

it("reports a missing card cache as unavailable", async () => {
  const { url } = await setup("missing");
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ status: "missing-card-cache" });
});
