import { describe, expect, it } from "vitest";
import { formatFileSize, formatLocalDate, formatShortDate, formatShortDateInText } from "./formatting.js";

describe("formatFileSize", () => {
  it("uses GiB from 1 GiB on and keeps smaller sizes in MiB, KiB and B", () => {
    expect(formatFileSize(1024 ** 3 - 1)).toBe("1024.0 MiB");
    expect(formatFileSize(1024 ** 3)).toBe("1.0 GiB");
    expect(formatFileSize(541.7 * 1024 ** 3)).toBe("541.7 GiB");
    expect(formatFileSize(1024 ** 2)).toBe("1.0 MiB");
    expect(formatFileSize(1024)).toBe("1.0 KiB");
    expect(formatFileSize(10)).toBe("10 B");
  });
});

describe("formatShortDate", () => {
  it("shows Today, Yesterday and a short day with the year only when it differs", () => {
    const now = new Date(2026, 11, 29, 12);
    expect(formatShortDate("2026-12-29", now)).toBe("Today");
    expect(formatShortDate("2026-12-28", now)).toBe("Yesterday");
    expect(formatShortDate("2026-12-26", now)).toBe("Dec 26");
    expect(formatShortDate("2025-12-26", now)).toBe("Dec 26, 2025");
    expect(formatShortDate("2027-02-05", now)).toBe("Feb 5, 2027");
    expect(formatShortDate("not a date", now)).toBe("");
  });

  it("reads a timestamp by its local calendar day", () => {
    const now = new Date(2026, 11, 29, 12);
    expect(formatShortDate(new Date(2026, 11, 29, 8).toISOString(), now)).toBe("Today");
    expect(formatShortDate(new Date(2026, 11, 28, 8).toISOString(), now)).toBe("Yesterday");
  });
});

describe("formatLocalDate", () => {
  it("shows the local calendar day of a timestamp in the same medium style as formatDateTime", () => {
    const value = "2026-12-20T00:00:00.000Z";
    const expected = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
    expect(formatLocalDate(value)).toBe(expected);
    expect(formatLocalDate("not a date")).toBe("date unavailable");
  });
});

describe("formatShortDateInText", () => {
  it("writes today in lower case inside a sentence and keeps other dates", () => {
    expect(formatShortDateInText(new Date())).toBe("today");
    expect(formatShortDateInText("2020-12-26")).toBe("Dec 26, 2020");
  });
});
