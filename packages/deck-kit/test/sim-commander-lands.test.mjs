import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, simulationGameSeed, openingHand, mulberry32 } from '../lib/sim.mjs';

const land = (name, produced, typeLine, oracleText = `{T}: Add {${produced}}.`) => ({
  name, oracle_id: `synthetic-${name}`, type_line: typeLine, cmc: 0, mana_cost: null, oracle_text: oracleText, produced_mana: [produced],
});
const island = land('Island', 'U', 'Basic Land — Island');
const wastes = land('Wastes', 'C', 'Basic Land — Wastes');
const mountain = land('Mountain', 'R', 'Basic Land — Mountain');
const tappedIsland = land('Tapped Island', 'U', 'Basic Land — Island', 'This land enters tapped.\n{T}: Add {U}.');
const spell = (name, mana_cost, cmc, type_line = 'Instant') => ({ name, oracle_id: `synthetic-${name}`, type_line, mana_cost, cmc, oracle_text: '' });
const filler = spell('Darksteel Colossus', '{11}', 11, 'Artifact Creature — Golem');
const cheapSpell = spell('Cheap Spell', '{R}', 1);
const commander = (name, cost, cmc, type = 'Legendary Creature') => spell(name, cost, cmc, type);
const talrand = commander('Talrand, Sky Summoner', '{2}{U}{U}', 4, 'Legendary Creature — Merfolk Wizard');
const niv = commander('Niv-Mizzet, Parun', '{U}{U}{U}{R}{R}{R}', 6, 'Legendary Creature — Dragon Wizard');
const blueTwo = commander('Blue Two', '{U}{U}', 2);
const partnerA = commander('Partner A', '{U}', 1);
const partnerB = commander('Partner B', '{U}{U}', 2);

const deckOf = (commanders, main) => {
  const cs = commanders.map(card => ({ card, quantity: 1 }));
  const ms = main.filter(([, quantity]) => quantity > 0).map(([card, quantity]) => ({ card, quantity }));
  return { commanders: cs, main: ms, entries: [...cs, ...ms], unknown: [] };
};
const sortedTemplate = main => main
  .flatMap(({ card, quantity }) => Array(quantity).fill(card))
  .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Same-index replay as the #1677 continuation: sorted template plus openingHand draws,
// separate from the simulator's per-game commander turn.
function counts(commanders, main, { turns, games, seed = 919, blue, other, feasible }) {
  const deck = deckOf(commanders, main);
  const template = sortedTemplate(deck.main);
  const report = simulateDeck(deck, { seed, games, turns, perGame: true, keepRule: () => true });
  let feasibleCount = 0, achieved = 0, impossible = 0;
  for (let i = 0; i < games; i += 1) {
    const { hand, library } = openingHand(template, mulberry32(simulationGameSeed(seed, i)), () => true);
    const seen = [...hand, ...Array.from({ length: turns }, () => library.pop())];
    const u = seen.filter(card => card.name === blue).length;
    const o = seen.filter(card => card.name === other).length;
    const possible = feasible(u, o);
    const actual = report.perGame[i][4] != null && report.perGame[i][4] <= turns;
    if (possible) feasibleCount += 1;
    if (actual) achieved += 1;
    if (actual && !possible) impossible += 1;
  }
  return { feasible: feasibleCount, achieved, impossible };
}

const talrandMain = blue => [[filler, 63], [island, blue], [wastes, 36 - blue]];
const nivMain = [[filler, 63], [island, 18], [mountain, 18]];
const talrandPossible = (u, o) => u >= 2 && u + o >= 4;
const nivPossible = (u, o) => u >= 3 && o >= 3;

test('Talrand UU turn 4 over 20k games: 6514 feasible, all achieved, zero impossible', () => {
  const result = counts([talrand], talrandMain(12), { turns: 4, games: 20000, blue: 'Island', other: 'Wastes', feasible: talrandPossible });
  assert.equal(result.feasible, 6514, 'Talrand feasible');
  assert.equal(result.achieved, 6514, 'Talrand achieved');
  assert.equal(result.impossible, 0, 'Talrand impossible');
});

test('Niv-Mizzet UUURRR turn 6 over 20k games: 3023 feasible, all achieved, zero impossible', () => {
  const result = counts([niv], nivMain, { turns: 6, games: 20000, blue: 'Island', other: 'Mountain', feasible: nivPossible });
  assert.equal(result.feasible, 3023, 'Niv-Mizzet feasible');
  assert.equal(result.achieved, 3023, 'Niv-Mizzet achieved');
  assert.equal(result.impossible, 0, 'Niv-Mizzet impossible');
});

