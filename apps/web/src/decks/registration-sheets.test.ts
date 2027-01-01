import type { DeckDocument } from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeDeckDeletion } from "./registration-sheets.js";

const deck = {
  deckId: "10000000-0000-4000-8000-000000000001" as DeckDocument["deckId"],
  title: "Ayli",
};

describe("deck delete registration probe", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports a failed registered-copy probe instead of opening the plain delete confirm", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("service offline")));
    const probe = await probeDeckDeletion(deck);
    expect(probe).toEqual({
      error: "Could not check whether “Ayli” is registered in a collection: service offline",
    });
    expect(probe).not.toHaveProperty("step");
  });

  it("confirms plain Delete without the facet, where no deck can be registered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ state: "unavailable", reason: "catalog-reader-required" }),
      }),
    );
    expect(await probeDeckDeletion(deck)).toEqual({ step: "confirm", model: "copies" });
  });

  it("uses the registered-deck facet when the store has it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          state: "available",
          registration: {
            deckId: deck.deckId,
            collectionId: "70000000-0000-4000-8000-000000000001",
            registeredAt: "2026-11-01T12:00:00.000Z",
            builtVersionId: "20000000-0000-4000-8000-000000000001",
            copyCount: 4,
          },
        }),
      }),
    );
    expect(await probeDeckDeletion(deck)).toEqual({ step: "disassemble-first", copies: 4, model: "copies" });
  });

  it("confirms a plain delete on the new store only when the deck is unregistered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ state: "available", registration: null }),
      }),
    );
    expect(await probeDeckDeletion(deck)).toEqual({ step: "confirm", model: "copies" });
  });
});
