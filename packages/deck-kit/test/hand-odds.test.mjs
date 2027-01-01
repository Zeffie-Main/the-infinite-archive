import test from 'node:test';
import assert from 'node:assert/strict';
import { draftCardProperties } from '../lib/card-properties.mjs';
import { drawConsistency, jointHandProbability } from '../lib/hand-odds.mjs';
import { hypergeometricAtLeast } from '../lib/odds.mjs';

test('draw consistency uses signed current ramp roles and counts playable land faces', () => {
  const ramp = { name: 'Fixture Rock', type_line: 'Artifact', cmc: 2, oracle_text: '{T}: Add {C}.' };
  const spellLand = { name: 'Fixture Modal', type_line: 'Sorcery // Land', layout: 'modal_dfc', oracle_text: '' };
  const deck = {
    commanders: [],
    main: [{ card: ramp, quantity: 2 }, { card: spellLand, quantity: 38 }],
    unknown: [],
  };
  const properties = draftCardProperties(deck);
  properties.cards[ramp.name].roles = ['ramp'];
  assert.equal(drawConsistency(deck, properties).rampByTurnThree, undefined);
  properties.reviewer = 'Fixture reviewer';
  properties.date = '2026-12-13';
  const result = drawConsistency(deck, properties);
  const both = (10 * 9) / (40 * 39);
  assert.ok(Math.abs(result.twoRampByTurnThree - both) < 1e-14);
  assert.ok(Math.abs(result.rampByTurnThree - (2 * 10 / 40 - both)) < 1e-14);
  assert.equal(result.averageLandsInOpener, 7 * 38 / 40);
  ramp.oracle_text = '{T}: Add {G}.';
  assert.equal(drawConsistency(deck, properties).rampByTurnThree, undefined);
  delete spellLand.type_line;
  assert.equal(drawConsistency(deck, properties), null);
});

test('draw consistency drops commander on curve when its mana value is unknown', () => {
  const commander = { name: 'Fixture Commander', type_line: 'Legendary Creature — Human', oracle_text: '' };
  const land = { name: 'Fixture Land', type_line: 'Land', oracle_text: '' };
  const deck = {
    commanders: [{ card: commander, quantity: 1 }],
    main: [{ card: land, quantity: 20 }, { card: commander, quantity: 20 }],
    unknown: [],
  };
  const result = drawConsistency(deck);
  assert.equal(result.commanderOnCurve, undefined);
  assert.equal(result.averageLandsInOpener, 3.5);
  assert.equal(result.threeLandsByTurnThree, hypergeometricAtLeast(40, 20, 10, 3));
});

function enumerateProbability(cards, draws, requirements) {
  let total = 0;
  let favorable = 0;
  function visit(start, hand) {
    if (hand.length === draws) {
      total += 1;
      if (Object.entries(requirements).every(([tag, { min = 0, max }]) => {
        const count = hand.filter((card) => card.includes(tag)).length;
        return count >= min && (max === undefined || count <= max);
      })) favorable += 1;
      return;
    }
    for (let index = start; index <= cards.length - (draws - hand.length); index += 1) {
      visit(index + 1, [...hand, cards[index]]);
    }
  }
  visit(0, []);
  return favorable / total;
}

test('joint odds match independent enumeration of all physical hands with overlapping tags', () => {
  const cards = [['r', 'g'], ['r'], ['g', 'b'], ['b'], [], ['r', 'b'], []];
  const groups = cards.map((tags) => ({ count: 1, tags }));
  const choices = [
    { min: 0, max: 0 },
    { min: 0, max: 1 },
    { min: 1 },
    { min: 2, max: 3 },
    { min: 3, max: 3 },
    { min: 2, max: 1 },
  ];

  for (const red of choices) {
    for (const green of choices) {
      for (const blue of choices) {
        const requirements = { r: red, g: green, b: blue };
        const expected = enumerateProbability(cards, 3, requirements);
        const actual = jointHandProbability(groups, { draws: 3, requirements });
        assert.ok(Math.abs(actual - expected) < 1e-14, `${JSON.stringify(requirements)}: ${actual} != ${expected}`);
      }
    }
  }
});

test('disjoint single-tag requirement reduces to hypergeometric probability', () => {
  const actual = jointHandProbability([
    { count: 3, tags: ['ramp'] },
    { count: 7, tags: [] },
  ], { draws: 2, requirements: { ramp: { min: 1 } } });
  assert.equal(actual, hypergeometricAtLeast(10, 3, 2, 1));
});

test('overlapping groups with multiple copies match physical-hand enumeration at every sample size', () => {
  const groups = [{ count: 2, tags: ['ramp', 'draw'] }, { count: 2, tags: ['land'] },
    { count: 1, tags: ['ramp'] }, { count: 1, tags: ['draw'] }, { count: 2, tags: [] }];
  const cards = groups.flatMap(group => Array.from({ length: group.count }, () => group.tags));
  const requirements = { ramp: { min: 1, max: 2 }, draw: { min: 1 }, land: { min: 1, max: 2 } };
  for (let draws = 0; draws <= cards.length; draws++) {
    assert.ok(Math.abs(jointHandProbability(groups, { draws, requirements }) - enumerateProbability(cards, draws, requirements)) < 1e-14);
  }
  assert.throws(() => jointHandProbability(groups, { draws: 3, requirements: { ramp: { mni: 1 } } }), /min or max/);
});

test('handles empty, zero-draw, full-draw, and impossible requirements', () => {
  const groups = [{ count: 2, tags: ['ramp', 'draw'] }, { count: 1, tags: [] }];
  assert.equal(jointHandProbability(groups, { draws: 7 }), 0);
  assert.equal(jointHandProbability(groups, { draws: 1 }), 1);
  assert.equal(jointHandProbability(groups, { draws: 0, requirements: {} }), 1);
  assert.equal(jointHandProbability(groups, { draws: 0, requirements: { ramp: { min: 1 } } }), 0);
  assert.equal(jointHandProbability(groups, { draws: 3, requirements: { ramp: { min: 2, max: 1 } } }), 0);
  assert.equal(jointHandProbability(groups, { draws: 3, requirements: { absent: { min: 1 } } }), 0);
  assert.equal(jointHandProbability(groups, { draws: 3, requirements: { ramp: { min: 2 }, draw: { min: 2 } } }), 1);
});

test('rejects malformed inputs and workloads outside finite supported bounds', () => {
  assert.throws(() => jointHandProbability(null), TypeError);
  assert.throws(() => jointHandProbability([{ count: -1, tags: [] }]), TypeError);
  assert.throws(() => jointHandProbability([{ count: 1, tags: ['r', 'r'] }]), /duplicates/);
  assert.throws(() => jointHandProbability([{ count: 1, tags: [] }], { draws: 1.5 }), RangeError);
  assert.throws(() => jointHandProbability([{ count: 1, tags: [] }], { draws: 101 }), RangeError);
  assert.throws(() => jointHandProbability([{ count: 1, tags: [] }], { requirements: { r: { min: -1 } } }), TypeError);
  assert.throws(() => jointHandProbability([{ count: 1, tags: [] }], { requirements: { r: { max: 1.5 } } }), TypeError);
  assert.throws(() => jointHandProbability([{ count: 10_001, tags: [] }]));
});
