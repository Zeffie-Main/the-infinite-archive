import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BULK_DATA_URL, fetchOracleCardData, fetchPrintingIndex } from '../lib/fetch.mjs';
import { budgetPrice, loadPriceCache, priceEvidence } from '../lib/prices.mjs';
import { tempDir } from '../test-support/helpers.mjs';

const now = Date.parse('2026-11-15T12:00:00Z');
const raw = (overrides = {}) => ({ id: 'printing', oracle_id: 'oracle', set: 'tst', collector_number: '1', released_at: '2020-01-01', games: ['paper'], finishes: ['nonfoil', 'foil', 'etched'], prices: { usd: '10.00', usd_foil: '2.00', usd_etched: '1.50' }, ...overrides });
const temp = () => tempDir('kit-fetch-');

test('fetch rebuilds per-finish prices: every entry has nonfoil, foil-only and unpriced buy prices stay unknown', async () => {
  const dir = await temp(), original = globalThis.fetch;
  const rows = [
    raw({ id: 'mixed-nonfoil', oracle_id: 'mixed', finishes: ['nonfoil'], prices: { usd: '5.00' } }),
    raw({ id: 'mixed-foil', oracle_id: 'mixed', finishes: ['foil'], prices: { usd_foil: '1.00' } }),
    raw({ id: 'mixed-etched', oracle_id: 'mixed', finishes: ['etched'], prices: { usd_etched: '0.50' } }),
    raw({ id: 'foil-only-print', oracle_id: 'foil-only', finishes: ['foil'], prices: { usd_foil: '0.25' } }),
    raw({ id: 'unpriced-print', oracle_id: 'unpriced', finishes: ['nonfoil'], prices: {} }),
  ];
  const list = { data: [{ type: 'default_cards', jsonl_download_uri: 'https://fixture.test/cards.jsonl', updated_at: '2026-11-15T00:00:00Z' }] };
  globalThis.fetch = async () => new Response(rows.map(row => JSON.stringify(row)).join('\n'));
  try { await fetchPrintingIndex({ dataDir: dir, headers: {}, list, log() {}, now }); }
  finally { globalThis.fetch = original; }
  const written = await loadPriceCache(dir);
  assert.equal(written.state, 'known');
  assert.equal(Object.keys(written.data.cards).length, 3);
  for (const entry of Object.values(written.data.cards)) assert.ok(Object.hasOwn(entry, 'nonfoil'));
  const evidence = Object.fromEntries(Object.keys(written.data.cards).map(oracleId => [oracleId, priceEvidence({ oracle_id: oracleId }, written, undefined, now)]));
  for (const value of Object.values(evidence)) assert.equal(value.legacy_cache, false);
  assert.equal(evidence.mixed.cheapest.amount, 5);
  assert.equal(evidence.mixed.cheapest.finish, 'nonfoil');
  assert.equal(evidence.mixed.any_finish.amount, 0.5);
  assert.equal(evidence['foil-only'].cheapest, null);
  assert.equal(evidence['foil-only'].foil.amount, 0.25);
  assert.equal(budgetPrice({ oracle_id: 'foil-only', price_evidence: evidence['foil-only'] }), null);
  assert.equal(evidence.unpriced.cheapest, null);
  assert.equal(evidence.unpriced.state, 'unknown');
  assert.equal(budgetPrice({ oracle_id: 'unpriced', price_evidence: evidence.unpriced }), null);
});

test('a price-cache budget failure warns and still writes printings and card facts', async () => {
  const dir = await temp(), warnings = [], original = globalThis.fetch;
  const list = { data: [{ type: 'default_cards', jsonl_download_uri: 'https://fixture.test/cards.jsonl', updated_at: '2026-11-15T00:00:00Z' }] };
  globalThis.fetch = async () => new Response(`${JSON.stringify(raw({ rarity: 'rare' }))}\n`);
  let result;
  try {
    result = await fetchPrintingIndex({ dataDir: dir, headers: {}, list, log() {}, warn: message => warnings.push(message), priceMaxBytes: 10, now });
  } finally { globalThis.fetch = original; }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /price cache exceeds size budget/);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'printings.json'), 'utf8')), [['printing', 'tst', '1', 'oracle']]);
  assert.equal((await loadPriceCache(dir)).state, 'missing');
  assert.deepEqual(result.cards.get('oracle'), { rarities: ['rare'], first_released: '2020-01-01', unreleased: false });
});

test('an oracle reduce failure removes raw and temporary files and preserves the current cache', async () => {
  const dataDir = await temp();
  const cardsPath = path.join(dataDir, 'cards.json');
  const previous = 'old cache bytes\n';
  await writeFile(cardsPath, previous);
  const original = globalThis.fetch, originalForgeHome = process.env.FORGE_HOME;
  globalThis.fetch = async (url) => url === BULK_DATA_URL
    ? Response.json({ data: [{ type: 'oracle_cards', download_uri: 'https://fixture.test/oracle.json' }] })
    : new Response('[\n{"name":"Fixture card"},\nINVALID\n]');
  process.env.FORGE_HOME = path.join(dataDir, 'missing-forge');
  const warnings = [];
  let rows;
  try {
    rows = await fetchOracleCardData({ dataDir, headers: {}, warn: message => warnings.push(message) });
  } finally {
    globalThis.fetch = original;
    if (originalForgeHome === undefined) delete process.env.FORGE_HOME;
    else process.env.FORGE_HOME = originalForgeHome;
  }
  assert.deepEqual(rows, [
    { source: 'cards', status: 'kept' },
    { source: 'tags', status: 'missing' },
    { source: 'refs', status: 'missing' },
    { source: 'forge-lists', status: 'not-installed' },
  ]);
  assert.ok(warnings.some(message => message.includes('Deck builder data: cards was not updated (oracle_cards reduce failed')));
  assert.equal(await readFile(cardsPath, 'utf8'), previous);
  assert.deepEqual(await readdir(dataDir), ['cards.json']);
});
