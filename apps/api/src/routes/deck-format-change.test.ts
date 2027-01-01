import { randomUUID } from "node:crypto";
import { migrateSchema15Fixture, openDatabase } from "@mtg-tool/data";
import { compareDeckBuildability } from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ComparisonRunner } from "../comparison-runner.js";
import type { DecksDeps } from "./decks.js";
import { registerDecksRoutes } from "./decks.js";

const comparisonRunner = {
  busy: false,
  async run(input: unknown) {
    return compareDeckBuildability(input);
  },
  cancel() {},
} as unknown as ComparisonRunner;

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

/** An authored schema-15 store whose deck_versions CHECK accepts Commander only. */
async function fixture() {
  const connection = openDatabase(":memory:");
  try {
    migrateSchema15Fixture(connection);
    const app = Fastify({ logger: false });
    registerDecksRoutes(app, {
      catalog: connection,
      catalogForRequest: () => connection,
      comparisonRunner,
      now: () => new Date("2026-11-29T12:00:00.000Z"),
    } as unknown as DecksDeps);
    await app.ready();
    apps.push(app);
    return { app, connection };
  } catch (error) {
    connection.close();
    throw error;
  }
}

async function commanderDeck(app: FastifyInstance) {
  const created = await app.inject({ method: "POST", url: "/api/decks", payload: { title: "Legacy Commander" } });
  expect(created.statusCode, created.body).toBe(201);
  return created.json().document as { deckId: string; version: { versionId: string; format: string } };
}

describe("deck format change route", () => {
  it.each(["no-format", "modern-paper"])("refuses %s on a store whose deck check is not upgraded", async (format) => {
    const { app, connection } = await fixture();
    try {
      const document = await commanderDeck(app);
      const response = await app.inject({
        method: "POST",
        url: `/api/decks/${document.deckId}/versions`,
        payload: {
          expectedActiveVersionId: document.version.versionId,
          document: { ...document, version: { ...document.version, format } },
        },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ code: "deck-format-upgrade-required" });
      const versions = await app.inject({ url: `/api/decks/${document.deckId}/versions` });
      expect(versions.statusCode, versions.body).toBe(200);
      expect(versions.json().versions).toHaveLength(1);
    } finally {
      connection.close();
    }
  });

  it("refuses a version whose expected active version is stale", async () => {
    const { app, connection } = await fixture();
    try {
      const document = await commanderDeck(app);
      const response = await app.inject({
        method: "POST",
        url: `/api/decks/${document.deckId}/versions`,
        payload: {
          expectedActiveVersionId: randomUUID(),
          document,
        },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error).toContain("Deck changed after it was read");
      const versions = await app.inject({ url: `/api/decks/${document.deckId}/versions` });
      expect(versions.json().versions).toHaveLength(1);
    } finally {
      connection.close();
    }
  });
});
