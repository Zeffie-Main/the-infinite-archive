import { expect, it } from "vitest";
import { parseDeckText, resolveDeck } from "../../../../packages/deck-kit/lib/deck.mjs";
import { buildDecks } from "../../../../packages/deck-kit/lib/deck-builder.mjs";
import { buildDecksRequest, openSentences } from "./build-worker.js";

it("passes every supported limit to the kit and omits empty wishes", () => {
  const input = { commanders: ["Atraxa, Grand Unifier"] };
  expect(buildDecksRequest({ ...input, wishes: { onlyTypes: [], rarities: [] } })).not.toHaveProperty("complexity");
  expect(
    buildDecksRequest({
      ...input,
      wishes: {
        minLands: 33,
        maxLands: 36,
        maxAverageManaValue: 2.5,
        onlyTypes: ["creature"],
        leaveOutTypes: ["planeswalker"],
        rarities: ["common"],
      },
    }).complexity,
  ).toEqual({
    minLands: 33,
    maxLands: 36,
    maxNonlandAverageMv: 2.5,
    onlyTypes: ["creature"],
    excludeTypes: ["planeswalker"],
    rarities: ["common"],
  });
});

it("puts each deck limit result in plain words", () => {
  expect(
    openSentences([
      { code: "requested-lands", actual: 33 },
      { code: "complexity-lands", actual: 36, needed: 33 },
      { code: "complexity-curve" },
      { code: "request-limit-candidates", actual: 41, needed: 62 },
      { code: "request-limit-floor", role: "ramp" },
      { code: "request-limit-floor", role: "wipes" },
      { code: "request-limit-floor", role: "ramp" },
    ]),
  ).toEqual([
    "The deck has 33 lands, as you asked. Most decks like this run 37 or 38.",
    "The deck has 36 lands instead of the 33 you asked for.",
    "The average mana value is higher than you asked for.",
    "Only 41 cards fit your limits, and the deck needs 62.",
    "Your limits leave too few cards for: ramp, board wipes.",
  ]);
  expect(openSentences([{ code: "request-limit-candidates", actual: 1, needed: 62 }])).toEqual([
    "Only 1 card fits your limits, and the deck needs 62.",
  ]);
  expect(openSentences([{ code: "request-limit-candidates", actual: 0, needed: 62 }])).toEqual([
    "No cards fit your limits.",
  ]);
});

it.each(["required", "already in the deck"])("names a conflicting card that is %s", (source) => {
  const legalities = { commander: "legal" };
  const commander = {
    name: "Fixture Commander",
    oracle_id: "fixture-commander",
    type_line: "Legendary Creature",
    color_identity: ["B"],
    legalities,
    cmc: 2,
    mana_cost: "{1}{B}",
    oracle_text: "",
    game_changer: false,
  };
  const liliana = {
    ...commander,
    name: "Liliana, Dreadhorde General",
    oracle_id: "fixture-liliana",
    type_line: "Legendary Planeswalker — Liliana",
  };
  const swamp = {
    ...commander,
    name: "Swamp",
    oracle_id: "fixture-swamp",
    type_line: "Basic Land — Swamp",
    cmc: 0,
    mana_cost: "",
    oracle_text: "({T}: Add {B}.)",
  };
  const cards = [commander, liliana, swamp];
  const partialDeck =
    source === "already in the deck"
      ? resolveDeck(parseDeckText(`1 ${liliana.name}`, { commanders: [commander.name] }), cards)
      : undefined;
  const result = buildDecks(
    buildDecksRequest({
      commanders: [commander.name],
      partialDeck,
      wishes: { leaveOutTypes: ["planeswalker"], keep: partialDeck ? [] : [liliana.name] },
    }),
    { cards, partialDeck },
  );
  const [variant] = result.variants;
  expect(variant?.deck.main.some(({ card }) => card.name === liliana.name)).toBe(true);
  expect(openSentences(variant?.shortfalls ?? [])).toContain(
    "Liliana, Dreadhorde General stays in the deck, but it breaks your card type limit.",
  );
});
