import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';

const land = (name, produced_mana, oracle_text = produced_mana.map((c) => `{T}: Add {${c}}.`).join('\n')) => ({ name, type_line: 'Land', produced_mana, oracle_text, cmc: 0 });
const spell = (name, mana_cost, cmc) => ({ name, type_line: 'Creature', mana_cost, cmc, oracle_text: '' });
const entry = (card, quantity = 1) => ({ card, quantity });
const deck = (main, commanders = []) => ({ main, commanders, entries: [...commanders, ...main], unknown: [] });
const row = (report, name) => report.cardCastability.cards.find(card => card.name === name);

test('a single flexible land cannot pay two different coloured pips', () => {
  const input = deck([entry(land('Flexible', ['W', 'U'])), entry(spell('Two pips', '{W}{U}', 2), 6)]);
  const report = simulateDeck(input, { games: 30, turns: 3, seed: 1, cardCastability: true });
  const value = row(report, 'Two pips').byTurn[3];
  assert.equal(value.seen.count, 30);
  assert.equal(value.payable.rate, 0);
  assert.equal(value.cast.rate, 0);
  assert.equal(value.payableGivenSeen.trials, 30);
});

test('tapped land delays opportunity and the command zone needs no draw', () => {
  const tapped = land('Slow white', ['W'], 'This land enters tapped.\n{T}: Add {W}.');
  const input = deck([entry(tapped, 7)], [entry(spell('Commander', '{W}', 1))]);
  const report = simulateDeck(input, { games: 15, turns: 3, seed: 1, cardCastability: true });
  const card = row(report, 'Commander');
  assert.equal(card.byTurn[1].seen.count, 15);
  assert.equal(card.byTurn[1].payable.rate, 0);
  assert.equal(card.byTurn[2].payable.rate, 1);
  assert.equal(card.byTurn[2].cast.rate, 1);
});

test('opportunity and actual casts differ when another spell spends the mana', () => {
  const input = deck([entry(land('White', ['W']), 3), entry(spell('Main spell', '{W}', 1), 4)], [entry(spell('Commander', '{W}', 1))]);
  const report = simulateDeck(input, { games: 20, turns: 1, seed: 2, cardCastability: true });
  assert.equal(row(report, 'Main spell').byTurn[1].payable.rate, 1);
  assert.equal(row(report, 'Main spell').byTurn[1].cast.rate, 0);
  assert.equal(row(report, 'Commander').byTurn[1].cast.rate, 1);
});

test('observer preserves the seeded simulation and uses seen games for conditional rates', () => {
  const input = deck([entry(land('White', ['W']), 80), entry(spell('Rare', '{8}{W}', 9))]);
  const options = { games: 100, turns: 2, seed: 7, perGame: true };
  const baseline = simulateDeck(input, options);
  const { cardCastability, ...observed } = simulateDeck(input, { ...options, cardCastability: true });
  assert.deepEqual(observed, baseline);
  const value = cardCastability.cards[0].byTurn[2];
  assert.ok(value.seen.count < options.games);
  assert.equal(value.payable.trials, options.games);
  assert.equal(value.payableGivenSeen.trials, value.seen.count);
  assert.equal(value.payableGivenSeen.rate, value.seen.count ? 0 : null);
  assert.ok(value.payable.interval.high > 0);
});

test('unsupported costs and additional commanders have unknown estimates', () => {
  const input = deck([entry(land('White', ['W']), 7), entry(spell('Colourless', '{C}', 1))],
    [entry(spell('First', '{W}', 1)), entry(spell('Second', '{W}', 1)), entry(spell('Third', '{W}', 1))]);
  const report = simulateDeck(input, { games: 1, seed: 1, turns: 1, cardCastability: true });
  for (const card of report.cardCastability.cards) {
    assert.equal(card.status, 'unsupported');
    assert.equal(card.byTurn, null);
  }
});

test('zero games retain null probabilities and duplicate copies count once per game', () => {
  const input = deck([entry(land('White', ['W']), 3), entry(spell('Cheap', '{W}', 1), 4)]);
  const empty = simulateDeck(input, { games: 0, seed: 1, turns: 1, cardCastability: true });
  assert.equal(row(empty, 'Cheap').byTurn[1].payable.rate, null);
  const report = simulateDeck(input, { games: 5, seed: 1, turns: 1, cardCastability: true });
  assert.equal(row(report, 'Cheap').quantity, 4);
  assert.equal(row(report, 'Cheap').byTurn[1].cast.count, 5);
});

test('partial mana-cost strings cannot report supported payment estimates', () => {
  const input = deck([entry(land('White', ['W']), 7), entry(spell('Malformed', '{W}garbage', 1))]);
  const report = simulateDeck(input, { games: 1, turns: 1, seed: 1, cardCastability: true });
  assert.equal(row(report, 'Malformed').byTurn, null);
});
