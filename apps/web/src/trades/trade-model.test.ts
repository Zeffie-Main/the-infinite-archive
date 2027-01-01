import type { TradeRow, TradeSide } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import {
  addTradeRow,
  decimalAmountToCents,
  formatCents,
  parsePriceInput,
  removeTradeRow,
  replaceTradeRow,
  restoreTradeRow,
  setTradeRowCustomPrice,
  setTradeRowQuantity,
  tradeDifferenceText,
  tradeNameProblem,
  tradeRowKey,
  tradeSideCards,
  tradeSideTotals,
  tradeUnpricedText,
} from "./trade-model.js";

const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const row = (n: number, extra: Partial<TradeRow> = {}): TradeRow => ({
  printingId: uuid(n),
  finish: "nonfoil",
  quantity: 1,
  customPriceCents: null,
  cardName: `Card ${n}`,
  setCode: "tst",
  collectorNumber: String(n),
  ...extra,
});

const side = (rows: TradeRow[], cashCents: number | null = null): TradeSide => ({ rows, cashCents });

describe("trade money", () => {
  it("parses prices into whole cents up to 1,000,000.00 with at most two decimals", () => {
    expect(parsePriceInput("")).toEqual({ kind: "empty" });
    expect(parsePriceInput(" 5 ")).toEqual({ kind: "valid", cents: 500 });
    expect(parsePriceInput("5.5")).toEqual({ kind: "valid", cents: 550 });
    expect(parsePriceInput("0.01")).toEqual({ kind: "valid", cents: 1 });
    expect(parsePriceInput("1000000.00")).toEqual({ kind: "valid", cents: 100_000_000 });
    for (const text of ["1000000.01", "1.234", "abc", "-1", "1e3", "5,00"])
      expect(parsePriceInput(text), text).toEqual({ kind: "invalid" });
    expect(formatCents(1234)).toBe("$12.34");
    expect(formatCents(100_000_000)).toBe("$1,000,000.00");
  });

  it("rounds catalog decimal amounts to cents without floating point", () => {
    expect(decimalAmountToCents("19.99")).toBe(1999);
    expect(decimalAmountToCents("12.3")).toBe(1230);
    expect(decimalAmountToCents("3.005")).toBe(301);
    expect(decimalAmountToCents("not a price")).toBeNull();
  });

  it("sums priced copies and cash in cents, with own prices replacing market prices", () => {
    const totals = tradeSideTotals(
      side([row(1, { quantity: 2, customPriceCents: 250 }), row(2, { quantity: 1 }), row(3, { quantity: 3 })], 250),
      (candidate) => (candidate.printingId === uuid(2) ? 1000 : candidate.printingId === uuid(3) ? null : 9999),
    );
    expect(totals).toMatchObject({ loading: false, cents: 1750, unpricedCards: 3, hasAmount: true });
    expect(tradeUnpricedText(totals.unpricedCards)).toBe("without 3 cards that have no price");
  });

  it("keeps unpriced cards out of the dollar total and never counts them as $0", () => {
    const totals = tradeSideTotals(side([row(1, { quantity: 1 })]), () => null);
    expect(totals).toMatchObject({ loading: false, cents: 0, unpricedCards: 1, hasAmount: false });
    expect(tradeUnpricedText(totals.unpricedCards)).toBe("without 1 card that has no price");
  });

  it("waits while a price is loading and counts cash alone", () => {
    expect(tradeSideTotals(side([row(1)]), () => undefined).loading).toBe(true);
    const cash = tradeSideTotals(side([], 500), () => null);
    expect(cash).toMatchObject({ loading: false, cents: 500, unpricedCards: 0, hasAmount: true });
  });

  it("words the difference from whole cents", () => {
    expect(tradeDifferenceText(1000, 1120)).toBe("You get $1.20 more");
    expect(tradeDifferenceText(1120, 1000)).toBe("You give $1.20 more");
    expect(tradeDifferenceText(500, 500)).toBe("Even");
  });
});

describe("trade rows", () => {
  it("counts copies and keeps one row per printing and finish", () => {
    const first = addTradeRow(side([]), row(1, { quantity: 1 }));
    const second = addTradeRow(first, row(1, { quantity: 1 }));
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0]!.quantity).toBe(2);
    expect(tradeSideCards(second)).toBe(2);
    const foil = addTradeRow(second, row(1, { finish: "foil" }));
    expect(foil.rows).toHaveLength(2);
  });

  it("clamps quantity between 1 and 999", () => {
    const max = addTradeRow(side([row(1, { quantity: 999 })]), row(1));
    expect(max.rows[0]!.quantity).toBe(999);
    const manual = setTradeRowQuantity(side([row(1, { quantity: 5 })]), tradeRowKey(row(1)), 5000);
    expect(manual.rows[0]!.quantity).toBe(999);
    expect(setTradeRowQuantity(manual, tradeRowKey(row(1)), 0).rows[0]!.quantity).toBe(1);
  });

  it("holds at most 100 different rows per side", () => {
    const rows = Array.from({ length: 100 }, (_, index) => row(index + 1));
    const full = side(rows);
    expect(addTradeRow(full, row(101))).toBe(full);
    expect(addTradeRow(full, row(1)).rows).toHaveLength(100);
  });

  it("sets and clears an own price and removes rows", () => {
    const priced = setTradeRowCustomPrice(side([row(1)]), tradeRowKey(row(1)), 123);
    expect(priced.rows[0]!.customPriceCents).toBe(123);
    expect(setTradeRowCustomPrice(priced, tradeRowKey(row(1)), null).rows[0]!.customPriceCents).toBeNull();
    expect(removeTradeRow(priced, tradeRowKey(row(1))).rows).toEqual([]);
  });

  it("restores a removed row at its place and merges a printing change onto an existing row", () => {
    const base = side([row(1), row(2)]);
    const restored = restoreTradeRow(side([row(2)]), row(1, { quantity: 2 }), 0);
    expect(restored.rows.map((item) => item.cardName)).toEqual(["Card 1", "Card 2"]);
    expect(restored.rows[0]!.quantity).toBe(2);
    const merged = replaceTradeRow(base, tradeRowKey(row(1)), row(2));
    expect(merged.rows).toHaveLength(1);
    expect(merged.rows[0]!.quantity).toBe(2);
    const changed = replaceTradeRow(base, tradeRowKey(row(1)), { ...row(3), quantity: 4, customPriceCents: 99 });
    expect(changed.rows[0]).toMatchObject({ printingId: uuid(3), quantity: 4, customPriceCents: 99 });
  });

  it("validates trade names like saved collections", () => {
    expect(tradeNameProblem("  Trade night  ")).toBeNull();
    expect(tradeNameProblem("   ")).toBe("Enter a trade name.");
    expect(tradeNameProblem("x".repeat(101))).toBe("Use 100 characters or fewer.");
    expect(tradeNameProblem("bad\u0001name")).toBe("Remove control characters from the name.");
  });
});