test('no-blue and all-blue controls at 2000 games', () => {
  const noBlue = counts([talrand], talrandMain(0), { turns: 4, games: 2000, blue: 'Island', other: 'Wastes', feasible: talrandPossible });
  assert.equal(noBlue.feasible, 0, 'no-blue feasible');
  assert.equal(noBlue.achieved, 0, 'no-blue achieved');
  assert.equal(noBlue.impossible, 0, 'no-blue impossible');
  const allBlue = counts([talrand], talrandMain(36), { turns: 4, games: 2000, blue: 'Island', other: 'Wastes', feasible: talrandPossible });
  assert.equal(allBlue.feasible, 1221, 'all-blue feasible');
  assert.equal(allBlue.achieved, 1221, 'all-blue achieved');
  assert.equal(allBlue.impossible, 0, 'all-blue impossible');
});

test('competing non-ramp spell in hand does not divert commander land choices', () => {
  const deck = deckOf([talrand], [[island, 2], [mountain, 3], [cheapSpell, 1], [filler, 1]]);
  const report = simulateDeck(deck, { seed: 1, games: 100, turns: 4, perGame: true, keepRule: () => true });
  assert.equal(report.commanderCast.byTurn[2], 0);
  assert.equal(report.commanderCast.byTurn[3], 0);
  assert.equal(report.commanderCast.byTurn[4], 1);
  assert.equal(report.commanderCast.medianTurn, 4);
  assert.equal(report.commanderCast.neverCastRate, 0);
  assert.ok(report.perGame.every(game => game[4] === 4));
});

test('tapped blue must not pay on entry', () => {
  const deck = deckOf([blueTwo], [[tappedIsland, 7]]);
  const report = simulateDeck(deck, { seed: 1, games: 20, turns: 3, perGame: true, keepRule: () => true });
  assert.equal(report.commanderCast.neverCastRate, 0);
  assert.ok(report.perGame.every(game => game[4] === 3));
});

test('partner still needed after first cast keeps blue land priority', () => {
  const deck = deckOf([partnerA, partnerB], [[island, 3], [wastes, 4]]);
  const report = simulateDeck(deck, { seed: 1, games: 100, turns: 3, keepRule: () => true });
  assert.equal(report.commanders[0].medianTurn, 1);
  assert.equal(report.commanders[0].neverCastRate, 0);
  assert.equal(report.commanders[1].medianTurn, 2);
  assert.equal(report.commanders[1].neverCastRate, 0);
  assert.equal(report.commanderCast.medianTurn, 2);
  assert.equal(report.commanderCast.byTurn[2], 1);
  assert.equal(report.commanderCast.neverCastRate, 0);
});

test('play the tapped blue early when the untapped land can finish the cost', () => {
  const deck = deckOf([blueTwo], [[tappedIsland, 1], [island, 1], [wastes, 5]]);
  const report = simulateDeck(deck, { seed: 1, games: 50, turns: 2, keepRule: () => true });
  assert.equal(report.commanderCast.byTurn[2], 1);
});

test('a flexible source cannot cover both pips, but either basic can complete the pair', () => {
  const dual = { ...land('Dual', 'U', 'Land', '{T}: Add {U} or {R}.'), produced_mana: ['U', 'R'] };
  for (const basic of [island, mountain]) {
    const deck = deckOf([commander('Pair', '{U}{R}', 2)], [[dual, 1], [basic, 1], [wastes, 5]]);
    const report = simulateDeck(deck, { seed: 1, games: 50, turns: 2, keepRule: () => true });
    assert.equal(report.commanderCast.byTurn[2], 1);
  }
});

test('castable ramp keeps priority over planning for a future commander', () => {
  const rock = { ...spell('Red Rock', '{R}', 1, 'Artifact'), oracle_text: '{T}: Add {U}.', produced_mana: ['U'] };
  const deck = deckOf([talrand], [[mountain, 1], [island, 5], [rock, 1]]);
  const report = simulateDeck(deck, { seed: 1, games: 50, turns: 3, cardCastability: true, keepRule: () => true });
  assert.equal(report.cardCastability.cards.find(row => row.name === rock.name).byTurn[1].cast.rate, 1);
  assert.equal(report.commanderCast.byTurn[3], 1);
});

test('changing only the next draw cannot change the first land', () => {
  const deck = deckOf([commander('Pair', '{U}{R}', 2)], [[cheapSpell, 1], [filler, 5], [island, 2], [mountain, 2]]);
  const template = sortedTemplate(deck.main);
  const firstTurn = seed => {
    const { hand, library } = openingHand(template, mulberry32(simulationGameSeed(seed, 0)), () => true);
    const seen = [...hand, library.pop()];
    const report = simulateDeck(deck, { seed, games: 1, turns: 1, cardCastability: true, keepRule: () => true });
    const red = report.cardCastability.cards.find(row => row.name === cheapSpell.name).byTurn[1].cast.count;
    return { seen, next: library.pop(), red };
  };
  const a = firstTurn(791), b = firstTurn(806);
  assert.deepEqual(a.seen, b.seen);
  assert.notEqual(a.next.name, b.next.name);
  assert.equal(a.red, 1);
  assert.equal(b.red, 1);
});
