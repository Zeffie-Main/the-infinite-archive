import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchPrintingIndex } from '../lib/fetch.mjs';
import { tempDir } from '../test-support/helpers.mjs';

const now = Date.parse('2026-11-15T12:00:00Z');
const list = { data: [{ type: 'default_cards', jsonl_download_uri: 'https://fixture.test/cards.jsonl', updated_at: '2026-11-15T00:00:00Z' }] };
const printing = (overrides = {}) => ({
  id: 'printing',
  oracle_id: 'oracle',
  set: 'tst',
  collector_number: '1',
  released_at: '2020-01-01',
  rarity: 'rare',
  games: ['paper'],
  finishes: ['nonfoil'],
  type_line: 'Artifact',
  prices: { usd: '1.00' },
  ...overrides,
});

async function run(rows) {
  const dir = tempDir('kit-printing-facts-');
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(rows.map((row) => JSON.stringify(row)).join('\n'));
  try {
    const result = await fetchPrintingIndex({ dataDir: dir, headers: {}, list, log() {}, now });
    return { result, dir };
  } finally {
    globalThis.fetch = original;
  }
}

test('paper printings aggregate rarity, earliest release and the unreleased flag per oracle id', async () => {
  const rows = [
    printing({ id: 'a1', oracle_id: 'mixed', rarity: 'uncommon', released_at: '1999-01-01' }),
    printing({ id: 'a2', oracle_id: 'mixed', rarity: 'common', released_at: '2005-06-01' }),
    printing({ id: 'a3', oracle_id: 'mixed', rarity: 'mythic', released_at: '1998-01-01', digital: true }),
    printing({ id: 'a4', oracle_id: 'mixed', rarity: 'rare', released_at: '2027-01-01' }),
    printing({ id: 'b1', oracle_id: 'future', rarity: 'mythic', released_at: '2027-01-01' }),
    printing({ id: 'c1', oracle_id: 'digital', rarity: 'rare', released_at: '2001-01-01', digital: true }),
    printing({ id: 'd1', oracle_id: 'released-today', rarity: 'special', released_at: '2026-11-15' }),
  ];
  const { result } = await run(rows);
  assert.deepEqual(result.cards.get('mixed'), {
    rarities: ['common', 'rare', 'uncommon'],
    first_released: '1999-01-01',
    unreleased: false,
  });
  assert.deepEqual(result.cards.get('future'), {
    rarities: ['mythic'],
    first_released: '2027-01-01',
    unreleased: true,
  });
  assert.deepEqual(result.cards.get('digital'), { rarities: null, first_released: null, unreleased: null });
  assert.equal(result.cards.get('released-today').unreleased, false);
});

test('printings.json keeps its four-value tuple format while cards carry the aggregate', async () => {
  const { result, dir } = await run([
    printing({ id: 'a1', oracle_id: 'mixed', rarity: 'uncommon', released_at: '1999-01-01' }),
    printing({ id: 'a2', oracle_id: 'mixed', rarity: 'common', released_at: '2005-06-01' }),
  ]);
  const rows = JSON.parse(await readFile(path.join(dir, 'printings.json'), 'utf8'));
  assert.deepEqual(rows, [
    ['a1', 'tst', '1', 'mixed'],
    ['a2', 'tst', '1', 'mixed'],
  ]);
  assert.deepEqual(result.cards.get('mixed'), {
    rarities: ['common', 'uncommon'],
    first_released: '1999-01-01',
    unreleased: false,
  });
});
