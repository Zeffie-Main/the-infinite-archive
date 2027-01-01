import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, playLand } from '../lib/sim.mjs';
import { classifyLand } from '../lib/analysis.mjs';

const fetch = { name: 'Synthetic Two-Type Fetch', type_line: 'Land', cmc: 0, oracle_text: '{T}, Pay 1 life, Sacrifice this land: Search your library for a Forest or Plains card, put it onto the battlefield, then shuffle.', produced_mana: [] };
const land = (type, text = '') => ({ name: `Synthetic ${type}`, type_line: `Land — ${type}`, cmc: 0, oracle_text: text, produced_mana: ['G'] });
const play = (card, library, battlefield = [], turn = 1) => { playLand(card, turn, battlefield, library, new Set()); return battlefield; };

test('two-type fetch takes either matching library land and respects target entry', () => {
  for (const type of ['Forest', 'Plains']) {
    const target = land(type), library = [target];
    const battlefield = play(fetch, library);
    assert.equal(battlefield[0].card, target);
    assert.equal(battlefield[0].tappedOnEntry, false);
    assert.equal(library.length, 0);
  }
  const target = land('Forest', 'This land enters tapped.');
  assert.equal(play(fetch, [target])[0].tappedOnEntry, true);
  const tappedFetch = { ...fetch, oracle_text: fetch.oracle_text.replace('battlefield,', 'battlefield tapped,') };
  assert.equal(play(tappedFetch, [land('Plains')])[0].tappedOnEntry, true);
});

test('an "an Island or Swamp" search is recognized (Polluted Delta text)', () => {
  const delta = { ...fetch, name: 'Synthetic Delta', oracle_text: '{T}, Pay 1 life, Sacrifice this land: Search your library for an Island or Swamp card, put it onto the battlefield, then shuffle.' };
  const target = land('Swamp');
  assert.equal(play(delta, [target])[0].card, target);
});

test('no matching land or unpaid mana cost never creates a source', () => {
  const wrong = [land('Island')];
  assert.equal(play(fetch, wrong)[0].card, fetch);
  assert.equal(wrong.length, 1);
  const paid = { ...fetch, oracle_text: fetch.oracle_text.replace('{T},', '{1}, {T},') };
  const target = land('Forest'), library = [target];
  assert.equal(play(paid, library)[0].card, paid);
  assert.equal(library.length, 1);
  const source = { card: land('Plains'), enteredTurn: 1, tappedOnEntry: false };
  const battlefield = play(paid, library, [source], 2);
  assert.equal(battlefield[1].card, target);
  assert.equal(source.tappedTurn, 2);
  assert.equal(library.length, 0);
});

test('a fetch with no basic left stays and adds no mana', () => {
  const card = { name: 'Synthetic Fetch', type_line: 'Land', cmc: 0, mana_cost: null, oracle_text: '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.', produced_mana: [] };
  assert.equal(classifyLand(card), 'fetch');
  const main = [{ card, quantity: 99 }];
  const result = simulateDeck({ commanders: [], main, entries: main, unknown: [] }, { games: 1, seed: 1, turns: 4 });
  assert.equal(result.manaAvailable[4].median, 0);
});

test('with no basic left, a fourth-land Fabled Passage is not chosen as if untapped', () => {
  const passage = { oracle_id: '0c85b8f7-0bd0-4680-9ec5-d4b110460a54', name: 'Fabled Passage', type_line: 'Land', cmc: 0, mana_cost: null, oracle_text: '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle. Then if you control four or more lands, untap that land.' };
  const wastes = { oracle_id: 'synthetic-land', name: 'Synthetic Land', type_line: 'Land', cmc: 0, mana_cost: null, oracle_text: '{T}: Add {C}.', produced_mana: ['C'] };
  const main = [{ card: wastes, quantity: 50 }, { card: passage, quantity: 49 }];
  const result = simulateDeck({ commanders: [], main, entries: main, unknown: [] }, { games: 200, seed: 1, turns: 6 });
  // Without the guard the chooser plays dead Passages over real lands: median 3 instead of 5.5.
  assert.ok(result.manaAvailable[6].median >= 5);
});
