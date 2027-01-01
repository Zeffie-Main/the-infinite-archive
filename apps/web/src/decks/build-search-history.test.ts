// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSearchAge,
  clearBuildSearchHistory,
  readBuildSearchHistory,
  recordBuildSearch,
} from "./build-search-history.js";

const ranking = { sort: "owned-budget" as const, pool: "none", budget: "5" };

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("build search history", () => {
  it("keeps one entry per query and filters, newest first", () => {
    recordBuildSearch({ query: "Fixture Art 02", ...ranking });
    recordBuildSearch({ query: "Fixture Art 03", ...ranking });
    const deduped = recordBuildSearch({ query: "Fixture Art 02", ...ranking });

    expect(deduped.map((entry) => entry.query)).toEqual(["Fixture Art 02", "Fixture Art 03"]);
    expect(readBuildSearchHistory()).toEqual(deduped);
  });

  it("caps the list at eight and drops the oldest search", () => {
    for (let index = 0; index < 9; index += 1) recordBuildSearch({ query: `Missing fixture ${index}`, ...ranking });

    const saved = readBuildSearchHistory();
    expect(saved).toHaveLength(8);
    expect(saved[0]?.query).toBe("Missing fixture 8");
    expect(saved.some((entry) => entry.query === "Missing fixture 0")).toBe(false);
  });

  it("reads corrupt storage as empty and still records a new search", () => {
    window.localStorage.setItem("mtg-tool.build-search-history.v1", "{not json");

    expect(readBuildSearchHistory()).toEqual([]);
    expect(recordBuildSearch({ query: "Fixture Art 02", ...ranking })).toHaveLength(1);
  });

  it("keeps the empty state when storage is blocked", () => {
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });

    expect(readBuildSearchHistory()).toEqual([]);
    expect(recordBuildSearch({ query: "Fixture Art 02", ...ranking })).toEqual([]);
    expect(clearBuildSearchHistory()).toEqual([]);
  });

  it("clears every saved search", () => {
    recordBuildSearch({ query: "Fixture Art 02", ...ranking });

    expect(clearBuildSearchHistory()).toEqual([]);
    expect(readBuildSearchHistory()).toEqual([]);
  });

  it("describes a saved search's age in whole units", () => {
    const now = Date.parse("2026-12-08T12:00:00.000Z");

    expect(buildSearchAge("2026-12-08T11:59:40.000Z", now)).toBe("just now");
    expect(buildSearchAge("2026-12-08T11:20:00.000Z", now)).toBe("40m ago");
    expect(buildSearchAge("2026-12-08T09:00:00.000Z", now)).toBe("3h ago");
    expect(buildSearchAge("2026-12-06T12:00:00.000Z", now)).toBe("2d ago");
  });
});
