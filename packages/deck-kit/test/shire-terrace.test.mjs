import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { classifyLand, analyzeDeck } from '../lib/analysis.mjs';
import { simulateDeck, landEntersTapped, resolvePaidSearch, retryPaidSearches, infoOf } from '../lib/sim.mjs';
import { fixtureCards } from '../test-support/helpers.mjs';

const shire = JSON.parse(await readFile(new URL('./fixtures/shire-terrace.json', import.meta.url), 'utf8'));
const deck = main => ({ commanders: [], main, entries: main, unknown: [] });
const basic = (name, type, colour) => ({ oracle_id: `synthetic-${name.toLowerCase()}`, name: `Synthetic ${name}`, type_line: `Basic Land — ${type}`, oracle_text: `{T}: Add {${colour}}.`, produced_mana: [colour], cmc: 0, mana_cost: null });
const plains = basic('Plains', 'Plains', 'W');
const island = basic('Island', 'Island', 'U');
const forest = basic('Forest', 'Forest', 'G');
const tomb = { oracle_id: 'synthetic-tomb', name: 'Synthetic Tomb', type_line: 'Land — Swamp Forest', oracle_text: '({T}: Add {B} or {G}.)\nAs this land enters, you may pay 2 life. If you don\'t, it enters tapped.', produced_mana: ['B', 'G'], cmc: 0, mana_cost: null };
const ziggurat = { oracle_id: '0baabe39-72ae-47bd-a095-cbf7eb8a6361', name: 'Ancient Ziggurat', type_line: 'Land', oracle_text: '{T}: Add one mana of any color. Spend this mana only to cast a creature spell.', produced_mana: ['B', 'G', 'R', 'U', 'W'], cmc: 0, mana_cost: null };
const entered = (card, enteredTurn = 1) => ({ card, enteredTurn, tappedOnEntry: false });
const paidSearchLine = report => report.approximations.find(line => line.includes('Shire Terrace') && line.includes('taken'));

test('verified Shire Terrace has normal untapped entry, not an automatic fetch', () => {
  assert.equal(classifyLand(shire), 'none');
  assert.equal(landEntersTapped(shire, 1, []), false);
});

test('the narrow guard does not change unknown identities or mismatched facts', () => {
  for (const card of [{ ...shire, oracle_id: 'unreviewed' }, { ...shire, oracle_text: shire.oracle_text.replace('{1}', '{2}') }, { ...shire, faces: [{}, {}] }, { ...shire, type_line: 'Land // Land' }]) {
    assert.equal(classifyLand(card), 'fetch');
    assert.equal(infoOf(card).paidSearch, null);
  }
});

test('a paid search is taken with another untapped source and a needed basic', () => {
  const basicPlains = { ...plains };
  const battlefield = [entered(plains), entered(shire)];
  const library = [basicPlains];
  const result = resolvePaidSearch({ card: shire, turn: 2, battlefield, library, needed: new Set(['W']) });
  assert.equal(result.taken, true);
  assert.equal(result.basic, basicPlains);
  assert.equal(battlefield.length, 2);
  assert.equal(battlefield[0].card, plains);
  assert.equal(battlefield[0].tappedTurn, 2);
  assert.equal(battlefield[1].card, basicPlains);
  assert.equal(battlefield[1].tappedOnEntry, true);
  assert.equal(battlefield[1].enteredTurn, 2);
  assert.deepEqual(library, []);
});

test('a paid search is declined with no other untapped source, and the land stays', () => {
  const battlefield = [entered(shire)];
  const library = [{ ...plains }];
  const result = resolvePaidSearch({ card: shire, turn: 1, battlefield, library, needed: new Set(['W']) });
  assert.deepEqual(result, { taken: false, reason: 'no-other-source' });
  assert.equal(battlefield.length, 1);
  assert.equal(battlefield[0].card, shire);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(library.length, 1);
});

