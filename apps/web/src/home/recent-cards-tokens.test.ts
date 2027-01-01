// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { loadRecentCards, RECENT_CARDS_KEY, recordRecentCard } from "./recent-cards.js";

const uuid = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const card = (number: number, name = `Card ${number}`) => ({
  oracleId: uuid(number),
  printingId: uuid(number + 1000),
  name,
});

beforeEach(() => {
  window.localStorage.clear();
});

describe("recent tokens", () => {
  it("records and loads a token printing without an oracle id", () => {
    const token = {
      printingId: uuid(901),
      name: "Goblin Token",
      typeLine: "Token Creature — Goblin",
    };
    recordRecentCard(token);
    expect(loadRecentCards()).toEqual([token]);
    recordRecentCard({ ...token, typeLine: "Token Creature — Goblin Warrior" });
    expect(loadRecentCards()).toEqual([{ ...token, typeLine: "Token Creature — Goblin Warrior" }]);
    const named = card(2, "Sol Ring");
    recordRecentCard(named);
    expect(loadRecentCards()).toEqual([named, { ...token, typeLine: "Token Creature — Goblin Warrior" }]);
  });

  it("loads old card records beside token records and skips malformed tokens", () => {
    const token = { printingId: uuid(902), name: "Clue Token" };
    window.localStorage.setItem(
      RECENT_CARDS_KEY,
      JSON.stringify([
        { printingId: uuid(903), name: "  " },
        { printingId: "not-a-uuid", name: "Bad token id" },
        { printingId: uuid(904), name: "Bad type line", typeLine: 5 },
        { oracleId: "not-a-uuid", printingId: uuid(905), name: "Bad oracle" },
        card(6, "Old card"),
        token,
      ]),
    );
    expect(loadRecentCards()).toEqual([card(6, "Old card"), token]);
  });

  it("keeps the newest twelve across cards and tokens", () => {
    for (let index = 1; index <= 13; index += 1) {
      recordRecentCard(
        index % 2 === 0 ? { printingId: uuid(2000 + index), name: `Token ${index}` } : card(index, `Card ${index}`),
      );
    }
    const recent = loadRecentCards();
    expect(recent).toHaveLength(12);
    expect(recent[0]).toEqual(card(13, "Card 13"));
    expect(recent.at(-1)).toEqual({ printingId: uuid(2002), name: "Token 2" });
  });
});
