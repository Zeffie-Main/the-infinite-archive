import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDeckText, resolveDeck } from '../lib/deck.mjs';
import {
  acquisitionSpend,
  applyExactFinalCheck,
  buildTotalBudgetPlan,
  knownCombosForDeck,
  priceSnapshotPin,
} from '../lib/total-budget.mjs';
import { themeContext } from '../lib/theme-playbooks.mjs';
import { writePlaybookStore } from '../test-support/helpers.mjs';

const SNAPSHOT = '2026-11-15';
const HASH = 'a'.repeat(64);

function evidence(amount, { snapshot = SNAPSHOT, sha256 = HASH, freshness = 'current' } = {}) {
  return {
    currency: 'USD',
    source: 'test pinned prices',
    snapshot,
    sha256,
    state: amount == null ? 'unknown' : 'known',
    cache_state: 'known',
    freshness,
    coverage: 'incomplete',
    cheapest: amount == null ? null : {
      amount,
      currency: 'USD',
      scryfall_id: `printing-${amount}`,
      set: 'TST',
      collector_number: '1',
      finish: 'nonfoil',
    },
    missing_finishes: 0,
    excluded_printings: 0,
  };
}

function makeWorld({ ramp = 9, expensive = 2, reviewed = true } = {}) {
  const cards = [];
  const review = { reviewer: 'test reviewer', date: '2026-11-15', cards: {} };
  const add = (name, facts = {}) => {
    const amount = facts.amount ?? 0.01;
    const card = {
      oracle_id: `oracle-${name}`,
      name,
      mana_cost: '{1}',
      cmc: 1,
      type_line: 'Artifact',
      oracle_text: '',
      produced_mana: null,
      color_identity: [],
      legalities: { commander: 'legal' },
      game_changer: false,
      prices: { usd: amount == null ? null : amount.toFixed(2) },
      price_evidence: evidence(amount, facts.evidence),
      ...facts,
    };
    delete card.amount;
    cards.push(card);
    return card;
  };
  add('Test Commander', { mana_cost: '{2}{W}', cmc: 3, type_line: 'Legendary Creature — Human Soldier', color_identity: ['W'] });
  review.cards['Test Commander'] = [];
  add('Plains', { mana_cost: null, cmc: 0, type_line: 'Basic Land — Plains', oracle_text: '({T}: Add {W}.)', color_identity: ['W'], produced_mana: ['W'] });
  const main = [];
  for (let index = 0; index < ramp; index += 1) {
    const name = `Ramp ${index}`;
    add(name, { oracle_text: '{T}: Add {W}.' });
    review.cards[name] = ['ramp'];
    main.push(name);
  }
  for (let index = 0; index < 11; index += 1) {
    const name = `Draw ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Draw a card.', color_identity: ['W'] });
    review.cards[name] = ['draw'];
    main.push(name);
  }
  for (let index = 0; index < 6; index += 1) {
    const name = `Removal ${index}`;
    add(name, { type_line: 'Instant', oracle_text: 'Exile target creature.', color_identity: ['W'] });
    review.cards[name] = ['removal'];
    main.push(name);
  }
  for (let index = 0; index < 2; index += 1) {
    const name = `Wipe ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Destroy all creatures.', cmc: 4, mana_cost: '{3}{W}', color_identity: ['W'] });
    review.cards[name] = ['wipes'];
    main.push(name);
  }
  add('Vanilla Test', { mana_cost: '{1}{W}', cmc: 2, type_line: 'Creature — Human', color_identity: ['W'] });
  review.cards['Vanilla Test'] = [];
  main.push('Vanilla Test');
  const expensiveNames = [];
  for (let index = 0; index < expensive; index += 1) {
    const name = `Expensive Filler ${index}`;
    add(name, { amount: 4, cmc: 5, mana_cost: '{4}{W}', type_line: 'Creature — Human', color_identity: ['W'] });
    review.cards[name] = [];
    main.push(name);
    expensiveNames.push(name);
  }
  const fillerCount = 62 - (ramp + 11 + 6 + 2 + 1 + expensive);
  for (let index = 0; index < fillerCount; index += 1) {
    const name = `Filler ${index}`;
    add(name, { cmc: 5, mana_cost: '{4}{W}', type_line: 'Creature — Human', color_identity: ['W'] });
    review.cards[name] = [];
    main.push(name);
  }
  add('Cheap Ramp A', { oracle_text: '{T}: Add {W}{W}.', amount: 0.01 });
  add('Cheap Ramp B', { oracle_text: '{T}: Add {W}{W}.', amount: 0.01 });
  review.cards['Cheap Ramp A'] = ['ramp'];
  review.cards['Cheap Ramp B'] = ['ramp'];
  const lands = 99 - main.length;
  const deck = resolveDeck(parseDeckText([
    'Commander',
    '1 Test Commander',
    'Deck',
    ...main.map((name) => `1 ${name}`),
    ...Array.from({ length: lands }, () => '1 Plains'),
  ].join('\n')), cards);
  if (!reviewed) review.cards = {};
  return { cards, review, deck, main, expensiveNames, lands };
}

