import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { printingPriceAccumulator, priceEvidence, usdPrice, priceTrend, writePriceCache, loadPriceCache, refreshPriceHistory, PRICES_FILE, HISTORY_FILE, attachPriceEvidence, priceSplit, formatPriceSplit, budgetPrice } from '../lib/prices.mjs';
import { cardPrice, searchCards } from '../lib/search.mjs';
import { fetchPrintingIndex } from '../lib/fetch.mjs';
import { acquisitionSpend } from '../lib/total-budget.mjs';
import { parseCollectionText, resolveCollection } from '../lib/pool.mjs';
import { isSuppliedBasic, SUPPLIED_BASIC_NAMES } from '../lib/util.mjs';
import { fixtureCards, makeDeck, tempDir } from '../test-support/helpers.mjs';

const now = Date.parse('2026-11-15T12:00:00Z');
const raw = (overrides = {}) => ({ id: 'printing', oracle_id: 'oracle', set: 'tst', collector_number: '1', released_at: '2020-01-01', games: ['paper'], finishes: ['nonfoil', 'foil', 'etched'], prices: { usd: '10.00', usd_foil: '2.00', usd_etched: '1.50' }, ...overrides });
const temp = () => tempDir('kit-price-');
const cache = data => ({ state: 'known', data });
function accumulator(rows) {
  const a = printingPriceAccumulator('2026-11-15T00:00:00Z', now);
  rows.forEach(row => a.add(row));
  return a.finish();
}
const setData = { meta: { date: '2026-11-15' }, data: { code: 'TST', cards: [{ uuid: 'uuid', availability: ['paper'], identifiers: { scryfallId: 'printing' } }] } };
const pricesData = (date = '2026-11-15', price = 4) => ({ meta: { date }, data: { uuid: { paper: { tcgplayer: { currency: 'USD', retail: { normal: { [date]: price } }, buylist: { normal: { [date]: 999 } } } } } } });
const response = value => new Response(gzipSync(JSON.stringify(value)), { status: 200 });
const network = (prices = pricesData(), set = setData) => async url => response(url.endsWith('TST.json.gz') ? set : prices);

test('minimum spans printings and every eligible finish, and retains exact identity', () => {
  const data = accumulator([raw(), raw({ id: 'reprint', set: 'new', collector_number: '9', prices: { usd: '0.90' }, finishes: ['nonfoil', 'foil'] })]);
  const e = priceEvidence({ oracle_id: 'oracle', prices: { usd: '10.00' } }, cache(data), undefined, now);
  assert.deepEqual(e.cheapest, { amount: 0.9, currency: 'USD', scryfall_id: 'reprint', set: 'new', collector_number: '9', finish: 'nonfoil' });
  assert.equal(e.legacy_usd, 10);
  assert.equal(e.missing_finishes, 1);
  assert.equal(e.coverage, 'incomplete');
  assert.equal(e.snapshot, '2026-11-15');
  assert.equal(data.cards.oracle.eligible_finishes, 5);
});

test('digital, unreleased, oversized and token printings cannot win the paper minimum', () => {
  const rows = [raw(), raw({ games: ['mtgo'], prices: { usd: '0.01' } }), raw({ digital: true }), raw({ oversized: true }), raw({ released_at: '2026-12-01' }), raw({ type_line: 'Token Creature' }), raw({ id: null })];
  const data = accumulator(rows);
  assert.equal(data.cards.oracle.minimum.amount, 1.5);
  assert.equal(data.cards.oracle.eligible_finishes, 3);
  assert.equal(data.excluded, 1);
});

test('invalid, empty, partial numeric and missing prices never become zero or a budget match', () => {
  for (const value of [null, undefined, '', ' ', '1x', '-1', '0', 0, -1, NaN, Infinity, true, {}, []]) assert.equal(usdPrice(value), null);
  assert.equal(usdPrice('1.25'), 1.25);
  const data = accumulator([raw(), raw({ oracle_id: 'unpriced', prices: {} })]);
  const card = { oracle_id: 'unpriced', prices: { usd: '20' } };
  card.price_evidence = priceEvidence(card, cache(data), undefined, now);
  assert.equal(cardPrice(card), null);
  assert.equal(searchCards([card], { maxPrice: 100 }).excluded.priceUnknown, 1);
});

test('legacy caches keep their single-printing estimate and mark minimum/history unknown', () => {
  const card = { oracle_id: 'oracle', prices: { usd: '4.50' } };
  card.price_evidence = priceEvidence(card, undefined, undefined, now);
  assert.equal(cardPrice(card), 4.5);
  assert.equal(card.price_evidence.state, 'unknown');
  assert.equal(card.price_evidence.trend.state, 'missing');
  assert.equal(card.price_evidence.snapshot, null);
});

