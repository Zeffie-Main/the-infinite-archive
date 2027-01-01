import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, pairedSimulationDifferences } from '../lib/sim.mjs';

const land = { name: 'Plains', oracle_id: 'land', type_line: 'Basic Land — Plains', cmc: 0, mana_cost: null, oracle_text: '{T}: Add {W}.', produced_mana: ['W'] };
const card = (name, cost, cmc) => ({ name, oracle_id: name, type_line: 'Legendary Creature', mana_cost: cost, cmc, oracle_text: '' });
const run = (cards, turns = 4) => { const commanders = cards.map(card => ({ card, quantity: 1 })); const main = [{ card: land, quantity: 60 }]; return simulateDeck({ commanders, main, entries: [...commanders, ...main], unknown: [] }, { games: 10, seed: 1, turns, perGame: true, cardCastability: true }); };

test('cheaper commander goes first, with list order breaking ties', () => {
  let r = run([card('Expensive', '{2}', 2), card('Cheap', '{1}', 1)], 1);
  assert.deepEqual(r.commanders.map(c => c.medianTurn), [null, 1]);
  r = run([card('First', '{1}', 1), card('Second', '{1}', 1)], 1);
  assert.deepEqual(r.commanders.map(c => c.medianTurn), [1, null]);
});

test('both can cast on the same turn and are never recast', () => {
  const r = run([card('First', '{0}', 0), card('Second', '{0}', 0)]);
  assert.deepEqual(r.commanders.map(c => c.medianTurn), [1, 1]);
  const noRecast = run([card('One', '{1}', 1), card('Two', '{1}', 1)], 10);
  assert.equal(noRecast.deploy8.neverRate, 1);
  for (const row of r.cardCastability.cards.filter(c => c.section === 'commander')) assert.equal(row.byTurn[1].cast.count, 10);
});

test('uncastable commander does not prevent the other casting', () => {
  const r = run([card('Unknown', null, null), card('Known', '{1}', 1)]);
  assert.equal(r.commanders[0].status, 'not castable');
  assert.equal(r.commanders[1].medianTurn, 1);
  assert.equal(pairedSimulationDifferences(r, r).commanderNeverCast.a, 1);
});

test('three commanders are not modelled', () => {
  const r = run([card('A', '{0}', 0), card('B', '{0}', 0), card('C', '{0}', 0)]);
  assert.ok(r.commanders.every(c => c.status === 'not modelled' && c.medianTurn === null));
  assert.equal(pairedSimulationDifferences(r, r).commanderNeverCast, null);
});

test('paired never cast counts a missing partner', () => {
  const both = run([card('A', '{0}', 0), card('B', '{0}', 0)], 1);
  const one = run([card('A', '{0}', 0), card('B', '{2}', 2)], 1);
  assert.equal(pairedSimulationDifferences(both, one).commanderNeverCast.difference, 1);
  assert.equal(both.commanderCast.medianTurn, 1);
  assert.equal(one.commanderCast.neverCastRate, 1);
});

const requestedTurns = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

test('partner cast tables end at the requested turns', () => {
  const r = run([card('First', '{0}', 0), card('Second', '{1}', 1)], 12);
  for (const commander of r.commanders) assert.deepEqual(Object.keys(commander.byTurn).map(Number), requestedTurns);
  assert.deepEqual(Object.keys(r.commanderCast.byTurn).map(Number), requestedTurns);
});

test('uncastable and unmodelled partners keep null tables across the requested turns', () => {
  const uncastable = run([card('Unknown', null, null), card('Known', '{0}', 0)], 12);
  assert.equal(uncastable.commanders[0].status, 'not castable');
  assert.deepEqual(Object.keys(uncastable.commanders[0].byTurn).map(Number), requestedTurns);
  assert.ok(Object.values(uncastable.commanders[0].byTurn).every((value) => value === null));

  const unmodelled = run([card('A', '{0}', 0), card('B', '{0}', 0), card('C', '{0}', 0)], 12);
  assert.deepEqual(Object.keys(unmodelled.commanderCast.byTurn).map(Number), requestedTurns);
  assert.ok(Object.values(unmodelled.commanderCast.byTurn).every((value) => value === null));
  for (const commander of unmodelled.commanders) {
    assert.equal(commander.status, 'not modelled');
    assert.deepEqual(Object.keys(commander.byTurn).map(Number), requestedTurns);
    assert.ok(Object.values(commander.byTurn).every((value) => value === null));
  }
});