test('a paid search is declined when no basic matches a needed colour', () => {
  const battlefield = [entered(plains), entered(shire)];
  const library = [{ ...island }];
  const result = resolvePaidSearch({ card: shire, turn: 2, battlefield, library, needed: new Set(['W']) });
  assert.deepEqual(result, { taken: false, reason: 'no-matching-basic' });
  assert.equal(battlefield.length, 2);
  assert.equal(battlefield[1].card, shire);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(library.length, 1);
});

test('payment order spends the least flexible source, then the last in battlefield order', () => {
  const take = (sources, needed = new Set(['W'])) => {
    const battlefield = [...sources.map(card => entered(card)), entered(shire)];
    const result = resolvePaidSearch({ card: shire, turn: 2, battlefield, library: [{ ...plains }], needed });
    assert.equal(result.taken, true);
    return battlefield;
  };

  // A source with no needed colour (Forest) is spent before a needed one (Plains).
  let battlefield = take([plains, forest]);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(battlefield[1].tappedTurn, 2);

  // Among sources with no needed colour, the fewest produced colours goes first.
  battlefield = take([tomb, forest]);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(battlefield[1].tappedTurn, 2);

  // A tie goes to the last source in battlefield order.
  battlefield = take([island, forest]);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(battlefield[1].tappedTurn, 2);
});

test('restricted mana cannot pay for the search', () => {
  const battlefield = [entered(ziggurat), entered(shire)];
  const library = [{ ...plains }];
  const result = resolvePaidSearch({ card: shire, turn: 2, battlefield, library, needed: new Set(['W']) });
  assert.deepEqual(result, { taken: false, reason: 'no-other-source' });
  assert.equal(battlefield.length, 2);
  assert.equal(battlefield[0].card, ziggurat);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(battlefield[1].card, shire);
  assert.equal(library.length, 1);
});

test('a turn-1 decline for no other source is retried once a source and needed basic exist', () => {
  const battlefield = [entered(shire, 1)], library = [{ ...plains }], stats = new Map();
  const first = resolvePaidSearch({ card: shire, turn: 1, battlefield, library, needed: new Set(['W']) });
  assert.deepEqual(first, { taken: false, reason: 'no-other-source' });
  assert.equal(battlefield.length, 1);

  // A source arrives on turn 2; the retry is offered at the start of turn 3.
  battlefield.push(entered(plains, 2));
  retryPaidSearches({ turn: 3, battlefield, library, needed: new Set(['W']), paidSearches: stats });
  assert.equal(battlefield.length, 2);
  assert.equal(battlefield.some(entry => entry.card === shire), false);
  assert.equal(battlefield[0].tappedTurn, 3);
  assert.deepEqual(battlefield[1].card, plains);
  assert.equal(battlefield[1].enteredTurn, 3);
  assert.equal(battlefield[1].tappedOnEntry, true);
  assert.deepEqual(library, []);
  assert.deepEqual(stats.get('Shire Terrace'), { taken: 1, declined: 0, retried: 1 });

  // The searched Terrace was sacrificed, so it is never offered again.
  retryPaidSearches({ turn: 4, battlefield, library, needed: new Set(['W']), paidSearches: stats });
  assert.deepEqual(stats.get('Shire Terrace'), { taken: 1, declined: 0, retried: 1 });
});

test('a decline for no needed basic stays declined on later turns while none appears', () => {
  const battlefield = [entered(plains), entered(shire)], library = [{ ...island }], stats = new Map();
  const first = resolvePaidSearch({ card: shire, turn: 1, battlefield, library, needed: new Set(['W']) });
  assert.deepEqual(first, { taken: false, reason: 'no-matching-basic' });
  for (const turn of [2, 3, 4]) {
    retryPaidSearches({ turn, battlefield, library, needed: new Set(['W']), paidSearches: stats });
  }
  assert.equal(battlefield.length, 2);
  assert.equal(battlefield[1].card, shire);
  assert.equal(battlefield[0].tappedTurn, undefined);
  assert.equal(library.length, 1);
  assert.equal(stats.size, 0);
});

