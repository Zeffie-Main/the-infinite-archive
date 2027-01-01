import { describe, expect, it } from "vitest";
import type { DeckCardNavigation } from "./deck-navigation.js";
import { withDefaultPrintings } from "./deck-card-list.js";

const item = (entryId: string, printingId?: string) =>
  ({
    entryId,
    oracleId: "o",
    printingLocked: Boolean(printingId),
    ...(printingId ? { printingId } : {}),
  }) as DeckCardNavigation;
const known = (printingId: string) => ({ art: { state: "known", printingId } }) as never;

describe("withDefaultPrintings (#810)", () => {
  it("opens a no-printing entry on the printing its row icon shows, and leaves exact entries alone", () => {
    const facts = new Map([
      ["den", known("sld-den")],
      ["exact", known("other-art")],
      ["unknown-art", { art: { state: "unknown", reason: "not-in-source" } } as never],
    ]);
    const result = withDefaultPrintings(
      [item("den"), item("exact", "eoe-den"), item("unknown-art"), item("no-facts")],
      facts,
    );
    expect(result.map((row) => row.printingId)).toEqual(["sld-den", "eoe-den", undefined, undefined]);
  });
});
