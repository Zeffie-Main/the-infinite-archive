import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, simulationGameSeed, playLand } from '../lib/sim.mjs';
import { manaSourceLedger } from '../lib/mana-sources.mjs';

const lair = (name, a, b, c) => ({ name, type_line: 'Land — Lair', cmc: 0, mana_cost: null, produced_mana: [a, b, c], oracle_text: `When this land enters, sacrifice it unless you return a non-Lair land you control to its owner's hand.\n{T}: Add {${a}}, {${b}}, or {${c}}.` });
const dromar = lair("Dromar's Cavern", 'W', 'U', 'B');
const secondLair = lair("Treva's Ruins", 'G', 'W', 'U');
const plains = { name: 'Plains', type_line: 'Basic Land — Plains', cmc: 0, mana_cost: null, produced_mana: ['W'], oracle_text: '{T}: Add {W}.' };
const island = { name: 'Island', type_line: 'Basic Land — Island', cmc: 0, mana_cost: null, produced_mana: ['U'], oracle_text: '{T}: Add {U}.' };
const filler = { name: 'Filler', type_line: 'Instant', cmc: 1, mana_cost: '{U}', oracle_text: '' };
const deck = (main) => ({ commanders: [], main, entries: main, unknown: [] });
const run = (main, options = {}) => simulateDeck(deck(main), { games: 1, seed: 1, turns: 3, ...options });
const averageMana = (main, turns, games = 200) => {
  const totals = Array.from({ length: turns + 1 }, () => 0);
  for (let game = 0; game < games; game += 1) {
    const report = simulateDeck(deck(main), { games: 1, seed: simulationGameSeed(1, game), turns });
    for (let turn = 1; turn <= turns; turn += 1) totals[turn] += report.manaAvailable[turn].median;
  }
  return totals.map((total) => total / games);
};
const pipsFromCost = (cost) => {
  const pips = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  for (const symbol of String(cost ?? '').match(/\{[^}]+\}/g) ?? []) {
    for (const color of Object.keys(pips)) if (symbol.includes(color)) pips[color] += 1;
  }
  return pips;
};

test("Dromar's Cavern lags Islands from turn three", () => {
  const withLairs = [{ card: dromar, quantity: 20 }, { card: plains, quantity: 20 }, { card: filler, quantity: 10 }];
  const withIslands = [{ card: island, quantity: 20 }, { card: plains, quantity: 20 }, { card: filler, quantity: 10 }];
  const lairReport = simulateDeck(deck(withLairs), { games: 500, seed: 1, turns: 6 });
  const islandReport = simulateDeck(deck(withIslands), { games: 500, seed: 1, turns: 6 });
  assert.ok(lairReport.approximations.some(line => line.includes('non-Lair')));
  assert.deepEqual(lairReport.approximations.filter(line => !line.includes('non-Lair')), islandReport.approximations);
  assert.equal(lairReport.manaAvailable[1].median, islandReport.manaAvailable[1].median);
  assert.ok(lairReport.manaAvailable[2].median <= islandReport.manaAvailable[2].median);
  const lairAverage = averageMana(withLairs, 6, 400);
  const islandAverage = averageMana(withIslands, 6, 400);
  for (let turn = 3; turn <= 6; turn += 1) {
    assert.ok(islandAverage[turn] - lairAverage[turn] > 0.2, `turn ${turn}: ${lairAverage[turn]} vs ${islandAverage[turn]}`);
  }
});
test('a deck whose only lands are Lairs never has mana', () => {
  const report = run([{ card: dromar, quantity: 99 }], { turns: 4 });
  assert.deepEqual([1, 2, 3, 4].map((turn) => report.manaAvailable[turn].median), [0, 0, 0, 0]);
  assert.deepEqual([2, 3, 4].map((turn) => report.landDropEveryTurn[turn]), [0, 0, 0]);
  const board = [];
  playLand(dromar, 1, board, []);
  assert.equal(board.length, 0);
});
test('a Lair returns the basic, not a second Lair and not a land already returning', () => {
  const returning = { card: island, enteredTurn: 1, returnAtEndOfTurn: true };
  const basic = { card: plains, enteredTurn: 1 };
  const otherLair = { card: secondLair, enteredTurn: 1 };
  const board = [returning, otherLair, basic];
  playLand(dromar, 2, board, []);
  assert.equal(basic.returnAtEndOfTurn, true);
  assert.equal(otherLair.returnAtEndOfTurn, undefined);
  assert.equal(returning.returnAtEndOfTurn, true);
  assert.deepEqual(board.map((entry) => entry.card.name), ['Island', "Treva's Ruins", 'Plains', "Dromar's Cavern"]);
});
test('among untapped lands a Lair returns the least flexible source first', () => {
  const dual = { card: { ...island, name: 'Dual', type_line: 'Land', produced_mana: ['W', 'U'], oracle_text: '{T}: Add {W} or {U}.' } };
  const basic = { card: plains };
  playLand(dromar, 3, [dual, basic], []);
  assert.equal(basic.returnAtEndOfTurn, true);
  assert.equal(dual.returnAtEndOfTurn, undefined);
});
test('manaSourceLedger counts a Lair for a two-drop but not a one-drop', () => {
  const oneDrop = { name: 'One Drop', type_line: 'Sorcery', cmc: 1, mana_cost: '{W}', oracle_text: '' };
  const twoDrop = { name: 'Two Drop', type_line: 'Sorcery', cmc: 2, mana_cost: '{W}{W}', oracle_text: '' };
  const ledger = manaSourceLedger([
    { card: dromar, quantity: 20 }, { card: oneDrop, quantity: 1 }, { card: twoDrop, quantity: 1 },
  ], { identity: ['W'], commanders: [], pipsOf: (card) => pipsFromCost(card.mana_cost) });
  const oneCheck = ledger.checks.find((check) => check.color === 'W' && check.need === 1);
  const twoCheck = ledger.checks.find((check) => check.color === 'W' && check.need === 2);
  assert.match(ledger.model, /Lairs only from turn 2/);
  assert.equal(oneCheck.turn, 1);
  assert.equal(oneCheck.sources, 0);
  assert.equal(oneCheck.probability, 0);
  assert.equal(twoCheck.turn, 2);
  assert.equal(twoCheck.sources, 20);
  assert.ok(twoCheck.probability > 0.9);
  assert.equal(ledger.colors.W.landSources, 20);
  assert.deepEqual(ledger.colors.W.lands, [{ name: "Dromar's Cavern", quantity: 20, mv: 0 }]);
});
