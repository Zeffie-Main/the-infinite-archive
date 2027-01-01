import { describe, expect, it } from "vitest";
import { type BracketWhyInput, bracketWhy, comboResult } from "./bracket-why.js";

const input = (changes: Partial<BracketWhyInput>): BracketWhyInput => ({
  bracket: 4,
  reasons: [],
  tournament: false,
  fastMana: [],
  massLandDenial: [],
  extraTurns: [],
  twoCardCombos: [],
  allCombos: [],
  ...changes,
});
const why = (changes: Partial<BracketWhyInput>) => bracketWhy(input(changes)).why;

describe("bracketWhy (#2425)", () => {
  it("explains only the facts that decide the bracket", () => {
    expect(why({ bracket: 3, reasons: ["Game Changers 2 → 3", "lock combo A + B → 3"] })).toEqual([
      "It plays 2 Game Changers. Brackets 1 and 2 allow none, bracket 3 allows up to three.",
      "It has a combo that keeps an opponent from playing: A + B. That starts at bracket 3.",
    ]);
    expect(why({ reasons: ["Game Changers 2 → 3", "Permanent Fast Mana 1 → 4"], fastMana: ["Chrome Mox"] })).toEqual([
      "It plays a fast mana Game Changer: Chrome Mox. Brackets 1 to 3 allow none, bracket 4 up to three.",
    ]);
    expect(why({ bracket: 1 })).toEqual(["Nothing in this deck pushes it above bracket 1."]);
  });

  it("reads every reason the kit gives and names each combo once", () => {
    expect(
      why({
        bracket: 5,
        reasons: [
          "Game Changers 7 → 5",
          "Permanent Fast Mana 4 → 5",
          "mass land denial detected → 5",
          "mass-land-denial combo A + B → 5",
        ],
        massLandDenial: ["Armageddon"],
      }),
    ).toEqual([
      "It plays 7 Game Changers. Bracket 4 allows up to six.",
      "It plays 4 fast mana Game Changers. Bracket 4 allows up to three.",
      "It can destroy or shut down many lands at once: Armageddon. That belongs in bracket 5.",
      "It has a combo that shuts down everyone's lands: A + B. That belongs in bracket 5.",
    ]);
    expect(
      why({
        reasons: [
          "multiple extra turns declared → 4",
          "extra-turn cards 2 → 4",
          "Forge chained extra-turn cards 2 → 4",
          "two-card combo A + B → 4",
          "Forge early two-card combo B + A → 4",
          "two-card combo C + D → 4",
          "two-card combo E + F → 4",
          "control-all-opponents combo G + H → 4",
          "extra-turn combo I + J → 4",
        ],
        extraTurns: ["Time Warp", "Capture of Jingzhou"],
      }),
    ).toEqual([
      "It plays 2 cards that give extra turns: Time Warp and Capture of Jingzhou. Brackets 1 to 3 allow one.",
      "It has 3 two-card combos: A + B, C + D and 1 more. One is enough for bracket 4.",
      "It has a combo that takes control of every opponent: G + H. That starts at bracket 4.",
      "It has a combo that gives extra turns: I + J. That starts at bracket 4.",
    ]);
  });

  it("names the tournament overlap, and says nothing when a reason is new to it", () => {
    expect(why({ bracket: 5, tournament: true, reasons: ["Game Changers 5 → 4", "lock combo A + B → 3"] })).toEqual([
      "It shares most of its key cards with tournament (cEDH) decks.",
      "It plays 5 Game Changers. Bracket 3 allows up to three, bracket 4 up to six.",
    ]);
    expect(why({ reasons: ["something new → 4"] })).toEqual([]);
  });

  it("lists each combo with its result, in our own words only", () => {
    const combo = { cards: ["A", "B"], features: ["Infinite creature ETB", "Infinite colored mana"] };
    expect(
      bracketWhy(
        input({
          reasons: ["two-card combo A + B → 4", "lock combo C + D → 3", "extra-turn combo C + D → 4"],
          twoCardCombos: [combo],
          allCombos: [combo, { cards: ["C", "D"], features: ["Infinite turns"], requires: 1 }],
        }),
      ).combos,
    ).toEqual([
      { cards: ["A", "B"], result: "endless mana" },
      { cards: ["C", "D"], result: "endless extra turns", needsMore: true },
    ]);
  });
});

it.each([
  [["Win the game", "Infinite damage"], "you win the game"],
  [["Infinite combat phases", "Infinite creature tokens with haste"], "endless attacks and endless creatures"],
  [["Near-infinite mana"], "almost endless mana"],
  [["Near-infinite damage", "Infinite damage"], "endless damage"],
  [["Infinite creature ETB", "Infinite death triggers"], "creatures die again and again"],
  [["Infinite self-mill"], "your whole library goes to your graveyard"],
  [["Infinite untap of lands you control"], "permanents untap again and again"],
  [["Infinite something new"], undefined],
  [undefined, undefined],
])("says what %j does", (features, result) => {
  expect(comboResult(features)).toBe(result);
});
