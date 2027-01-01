import { printingIdSchema } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { type OwnedCounts, inUseThenOwned } from "./owned-counts.js";

const printing = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const count = (number: number): OwnedCounts[number] => ({
  printingId: printingIdSchema.parse(printing(number)),
  finish: "nonfoil",
  quantity: 1,
  holders: [{ kind: "binder", collectionId: printing(50), displayName: "Trades", quantity: 1 }],
});

describe("inUseThenOwned", () => {
  it("puts in-use printings first, then owned, then the rest, keeping each part's order once", () => {
    const groups = [1, 2, 3, 4, 5].map((number) => ({ printingId: printing(number), number }));
    const counts = [count(2), count(4), count(2)];
    expect(inUseThenOwned(groups, new Set([printing(5)]), counts).map((group) => group.number)).toEqual([
      5, 2, 4, 1, 3,
    ]);
    const ordered = inUseThenOwned(groups, new Set([printing(5), printing(2)]), counts);
    expect(ordered.map((group) => group.number)).toEqual([2, 5, 4, 1, 3]);
    expect(new Set(ordered.map((group) => group.printingId)).size).toBe(5);
    expect(inUseThenOwned(groups, new Set([printing(3)]), null).map((group) => group.number)).toEqual([3, 1, 2, 4, 5]);
    expect(inUseThenOwned(groups, new Set([printing(3)]), undefined).map((group) => group.number)).toEqual([
      3, 1, 2, 4, 5,
    ]);
    expect(inUseThenOwned(groups, new Set([printing(3)]), []).map((group) => group.number)).toEqual([3, 1, 2, 4, 5]);
    expect(inUseThenOwned(groups, new Set(), counts).map((group) => group.number)).toEqual([2, 4, 1, 3, 5]);
  });
});