test('exact 30-day dates determine signed percentage; stale, missing and insufficient are distinct', () => {
  const c = points => cache({ snapshot: '2026-11-15', printings: { printing: { uuid: 'uuid', points } } });
  const result = priceTrend('printing', c({ '2026-10-16': 10, '2026-11-15': 12 }), now);
  assert.equal(result.percent, 20);
  assert.equal(result.start_date, '2026-10-16');
  assert.equal(result.end_date, '2026-11-15');
  assert.equal(result.provider, 'tcgplayer');
  assert.equal(result.finish, 'normal');
  assert.equal(priceTrend('printing', c({ '2026-10-16': 10, '2026-11-15': 5 }), now).percent, -50);
  assert.equal(priceTrend('printing', c({ '2026-10-17': 10, '2026-11-15': 12 }), now).state, 'insufficient_history');
  assert.equal(priceTrend('printing', c({ '2026-10-01': 10, '2026-10-31': 12 }), now).state, 'stale');
  assert.equal(priceTrend('unknown', c({}), now).state, 'missing');
  assert.equal(priceTrend('printing', c({ '2026-10-16': 0, '2026-11-15': 12 }), now).percent, null);
});

test('the price cache stores compact per-finish tuples and rebuilds evidence with a tie-safe pin', async () => {
  const dir = await temp();
  const data = accumulator([raw({ finishes: ['foil', 'nonfoil'], prices: { usd: '1.00', usd_foil: '1.00' } })]);
  await writePriceCache(dir, PRICES_FILE, data, 15000000);
  const stored = JSON.parse(await readFile(path.join(dir, PRICES_FILE)));
  assert.equal(stored.schema, 2);
  assert.deepEqual(stored.data.cards.oracle.nonfoil, [1, 'printing', 'tst', '1']);
  assert.equal(Object.hasOwn(stored.data.cards.oracle, 'minimum'), false);
  const loaded = await loadPriceCache(dir);
  assert.equal(loaded.state, 'known');
  assert.equal(loaded.data.cards.oracle.minimum.amount, 1);
  assert.equal(loaded.data.cards.oracle.minimum.finish, 'nonfoil');
  assert.deepEqual(loaded.data.cards.oracle.foil, { amount: 1, currency: 'USD', scryfall_id: 'printing', set: 'tst', collector_number: '1', finish: 'foil' });
});

test('cache content is pinned; missing and changed files are explicit and offline', async () => {
  const dir = await temp();
  assert.equal((await loadPriceCache(dir)).state, 'missing');
  await writePriceCache(dir, PRICES_FILE, accumulator([raw()]), 15000000);
  const good = await loadPriceCache(dir);
  assert.match(good.sha256, /^[a-f0-9]{64}$/);
  const file = path.join(dir, PRICES_FILE), value = JSON.parse(await readFile(file));
  value.data.snapshot = '2020-01-01';
  await writeFile(file, JSON.stringify(value));
  assert.equal((await loadPriceCache(dir)).state, 'invalid');
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('reads must be offline'); };
  try { assert.equal((await attachPriceEvidence([{ oracle_id: 'oracle' }], dir))[0].price_evidence.cache_state, 'invalid'); }
  finally { globalThis.fetch = original; }
});

test('daily official refresh captures retail normal, not buylist, and can accumulate a real 30-day trend', async () => {
  const dir = await temp(), calls = [];
  const oldNow = Date.parse('2026-10-16T12:00:00Z');
  const oldSet = structuredClone(setData); oldSet.meta.date = '2026-10-16';
  await refreshPriceHistory({ sets: ['tst'], dataDir: dir, now: oldNow, fetchImpl: network(pricesData('2026-10-16', 2), oldSet) });
  await refreshPriceHistory({ sets: ['TST'], dataDir: dir, now, fetchImpl: async (url, options) => { calls.push(url); assert.ok(options.headers['User-Agent']); return network()(url); } });
  const data = await loadPriceCache(dir, HISTORY_FILE);
  assert.equal(priceTrend('printing', data, now).percent, 100);
  assert.equal(data.data.printings.printing.points['2026-11-15'], 4);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(url => url.startsWith('https://mtgjson.com/api/v5/')));
  assert.equal(data.data.coverage.captured, 1);
});

