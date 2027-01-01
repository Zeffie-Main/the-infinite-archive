import test from 'node:test';
import assert from 'node:assert/strict';
import { mapBulkCard } from '../lib/data.mjs';
import { classifyLand, classifyLandEntry, landSupport } from '../lib/roles.mjs';

// #828: a colour-conditional check land needs a red permanent in the deck.
const checkLand = { oracle_id: 'synthetic-red-check', name: 'Synthetic Red Check', type_line: 'Land', colors: [],
  oracle_text: 'This land enters tapped unless you control a red permanent.\n{T}: Add {R}.', produced_mana: ['R'], cmc: 0, mana_cost: null };
const forest = { oracle_id: 'synthetic-forest', name: 'Synthetic Forest', type_line: 'Basic Land — Forest', colors: [],
  oracle_text: '{T}: Add {G}.', produced_mana: ['G'], cmc: 0, mana_cost: null };

test('a mapped multi-face red card supports a red-permanent check land', () => {
  const redPair = mapBulkCard({ oracle_id: 'red-pair', name: 'Red // Red', layout: 'modal_dfc', colors: null,
    card_faces: [{ name: 'Red', type_line: 'Creature — Elf', colors: ['R'] }, { name: 'Also Red', type_line: 'Creature — Elf', colors: ['R'] }] });
  assert.deepEqual(classifyLandEntry(checkLand, landSupport([{ card: redPair, quantity: 1 }])), { tapped: 'conditional', support: 'supported', condition: 'this land enters tapped unless you control a red permanent.' });
});

test('a deck with only known non-red cards leaves the red-permanent check land unsupported', () => {
  assert.equal(classifyLandEntry(checkLand, landSupport([{ card: forest, quantity: 1 }])).support, 'unsupported');
  assert.equal(classifyLandEntry(checkLand, landSupport([{ card: forest, quantity: 1 }])).tapped, 'always');
});

test('a red spell face does not make the other face a red permanent', () => {
  const mixed = mapBulkCard({ colors: null, layout: 'modal_dfc', card_faces: [
    { name: 'Blue Face', type_line: 'Creature', colors: ['U'] },
    { name: 'Red Face', type_line: 'Sorcery', colors: ['R'] },
  ] });
  assert.equal(classifyLandEntry(checkLand, landSupport([{ card: mixed }])).support, 'unsupported');
});

test('a pre-#828 multi-face row with unknown colours makes the red-permanent check unknown, not unsupported', () => {
  const legacy = { oracle_id: 'legacy-pair', name: 'Legacy Pair', type_line: 'Creature — Elf // Sorcery', colors: [],
    faces: [{ name: 'Legacy', type_line: 'Creature — Elf' }, { name: 'Also', type_line: 'Sorcery' }], oracle_text: null };
  assert.deepEqual(classifyLandEntry(checkLand, landSupport([{ card: legacy, quantity: 1 }])), { tapped: 'conditional', support: 'unknown', condition: 'this land enters tapped unless you control a red permanent.' });
});

test('a known red card still supports the check even when another card has unknown colours', () => {
  const legacy = { oracle_id: 'legacy-pair', name: 'Legacy Pair', type_line: 'Creature — Elf // Sorcery', colors: [], faces: [{ name: 'Legacy' }, { name: 'Also' }], oracle_text: null };
  const redMonoCreature = { oracle_id: 'red-mono', name: 'Red Mono', type_line: 'Creature — Goblin', colors: ['R'], oracle_text: '', cmc: 1, mana_cost: '{R}' };
  assert.equal(classifyLandEntry(checkLand, landSupport([{ card: legacy }, { card: redMonoCreature }])).support, 'supported');
});

// #960: fast lands ("two or fewer other lands") are conditional, like slow lands.
const fastLand = { oracle_id: 'synthetic-fast-land', name: 'Synthetic Fast Land', type_line: 'Land', colors: [],
  oracle_text: 'This land enters tapped unless you control two or fewer other lands.\n{T}: Add {U} or {R}.', produced_mana: ['U', 'R'], cmc: 0, mana_cost: null };
const slowLand = { oracle_id: 'synthetic-slow-land', name: 'Synthetic Slow Land', type_line: 'Land', colors: [],
  oracle_text: 'This land enters tapped unless you control two or more other lands.\n{T}: Add {U} or {R}.', produced_mana: ['U', 'R'], cmc: 0, mana_cost: null };

test('a fast land with "two or fewer other lands" is conditional, not always tapped', () => {
  assert.deepEqual(classifyLandEntry(fastLand, landSupport([{ card: fastLand, quantity: 4 }])), {
    tapped: 'conditional', support: 'supported', condition: 'this land enters tapped unless you control two or fewer other lands.',
  });
  assert.equal(classifyLand(fastLand, landSupport([{ card: fastLand, quantity: 1 }])), 'conditional');
});

test('a slow land with "two or more other lands" keeps its existing support rule', () => {
  assert.equal(classifyLand(slowLand, landSupport([{ card: slowLand, quantity: 4 }])), 'conditional');
  assert.equal(classifyLandEntry(slowLand, landSupport([{ card: slowLand, quantity: 1 }])).support, 'unsupported');
  assert.equal(classifyLand(slowLand, landSupport([{ card: slowLand, quantity: 1 }])), 'always');
});

test('an unparsed control clause stays unknown when cards are unresolved', () => {
  const unknownLand = { ...fastLand, oracle_id: 'synthetic-unknown-clause',
    oracle_text: 'This land enters tapped unless you control the moon.\n{T}: Add {U}.' };
  const info = classifyLandEntry(unknownLand, landSupport([{ card: unknownLand, quantity: 1 }], { unknownCards: 1 }));
  assert.equal(info.tapped, 'conditional');
  assert.equal(info.support, 'unknown');
  assert.equal(classifyLand(unknownLand, landSupport([{ card: unknownLand, quantity: 1 }])), 'always');
});
