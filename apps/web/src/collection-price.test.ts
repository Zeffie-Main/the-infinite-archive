import { describe, expect, it } from "vitest";
import { currentCollectionPriceAmount, currentCollectionPriceLabel } from "./collection-price.js";

describe("collection comparison price display", () => {
  it("treats a missing legacy response field as an explicit missing price", () => {
    expect(currentCollectionPriceLabel(undefined)).toBe("Current price unknown");
    expect(currentCollectionPriceAmount(undefined)).toBe("Unknown");
  });

  it("preserves explicit missing and unknown price states", () => {
    expect(currentCollectionPriceLabel({ state: "missing" })).toBe("Current price unknown");
    expect(currentCollectionPriceAmount({ state: "missing" })).toBe("Unknown");
    expect(
      currentCollectionPriceLabel({
        state: "unknown",
        reason: "not-in-source",
        observedAt: "2026-09-14T00:00:00.000Z",
      }),
    ).toBe("Current price unavailable");
  });

  it("formats a known comparison price", () => {
    expect(
      currentCollectionPriceLabel({
        state: "known",
        amount: "3.25",
        currency: "USD",
        observedAt: "2026-09-14T00:00:00.000Z",
      }),
    ).toBe("Current: $3.25");
    expect(
      currentCollectionPriceAmount({
        state: "known",
        amount: "3.25",
        currency: "USD",
        observedAt: "2026-09-14T00:00:00.000Z",
      }),
    ).toBe("$3.25");
  });
});
