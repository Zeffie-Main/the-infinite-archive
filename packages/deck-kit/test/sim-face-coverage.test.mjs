import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';
import { preconSimulationExclusions } from '../lib/precon-deck.mjs';

const front = { name: 'Artifact Front', type_line: 'Artifact', mana_cost: '{2}', oracle_text: '' };
const back = { name: 'Land Back', type_line: 'Land', mana_cost: null, oracle_text: '{T}: Add {G}.' };
const compound = { oracle_id: 'compound', name: 'Artifact Front // Land Back', type_line: 'Artifact // Land', mana_cost: '{2}', cmc: 2, oracle_text: '//', produced_mana: ['G'], faces: [front, back] };
const plain = { oracle_id: 'plain', name: 'Plain Card', type_line: 'Artifact', mana_cost: '{1}', cmc: 1, oracle_text: '', faces: null };
const deck = (commanders, main) => ({ commanders, main, entries: [...commanders, ...main], unknown: [] });

test('known identity with multiple faces reports limits independently of unknownCards and preserves numerical behavior', () => {
  const report = simulateDeck(deck([], [{ card: compound, quantity: 99 }]), { games: 2, seed: 1, turns: 2 });
  assert.deepEqual(report.unknownCards, []);
  assert.equal(report.modelCoverage.schema_version, 1);
  assert.equal(report.modelCoverage.face_representation, 'limited');
  assert.deepEqual(report.modelCoverage.limits.map(row => [row.oracle_id, row.quantity, row.section, row.kind]), [['compound', 99, 'main', 'multiple_faces_not_modelled']]);
  // Without layout, a back land is not assumed to be playable.
  assert.equal(report.landDropEveryTurn[2], 0);
});

test('commander and library entries retain separate provenance and quantities', () => {
  const report = simulateDeck(deck([{ card: compound, quantity: 1, source_layout: 'transform' }], [{ card: compound, quantity: 2 }]), { games: 0 });
  assert.deepEqual(report.modelCoverage.limits.map(row => [row.section, row.quantity, row.source_layout]), [['commander', 1, 'transform'], ['main', 2, null]]);
});

test('missing face arrays and mechanical metadata remain limited, while ordinary reversible printings are not misclassified', () => {
  const entries = [
    { card: { ...compound, faces: null }, quantity: 1 },
    { card: { ...plain, oracle_id: 'metadata-only' }, source_layout: 'modal_dfc', quantity: 1 },
    { card: { ...plain, oracle_id: 'meld', oracle_text: 'Meld them into Combined.' }, quantity: 1 },
    { card: plain, source_layout: 'reversible_card', quantity: 1 },
    { card: { ...plain, oracle_id: 'future' }, source_layout: 'future_unknown', quantity: 1 },
  ];
  const report = simulateDeck(deck([], entries), { games: 0 });
  assert.deepEqual(report.modelCoverage.limits.map(row => row.oracle_id), ['compound', 'metadata-only', 'meld', 'future']);
  assert.equal(report.modelCoverage.limits[2].kind, 'meld_not_modelled');
  const ordinary = simulateDeck(deck([], [entries[3]]), { games: 0 });
  assert.equal(ordinary.modelCoverage.face_representation, 'no_limits_detected');
  assert.match(ordinary.modelCoverage.scope, /not full model support/);
});

test('the actual precon-summary screen excludes limited, absent and future-schema evidence', () => {
  const ordinary = simulateDeck(deck([], [{ card: plain, quantity: 99 }]), { games: 0 });
  const limited = simulateDeck(deck([], [{ card: compound, quantity: 99 }]), { games: 0 });
  const result = { total: 100, commanders: ['Commander'], unknown_names: [], simulations: [ordinary] };
  assert.deepEqual(preconSimulationExclusions(result), []);
  assert.deepEqual(preconSimulationExclusions({ ...result, simulations: [limited] }), ['face_limits']);
  for (const report of [{ unknownCards: [] }, { ...ordinary, modelCoverage: { ...ordinary.modelCoverage, schema_version: 2 } }]) {
    assert.deepEqual(preconSimulationExclusions({ ...result, simulations: [report] }), ['face_limits']);
  }
  assert.deepEqual(preconSimulationExclusions({ ...result, commanders: ['A', 'B'] }), ['commander_count']);
  assert.deepEqual(preconSimulationExclusions({ ...result, simulations: [] }), ['simulation_exceptions', 'face_limits']);
  assert.deepEqual(preconSimulationExclusions({ ...result, simulations: [null] }), ['simulation_exceptions', 'face_limits']);
});
