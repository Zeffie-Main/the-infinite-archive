import { afterEach, describe, expect, it } from "vitest";
import {
  amountToCents,
  capturePriceHistory,
  centsToAmount,
  openPriceHistory,
  readCollectionValueTrend,
  readCollectionWeekChange,
  readOwnedPriceChanges,
  readPrintingPriceTrend,
} from "./price-history.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const open: Array<{ close(): void }> = [];
const history = () => {
  const connection = openPriceHistory(":memory:");
  open.push(connection);
  return connection;
};
const capture = (
  h: ReturnType<typeof history>,
  day: string,
  observations: Array<[string, string, string, string | null]>,
) =>
  capturePriceHistory(h, {
    day,
    capturedAt: `${day}T12:00:00Z`,
    sourceSnapshotId: null,
    observations: observations.map(([printingId, finish, currency, amount]) => ({
      printingId,
      finish,
      currency,
      amount,
    })),
  });
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});

describe("price history", () => {
  it("converts exact decimals and rejects malformed amounts", () => {
    expect(amountToCents("12.3")).toBe(1230);
    expect(amountToCents("0.05")).toBe(5);
    expect(amountToCents("1.234")).toBeUndefined();
    expect(amountToCents("-1")).toBeUndefined();
    expect(centsToAmount(5)).toBe("0.05");
  });

  it("stores only changes, carries values forward, and keeps unknown distinct from zero", () => {
    const h = history();
    expect(capture(h, "2026-10-01", [[A, "nonfoil", "USD", "1.00"]]).changedRows).toBe(1);
    expect(capture(h, "2026-10-02", [[A, "nonfoil", "USD", "1.00"]]).changedRows).toBe(0);
    expect(capture(h, "2026-10-03", [[A, "nonfoil", "USD", "1.50"]]).changedRows).toBe(1);
    const gone = capture(h, "2026-10-04", [[A, "nonfoil", "USD", null]]);
    expect(gone).toMatchObject({ changedRows: 1, becameUnknown: 1 });
    expect(capture(h, "2026-10-05", []).changedRows).toBe(0);
    expect(capture(h, "2026-10-06", [[A, "nonfoil", "USD", "0.00"]]).changedRows).toBe(1);
    const trend = readPrintingPriceTrend(h, { printingId: A, finish: "nonfoil", currency: "USD" });
    expect(trend.points.map((p) => p.amount)).toEqual(["1.00", "1.00", "1.50", null, null, "0.00"]);
    expect(h.sqlite.prepare("SELECT count(*) n FROM ph_price").get()).toEqual({ n: 4 });
  });

  it("never records a series that was never known, and rejects invalid amounts", () => {
    const h = history();
    const report = capture(h, "2026-10-01", [
      [A, "foil", "EUR", null],
      [A, "foil", "USD", "1.234"],
      [A, "etched", "EUR", "3.00"],
    ]);
    expect(report).toMatchObject({ observedSeries: 0, changedRows: 0, invalidAmounts: 1 });
    expect(readPrintingPriceTrend(h, { printingId: A, finish: "foil", currency: "USD" }).points).toEqual([
      { day: "2026-10-01", amount: null },
    ]);
  });

  it("skips a day that is not newer than the latest capture", () => {
    const h = history();
    capture(h, "2026-10-02", [[A, "nonfoil", "USD", "1.00"]]);
    expect(capture(h, "2026-10-02", [[A, "nonfoil", "USD", "9.00"]]).status).toBe("skipped");
    expect(capture(h, "2026-10-01", [[A, "nonfoil", "USD", "9.00"]]).status).toBe("skipped");
    expect(readPrintingPriceTrend(h, { printingId: A, finish: "nonfoil", currency: "USD" }).points).toHaveLength(1);
  });

  it("windows to the most recent capture days", () => {
    const h = history();
    for (const day of ["2026-10-01", "2026-10-02", "2026-10-03"])
      capture(h, day, [[A, "nonfoil", "USD", day.endsWith("1") ? "1.00" : "2.00"]]);
    const trend = readPrintingPriceTrend(h, { printingId: A, finish: "nonfoil", currency: "USD", days: 2 });
    expect(trend.points.map((p) => p.day)).toEqual(["2026-10-02", "2026-10-03"]);
  });

  it("totals known collection value and counts unpriced copies separately", () => {
    const h = history();
    capture(h, "2026-10-01", [
      [A, "nonfoil", "USD", "1.00"],
      [B, "foil", "USD", "10.00"],
    ]);
    capture(h, "2026-10-02", [[A, "nonfoil", "USD", "2.00"]]);
    const lots = [
      { printingId: A, finish: "nonfoil", quantity: 3 },
      { printingId: B, finish: "foil", quantity: 1 },
      { printingId: B, finish: "etched", quantity: 2 },
      { quantity: 4 },
    ];
    const { points } = readCollectionValueTrend(h, { currency: "USD", lots });
    expect(points).toEqual([
      { day: "2026-10-01", knownValue: "13.00", pricedCopies: 4, unpricedCopies: 6 },
      { day: "2026-10-02", knownValue: "6.00", pricedCopies: 3, unpricedCopies: 7 },
    ]);
  });

  it("reports one-copy owned changes in absolute-change order with a fall and exact amounts", () => {
    const h = history();
    capture(h, "2026-12-13", [
      [A, "nonfoil", "USD", "1.00"],
      [A, "nonfoil", "EUR", "50.00"],
      [B, "nonfoil", "USD", "10.00"],
      [C, "nonfoil", "USD", "2.00"],
      [A, "foil", "USD", "5.00"],
      [A, "etched", "USD", "3.00"],
    ]);
    capture(h, "2026-12-20", [
      [A, "nonfoil", "USD", "1.50"],
      [A, "nonfoil", "EUR", "80.00"],
      [B, "nonfoil", "USD", "8.99"],
      [C, "nonfoil", "USD", "2.00"],
      [A, "foil", "USD", "5.25"],
      [A, "etched", "USD", "2.75"],
    ]);
    expect(
      readOwnedPriceChanges(h, {
        copies: [
          { printingId: A, finish: "nonfoil" },
          { printingId: B, finish: "nonfoil" },
          { printingId: C, finish: "nonfoil" },
          { printingId: A, finish: "foil" },
          { printingId: A, finish: "etched" },
        ],
        limit: 10,
      }),
    ).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-13",
      changes: [
        { printingId: B, finish: "nonfoil", price: "8.99", change: "-1.01" },
        { printingId: A, finish: "nonfoil", price: "1.50", change: "0.50" },
        { printingId: A, finish: "etched", price: "2.75", change: "-0.25" },
        { printingId: A, finish: "foil", price: "5.25", change: "0.25" },
      ],
    });
  });

  it("counts each printing and finish once across binders and copies", () => {
    const h = history();
    capture(h, "2026-12-13", [
      [A, "nonfoil", "USD", "1.00"],
      [B, "foil", "USD", "2.00"],
    ]);
    capture(h, "2026-12-20", [
      [A, "nonfoil", "USD", "1.25"],
      [B, "foil", "USD", "1.50"],
    ]);
    const copies = [
      { printingId: A, finish: "nonfoil" },
      { printingId: A, finish: "nonfoil" },
      { printingId: B, finish: "foil" },
    ];
    expect(readOwnedPriceChanges(h, { copies, limit: 10 })).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-13",
      changes: [
        { printingId: B, finish: "foil", price: "1.50", change: "-0.50" },
        { printingId: A, finish: "nonfoil", price: "1.25", change: "0.25" },
      ],
    });
  });

  it("drops cards without a price on either day, honours the limit and returns null dates on empty history", () => {
    const h = history();
    expect(readOwnedPriceChanges(h, { copies: [{ printingId: A, finish: "nonfoil" }], limit: 10 })).toEqual({
      asOf: null,
      since: null,
      changes: [],
    });
    capture(h, "2026-12-13", [
      [A, "nonfoil", "USD", "1.00"],
      [B, "nonfoil", "USD", "3.00"],
    ]);
    capture(h, "2026-12-20", [
      [A, "nonfoil", "USD", "1.50"],
      [B, "nonfoil", "USD", "3.20"],
      [C, "nonfoil", "USD", "4.00"],
    ]);
    expect(
      readOwnedPriceChanges(h, {
        copies: [
          { printingId: A, finish: "nonfoil" },
          { printingId: B, finish: "nonfoil" },
          { printingId: C, finish: "nonfoil" },
        ],
        limit: 1,
      }),
    ).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-13",
      changes: [{ printingId: A, finish: "nonfoil", price: "1.50", change: "0.50" }],
    });
    const missingCompare = history();
    capture(missingCompare, "2026-12-13", [[A, "nonfoil", "USD", "1.00"]]);
    capture(missingCompare, "2026-12-20", [
      [A, "nonfoil", "USD", "1.50"],
      [B, "nonfoil", "USD", "2.00"],
    ]);
    expect(
      readOwnedPriceChanges(missingCompare, {
        copies: [
          { printingId: A, finish: "nonfoil" },
          { printingId: B, finish: "nonfoil" },
        ],
        limit: 10,
      }).changes,
    ).toEqual([{ printingId: A, finish: "nonfoil", price: "1.50", change: "0.50" }]);
  });

  it("falls back to the 6 day comparison", () => {
    const sixDays = history();
    capture(sixDays, "2026-12-14", [[A, "nonfoil", "USD", "1.00"]]);
    capture(sixDays, "2026-12-20", [[A, "nonfoil", "USD", "1.20"]]);
    expect(readOwnedPriceChanges(sixDays, { copies: [{ printingId: A, finish: "nonfoil" }], limit: 5 })).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-14",
      changes: [{ printingId: A, finish: "nonfoil", price: "1.20", change: "0.20" }],
    });
  });

  it("compares with the day closest to a week earlier and takes the older day on a tie", () => {
    const h = history();
    for (const day of ["2026-12-15", "2026-12-21", "2026-12-22", "2026-12-24", "2026-12-25"])
      capture(h, day, [[A, "nonfoil", "USD", day === "2026-12-25" ? "2.00" : "1.00"]]);
    expect(readOwnedPriceChanges(h, { copies: [{ printingId: A, finish: "nonfoil" }], limit: 5 })).toEqual({
      asOf: "2026-12-25",
      since: "2026-12-15",
      changes: [{ printingId: A, finish: "nonfoil", price: "2.00", change: "1.00" }],
    });
  });

  it("prefers an exact 7 day pair over a 6 day one", () => {
    const h = history();
    capture(h, "2026-12-13", [[A, "nonfoil", "USD", "1.00"]]);
    capture(h, "2026-12-14", [[A, "nonfoil", "USD", "1.10"]]);
    capture(h, "2026-12-20", [[A, "nonfoil", "USD", "1.50"]]);
    expect(readOwnedPriceChanges(h, { copies: [{ printingId: A, finish: "nonfoil" }], limit: 5 })).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-13",
      changes: [{ printingId: A, finish: "nonfoil", price: "1.50", change: "0.50" }],
    });
  });

  it("answers when the newest capture day is 4 days old", () => {
    const h = history();
    const today = Math.floor(Date.now() / 86_400_000);
    const latestDay = new Date((today - 4) * 86_400_000).toISOString().slice(0, 10);
    const earlierDay = new Date((today - 11) * 86_400_000).toISOString().slice(0, 10);
    capture(h, earlierDay, [[A, "nonfoil", "USD", "1.00"]]);
    capture(h, latestDay, [[A, "nonfoil", "USD", "1.50"]]);
    expect(readOwnedPriceChanges(h, { copies: [{ printingId: A, finish: "nonfoil" }], limit: 5 })).toEqual({
      asOf: latestDay,
      since: earlierDay,
      changes: [{ printingId: A, finish: "nonfoil", price: "1.50", change: "0.50" }],
    });
  });

  it("returns no window with one day only or no capture day 3 to 30 days earlier", () => {
    const copies = [{ printingId: A, finish: "nonfoil" }];
    const oneDay = history();
    capture(oneDay, "2026-12-25", [[A, "nonfoil", "USD", "1.00"]]);
    expect(readOwnedPriceChanges(oneDay, { copies, limit: 5 })).toEqual({ asOf: null, since: null, changes: [] });

    const twoDays = history();
    capture(twoDays, "2026-12-23", [[A, "nonfoil", "USD", "1.00"]]);
    capture(twoDays, "2026-12-25", [[A, "nonfoil", "USD", "1.50"]]);
    expect(readOwnedPriceChanges(twoDays, { copies, limit: 5 })).toEqual({ asOf: null, since: null, changes: [] });

    const thirtyOneDays = history();
    capture(thirtyOneDays, "2026-11-24", [[A, "nonfoil", "USD", "1.00"]]);
    capture(thirtyOneDays, "2026-12-25", [[A, "nonfoil", "USD", "1.50"]]);
    expect(readOwnedPriceChanges(thirtyOneDays, { copies, limit: 5 })).toEqual({
      asOf: null,
      since: null,
      changes: [],
    });
  });

  it("keeps the collection week change null when the newest day is 3 days old", () => {
    const h = history();
    capture(h, "2026-12-13", [[A, "nonfoil", "USD", "1.00"]]);
    capture(h, "2026-12-20", [[A, "nonfoil", "USD", "1.50"]]);
    expect(
      readCollectionWeekChange(h, {
        lots: [{ printingId: A, finish: "nonfoil", quantity: 1 }],
        now: new Date("2026-12-23T12:00:00.000Z"),
      }),
    ).toBeNull();
  });
});