test('ordinary colorless production works without basics and preserves original facts', () => {
  const input = deck([{ card: shire, quantity: 99 }]), original = structuredClone(input);
  const report = simulateDeck(input, { games: 1, seed: 1, turns: 2 });
  assert.equal(report.manaAvailable[1].median, 1);
  assert.equal(report.manaAvailable[2].median, 2);
  assert.deepEqual(report.unknownCards, []);
  assert.match(paidSearchLine(report), /^verified Shire Terrace .*0 taken \(0 retried on a later turn\), \d+ declined when played over 1 games$/);
  assert.deepEqual(input, original);
});

test('a deck without Shire Terrace no longer claims its paid search is not modelled', async () => {
  const cards = await fixtureCards();
  const swords = cards.find(card => card.name === 'Swords to Plowshares');
  const report = simulateDeck(deck([{ card: plains, quantity: 40 }, { card: swords, quantity: 10 }]), { games: 10, seed: 1, turns: 2 });
  assert.ok(report.approximations.some(line => line === 'verified Shire Terrace enters untapped and taps for {C}; its optional {1} paid search is taken when another untapped source can pay and a basic of a needed colour remains, otherwise declined'));
  assert.ok(!report.approximations.some(line => /Shire Terrace.*not modelled/.test(line)));
});

test('the same seed makes the same taken and declined paid-search decisions', async () => {
  const cards = await fixtureCards();
  const swords = cards.find(card => card.name === 'Swords to Plowshares');
  const run = () => simulateDeck(deck([
    { card: shire, quantity: 10 },
    { card: plains, quantity: 20 },
    { card: swords, quantity: 10 },
  ]), { games: 200, seed: 11, turns: 6 });
  const first = run(), second = run();
  const line = paidSearchLine(first);
  assert.ok(line);
  assert.equal(line, paidSearchLine(second));
  assert.match(line, /\d+ taken \(\d+ retried on a later turn\), \d+ declined when played over 200 games$/);
  assert.ok(Number(/(\d+) taken/.exec(line)[1]) > 0, line);
  assert.ok(Number(/(\d+) retried/.exec(line)[1]) > 0, line);
});

test('a deck with no matching basic declines every paid search', async () => {
  const cards = await fixtureCards();
  const swords = cards.find(card => card.name === 'Swords to Plowshares');
  const report = simulateDeck(deck([
    { card: shire, quantity: 10 },
    { card: forest, quantity: 20 },
    { card: swords, quantity: 10 },
  ]), { games: 100, seed: 3, turns: 6 });
  const line = paidSearchLine(report);
  assert.match(line, /0 taken \(0 retried on a later turn\), \d+ declined when played over 100 games$/);
  assert.ok(Number(/(\d+) declined/.exec(line)[1]) > 0, line);
});

test('other fetch-classified lands keep their current behaviour', async () => {
  const cards = await fixtureCards();
  const fabled = cards.find(card => card.name === 'Fabled Passage');
  const wilds = cards.find(card => card.name === 'Evolving Wilds');
  assert.equal(classifyLand(fabled), 'fetch');
  assert.equal(classifyLand(wilds), 'fetch');
  const report = simulateDeck(deck([
    { card: fabled, quantity: 20 },
    { card: plains, quantity: 79 },
  ]), { games: 200, seed: 1, turns: 4 });
  assert.ok(report.approximations.some(line => line.startsWith('a fetch land is replaced by a basic of a needed colour')));
  assert.deepEqual(report.unknownCards, []);
  assert.ok(report.manaAvailable[4].median >= 3, `${report.manaAvailable[4].median}`);
});

test('static tapped-land counts no longer treat the optional paid search as mandatory', () => {
  const result = analyzeDeck(deck([{ card: shire, quantity: 1 }, { card: plains, quantity: 36 }]));
  assert.equal(result.lands, 37);
  assert.equal(result.tapped.fetch, 0);
  assert.equal(result.tapped.alwaysFetch, 0);
  assert.equal(result.tapped.probability, 0);
});
