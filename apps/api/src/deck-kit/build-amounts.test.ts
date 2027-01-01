import { expect, it } from "vitest";
import { buildDecksRequest, openSentences } from "./build-worker.js";

it("maps requested amounts to kit role counts and omits empty wishes", () => {
  const input = { commanders: ["Krenko, Mob Boss"] };
  expect(buildDecksRequest({ ...input, wishes: { amounts: [] } })).not.toHaveProperty("complexity");
  expect(
    buildDecksRequest({
      ...input,
      wishes: {
        minLands: 36,
        amounts: [
          { job: "removal", min: 12 },
          { job: "wipes", min: 4, max: 6 },
          { job: "tutors", max: 1 },
        ],
      },
    }).complexity,
  ).toEqual({
    minLands: 36,
    roleCounts: {
      removal: { min: 12 },
      wipes: { min: 4, max: 6 },
      tutors: { max: 1 },
    },
  });
});

it("puts requested amount results in plain words", () => {
  expect(
    openSentences([
      { code: "requested-amount", role: "removal", actual: 9, min: 12, needed: 12 },
      { code: "requested-amount", role: "tutors", actual: 5, max: 3, needed: 3 },
      { code: "requested-amount", role: "wipes", actual: 2, min: 4, max: 4, needed: 4 },
      { code: "requested-amount", role: "draw", actual: 3, min: 4, max: 6, needed: 4 },
      { code: "requested-amount-below", role: "ramp", actual: 4, needed: 10 },
      { code: "requested-amount-stays", name: "Kept Ape", role: "ramp", actual: 5, max: 4 },
    ]),
  ).toEqual([
    "You asked for at least 12 removal spells. This deck has 9.",
    "You asked for at most 3 tutors. This deck has 5.",
    "You asked for exactly 4 board wipes. This deck has 2.",
    "You asked for between 4 and 6 card draw spells. This deck has 3.",
    "The deck has 4 ramp cards, as you asked. Most decks like this run 10 or more.",
    "Already in the deck, so it stays: Kept Ape.",
  ]);
});

it("names at most five cards that stay over a requested maximum", () => {
  const stays = ["A", "B", "C", "D", "E", "F", "G"].map((name) => ({ code: "requested-amount-stays", name }));
  expect(openSentences(stays)).toEqual(["Already in the deck, so they stay: A, B, C, D, E and 2 more."]);
  expect(openSentences(stays.slice(0, 6))).toEqual(["Already in the deck, so they stay: A, B, C, D, E, F."]);
});

it("passes card type amounts to the kit alongside job amounts", () => {
  const input = { commanders: ["Krenko, Mob Boss"] };
  expect(buildDecksRequest({ ...input, wishes: { typeAmounts: [] } })).not.toHaveProperty("complexity");
  expect(
    buildDecksRequest({
      ...input,
      wishes: {
        typeAmounts: [
          { type: "artifacts", min: 23 },
          { type: "instants", min: 10, max: 10 },
        ],
        amounts: [{ job: "removal", min: 12 }],
      },
    }).complexity,
  ).toEqual({
    typeCounts: { artifacts: { min: 23 }, instants: { min: 10, max: 10 } },
    roleCounts: { removal: { min: 12 } },
  });
});

it("includes the kit's type amount warning in build notes", () => {
  const message = "You asked for at least 40 creatures. This deck has 33.";
  expect(openSentences([{ code: "requested-type-amount", type: "creatures", min: 40, actual: 33, message }])).toEqual([
    message,
  ]);
});

it("passes a creature type amount through to the kit type counts", () => {
  const input = { commanders: ["Krenko, Mob Boss"] };
  expect(
    buildDecksRequest({
      ...input,
      wishes: {
        typeAmounts: [
          { type: "goblin", min: 30 },
          { type: "time lord", max: 4 },
        ],
      },
    }).complexity,
  ).toEqual({ typeCounts: { goblin: { min: 30 }, "time lord": { max: 4 } } });
  expect(
    openSentences([
      {
        code: "requested-type-amount",
        type: "goblin",
        min: 30,
        actual: 22,
        message: "You asked for at least 30 goblins. This deck has 22.",
      },
    ]),
  ).toEqual(["You asked for at least 30 goblins. This deck has 22."]);
});