function collectionFor(cards, rows) {
  return {
    matched: rows.map(([name, quantity = 1]) => {
      const card = cards.find((entry) => entry.name === name);
      assert.ok(card, `fixture needs card ${name}`);
      return { card, name, quantity };
    }),
    basics: [],
    unmatched: [],
    tokens: [],
  };
}

function run(world, options = {}) {
  return buildTotalBudgetPlan({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    totalBudget: 2,
    budget: 5,
    now: Date.parse('2026-11-15T12:00:00Z'),
    ...options,
  });
}

test('acquisition spend counts retained unowned copies, finite owned copies and supplied basics', () => {
  const world = makeWorld({ expensive: 1 });
  const owned = collectionFor(world.cards, [['Expensive Filler 0', 1], ['Ramp 0', 2]]);
  const spend = acquisitionSpend(world.deck, { owned });
  assert.equal(spend.known, true);
  assert.equal(spend.cards.find((entry) => entry.name === 'Expensive Filler 0').paid_copies, 0);
  assert.equal(spend.cards.find((entry) => entry.name === 'Expensive Filler 0').state, 'owned');
  assert.equal(spend.cards.find((entry) => entry.name === 'Ramp 0').paid_copies, 0);
  assert.equal(spend.cards.find((entry) => entry.name === 'Ramp 1').paid_copies, 1);
  assert.ok(spend.basics_supplied.some((entry) => entry.name === 'Plains' && entry.quantity > 0));
  assert.equal(spend.cards.some((entry) => entry.name === 'Plains'), false);
  const unowned = acquisitionSpend(world.deck);
  assert.equal(unowned.known, true);
  assert.equal(unowned.cards.find((entry) => entry.name === 'Expensive Filler 0').paid_copies, 1);
  assert.equal(unowned.total > spend.total, true);
});

test('supplied Wastes is free while a Snow-Covered basic is priced at its cheapest printing', () => {
  const wastes = { oracle_id: 'oracle-Wastes', name: 'Wastes', type_line: 'Basic Land', prices: { usd: '0.25' } };
  const snow = {
    oracle_id: 'oracle-Snow-Covered Plains',
    name: 'Snow-Covered Plains',
    type_line: 'Basic Snow Land — Plains',
    prices: { usd: '9.00' },
    price_evidence: evidence(0.75),
  };
  const deck = { commanders: [], main: [{ card: wastes, quantity: 2 }, { card: snow, quantity: 2 }] };
  const spend = acquisitionSpend(deck);
  assert.equal(spend.known, true);
  assert.deepEqual(spend.basics_supplied, [{ name: 'Wastes', quantity: 2 }]);
  assert.equal(spend.cards.some((entry) => entry.name === 'Wastes'), false);
  assert.equal(spend.cards.find((entry) => entry.name === 'Snow-Covered Plains').paid_copies, 2);
  assert.equal(spend.cards.find((entry) => entry.name === 'Snow-Covered Plains').unit_price, 0.75);
  assert.equal(spend.total, 1.5);
});

