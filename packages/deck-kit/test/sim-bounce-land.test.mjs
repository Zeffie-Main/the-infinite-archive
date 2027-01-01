import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';

const bounce = (name, a, b) => ({ name, type_line: 'Land', cmc: 0, mana_cost: null, produced_mana: [a, b], oracle_text: `This land enters tapped.\nWhen this land enters, return a land you control to its owner's hand.\n{T}: Add {${a}}{${b}}.` });
const chancery = bounce('Azorius Chancery', 'W', 'U');
const plains = { name: 'Plains', type_line: 'Basic Land — Plains', cmc: 0, mana_cost: null, produced_mana: ['W'], oracle_text: '{T}: Add {W}.' };
const filler = { name: 'Filler', type_line: 'Sorcery', cmc: 0, mana_cost: '{0}', oracle_text: '' };
const run = (main, options = {}) => simulateDeck({ commanders: [], main, entries: main, unknown: [] }, { games: 1, seed: 1, turns: 3, ...options });

test('a sole bounce land returns itself', () => {
  assert.equal(run([{ card: chancery, quantity: 99 }]).manaAvailable[2].median, 0);
});
test('replaying a returned Plains gives three mana on turn three', () => {
  const r = run([{ card: plains, quantity: 1 }, { card: chancery, quantity: 1 }, { card: filler, quantity: 5 }]);
  assert.deepEqual([1, 2, 3].map(t => r.manaAvailable[t].median), [1, 1, 3]);
});
test('Commons makes two colourless and Chancery cannot pay two white', () => {
  const commons = bounce('Guildless Commons', 'C', 'C');
  const spell = { name: 'Double White', type_line: 'Sorcery', cmc: 2, mana_cost: '{W}{W}', oracle_text: '' };
  const r = run([{ card: plains, quantity: 1 }, { card: commons, quantity: 1 }, { card: filler, quantity: 5 }]);
  assert.equal(r.manaAvailable[3].median, 3);
  const island = { ...plains, name: 'Island', type_line: 'Basic Land — Island', produced_mana: ['U'], oracle_text: '{T}: Add {U}.' };
  const main = [{ card: island, quantity: 1 }, { card: chancery, quantity: 1 }, { card: filler, quantity: 5 }];
  const commander = { ...spell, type_line: 'Legendary Creature', name: 'Commander' };
  const w = simulateDeck({ commanders: [{ card: commander, quantity: 1 }], main, entries: main, unknown: [] }, { games: 1, seed: 1, turns: 3 });
  assert.equal(w.commanderCast.neverCastRate, 1);
  const colourless = { ...commander, mana_cost: '{C}{C}' };
  const cmain = [{ card: island, quantity: 1 }, { card: commons, quantity: 1 }, { card: filler, quantity: 5 }];
  const c = simulateDeck({ commanders: [{ card: colourless, quantity: 1 }], main: cmain, entries: cmain, unknown: [] }, { games: 1, seed: 1, turns: 3 });
  assert.equal(c.commanderCast.neverCastRate, 0);
});
test('changed text retains old behaviour', () => {
  const changed = { ...chancery, oracle_text: chancery.oracle_text + ' ' };
  assert.equal(run([{ card: changed, quantity: 99 }]).manaAvailable[2].median, 1);
});
