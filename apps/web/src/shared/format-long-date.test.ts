import { expect, it } from "vitest";
import { formatLongDate } from "./formatting.js";

it("spells the month out with a two-digit day and no time-zone shift (run under TZ=America/New_York)", () => {
  expect(formatLongDate("2011-06-17")).toBe("June 17, 2011");
  expect(formatLongDate("2026-12-05")).toBe("December 05, 2026");
  expect(formatLongDate("2026-01-01")).toBe("January 01, 2026");
  expect(formatLongDate("not a date")).toBe("not a date");
});