test('owned allocation is finite across multiple copies of an any-number card', () => {
  const world = makeWorld({ ramp: 11, expensive: 0 });
  const rat = {
    oracle_id: 'oracle-Test Rat',
    name: 'Test Rat',
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Creature — Rat',
    oracle_text: '{T}: Add {W}.\nA deck can have any number of cards named Test Rat.',
    produced_mana: ['W'],
    color_identity: ['W'],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '3.00' },
    price_evidence: evidence(3),
  };
  world.cards.push(rat);
  const main = world.deck.main.filter((entry) => !['Filler 0', 'Filler 1'].includes(entry.card.name)).map((entry) => ({ ...entry }));
  main.push({ inputName: rat.name, card: rat, quantity: 2, section: 'main', setCode: null, collectorNumber: null, finish: null, raw: rat.name });
  const deck = { ...world.deck, main, entries: [...world.deck.commanders, ...main] };
  const ownedOne = collectionFor(world.cards, [['Test Rat', 1]]);
  const one = acquisitionSpend(deck, { owned: ownedOne });
  assert.equal(one.cards.find((entry) => entry.name === 'Test Rat').free_copies, 1);
  assert.equal(one.cards.find((entry) => entry.name === 'Test Rat').paid_copies, 1);
  assert.equal(one.cards.find((entry) => entry.name === 'Test Rat').cost, 3);
  const ownedTwo = collectionFor(world.cards, [['Test Rat', 2]]);
  const two = acquisitionSpend(deck, { owned: ownedTwo });
  assert.equal(two.cards.find((entry) => entry.name === 'Test Rat').paid_copies, 0);
  assert.equal(two.cards.find((entry) => entry.name === 'Test Rat').state, 'owned');
});

test('an unknown price is null, never a zero-cost purchase, and owned coverage can still be known', () => {
  const world = makeWorld({ expensive: 1 });
  const unknownCard = world.cards.find((entry) => entry.name === 'Expensive Filler 0');
  unknownCard.price_evidence = evidence(null);
  unknownCard.prices = { usd: null };
  const unowned = acquisitionSpend(world.deck);
  assert.equal(unowned.known, false);
  assert.equal(unowned.total, null);
  assert.equal(unowned.unknown_paid_copies, 1);
  assert.equal(unowned.cards.find((entry) => entry.name === 'Expensive Filler 0').unit_price, null);
  assert.equal(unowned.cards.find((entry) => entry.name === 'Expensive Filler 0').cost, null);
  const owned = acquisitionSpend(world.deck, { owned: collectionFor(world.cards, [['Expensive Filler 0', 1]]) });
  assert.equal(owned.known, true);
  assert.equal(owned.cards.find((entry) => entry.name === 'Expensive Filler 0').cost, 0);
});

test('an unknown-cost paid copy never yields a verified budget plan', () => {
  const world = makeWorld({ expensive: 1 });
  const unknownCard = world.cards.find((entry) => entry.name === 'Expensive Filler 0');
  unknownCard.price_evidence = evidence(null);
  unknownCard.prices = { usd: null };
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, {
    owned,
    totalBudget: 100,
    keep: ['Expensive Filler 0'],
    maxStates: 4,
    maxSwaps: 2,
  });
  assert.equal(result.status, 'no_solution');
  assert.equal(result.plan, null);
  assert.notEqual(result.best_partial?.budget_status, 'verified');
  assert.match(result.no_solution_reason, /unknown|Unknown|truncated/);
});

test('one price snapshot/hash is pinned and stale or missing freshness is exposed', () => {
  const world = makeWorld();
  const pin = priceSnapshotPin(world.cards, Date.parse('2026-11-15T12:00:00Z'));
  assert.equal(pin.snapshot, SNAPSHOT);
  assert.equal(pin.sha256, HASH);
  assert.equal(pin.pin_id, HASH);
  assert.equal(pin.freshness, 'current');
  assert.equal(pin.coverage, 'incomplete');
  const stale = makeWorld();
  for (const card of stale.cards) card.price_evidence = evidence(0.01, { freshness: 'stale' });
  assert.equal(priceSnapshotPin(stale.cards).freshness, 'stale');
  const owned = collectionFor(stale.cards, stale.cards.filter((card) => card.name !== 'Plains').map((card) => [card.name, 1]));
  const stalePlan = run(stale, { owned, totalBudget: 5 });
  assert.equal(stalePlan.status, 'solution');
  assert.equal(stalePlan.plan.budget_status, 'provisional');
  assert.ok(stalePlan.plan.open_coverage.some((entry) => /freshness is stale/.test(entry)));
  const mixed = makeWorld();
  mixed.cards[0].price_evidence = evidence(0.01, { sha256: 'b'.repeat(64) });
  assert.throws(() => priceSnapshotPin(mixed.cards), /one pinned price snapshot/);
  const partial = makeWorld(); delete partial.cards[0].price_evidence;
  assert.equal(priceSnapshotPin(partial.cards).freshness, 'unknown');
  assert.throws(() => run(makeWorld(), { exactFinalCombos: true, combos: { included: [], almostIncluded: [] } }), /unsupported/);
});

