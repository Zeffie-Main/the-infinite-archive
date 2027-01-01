import test from 'node:test';
import assert from 'node:assert/strict';
import { manaClassification, manaColors } from '../lib/mana-sources.mjs';
import { collectGaps } from '../lib/gaps.mjs';
import { REVIEWED_MANA } from '../lib/reviewed-mana.mjs';
import { infoOf } from '../lib/sim.mjs';
import { landProduced } from '../lib/deck-builder.mjs';
import { analyzeDeck } from '../lib/analysis.mjs';
import { makeDeck } from '../test-support/helpers.mjs';

const land = (name, oracle_text, produced_mana) => ({ name, oracle_id: name, type_line: 'Land', oracle_text, produced_mana, color_identity: ['W','U'], cmc: 0 });
const fixtures = [
  land('Plains', '({T}: Add {W}.)', ['W']),
  land('Hallowed Fountain', '({T}: Add {W} or {U}.)\nAs this land enters, you may pay 2 life. If you don\'t, it enters tapped.', ['W','U']),
  land('Raugrin Triome', '({T}: Add {U}, {R}, or {W}.)\nThis land enters tapped.\nCycling {3} ({3}, Discard this card: Draw a card.)', ['U','R','W']),
  land('Command Tower', "{T}: Add one mana of any color in your commander's color identity.", ['W','U','B','R','G']),
  land('Mystic Gate', '{T}: Add {C}.\n{W/U}, {T}: Add {W}{W}, {W}{U}, or {U}{U}.', ['C','W','U']),
  land('Exotic Orchard', '{T}: Add one mana of any color that a land an opponent controls could produce.', ['W','U','B','R','G']),
];
const sorted = value => [...value].sort();
test('unaided mana production distinguishes filters and conditional sources', () => {
  assert.deepEqual(fixtures.map(c => sorted(manaColors(c).colors)), [['W'], ['U','W'], ['R','U','W'], ['B','G','R','U','W'], [], []]);
  assert.equal(manaColors(fixtures[4]).colorless, true);
  assert.equal(manaColors(fixtures[4]).conditional, true);
  assert.equal(manaColors(fixtures[5]).conditional, true);
  const restricted = manaColors(land('restricted', '{T}: Add {W}. Spend this mana only to cast creature spells.', ['W']));
  assert.deepEqual(sorted(restricted.colors), []);
  assert.deepEqual(sorted(restricted.restricted), ['W']);
});
test('analysis counts unaided land colours', () => {
  const deck = makeDeck(fixtures, { main: fixtures.map(c => c.name) });
  const result = analyzeDeck(deck);
  assert.deepEqual(result.sources, { W: 4, U: 3, B: 1, R: 2, G: 1 });
});

test('analysis, simulator and builder agree on the fixture deck', () => {
  const deck = makeDeck(fixtures, { main: fixtures.map(c => c.name) });
  const count = read => Object.fromEntries('WUBRG'.split('').map(color => [color, deck.main.reduce((n, e) => n + (read(e.card).has(color) ? e.quantity : 0), 0)]));
  assert.deepEqual(count(c => new Set(infoOf(c).produced)), analyzeDeck(deck).sources);
  assert.deepEqual(count(landProduced), analyzeDeck(deck).sources);
});

test('chosen-colour lands count as any colour, and lands with no add line use produced_mana', () => {
  const chosen = land('Shimmerdrift Vale', 'This land enters tapped.\nAs this land enters, choose a color.\n{T}: Add one mana of the chosen color.', ['W','U','B','R','G']);
  const thriving = land('Thriving Heath', 'This land enters tapped. As it enters, choose a color other than white.\n{T}: Add {W} or one mana of the chosen color.', ['W','U','B','R','G']);
  const urborg = land('Urborg, Tomb of Yawgmoth', 'Each land is a Swamp in addition to its other land types.', ['B']);
  assert.deepEqual(sorted(manaColors(chosen).colors), ['B','G','R','U','W']);
  assert.deepEqual(sorted(manaColors(thriving).colors), ['B','G','R','U','W']);
  assert.deepEqual(sorted(manaColors(urborg).colors), ['B']);
  assert.equal(manaColors(land('Meteor Crater', '{T}: Choose a color of a permanent you control. Add one mana of that color.', ['W'])).conditional, true);
});

