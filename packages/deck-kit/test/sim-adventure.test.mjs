import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, prepareSimulationDeck, assessSimulationFaces } from '../lib/sim.mjs';

const forest = { name: 'Forest', type_line: 'Basic Land — Forest', cmc: 0, mana_cost: null, produced_mana: ['G'], oracle_text: '{T}: Add {G}.' };
const giant = { name: 'Beanstalk Giant', layout: 'adventure', mana_cost: '{6}{G} // {2}{G}', cmc: 7, type_line: 'Creature — Giant // Sorcery — Adventure', faces: [
  { name: 'Beanstalk Giant', mana_cost: '{6}{G}', type_line: 'Creature — Giant', oracle_text: "Beanstalk Giant's power and toughness are each equal to the number of lands you control." },
  { name: 'Fertile Footsteps', mana_cost: '{2}{G}', type_line: 'Sorcery — Adventure', oracle_text: 'Search your library for a basic land card, put it onto the battlefield, then shuffle. (Then exile this card. You may cast the creature later from exile.)' },
] };
const deck = card => { const main = [{ card: forest, quantity: 12 }, { card, quantity: 1 }]; return { main, entries: main, commanders: [], unknown: [] }; };
const run = (card, opts = {}) => simulateDeck(deck(card), { games: 1, seed: 0, turns: 5, keepRule: () => true, cardCastability: true, ...opts });
const row = result => result.cardCastability.cards.find(c => c.name === 'Beanstalk Giant');

test('Fertile Footsteps casts at three mana and brings a basic into play', () => {
  const r = run(giant);
  assert.equal(row(r).byTurn[3].cast.count, 1);
  assert.deepEqual(row(r).byTurn[3].faces, ['Fertile Footsteps']);
  assert.equal(r.manaAvailable[4].median, 5);
});
test('creature ramp half consumes the card and cannot later cast its Adventure', () => {
  const card = { ...giant, faces: [{ ...giant.faces[0], mana_cost: '{G}', oracle_text: '{T}: Add {G}.' }, giant.faces[1]], cmc: 1 };
  const r = run(card, { seed: 2 });
  assert.equal(row(r).byTurn[1].cast.count, 1);
  assert.equal(r.manaAvailable[4].median, 5);
  assert.deepEqual(row(r).byTurn[3].faces, []);
});
test('unverified Adventure and non-Adventure joined costs remain unsupported', () => {
  for (const card of [{ ...giant, faces: [giant.faces[0], { ...giant.faces[1], mana_cost: '' }] }, { ...giant, layout: 'split' }]) {
    const d = deck(card);
    assert.equal(prepareSimulationDeck(d).deck.main[1].card.mana_cost, card.mana_cost);
    assert.equal(assessSimulationFaces(d).limits.length, 1);
    assert.equal(row(run(card)).status, 'unsupported');
  }
  assert.equal(assessSimulationFaces(deck(giant)).limits.length, 0);
});
test('Adventure exile permits only the creature ramp half later', () => {
  const card = { ...giant, faces: [{ ...giant.faces[0], oracle_text: '{T}: Add {G}.' }, giant.faces[1]] };
  const r = run(card, { turns: 10 });
  assert.deepEqual(row(r).byTurn[4].faces, []);
  assert.deepEqual(row(r).byTurn[6].faces, ['Beanstalk Giant']);
  assert.equal(r.manaAvailable[7].median, 9);
  assert.equal(r.manaAvailable[8].median, 10);
  assert.deepEqual(row(r).byTurn[8].faces, []);
});