test('two cumulative swaps fit a total cap that the per-card prices alone do not', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned });
  assert.equal(result.status, 'solution');
  assert.equal(result.plan.swap_count, 2, JSON.stringify(result.search));
  const expensiveRows = result.baseline.spend.cards.filter((entry) => entry.name.startsWith('Expensive Filler'));
  assert.equal(expensiveRows.length, 2);
  assert.ok(expensiveRows.every((entry) => entry.unit_price <= 5), 'each expensive card is under the per-card cap');
  assert.ok(result.baseline.spend.total > 2, 'but the retained total is over the whole-deck cap');
  assert.equal(result.plan.final_spend.known, true);
  assert.ok(result.plan.final_spend.total <= 2, `final ${result.plan.final_spend.total}`);
  assert.equal(result.plan.floors.status, 'pass');
  assert.equal(result.plan.constraints.validation.after_failed, 0);
  assert.equal(result.plan.constraints.commander_fixed, true);
  assert.equal(result.plan.constraints.keep.status, 'pass');
  assert.equal(result.plan.constraints.fun.status, 'pass');
  assert.ok(['pass', 'not-requested'].includes(result.plan.constraints.theme.status));
  const cuts = result.plan.swaps.map((swap) => swap.out).sort();
  assert.deepEqual(cuts, ['Expensive Filler 0', 'Expensive Filler 1']);
  assert.ok(result.plan.swaps.every((swap) => swap.after_total <= swap.before_total));
  assert.equal(result.plan.savings >= 8, true);
  assert.equal(result.plan.budget_status, 'verified');
});

test('the original passing floor is protected across both swaps, not just the first', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned });
  assert.deepEqual(result.plan.floors.regressions, []);
  assert.equal(result.plan.floors.status, 'pass');
  assert.equal(result.plan.quality_changes.role_counts.find((entry) => entry.role === 'draw').before, 11);
  assert.equal(result.plan.quality_changes.role_counts.find((entry) => entry.role === 'draw').after, 11);
  assert.equal(result.plan.quality_changes.role_counts.find((entry) => entry.role === 'ramp').after, 11);
});

test('keep and fun cards are never cut; an impossible keep leaves no verified solution', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const kept = run(world, { owned, keep: [...world.expensiveNames, 'Expensive Filler 0'], maxStates: 6 });
  assert.equal(kept.status, 'no_solution');
  assert.equal(kept.plan, null);
  assert.ok(kept.best_partial == null || kept.best_partial.swaps.every((swap) => swap.out !== 'Expensive Filler 0'));
  const withFun = run(world, { owned, fun: ['Expensive Filler 0'], maxStates: 6 });
  if (withFun.plan) assert.ok(withFun.plan.swaps.every((swap) => swap.out !== 'Expensive Filler 0'));
});

test('a theme-plan card is not cut without a same-bucket replacement', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  // #1023: the theme is a playbook context; one reviewed `tokens` entry makes Expensive Filler 0 a producer.
  const card = world.cards.find((entry) => entry.name === 'Expensive Filler 0');
  const store = writePlaybookStore(['tokens'], [{ playbook: 'tokens', card, roles: ['producer'] }]);
  const theme = themeContext({ playbooks: ['tokens'], reviewer: 'Total budget test', date: '2026-11-27' }, world.cards, store);
  const result = run(world, { owned, theme, maxStates: 6, maxSwaps: 2 });
  assert.equal(result.status, 'no_solution');
  assert.equal(result.plan, null);
  assert.ok(result.best_partial == null || result.best_partial.swaps.every((swap) => swap.out !== 'Expensive Filler 0'));
});

