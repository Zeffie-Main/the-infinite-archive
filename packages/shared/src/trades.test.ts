import { expect, it } from "vitest";
import { tradeSchema } from "./trades.js";

const id = "10000000-0000-4000-8000-000000000001";
const row = {
  printingId: id,
  finish: "foil",
  quantity: 2,
  customPriceCents: 0,
  cardName: "Fixture Card",
  setCode: "tst",
  collectorNumber: "1a",
};
const trade = {
  id,
  name: "  Fixture Trade  ",
  createdAt: "2026-12-29T10:00:00-05:00",
  updatedAt: "2026-12-29T10:01:00-05:00",
  revision: 2,
  give: { rows: [row], cashCents: null },
  get: { rows: [row], cashCents: 42 },
};

it("keeps both sides and their snapshots and trims the name", () => {
  expect(tradeSchema.parse(trade)).toEqual({ ...trade, name: "Fixture Trade" });
});

it.each([
  ["unknown key", { ...trade, notes: "" }],
  ["zero quantity", { ...trade, give: { ...trade.give, rows: [{ ...row, quantity: 0 }] } }],
  ["duplicate printing and finish", { ...trade, give: { ...trade.give, rows: [row, row] } }],
  [
    "101 rows",
    {
      ...trade,
      give: {
        ...trade.give,
        rows: Array.from({ length: 101 }, (_, i) => ({
          ...row,
          printingId: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        })),
      },
    },
  ],
  ["blank name", { ...trade, name: "   " }],
])("refuses %s", (_rule, input) => {
  expect(tradeSchema.safeParse(input).success).toBe(false);
});
