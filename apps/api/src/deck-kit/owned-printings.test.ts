import { describe, expect, it } from "vitest";
import { pickOwnedPrinting } from "./owned-printings.js";

describe("pickOwnedPrinting", () => {
  it("prefers a printing owned non-foil over a larger foil-only one", () => {
    const picked = pickOwnedPrinting([
      { printingId: "a", finish: "foil", quantity: 3 },
      { printingId: "b", finish: "nonfoil", quantity: 1 },
    ]);
    expect(picked).toEqual({ printingId: "b", finish: "nonfoil" });
  });

  it("falls back to the most-owned printing and its foil when nothing is owned non-foil", () => {
    const picked = pickOwnedPrinting([
      { printingId: "a", finish: "foil", quantity: 1 },
      { printingId: "b", finish: "foil", quantity: 2 },
    ]);
    expect(picked).toEqual({ printingId: "b", finish: "foil" });
  });
});