test('under-cap upgrades count only new unowned copies', () => {
  const world = makeWorld({ ramp: 9, expensive: 0 });
  const baseline = world.cards.filter((card) => world.main.includes(card.name) || card.name === 'Test Commander');
  const owned = collectionFor(world.cards, baseline.map((card) => [card.name, 1]));
  const result = run(world, { owned, totalBudget: 1, candidates: ['Cheap Ramp A'], maxSwaps: 1, incremental: true });
  assert.equal(result.status, 'solution');
  assert.equal(result.budget_mode, 'incremental');
  assert.equal(result.plan.swaps[0].in, 'Cheap Ramp A');
  assert.equal(result.plan.incremental_spend.total, 0.01);
  const withAddedCopy = collectionFor(world.cards, [...baseline.map((card) => [card.name, 1]), ['Cheap Ramp A', 1]]);
  const free = run(world, { owned: withAddedCopy, totalBudget: 0, candidates: ['Cheap Ramp A'], maxSwaps: 1, incremental: true });
  assert.equal(free.status, 'solution');
  assert.equal(free.plan.incremental_spend.total, 0);
});

test('retained unowned baseline purchases do not consume the upgrade budget', () => {
  const world = makeWorld({ ramp: 9, expensive: 0 });
  const candidate = world.cards.find((card) => card.name === 'Cheap Ramp A');
  candidate.price_evidence = evidence(0.8);
  candidate.prices.usd = '0.80';
  const result = run(world, { totalBudget: 1, candidates: ['Cheap Ramp A'], maxSwaps: 1, incremental: true });
  assert.equal(result.status, 'solution');
  assert.equal(result.plan.incremental_spend.total, 0.8);
  assert.ok(result.plan.final_spend.total > 1);
});

test('unknown-price upgrades cannot pass the cap', () => {
  const world = makeWorld({ ramp: 9, expensive: 0 });
  const candidate = world.cards.find((card) => card.name === 'Cheap Ramp A');
  candidate.price_evidence = evidence(null);
  candidate.prices.usd = null;
  const owned = collectionFor(world.cards, world.cards.filter((card) => world.main.includes(card.name) || card.name === 'Test Commander').map((card) => [card.name, 1]));
  const result = run(world, { owned, totalBudget: 100, candidates: ['Cheap Ramp A'], maxSwaps: 1, incremental: true });
  assert.equal(result.status, 'no_solution');
  assert.match(result.no_solution_reason, /No eligible improvement/);
});

test('no eligible improvement reports a clear bounded reason', () => {
  const world = makeWorld({ ramp: 9, expensive: 0 });
  const owned = collectionFor(world.cards, world.cards.filter((card) => world.main.includes(card.name) || card.name === 'Test Commander').map((card) => [card.name, 1]));
  const result = run(world, { owned, totalBudget: 0, candidates: ['Cheap Ramp A'], maxSwaps: 1, incremental: true });
  assert.equal(result.status, 'no_solution');
  assert.match(result.no_solution_reason, /No eligible improvement/);
});

test('a no-solution bounded search is not reported as a global impossibility', () => {
  const world = makeWorld({ ramp: 9, expensive: 1 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned, totalBudget: 0.005, maxStates: 8, maxSwaps: 1 });
  assert.equal(result.status, 'no_solution');
  assert.equal(result.search.status, 'no_solution_within_bounds');
  assert.equal(result.search.complete, true);
  assert.match(result.no_solution_reason, /not a global impossibility claim/);
  assert.ok(result.best_partial == null || result.best_partial.status === 'unmet');
});

test('a state-cap hit is reported as truncated, not as a proof of impossibility', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned, maxStates: 1, maxSwaps: 3 });
  assert.equal(result.status, 'no_solution');
  assert.equal(result.search.truncated, true);
  assert.equal(result.search.complete, false);
  assert.match(result.no_solution_reason, /truncated/);
  assert.match(result.no_solution_reason, /not proof/);
});

test('invalid budgets and mixed price pins are rejected before any plan', () => {
  const world = makeWorld();
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.throws(() => run(world, { totalBudget: value }), /total budget must be a finite non-negative number/);
  }
  const mixed = makeWorld();
  mixed.cards[0].price_evidence = evidence(0.01, { sha256: 'b'.repeat(64) });
  assert.throws(() => run(mixed), /one pinned price snapshot/);
});