test('refresh rejects invalid, empty, partial, stale and oversized responses without replacing prior history', async () => {
  const dir = await temp();
  await refreshPriceHistory({ sets: ['TST'], dataDir: dir, now, fetchImpl: network() });
  const file = path.join(dir, HISTORY_FILE), prior = await readFile(file, 'utf8');
  const invalid = pricesData(); invalid.data.uuid.paper.tcgplayer.retail.normal['2026-11-15'] = -1;
  const euro = pricesData(); euro.data.uuid.paper.tcgplayer.currency = 'EUR';
  const wrong = pricesData(); wrong.data.uuid.paper = { cardmarket: { currency: 'EUR' } };
  const responses = [
    () => new Response('{broken'),
    () => new Response('{}', { status: 206 }),
    () => new Response('{}', { status: 500 }),
    () => new Response('{}', { headers: { 'content-length': '8000001' } }),
    () => new Response('{}', { headers: { 'content-length': '100' } }),
    () => response({ meta: { date: '2026-11-15' }, data: {} }),
    () => response(pricesData('2026-10-01')),
    () => response(invalid), () => response(euro), () => response(wrong),
  ];
  for (const fail of responses) {
    await assert.rejects(refreshPriceHistory({ sets: ['TST'], dataDir: dir, now, fetchImpl: async url => url.endsWith('TST.json.gz') ? response(setData) : fail() }));
    assert.equal(await readFile(file, 'utf8'), prior);
  }
  await assert.rejects(refreshPriceHistory({ sets: ['../escape'], dataDir: dir, fetchImpl: () => { throw new Error('must validate first'); } }), /set codes/);
  await assert.rejects(refreshPriceHistory({ sets: ['AA', 'BB', 'CC', 'DD', 'EE', 'FF'] }), /set codes/);
});

test('missing finishes/providers and ambiguous identities are counted without fabricated history', async () => {
  const dir = await temp(), set = structuredClone(setData);
  set.data.cards.push({ uuid: 'other', availability: ['paper'], identifiers: { scryfallId: 'missing' } }, { uuid: 'a', availability: ['paper'], identifiers: { scryfallId: 'ambiguous' } }, { uuid: 'b', availability: ['paper'], identifiers: { scryfallId: 'ambiguous' } });
  const result = await refreshPriceHistory({ sets: ['TST'], dataDir: dir, now, fetchImpl: network(pricesData(), set) });
  assert.equal(result.missing, 1);
  assert.equal(result.ambiguous, 1);
  assert.equal(priceTrend('missing', await loadPriceCache(dir, HISTORY_FILE), now).state, 'missing');
});

test('printing fetch streams minimum evidence and preserves it when the next stream is broken/empty/stale', async () => {
  const dir = await temp(), original = globalThis.fetch;
  const list = { data: [{ type: 'default_cards', jsonl_download_uri: 'https://fixture.test/cards.jsonl', updated_at: '2026-11-15T00:00:00Z' }] };
  const run = () => fetchPrintingIndex({ dataDir: dir, headers: {}, list, log() {}, now });
  globalThis.fetch = async () => new Response(`${JSON.stringify(raw())}\n`);
  try {
    await run();
    const file = path.join(dir, PRICES_FILE), prior = await readFile(file, 'utf8');
    assert.equal((await loadPriceCache(dir)).data.cards.oracle.minimum.amount, 1.5);
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'printings.json')))[0], ['printing', 'tst', '1', 'oracle']);
    for (const body of ['', 'invalid', `${JSON.stringify(raw())}\n{partial`]) {
      globalThis.fetch = async () => new Response(body);
      await assert.rejects(run());
      assert.equal(await readFile(file, 'utf8'), prior);
    }
    globalThis.fetch = async () => new Response(`${JSON.stringify(raw({ prices: {} }))}\n`);
    await run();
    assert.equal(await readFile(file, 'utf8'), prior);
    list.data[0].updated_at = '2026-10-01';
    await assert.rejects(run(), /stale/);
    assert.equal(await readFile(file, 'utf8'), prior);
  } finally { globalThis.fetch = original; }
});

