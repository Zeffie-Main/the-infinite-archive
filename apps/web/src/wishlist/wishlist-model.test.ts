import type { WishlistItem } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { printingSummary, wishlistCards, wishlistValue } from "./wishlist-model.js";

const id = (kind: number, n = 1) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const item = (extra: Partial<WishlistItem> = {}): WishlistItem =>
  ({
    itemId: id(8),
    oracleId: id(4),
    name: "Sol Ring",
    quantity: 1,
    printingId: null,
    finish: null,
    note: "",
    createdAt: "2026-10-25T12:00:00.000Z",
    updatedAt: "2026-10-25T12:00:00.000Z",
    ...extra,
  }) as WishlistItem;
const labels = { [id(5)]: { setCode: "cmm", collectorNumber: "400" } };

describe("wishlist view model", () => {
  it("says which printing and finish are preferred", () => {
    expect(printingSummary(item(), labels)).toBe("Any printing");
    expect(printingSummary(item({ printingId: id(5), finish: "foil" }), labels)).toBe("CMM 400 · foil");
    expect(printingSummary(item({ printingId: id(5, 2) }), labels)).toBe("A specific printing");
    expect(printingSummary(item({ finish: "foil" }), labels)).toBe("Any printing · foil");
  });

  it("counts cards and names unknown prices instead of a made-up 0", () => {
    const value = (amount: string | null, unknownPrices: number, entries = 3) =>
      wishlistValue({ entries, value: { currency: "USD", amount, unknownPrices } } as never);
    expect(wishlistCards({ copies: 1 })).toBe("1 card");
    expect(wishlistCards({ copies: 1200 })).toBe("1,200 cards");
    expect(value("12.5", 0)).toBe("$12.50");
    expect(value("12.5", 1)).toBe("$12.50 · some prices unknown");
    expect(value(null, 1)).toBe("Price unknown");
    expect(value(null, 2)).toBe("Prices unknown");
    expect(value(null, 0, 0)).toBe("$0.00");
  });
});
