import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, prepareSimulationDeck, assessSimulationFaces } from '../lib/sim.mjs';

const forest = { name: 'Forest', type_line: 'Basic Land — Forest', cmc: 0, mana_cost: null, produced_mana: ['G'], oracle_text: '{T}: Add {G}.' };
const regent = {
  oracle_id: 'omen-regent',
  name: 'Bloomvine Regent // Claim Territory',
  layout: 'adventure',
  mana_cost: '{3}{G}{G} // {2}{G}',
  cmc: 5,
  type_line: 'Creature — Dragon // Sorcery — Omen',
  faces: [
    { name: 'Bloomvine Regent', mana_cost: '{3}{G}{G}', type_line: 'Creature — Dragon', oracle_text: 'Flying\nWhenever this creature or another Dragon you control enters, you gain 3 life.' },
    { name: 'Claim Territory', mana_cost: '{2}{G}', type_line: 'Sorcery — Omen', oracle_text: 'Search your library for up to two basic Forest cards, reveal them, put one onto the battlefield tapped and the other into your hand, then shuffle. (Also shuffle this card.)' },
  ],
};
const deck = card => { const main = [{ card: forest, quantity: 12 }, { card, quantity: 1 }]; return { main, entries: main, commanders: [], unknown: [] }; };
const run = (card, opts = {}) => simulateDeck(deck(card), { games: 1, seed: 3, turns: 12, keepRule: () => true, cardCastability: true, ...opts });
const row = result => result.cardCastability.cards.find(c => c.name === 'Bloomvine Regent // Claim Territory');

test('a verified Omen face is reported separately from Adventure and keeps its own rule', () => {
  const prepared = prepareSimulationDeck(deck(regent));
  assert.equal(prepared.modelProjection.adventures.length, 0);
  assert.deepEqual(prepared.modelProjection.omens.map(({ front_name, omen_name }) => [front_name, omen_name]), [['Bloomvine Regent', 'Claim Territory']]);
  assert.match(prepared.modelProjection.omen_policy, /shuffles the card into its owner's library/);
  const view = prepared.deck.main[1].card;
  assert.equal(view.adventure, undefined);
  assert.equal(view.mana_cost, '{3}{G}{G}');
  assert.equal(view.omen.mana_cost, '{2}{G}');
  assert.equal(assessSimulationFaces(deck(regent)).limits.length, 0);
  assert.ok(run(regent).approximations.some(line => /verified Omen cards/.test(line) && /shuffles the card into its owner's library/.test(line) && /no exile permission/.test(line)));
});

test('the Omen half shuffles back and can be drawn again, unlike Adventure exile', () => {
  const r = run(regent);
  const card = row(r);
  assert.equal(card.byTurn[3].cast.count, 1);
  assert.deepEqual(card.byTurn[3].faces, ['Claim Territory']);
  assert.deepEqual(card.byTurn[4].faces, []);
  assert.ok(card.byTurn[5].faces.includes('Claim Territory'));
});

test('an unreadable Omen face stays unmodelled with a named limit', () => {
  const broken = { ...regent, faces: [regent.faces[0], { ...regent.faces[1], mana_cost: '' }] };
  const prepared = prepareSimulationDeck(deck(broken));
  assert.equal(prepared.modelProjection.omens, undefined);
  assert.equal(prepared.modelProjection.adventures.length, 0);
  assert.equal(prepared.modelProjection.skipped[0].reason, 'omen_face_unverified');
  const limits = assessSimulationFaces(deck(broken)).limits;
  assert.equal(limits.length, 1);
  assert.equal(limits[0].kind, 'omen_face_unverified');
  assert.equal(row(run(broken)).status, 'unsupported');
});

test('an unreadable back subtype is neither Adventure nor Omen', () => {
  const unreadable = { ...regent, faces: [regent.faces[0], { ...regent.faces[1], type_line: undefined }] };
  const prepared = prepareSimulationDeck(deck(unreadable));
  assert.equal(prepared.modelProjection.adventures.length, 0);
  assert.equal(prepared.modelProjection.omens, undefined);
  assert.equal(prepared.modelProjection.skipped[0].reason, 'outside_scope');
  const limits = assessSimulationFaces(deck(unreadable)).limits;
  assert.equal(limits.length, 1);
  assert.equal(limits[0].kind, 'multiple_faces_not_modelled');
});