test('a known combo that remains in the final list is rejected by the requested no-go', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const combos = {
    identity: 'W',
    included: [{ id: 'combo-1', cards: ['Draw 0', 'Draw 1'], count: 2 }],
    almostIncluded: [],
  };
  const result = run(world, { owned, combos, noGos: ['two-card-combos'], maxStates: 6 });
  assert.equal(result.status, 'no_solution');
  assert.equal(result.plan, null);
  assert.match(result.no_solution_reason, /not a global impossibility claim/);
  const filtered = knownCombosForDeck(combos, world.deck);
  assert.equal(filtered.included.length, 1);
});

test('applyExactFinalCheck re-evaluates bracket and no-go evidence on the chosen list', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned, targetBracket: 2, noGos: ['two-card-combos'], maxStates: 6 });
  assert.equal(result.status, 'solution');
  assert.equal(result.plan.exact_final_combos, false);
  assert.equal(result.plan.constraints.combos.exact_final, false);
  assert.equal(result.plan.constraints.no_gos.status, 'unknown');
  assert.equal(result.plan.constraints.combos.new_combos_unknown, true);
  const exact = applyExactFinalCheck(result.plan, {
    identity: 'W',
    included: [{ id: 'exact-combo', cards: ['Cheap Ramp A', 'Cheap Ramp B'], count: 2, bracketTag: 'R' }],
    almostIncluded: [],
  });
  assert.equal(exact.exact_final_combos, true);
  assert.equal(exact.status, 'rejected');
  assert.ok(exact.hard_fail_reasons.length > 0);
  assert.equal(exact.constraints.combos.exact_final, true);
  assert.equal(exact.constraints.combos.new_combos_unknown, false);
  assert.equal(exact.constraints.no_gos.status, 'fail');
  assert.match(exact.constraints.no_gos.reason, /two-card combos/);
  assert.equal(exact.constraints.bracket.status, 'fail');
  assert.equal(result.plan.exact_final_combos, false, 'the input plan is not mutated');
  assert.equal(result.plan.constraints.no_gos.status, 'unknown');
});

test('applyExactFinalCheck with no combo result leaves every combo check unknown', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const result = run(world, { owned, maxStates: 6 });
  assert.equal(result.status, 'solution');
  assert.match(result.plan.open_coverage.join(' '), /combos for the exact final accumulated list are unknown/);
  assert.equal(applyExactFinalCheck(result.plan, null), result.plan);
  assert.equal(applyExactFinalCheck(result.plan, { identity: 'W' }), result.plan);
  const exact = applyExactFinalCheck(result.plan, { identity: 'W', included: [], almostIncluded: [] });
  assert.equal(exact.exact_final_combos, true);
  assert.equal(exact.constraints.combos.exact_final, true);
  assert.doesNotMatch(exact.open_coverage.join(' '), /combos for the exact final accumulated list are unknown/);
});

function addSocialRamp(world, name, oracleText) {
  world.cards.push({
    oracle_id: `oracle-${name}`,
    name,
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Artifact',
    oracle_text: oracleText,
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '0.01' },
    price_evidence: evidence(0.01),
  });
  world.review.cards[name] = ['ramp'];
}

test('a social preference ranks otherwise-tied budget plans inside the social tolerance', () => {
  const world = makeWorld({ ramp: 9, expensive: 1 });
  addSocialRamp(world, 'A Stax Ramp', '{T}: Add {W}.\nDestroy all lands.');
  addSocialRamp(world, 'Z Clean Ramp', '{T}: Add {W}.');
  const owned = collectionFor(world.cards, [['A Stax Ramp', 1], ['Z Clean Ramp', 1]]);
  const tags = { tags: new Map(), updated_at: '2026-11-15T00:00:00.000Z' };
  const neutral = run(world, { owned, tags, candidates: ['A Stax Ramp', 'Z Clean Ramp'], maxSwaps: 1 });
  assert.equal(neutral.status, 'solution');
  assert.equal(neutral.plan.swaps[0].in, 'A Stax Ramp');
  const social = run(world, {
    owned,
    tags,
    candidates: ['A Stax Ramp', 'Z Clean Ramp'],
    maxSwaps: 1,
    socialPolicy: { massLandDenial: 'avoid' },
  });
  assert.equal(social.status, 'solution');
  assert.equal(social.plan.swaps[0].in, 'Z Clean Ramp', JSON.stringify(social.plan.preferences.social));
  assert.equal(social.social_policy.state, 'set');
  assert.deepEqual(social.social_policy.excluded_cards, []);
  assert.deepEqual(social.social_policy.evidence.unknown_areas, []);
  assert.equal(social.plan.preferences.social.known, true);
});

