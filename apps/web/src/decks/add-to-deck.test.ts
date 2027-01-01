import { describe, expect, it } from "vitest";
import { appendAddToDeckEntry, buildAddToDeckEntry, placeAddToDeckPanel } from "./add-to-deck.js";
import type { DeckDocument } from "@mtg-tool/shared";

const card = {
  cardName: "Test Card",
  oracleId: "11111111-1111-4111-8111-111111111111",
  printingId: "22222222-2222-4222-8222-222222222222",
  finish: "foil" as const,
};

describe("AddToDeckAction entry contract", () => {
  it("preserves Oracle, exact printing, finish, board, and quantity", () => {
    const entry = buildAddToDeckEntry(card, "sideboard", 3);
    expect(entry).toMatchObject({
      name: "Test Card",
      board: "sideboard",
      quantity: 3,
      identity: { state: "known", oracleId: card.oracleId },
      printing: { state: "printing", printingId: card.printingId, finish: { state: "exact", value: "foil" } },
    });
  });

  it("adds any printing when the tile stands for the whole card", () => {
    expect(buildAddToDeckEntry({ ...card, anyPrinting: true }, "mainboard", 1).printing).toEqual({ state: "unlocked" });
  });

  it("leaves printing unconstrained when the source has no printing identity", () => {
    const entry = buildAddToDeckEntry({ cardName: "Unknown source", oracleId: card.oracleId }, "mainboard", 1);
    expect(entry.printing).toEqual({ state: "unlocked" });
  });

  it("rejects missing identity and invalid quantity", () => {
    expect(() => buildAddToDeckEntry({ cardName: "No identity" }, "mainboard", 1)).toThrow("Oracle identity");
    expect(() => buildAddToDeckEntry(card, "mainboard", 0)).toThrow("Quantity");
  });

  it("appends without changing prior entries", () => {
    const entry = buildAddToDeckEntry(card, "maybeboard", 2);
    const document = { version: { entries: [] } } as unknown as DeckDocument;
    const next = appendAddToDeckEntry(document, entry);
    expect(document.version.entries).toHaveLength(0);
    expect(next.version.entries).toEqual([entry]);
  });
});

describe("AddToDeckAction panel placement", () => {
  it("keeps the panel inside the left edge for the first grid card", () => {
    expect(
      placeAddToDeckPanel(
        { top: 640, right: 267, bottom: 650 },
        { width: 310, height: 192 },
        { width: 1917, height: 879 },
      ),
    ).toEqual({ left: 16, top: 658 });
  });

  it("keeps the panel inside the right edge", () => {
    expect(
      placeAddToDeckPanel(
        { top: 200, right: 385, bottom: 210 },
        { width: 310, height: 192 },
        { width: 390, height: 844 },
      ),
    ).toEqual({ left: 64, top: 218 });
  });

  it("flips above the trigger on a short viewport", () => {
    expect(
      placeAddToDeckPanel(
        { top: 500, right: 900, bottom: 510 },
        { width: 310, height: 260 },
        { width: 1200, height: 640 },
      ),
    ).toEqual({ left: 590, top: 232 });
  });

  it("stays visible when a live resize leaves the trigger below the viewport", () => {
    expect(
      placeAddToDeckPanel(
        { top: 800, right: 380, bottom: 810 },
        { width: 310, height: 260 },
        { width: 390, height: 640 },
      ),
    ).toEqual({ left: 64, top: 364 });
  });
});
