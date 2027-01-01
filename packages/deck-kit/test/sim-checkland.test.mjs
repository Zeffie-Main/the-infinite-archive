import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as sim from '../lib/sim.mjs';

const facts = JSON.parse(await readFile(new URL('./fixtures/checklands.json', import.meta.url), 'utf8'));
const fortress = facts.find(c => c.name === 'Glacial Fortress');
const plain = (type_line = 'Basic Land — Plains') => ({ oracle_id: 'synthetic-land', name: 'Synthetic Land', type_line, cmc: 0, mana_cost: null, oracle_text: '{T}: Add {W}.', produced_mana: ['W'] });
const input = main => ({ commanders: [], main, entries: main, unknown: [] });

test('Fortress-only control no longer becomes untapped automatically on turn three', () => {
  const report = sim.simulateDeck(input([{ card: fortress, quantity: 99, source_layout: 'normal' }]), { games: 1, seed: 1, turns: 3 });
  assert.equal(report.manaAvailable[3].median, 2);
});

test('actual land selection and play use an enabling subtype on turn two', () => {
  const filler = { oracle_id: 'synthetic-filler', name: 'Synthetic Filler', type_line: 'Sorcery', mana_cost: '{0}', cmc: 0, oracle_text: '' };
  const report = sim.simulateDeck(input([{ card: plain(), quantity: 1 }, { card: fortress, quantity: 1 }, { card: filler, quantity: 5 }]), { games: 1, seed: 1, turns: 2 });
  assert.equal(report.manaAvailable[2].median, 2);
});

test('all ten verified conditions accept either printed subtype and stay tapped without one', () => {
  assert.equal(facts.length, 10);
  for (const card of facts) {
    const match = card.oracle_text.match(/control (?:a|an) (\w+) or (?:a|an) (\w+)\./);
    for (const turn of [1, 2, 3, 8]) assert.equal(sim.landEntersTapped(card, turn, []), true, card.name);
    for (const type of match.slice(1)) {
      for (const tappedOnEntry of [false, true]) assert.equal(sim.landEntersTapped(card, 2, [{ card: plain(`Land — ${type}`), tappedOnEntry }]), false, card.name);
    }
  }
});

test('produced color, card name and ambiguous multi-face types do not substitute for printed subtypes', () => {
  for (const enabler of [{ ...plain('Land'), name: 'Plains' }, { ...plain('Land'), produced_mana: ['W', 'U'] }, { ...plain('Land — Plains // Land — Island'), faces: [{}, {}] }, plain('Creature — Plains')]) {
    assert.equal(sim.landEntersTapped(fortress, 4, [{ card: enabler }]), true);
  }
  assert.equal(sim.landEntersTapped(fortress, 1, []), true);
  assert.equal(sim.landEntersTapped(fortress, 1, [{ card: plain('Land — Plains Island') }]), false);
});

test('unknown identities, conflicting facts and other conditional families retain their previous approximation', () => {
  const other = { ...fortress, oracle_id: 'not-reviewed' };
  const changed = { ...fortress, oracle_text: fortress.oracle_text.replace('Plains', 'Forest') };
  const multiface = { ...fortress, faces: [{}, {}] };
  for (const card of [other, changed, multiface]) {
    assert.equal(sim.landEntersTapped(card, 2, [{ card: plain() }]), true);
    assert.equal(sim.landEntersTapped(card, 3, []), false);
  }
});

const passage = { oracle_id: '0c85b8f7-0bd0-4680-9ec5-d4b110460a54', name: 'Fabled Passage', type_line: 'Land', cmc: 0, mana_cost: null, oracle_text: '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle. Then if you control four or more lands, untap that land.' };

test('verified Fabled Passage brings its basic in untapped only as the fourth land or later', () => {
  const lands = count => Array.from({ length: count }, () => ({ card: plain() }));
  assert.equal(sim.landEntersTapped(passage, 3, lands(2)), true);
  assert.equal(sim.landEntersTapped(passage, 4, lands(3)), false);
  assert.equal(sim.landEntersTapped(passage, 4, [...lands(2), { card: plain('Artifact') }]), true);
  for (const card of [{ ...passage, oracle_id: 'not-reviewed' }, { ...passage, oracle_text: passage.oracle_text.replace('four', 'five') }]) {
    assert.equal(sim.landEntersTapped(card, 4, lands(3)), true);
  }
});

test('a Passage played as the fourth land gives mana that turn; as the third it does not; with no basic left it never does', () => {
  const mana = (card, basics, turns) => sim.simulateDeck(input([{ card: plain(), quantity: basics }, { card, quantity: 99 - basics }].filter(entry => entry.quantity > 0)), { games: 200, seed: 1, turns }).manaAvailable[turns].median;
  const unverified = { ...passage, oracle_id: 'not-reviewed' };
  assert.equal(mana(passage, 20, 3), 2);
  assert.equal(mana(passage, 20, 4), 4);
  assert.equal(mana(unverified, 20, 4), 3);
  assert.equal(mana(passage, 0, 4), 0);
});