// #1144: each of the 13 conditional sources is either a reviewed production rule or a
// reviewed exclusion. These cases tie the data owner to the classifier and the gap log.
const REVIEWED_RULES = {
  'Astral Cornucopia': ['B','G','R','U','W'],
  'Castle Garenbrig': ['G'],
  'Everflowing Chalice': [],
  'Nissa, Resurgent Animist': ['B','G','R','U','W'],
  'Solar Array': ['B','G','R','U','W'],
};
// Coloured production that spends mana or relies on another permanent is reviewed out.
// `colorless` says whether the card still has an unaided {T}: Add {C} tap.
const REVIEWED_EXCLUSIONS = {
  'Cascade Bluffs': true,
  'Exotic Orchard': false,
  'Flooded Grove': true,
  'Rugged Prairie': true,
  'Skycloud Expanse': false,
  'Spire of Industry': true,
  'The Mycosynth Gardens': true,
  'Tireless Provisioner': false,
};
const reviewedCard = (row) => ({ oracle_id: row.oracle_id, name: row.name, type_line: row.type_line, cmc: row.cmc, oracle_text: row.oracle_text });

test('#1144 reviewed mana covers the 13 conditional cards once', () => {
  assert.deepEqual(REVIEWED_MANA.map((row) => row.name).sort(), [...Object.keys(REVIEWED_RULES), ...Object.keys(REVIEWED_EXCLUSIONS)].sort());
  assert.equal(new Set(REVIEWED_MANA.map((row) => row.oracle_id)).size, REVIEWED_MANA.length);
  for (const row of REVIEWED_MANA) assert.ok(row.reason.trim(), `${row.name} needs a reason`);
  for (const name of Object.keys(REVIEWED_EXCLUSIONS)) assert.equal(REVIEWED_MANA.find((row) => row.name === name).excluded, true);
});

for (const [name, expected] of Object.entries(REVIEWED_RULES)) {
  test(`#1144 ${name} is a reviewed source, not a gap`, () => {
    const row = REVIEWED_MANA.find((entry) => entry.name === name);
    const card = reviewedCard(row);
    const result = manaColors(card);
    assert.deepEqual(sorted(result.colors), expected);
    assert.equal(result.colorless, row.colorless === true);
    assert.equal(result.conditional, false);
    assert.equal(result.reviewed, true);
    const classification = manaClassification([{ card, quantity: 1 }]);
    assert.deepEqual(classification.conditionalSources, []);
    assert.deepEqual(classification.unclassifiedSources, []);
  });
}

for (const [name, colorless] of Object.entries(REVIEWED_EXCLUSIONS)) {
  test(`#1144 ${name} is a reviewed exclusion, not a gap`, () => {
    const row = REVIEWED_MANA.find((entry) => entry.name === name);
    const card = reviewedCard(row);
    const result = manaColors(card);
    assert.deepEqual(row.colors, []);
    assert.deepEqual(sorted(result.colors), []);
    assert.equal(result.colorless, colorless);
    assert.equal(result.conditional, false);
    assert.equal(result.reviewed, true);
    const classification = manaClassification([{ card, quantity: 1 }]);
    assert.deepEqual(classification.conditionalSources, []);
    assert.deepEqual(classification.unclassifiedSources, []);
  });
}

test('#1144 an unlisted conditional card is still a gap', () => {
  const unlisted = land('Mystic Gate', '{T}: Add {C}.\n{W/U}, {T}: Add {W}{W}, {W}{U}, or {U}{U}.', ['C','W','U']);
  const gaps = collectGaps({ manaSources: manaClassification([{ card: unlisted, quantity: 1 }]) });
  assert.deepEqual(gaps.map((gap) => [gap.kind, gap.name]), [['conditional-mana-source', 'Mystic Gate']]);
});

test('#1144 a changed Oracle text falls back to the text rule and the gap', () => {
  const row = REVIEWED_MANA.find((entry) => entry.name === 'Cascade Bluffs');
  const changed = { ...reviewedCard(row), oracle_text: `${row.oracle_text}\nCycling {2}.` };
  const result = manaColors(changed);
  assert.equal(result.reviewed, false);
  assert.equal(result.conditional, true);
  assert.deepEqual(manaClassification([{ card: changed, quantity: 1 }]).conditionalSources, ['Cascade Bluffs']);
});
