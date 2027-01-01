// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadRecentCards, RECENT_CARDS_KEY, RECENT_CARDS_LIMIT, recordRecentCard } from "./recent-cards.js";

const uuid = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const card = (number: number, name = `Card ${number}`) => ({
  oracleId: uuid(number),
  printingId: uuid(number + 1000),
  name,
});

beforeEach(() => {
  window.localStorage.clear();
});

describe("recent cards", () => {
  it("keeps distinct printings newest first and moves a repeat to the front", () => {
    const first = card(1, "Alpha");
    const second = card(2, "Beta");
    recordRecentCard(first);
    recordRecentCard(second);
    expect(loadRecentCards()).toEqual([second, first]);
    recordRecentCard({ ...first, name: "Alpha renamed" });
    expect(loadRecentCards()).toEqual([{ ...first, name: "Alpha renamed" }, second]);
    expect(window.localStorage.getItem(RECENT_CARDS_KEY)).toBe(
      JSON.stringify([{ ...first, name: "Alpha renamed" }, second]),
    );
  });

  it("keeps only the newest twelve printings", () => {
    for (let index = 1; index <= RECENT_CARDS_LIMIT + 3; index += 1) recordRecentCard(card(index));
    const recent = loadRecentCards();
    expect(recent).toHaveLength(RECENT_CARDS_LIMIT);
    expect(recent[0]).toEqual(card(RECENT_CARDS_LIMIT + 3));
    expect(recent.at(-1)).toEqual(card(4));
  });

  it("reads rubbish as empty and drops bad entries from a mixed list", () => {
    window.localStorage.setItem(RECENT_CARDS_KEY, "{not json");
    expect(loadRecentCards()).toEqual([]);
    window.localStorage.setItem(RECENT_CARDS_KEY, JSON.stringify({ random: true }));
    expect(loadRecentCards()).toEqual([]);
    window.localStorage.setItem(
      RECENT_CARDS_KEY,
      JSON.stringify([
        null,
        { oracleId: "not-a-uuid", printingId: uuid(1), name: "Bad oracle" },
        { oracleId: uuid(2), printingId: uuid(3), name: "  " },
        card(4, "Good"),
        card(4, "Duplicate"),
        { ...card(5, "Extra field"), extra: "ignored" },
      ]),
    );
    expect(loadRecentCards()).toEqual([card(4, "Good"), card(5, "Extra field")]);
  });

  it("stays quiet when storage is blocked or full", () => {
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    expect(loadRecentCards()).toEqual([]);
    expect(() => recordRecentCard(card(1))).not.toThrow();
    vi.restoreAllMocks();

    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    expect(() => recordRecentCard(card(1))).not.toThrow();
    vi.restoreAllMocks();
  });
});