test('only the six exact basic names are free to supply', () => {
  assert.deepEqual([...SUPPLIED_BASIC_NAMES], ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes']);
  for (const name of SUPPLIED_BASIC_NAMES) assert.equal(isSuppliedBasic({ name, type_line: 'Basic Land' }), true, name);
  assert.equal(isSuppliedBasic({ name: 'Wastes', type_line: 'Basic Land' }), true);
  assert.equal(isSuppliedBasic({ name: 'Snow-Covered Plains', type_line: 'Basic Snow Land — Plains' }), false);
  assert.equal(isSuppliedBasic({ name: 'Snow-Covered Wastes' }), false);
  assert.equal(isSuppliedBasic({ name: 'Plains Sanctuary' }), false);
  assert.equal(isSuppliedBasic(null), false);
});

const fixturePool = (cards, text) => resolveCollection(parseCollectionText(text).rows, cards);

test('the cheapest buy is the cheapest nonfoil printing; a foil listing stays labelled foil', async () => {
  const cards = await fixtureCards();
  const sol = cards.find((card) => card.name === 'Sol Ring');
  const a = printingPriceAccumulator('2026-11-15', now);
  a.add({ id: 'nonfoil-print', oracle_id: sol.oracle_id, set: 'c21', collector_number: '270', released_at: '2021-04-23', games: ['paper'], finishes: ['nonfoil'], prices: { usd: '1.50' } });
  a.add({ id: 'foil-print', oracle_id: sol.oracle_id, set: 'ltr', collector_number: '99', released_at: '2023-06-23', games: ['paper'], finishes: ['foil'], prices: { usd_foil: '0.14' } });
  const evidence = priceEvidence(sol, cache(a.finish()), undefined, now);
  assert.equal(evidence.cheapest.amount, 1.5);
  assert.equal(evidence.cheapest.finish, 'nonfoil');
  assert.equal(evidence.any_finish.amount, 0.14);
  assert.equal(evidence.any_finish.finish, 'foil');
  assert.equal(budgetPrice({ ...sol, price_evidence: evidence }), 1.5);
});

test('a pre-#441 cache with a foil minimum falls back to the default-printing estimate, not unknown', () => {
  const card = { oracle_id: 'oracle', prices: { usd: '0.57' } };
  const legacy = { snapshot: '2026-11-15', cards: { oracle: { minimum: { amount: 0.14, currency: 'USD', scryfall_id: 'f', set: 'ltr', collector_number: '1', finish: 'foil' }, eligible_finishes: 2, priced_finishes: 2 } } };
  const evidence = priceEvidence(card, cache(legacy), undefined, now);
  assert.equal(evidence.cheapest, null);
  assert.equal(evidence.legacy_cache, true);
  assert.equal(budgetPrice({ ...card, price_evidence: evidence }), 0.57);
  const fresh = { ...legacy, cards: { oracle: { ...legacy.cards.oracle, nonfoil: null } } };
  assert.equal(budgetPrice({ ...card, price_evidence: priceEvidence(card, cache(fresh), undefined, now) }), null);
});

test('a fully owned deck prints buy cost $0 beside a separate owned estimate', async () => {
  const cards = await fixtureCards();
  const deck = makeDeck(cards, { commanders: ['Giada, Font of Hope'], main: ['Sol Ring', 'Arcane Signet', ['Plains', 30]] });
  const owned = fixturePool(cards, '1 Giada, Font of Hope\n1 Sol Ring\n1 Arcane Signet');
  const split = priceSplit(acquisitionSpend(deck, { owned }), { hasCollection: true });
  assert.equal(split.ownedValue, 6);
  assert.equal(split.buyCost, 0);
  assert.deepEqual(split.unowned, []);
  const lines = formatPriceSplit(split).join('\n');
  assert.match(lines, /^Owned value \(cheapest nonfoil printing\): \$6\.00 \(3 copies already owned\)$/m);
  assert.match(lines, /^Buy cost from your collection \(cheapest nonfoil printing\): \$0\.00 \(0 copies to buy\)$/m);
  assert.match(lines, /^Unowned cards: none$/m);
});

test('a partly owned deck prints both totals and names the unowned cards', async () => {
  const cards = await fixtureCards();
  const deck = makeDeck(cards, { commanders: ['Giada, Font of Hope'], main: ['Sol Ring', 'Arcane Signet', ['Plains', 30]] });
  const owned = fixturePool(cards, '1 Giada, Font of Hope');
  const split = priceSplit(acquisitionSpend(deck, { owned }), { hasCollection: true });
  assert.equal(split.ownedValue, 4);
  assert.equal(split.buyCost, 2);
  assert.deepEqual(split.unowned.map((entry) => entry.name), ['Arcane Signet', 'Sol Ring']);
  const lines = formatPriceSplit(split).join('\n');
  assert.match(lines, /^Owned value \(cheapest nonfoil printing\): \$4\.00/m);
  assert.match(lines, /^Buy cost from your collection \(cheapest nonfoil printing\): \$2\.00/m);
  assert.match(lines, /^Unowned cards: Arcane Signet, Sol Ring$/m);
});

test('an unknown price stays unknown and is counted, never a $0 total', async () => {
  const cards = await fixtureCards();
  const deck = makeDeck(cards, { main: ['Sol Ring', 'Evolving Wilds', ['Plains', 2]] });
  const split = priceSplit(acquisitionSpend(deck), { hasCollection: false });
  assert.equal(split.unknown, 1);
  assert.equal(split.buyUnknown, 1);
  assert.equal(split.buyCost, null);
  assert.equal(split.deckValue, null);
  const lines = formatPriceSplit(split).join('\n');
  assert.match(lines, /^Buy cost without your collection \(cheapest nonfoil printing\): unknown \(1 copy to buy have no usable price; known subtotal \$1\.50 is not a total\)$/m);
  assert.match(lines, /^Unknown prices: 1 copy \(never counted as \$0\)$/m);
  assert.doesNotMatch(lines, /\$0\.00/);
});