test('excluded cards never become an add or stay in the chosen final plan', () => {
  const world = makeWorld({ ramp: 9, expensive: 1 });
  addSocialRamp(world, 'A Stax Ramp', '{T}: Add {W}.\nDestroy all lands.');
  addSocialRamp(world, 'Z Clean Ramp', '{T}: Add {W}.');
  const owned = collectionFor(world.cards, [['A Stax Ramp', 1], ['Z Clean Ramp', 1]]);
  const result = run(world, {
    owned,
    candidates: ['A Stax Ramp', 'Z Clean Ramp'],
    maxSwaps: 1,
    socialPolicy: { excludedCards: ['A Stax Ramp'] },
  });
  assert.equal(result.status, 'solution');
  assert.equal(result.plan.swaps[0].in, 'Z Clean Ramp');
  assert.ok(result.plan.swaps.every((swap) => swap.in !== 'A Stax Ramp'));
  assert.equal(result.plan.final_spend.cards.some((entry) => entry.name === 'A Stax Ramp'), false);
  assert.equal(result.plan.constraints.social_excluded.status, 'pass');

  const retained = run(world, {
    owned,
    maxSwaps: 1,
    socialPolicy: { excludedCards: ['Expensive Filler 0'] },
  });
  assert.equal(retained.status, 'solution');
  assert.equal(retained.plan.final_spend.cards.some((entry) => entry.name === 'Expensive Filler 0'), false);
});

test('an excluded keep is a social-exclusion-conflict and builds no plan', () => {
  const world = makeWorld({ ramp: 9, expensive: 1 });
  assert.throws(
    () => run(world, {
      keep: ['Expensive Filler 0'],
      socialPolicy: { excludedCards: ['Expensive Filler 0'] },
    }),
    (error) => error.code === 'social-exclusion-conflict',
  );
});

test('all-unknown social evidence changes neither the chosen plan nor its order', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const neutral = run(world, { owned, maxStates: 6 });
  const unknown = run(world, { owned, maxStates: 6, socialPolicy: { comboTolerance: 'avoid' } });
  assert.equal(neutral.status, 'solution');
  assert.equal(unknown.status, neutral.status);
  assert.deepEqual(unknown.plan.swaps, neutral.plan.swaps);
  assert.deepEqual(unknown.search.solutions, neutral.search.solutions);
  assert.equal(unknown.plan.preferences.social, undefined);
  assert.deepEqual(unknown.plan, neutral.plan);
  assert.deepEqual(unknown.social_policy.evidence.unknown_areas, ['combo_tolerance']);
});

test('applyExactFinalCheck keeps the social preference record', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const combos = { identity: 'W', included: [], almostIncluded: [] };
  const result = run(world, { owned, combos, maxStates: 6, socialPolicy: { comboTolerance: 'avoid' } });
  assert.equal(result.status, 'solution');
  assert.equal(result.plan.preferences.social.known, true);
  const checked = applyExactFinalCheck(result.plan, combos);
  assert.equal(checked.exact_final_combos, true);
  assert.equal(checked.preferences.social.known, true);
  assert.ok(checked.preferences.social.areas.some((entry) => entry.area === 'combo_tolerance' && entry.known));
});

test('the search is deterministic for the same pinned evidence', () => {
  const world = makeWorld({ ramp: 9, expensive: 2 });
  const owned = collectionFor(world.cards, [['Cheap Ramp A', 1], ['Cheap Ramp B', 1]]);
  const first = run(world, { owned });
  const second = run(world, { owned });
  assert.deepEqual(first.plan.swaps.map((swap) => [swap.out, swap.in]), second.plan.swaps.map((swap) => [swap.out, swap.in]));
  assert.equal(first.status, second.status);
  assert.equal(first.plan.final_spend.total, second.plan.final_spend.total);
});
