import test from 'node:test';
import assert from 'node:assert/strict';
import * as sim from '../lib/sim.mjs';
import { ROLE_PATTERNS } from '../lib/analysis.mjs';

const front = { name: 'Artifact Front', type_line: 'Artifact', mana_cost: '{2}', oracle_text: '' };
const back = { name: 'Land Back', type_line: 'Land', mana_cost: null, oracle_text: '{T}: Add {G}.' };
const compound = { oracle_id: 'compound', name: 'Artifact Front // Land Back', type_line: 'Artifact // Land', mana_cost: '{2}', cmc: 2, oracle_text: '{T}: Add {G}.', produced_mana: ['G'], color_identity: ['W', 'G'], faces: [front, back] };
const deck = entry => ({ commanders: [], main: [entry], entries: [entry], unknown: [] });

test('known transforming nonland fronts cannot be played as lands before transformation', () => {
  const report = sim.simulateDeck(deck({ card: compound, quantity: 99, source_layout: 'transform' }), { games: 2, seed: 1, turns: 2 });
  assert.equal(report.landDropEveryTurn[2], 0);
  assert.equal(report.modelProjection.applied.length, 1);
  assert.equal(report.modelProjection.applied[0].oracle_id, 'compound');
  assert.equal(report.modelCoverage.face_representation, 'limited');
});

test('modal, unknown and conflicting layouts are not silently forced to their front', () => {
  for (const [card, source, reason, lands] of [[compound, 'modal_dfc', 'outside_scope', 0], [compound, undefined, 'layout_unknown', 0], [{ ...compound, layout: 'modal_dfc' }, 'transform', 'layout_conflict', 1]]) {
    const report = sim.simulateDeck(deck({ card, quantity: 99, source_layout: source }), { games: 2, seed: 1, turns: 2 });
    assert.equal(report.landDropEveryTurn[2], lands);
    assert.equal(report.modelProjection.applied.length, 0);
    assert.equal(report.modelProjection.skipped[0].reason, reason);
    assert.equal(report.modelCoverage.face_representation, 'limited');
  }
});

test('canonical transform metadata works without source layout and preserves identity and original facts', () => {
  const card = { ...compound, layout: 'transform' }, input = deck({ card, quantity: 1 });
  const original = structuredClone(input);
  const prepared = sim.prepareSimulationDeck(input);
  assert.deepEqual(input, original);
  const projected = prepared.deck.main[0].card;
  assert.equal(projected.oracle_id, card.oracle_id);
  assert.equal(projected.name, card.name);
  assert.deepEqual(projected.color_identity, ['W', 'G']);
  assert.equal(projected.type_line, 'Artifact');
  assert.equal(projected.oracle_text, '');
  assert.equal(projected.produced_mana, null);
  assert.equal(ROLE_PATTERNS.ramp(projected), false);
  assert.notEqual(projected, card);
});

test('missing front cost stays unknown; missing type and front-land transforms stay unprojected', () => {
  const missingCost = { ...compound, faces: [{ ...front, mana_cost: null }, back] };
  const report = sim.simulateDeck(deck({ card: missingCost, quantity: 99, source_layout: 'transform' }), { games: 0 });
  assert.ok(report.unknownCards.some(row => row.reason === 'missing mana_cost'));
  const missingType = { ...compound, faces: [{ ...front, type_line: null }, back] };
  assert.equal(sim.prepareSimulationDeck(deck({ card: missingType, quantity: 1, source_layout: 'transform' })).modelProjection.skipped[0].reason, 'unknown_front_type');
  const landFront = { ...compound, faces: [back, front] };
  assert.equal(sim.prepareSimulationDeck(deck({ card: landFront, quantity: 1, source_layout: 'transform' })).modelProjection.skipped[0].reason, 'front_is_land');
});

test('commander casting uses the initial front while preserving whole-card colour identity', () => {
  const commander = { ...compound, mana_cost: '{W}', cmc: 1, faces: [{ ...front, name: 'Commander Front', type_line: 'Legendary Creature', mana_cost: '{W}' }, back] };
  const plains = { oracle_id: 'plains', name: 'Plains', type_line: 'Basic Land — Plains', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {W}.', produced_mana: ['W'] };
  const commanders = [{ card: commander, quantity: 1, source_layout: 'transform' }], main = [{ card: plains, quantity: 99 }];
  const input = { commanders, main, entries: [...commanders, ...main], unknown: [] }, original = structuredClone(input);
  const report = sim.simulateDeck(input, { games: 2, seed: 1, turns: 2 });
  assert.equal(report.commanderCast.byTurn[2], 1);
  assert.equal(report.modelProjection.applied[0].section, 'commander');
  assert.deepEqual(input, original);
});
