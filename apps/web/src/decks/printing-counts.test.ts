import { describe, expect, it } from "vitest";
import { deckCardNavigationEntries, type DeckCardNavigation } from "../decks.js";
import { deckPrintingCounts, printingFinishKey } from "./printing-counts.js";
import type { DeckDocument, DeckEntry } from "@mtg-tool/shared";

describe("saved exact printing counts", () => {
  it("aggregates duplicate exact locks across boards, separating printings and finishes", () => {
    const entry = (entryId: string, quantity: number, board: DeckEntry["board"], printing: unknown) => ({
      entryId,
      quantity,
      board,
      name: "Forest",
      identity: { state: "known", oracleId: "forest" },
      printing,
    });
    const exact = (printingId: string, value: "nonfoil" | "foil") => ({
      state: "printing",
      printingId,
      finish: { state: "exact", value },
    });
    const document = {
      version: {
        entries: [
          entry("a", 1, "mainboard", exact("forest-a", "nonfoil")),
          entry("duplicate", 2, "sideboard", exact("forest-a", "nonfoil")),
          entry("b", 5, "maybeboard", exact("forest-b", "nonfoil")),
          entry("foil", 2, "mainboard", exact("forest-a", "foil")),
          entry("any-finish", 4, "considering", {
            state: "printing",
            printingId: "forest-a",
            finish: { state: "any" },
          }),
          entry("unlocked", 6, "companion", { state: "unlocked" }),
        ],
      },
    } as unknown as DeckDocument;
    const items = deckCardNavigationEntries(document);
    const result = deckPrintingCounts(items, "forest")!;
    expect([...result.counts]).toEqual([
      [printingFinishKey("forest-a", "nonfoil"), 3],
      [printingFinishKey("forest-a", "foil"), 2],
      [printingFinishKey("forest-b", "nonfoil"), 5],
    ]);
    expect(result.unassigned).toBe(10);
    expect(result.counts.get(printingFinishKey("unused", "etched")) ?? 0).toBe(0);
    expect(deckPrintingCounts([...items].reverse(), "forest")).toEqual(result);
  });

  it("distinguishes unavailable data from an empty saved version and ignores other Oracle identities", () => {
    expect(deckPrintingCounts(undefined, "forest")).toBeUndefined();
    expect(deckPrintingCounts([], "forest")).toEqual({ counts: new Map(), unassigned: 0 });
    const items = [
      { oracleId: "island", printingLocked: true, printingId: "island-a", finish: "foil", quantity: 9 },
    ] as DeckCardNavigation[];
    expect(deckPrintingCounts(items, "forest")).toEqual({ counts: new Map(), unassigned: 0 });
  });
});
