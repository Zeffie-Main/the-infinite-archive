import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDeck, FLOOR_ROLES } from '../lib/analysis.mjs';
import { collectGaps } from '../lib/gaps.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

const baseAnalysis = () => ({
  commanders: [],
  colorIdentity: ['W'],
  unknownNames: [],
  manaSources: { conditionalSources: [], unclassifiedSources: [], unclassifiedDemand: [] },
  precon: { status: 'pass', metrics: [] },
  bracket: { estimate: { verdict: { unchecked: [] }, firm: { unchecked: [] } } },
});

test('an unclassified mana source and an unknown card give one entry each', () => {
  const analysis = baseAnalysis();
  analysis.unknownNames = ['Missing Card'];
  analysis.manaSources.unclassifiedSources = ['Odd Rock'];

  assert.deepEqual(collectGaps(analysis), [
    {
      kind: 'unclassified-mana-source',
      name: 'Odd Rock',
      reason: 'mana source could not be classified',
      source: 'mana-sources',
    },
    { kind: 'unknown-card', name: 'Missing Card', reason: 'card not found in the card data', source: 'analysis' },
  ]);
});

test('the list is deterministic and de-duplicated across every source', () => {
  const analysis = baseAnalysis();
  analysis.unknownNames = ['Zeta Card', 'Alpha Card', 'Alpha Card'];
  analysis.manaSources.conditionalSources = ['Conditional Rock', 'Conditional Rock'];
  analysis.manaSources.unclassifiedDemand = ['Odd Spell'];
  analysis.precon.metrics = [
    { key: 'ramp', label: 'Ramp', value: 0, status: 'unreviewed', pass: null },
    { key: 'draw', label: 'Draw', value: null, status: 'unknown', pass: null },
    { key: 'lands', label: 'Lands', value: 37, status: 'pass', pass: true },
  ];
  analysis.bracket.estimate.verdict.unchecked = ['two-card combos', 'two-card combos'];
  analysis.bracket.estimate.firm.unchecked = ['two-card combos', '3 unresolved card(s)'];

  const gaps = collectGaps(analysis);
  const keys = gaps.map((gap) => JSON.stringify([gap.kind, gap.name, gap.reason, gap.source]));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(
    gaps.map((gap) => `${gap.kind}|${gap.name}`),
    [
      'conditional-mana-source|Conditional Rock',
      'unchecked-bracket-rule|two-card combos',
      'unclassified-mana-demand|Odd Spell',
      'unknown-card|Alpha Card',
      'unknown-card|Zeta Card',
      'unknown-precon-metric|Draw',
      'unreviewed-precon-metric|Ramp',
    ],
  );
  assert.deepEqual(collectGaps(analysis), gaps);
});

test('a deck with no gaps gives an empty list', () => {
  assert.deepEqual(collectGaps(baseAnalysis()), []);
  assert.deepEqual(collectGaps({}), []);
});

test('complete Spellbook card evidence clears the four bracket rules from the gap list', async () => {
  const deck = makeDeck(await fixtureCards(), {
    commanders: ['Atraxa, Grand Unifier'],
    main: [['Sol Ring', 1], ['Counterspell', 1]],
  });
  const analysis = analyzeDeck(deck, {
    speed: false,
    spellbook: {
      combos: [],
      cards: {
        checked: ['Atraxa, Grand Unifier', 'Sol Ring', 'Counterspell'],
        massLandDenial: [],
        extraTurn: [],
      },
    },
  });
  for (const label of [
    'mass land denial outside default expectation',
    'intentional extra turns ≤ 1',
    'two-card combos',
    'locks, control and combo land denial or extra turns',
  ]) {
    assert.ok(!analysis.bracket.estimate.verdict.unchecked.includes(label), label);
    assert.equal(
      analysis.gaps.some((gap) => gap.kind === 'unchecked-bracket-rule' && gap.name === label),
      false,
      label,
    );
  }
});

for (const key of FLOOR_ROLES) {
  test(`the ${key} definition review applies only to the pinned precon target`, async () => {
    const analysis = analyzeDeck(makeDeck(await fixtureCards(), {
      commanders: ['Giada, Font of Hope'], main: [['Plains', 36]],
    }));
    const metric = analysis.precon.metrics.find((entry) => entry.key === key);
    assert.equal(metric.status, 'unreviewed');
    assert.equal(metric.pass, null);
    assert.equal(metric.reviewed, null);
    assert.deepEqual(analysis.gaps.filter((gap) => gap.kind === 'unreviewed-precon-metric'), []);

    const gap = { kind: 'unreviewed-precon-metric', name: metric.label, reason: 'precon metric has no review', source: 'precon' };
    for (const changed of [{ target: 'changed target' }, { key: 'missing-review' }]) {
      const precon = { ...analysis.precon, metrics: [{ ...metric, ...changed }] };
      assert.deepEqual(collectGaps({ precon }), [gap]);
    }
    const otherCorpus = { ...analysis.precon, metrics: [metric], source: 'different precon corpus' };
    assert.deepEqual(collectGaps({ precon: otherCorpus }), [gap]);

    const unknown = { ...analysis.precon, metrics: [{ ...metric, status: 'unknown' }] };
    assert.deepEqual(collectGaps({ precon: unknown }), [
      { ...gap, kind: 'unknown-precon-metric', reason: 'precon metric value is unknown' },
    ]);
  });
}
