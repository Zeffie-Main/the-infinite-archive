import assert from 'node:assert/strict';
import test from 'node:test';
import { manaPipCounts, manaPipsAndSources } from '../lib/mana-pips-sources.mjs';

const card = (over) => ({
  oracle_id: over.name,
  name: over.name,
  oracle_text: '',
  type_line: 'Creature',
  mana_cost: '{1}',
  cmc: 1,
  produced_mana: null,
  color_identity: [],
  faces: null,
  ...over,
});

test('manaPipCounts keeps hybrid and Phyrexian symbols as their own counts', () => {
  assert.deepEqual(manaPipCounts('{2}{W}{W}'), {
    pips: { W: 2, U: 0, B: 0, R: 0, G: 0 },
    hybridPips: [],
    phyrexianPips: { W: 0, U: 0, B: 0, R: 0, G: 0 },
  });
  assert.deepEqual(manaPipCounts('{W/U}{W/U}{B/P}'), {
    pips: { W: 0, U: 0, B: 0, R: 0, G: 0 },
    hybridPips: [{ colors: 'W/U', count: 2 }],
    phyrexianPips: { W: 0, U: 0, B: 1, R: 0, G: 0 },
  });
  // A monocolour twobrid ({2/W}) still demands W, so it is a white pip.
  assert.deepEqual(manaPipCounts('{2/W}').pips, { W: 1, U: 0, B: 0, R: 0, G: 0 });
  assert.deepEqual(manaPipCounts(null).pips, { W: 0, U: 0, B: 0, R: 0, G: 0 });
});

test('pips, sources and tapped lands match a hand-counted authored deck', () => {
  const entries = [
    { card: card({ name: 'Atraxa, Grand Unifier', mana_cost: '{5}{W}{B}{G}', cmc: 8, color_identity: ['W', 'U', 'B', 'G'] }), quantity: 1 },
    { card: card({ name: 'Forest', type_line: 'Basic Land — Forest', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {G}.' }), quantity: 4 },
    { card: card({ name: 'Island', type_line: 'Basic Land — Island', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {U}.' }), quantity: 1 },
    {
      card: card({
        name: 'Tranquil Cove',
        type_line: 'Land',
        mana_cost: null,
        cmc: 0,
        oracle_text: 'This land enters tapped.\n{T}: Add {W} or {U}.',
      }),
      quantity: 2,
    },
    {
      card: card({
        name: 'Glacial Fortress',
        type_line: 'Land',
        mana_cost: null,
        cmc: 0,
        oracle_text: 'This land enters tapped unless you control a Plains or an Island.\n{T}: Add {W} or {U}.',
      }),
      quantity: 2,
    },
    { card: card({ name: 'Sol Ring', type_line: 'Artifact', mana_cost: '{1}', oracle_text: '{T}: Add {C}{C}.' }), quantity: 1 },
    {
      card: card({
        name: 'Arcane Signet',
        type_line: 'Artifact',
        mana_cost: '{2}',
        oracle_text: "{T}: Add one mana of any color in your commander's color identity.",
      }),
      quantity: 1,
    },
    { card: card({ name: 'Ruby Rock', type_line: 'Artifact', mana_cost: '{2}', oracle_text: '{T}: Add {R}.' }), quantity: 1 },
    { card: card({ name: 'Hybrid Fixture', mana_cost: '{W/U}{W/U}' }), quantity: 1 },
    { card: card({ name: 'Phyrexian Fixture', mana_cost: '{B/P}' }), quantity: 1 },
    { card: card({ name: 'Twobrid Fixture', mana_cost: '{2/W}' }), quantity: 1 },
    { card: card({ name: 'White Fixture', mana_cost: '{2}{W}{W}' }), quantity: 1 },
    { card: card({ name: 'Green Fixture', mana_cost: '{G}' }), quantity: 1 },
    { card: card({ name: 'Costless Fixture', mana_cost: null, cmc: null }), quantity: 1 },
    {
      card: card({
        name: 'Odd Rock',
        type_line: 'Artifact',
        mana_cost: '{2}',
        oracle_text: '{T}: Add mana equal to the number of artifacts you control.',
      }),
      quantity: 1,
    },
  ];
  const result = manaPipsAndSources(entries, {
    unknown: [{ name: 'Missing Card', quantity: 1 }],
    identity: ['W', 'U', 'B', 'G'],
    players: 4,
  });
  assert.deepEqual(result.pips, { W: 4, U: 0, B: 1, R: 0, G: 2 });
  assert.deepEqual(result.hybridPips, [{ colors: 'W/U', count: 2 }]);
  assert.deepEqual(result.phyrexianPips, { W: 0, U: 0, B: 1, R: 0, G: 0 });
  // White: Tranquil Cove 2 + Glacial Fortress 2 + Arcane Signet 1. Red is outside the identity.
  assert.deepEqual(result.sources, { W: 5, U: 6, B: 1, R: 0, G: 5 });
  assert.deepEqual(result.lands, { untapped: 5, tapped: 2, conditional: 2, unknown: 0 });
  assert.deepEqual(result.notCounted, {
    count: 3,
    names: ['Costless Fixture', 'Missing Card', 'Odd Rock'],
  });
});

test('omits sources and counts an unresolved land condition when the deck cannot support it', () => {
  const entries = [
    {
      card: card({
        name: 'Glacial Fortress',
        type_line: 'Land',
        mana_cost: null,
        cmc: 0,
        oracle_text: 'This land enters tapped unless you control a Plains or an Island.\n{T}: Add {W} or {U}.',
      }),
      quantity: 2,
    },
  ];
  const result = manaPipsAndSources(entries, { unknown: [{ name: 'Missing Card', quantity: 1 }] });
  assert.equal(result.sources, null);
  assert.deepEqual(result.lands, { untapped: 0, tapped: 0, conditional: 2, unknown: 2 });
  assert.deepEqual(result.notCounted.names, ['Glacial Fortress', 'Missing Card']);
});
