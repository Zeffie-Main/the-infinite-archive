import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeck,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
  registerDeck,
} from "@mtg-tool/data";
import { type DeckDocument, deckPlanResponseSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";

const ts = "2026-12-25T12:00:00.000Z";
const unknown = { state: "unknown", reason: "not-provided" } as const;

function emptyDeck(title: string): DeckDocument {
  return {
    schemaVersion: 1,
    deckId: randomUUID() as never,
    createdAt: ts,
    version: {
      versionId: randomUUID() as never,
      revision: 1,
      previousVersionId: null,
      createdAt: ts,
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries: [],
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
    },
  };
}

it("guards the deck plan route and plans through /api/decks/plan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-plan-"));
  const databasePath = join(directory, "catalog.sqlite");
  const seed = openDatabase(databasePath);
  let alpha: DeckDocument;
  let bravo: DeckDocument;
  let registered: DeckDocument;
  try {
    migrateDatabase(seed);
    seed.sqlite.pragma("recursive_triggers=ON");
    seed.sqlite.transaction(() => {
      seed.sqlite.exec(`
        CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
        VALUES ('${randomUUID()}', 'fixture', 'all-cards', '${ts}', 'known', NULL, '${ts}', '${"a".repeat(64)}', 'v1', 'active');
      `);
      installNamedCollectionSchema(seed.sqlite);
      installRegisteredDeckSchema(seed.sqlite);
    })();
    alpha = createDeck(seed, emptyDeck("Alpha"));
    bravo = createDeck(seed, emptyDeck("Bravo"));
    registered = createDeck(seed, emptyDeck("Registered"));
    registerDeck(seed, {
      deckId: registered.deckId,
      builtVersionId: registered.version.versionId,
      registeredAt: ts,
    });
  } finally {
    seed.close();
  }
  const host = "127.0.0.1:4310";
  const app = await buildApp({ serveWeb: false, catalogDatabasePath: databasePath, imageCacheDirectory: false });
  try {
    const planUrl = (ids: string[]) => `/api/decks/plan?${ids.map((deckId) => `deckId=${deckId}`).join("&")}`;
    const ok = await app.inject({ url: planUrl([alpha.deckId, bravo.deckId]), headers: { host } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    const plan = deckPlanResponseSchema.parse(ok.json());
    expect(plan.decks.map((deck) => deck.title)).toEqual(["Alpha", "Bravo"]);
    expect(plan.shared.cards).toEqual([]);
    expect(plan.other.cards).toEqual([]);
    expect(plan.basicLandsSkipped).toBe(0);
    expect(plan.pricesFrom).toBeNull();

    const shared = await app.inject({
      url: `${planUrl([alpha.deckId, bravo.deckId])}&share=1`,
      headers: { host },
    });
    expect(shared.statusCode, shared.body).toBe(200);
    expect(deckPlanResponseSchema.parse(shared.json()).decks.map((deck) => deck.title)).toEqual(["Alpha", "Bravo"]);

    const badQueries = [
      "/api/decks/plan",
      planUrl([alpha.deckId]),
      planUrl([alpha.deckId, alpha.deckId]),
      planUrl([alpha.deckId, "not-a-deck-id"]),
      planUrl(Array.from({ length: 101 }, () => randomUUID())),
      `${planUrl([alpha.deckId, bravo.deckId])}&extra=1`,
      `${planUrl([alpha.deckId, bravo.deckId])}&share=0`,
      `${planUrl([alpha.deckId, bravo.deckId])}&share=2`,
      `${planUrl([alpha.deckId, bravo.deckId])}&share=true`,
      `${planUrl([alpha.deckId, bravo.deckId])}&share=`,
      `${planUrl([alpha.deckId, bravo.deckId])}&share=1&share=1`,
    ];
    for (const url of badQueries) {
      const response = await app.inject({ url, headers: { host } });
      expect(response.statusCode, url).toBe(400);
      expect(response.json().error, url).toBe("Deck IDs are invalid");
    }
    const missingId = randomUUID();
    const missing = await app.inject({ url: planUrl([alpha.deckId, missingId]), headers: { host } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Deck not found", deckId: missingId });
    const refused = await app.inject({ url: planUrl([alpha.deckId, registered.deckId]), headers: { host } });
    expect(refused.statusCode).toBe(400);
    const outside = await app.inject({
      url: planUrl([alpha.deckId, bravo.deckId]),
      headers: { host: "outside.example" },
    });
    expect(outside.statusCode).toBe(403);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
