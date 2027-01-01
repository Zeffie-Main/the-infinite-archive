import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseCollectionText, reservePoolCopies, resolveCollection } from '../lib/pool.mjs';
import { fixtureCards } from '../test-support/helpers.mjs';

test('CSV parsing keeps quoted commas and quantities', async () => {
  const text = await readFile(new URL('./fixtures/collection.csv', import.meta.url), 'utf8');
  const parsed = parseCollectionText(text);
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.rows.find((row) => row.name === 'Atraxa, Grand Unifier').quantity, 2);
  assert.equal(parsed.rows.find((row) => row.name === 'Fabled Passage').quantity, 3);
  assert.equal(parsed.rows.find((row) => row.name === 'Unknown, Card').quantity, 1);
});

test('collection resolution totals cards, basics, and unmatched names', async () => {
  const text = await readFile(new URL('./fixtures/collection.csv', import.meta.url), 'utf8');
  const parsed = parseCollectionText(text);
  const cards = await fixtureCards();
  const resolved = resolveCollection(parsed.rows, cards);
  assert.equal(resolved.matched.find((entry) => entry.name === 'Atraxa, Grand Unifier').quantity, 2);
  assert.equal(resolved.matched.find((entry) => entry.name === 'Fabled Passage').quantity, 3);
  assert.equal(resolved.basics.find((entry) => entry.name === 'Plains').quantity, 10);
  assert.deepEqual(resolved.unmatched.map((entry) => entry.name), ['Unknown, Card']);
  assert.equal(resolved.totalInput, 17);
});


test('printing evidence settles ties, exposes conflicts and falls back for missing or unknown printings', () => {
  const cards = [
    { name: 'Twin', oracle_id: 'one', type_line: 'Creature', faces: [{ name: 'Face' }] },
    { name: 'Twin', oracle_id: 'two', type_line: 'Creature' },
    { name: 'Other', oracle_id: 'three', type_line: 'Creature' },
  ];
  const printings = [['id-one', 'abc', '7', 'one'], ['id-three', 'xyz', '1', 'three']];
  const rows = parseCollectionText('Name,Quantity,Scryfall ID,Set code,Collector number\nTwin,1,id-one,,\nFace,1,,abc,7\nTwin,1,id-three,,\nOther,1,,,\nOther,1,unknown,,\n').rows;
  const result = resolveCollection(rows, cards, printings);
  assert.deepEqual(result.tiers, { printing: 2, name: 2, unresolved: 1 });
  assert.equal(result.matched.find(entry => entry.card.oracle_id === 'one').quantity, 2);
  assert.equal(result.unmatched[0].name, 'Twin');
  assert.equal(result.unmatched[0].conflicts[0].printing, 'Other');
});

test('a token printing resolves exactly as the name path does', () => {
  const cards = [{ name: 'Treasure', oracle_id: 'tok', type_line: 'Token Artifact — Treasure' }];
  const rows = parseCollectionText('Name,Quantity,Scryfall ID,Set code,Collector number\nTreasure,2,id-tok,tabc,1\n').rows;
  const withPrinting = resolveCollection(rows, cards, [['id-tok', 'tabc', '1', 'tok']]);
  const byName = resolveCollection(rows, cards);
  assert.deepEqual([withPrinting.matched, withPrinting.tokens, withPrinting.tiers.printing], [byName.matched, byName.tokens, 0]);
});

test('a quantity reservation removes owned copies and reports unknown or short claims (#949)', async () => {
  const cards = await fixtureCards();
  const pool = resolveCollection(parseCollectionText('name,quantity\nArcane Signet,2\nSol Ring,1\n').rows, cards);
  const one = reservePoolCopies(pool, [{ name: 'Arcane Signet', quantity: 1 }], cards);
  assert.equal(one.report.status, 'ok');
  assert.equal(one.report.removed, 1);
  assert.equal(one.pool.matched.find((entry) => entry.name === 'Arcane Signet').quantity, 1);
  assert.equal(pool.matched.find((entry) => entry.name === 'Arcane Signet').quantity, 2, 'the input pool is not mutated');
  const short = reservePoolCopies(pool, [{ name: 'Arcane Signet', quantity: 3 }, { name: 'Sol Ring', quantity: 1 }], cards);
  assert.equal(short.report.status, 'short');
  assert.equal(short.report.removed, 3);
  assert.equal(short.report.short, 1);
  const unknown = reservePoolCopies(pool, [{ name: 'Not A Real Card', quantity: 1 }], cards);
  assert.equal(unknown.report.status, 'unknown');
  assert.equal(unknown.report.cards[0].status, 'unknown-card');
});
