import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cardFactsHash, draftCardProperties, reviewCardProperties } from '../lib/card-properties.mjs';

// The pre-#1047 formula, kept inline to prove single-faced hashes did not move.
const LEGACY_FACTS = ['oracle_id','name','mana_cost','cmc','type_line','oracle_text','produced_mana','color_identity','layout','layouts','faces'];
const sortDeep = value => Array.isArray(value) ? value.map(sortDeep)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortDeep(value[key])])) : value;
const legacyFactsHash = value => createHash('sha256')
  .update(JSON.stringify(sortDeep(Object.fromEntries(LEGACY_FACTS.map(key => [key, value?.[key] ?? null]))))).digest('hex');

const card = { name: 'Test engine', oracle_id: 'test-id', oracle_text: '{T}: Add {G}. Draw a card.',
  type_line: 'Artifact', mana_cost: '{2}', cmc: 2, produced_mana: ['G'], color_identity: ['G'],
  faces: [{ name: 'Front', mana_cost: '{2}' }] };
const input = (value = card) => ({ main: [{ card: value, quantity: 2 }], commanders: [], unknown: [] });
const signed = deck => ({ ...draftCardProperties(deck), reviewer: 'Test reviewer', date: '2026-11-12' });

test('drafts seed properties but unsigned roles stay untrusted without mutating inputs', () => {
  const deck = input(), original = structuredClone(deck);
  const draft = draftCardProperties(deck);
  assert.deepEqual(draft.cards[card.name].roles, ['ramp', 'draw']);
  const review = reviewCardProperties(deck, draft);
  assert.equal(review.signed, false);
  assert.equal(review.complete, false);
  assert.equal(review.cards[0].status, 'unsigned');
  assert.deepEqual(review.cards[0].roles, []);
  assert.deepEqual(deck, original);
  const complete = reviewCardProperties(deck, signed(deck));
  assert.equal(complete.complete, true);
  assert.equal(complete.cards[0].quantity, 2);
  assert.deepEqual(complete.cards[0].roles, ['ramp', 'draw']);
});

test('hash is stable over object key order and changes with relevant facts', () => {
  const reversed = Object.fromEntries(Object.entries(card).reverse());
  reversed.faces = [Object.fromEntries(Object.entries(card.faces[0]).reverse())];
  assert.equal(cardFactsHash(card), cardFactsHash(reversed));
  for (const [key, value] of [['mana_cost', '{3}'], ['oracle_text', 'New text'], ['produced_mana', ['U']], ['layout', 'transform']]) {
    assert.notEqual(cardFactsHash(card), cardFactsHash({ ...card, [key]: value }));
  }
  assert.equal(cardFactsHash(card), cardFactsHash({ ...card, prices: { usd: '100' } }));
});

test('missing, stale, unresolved and unknown facts cannot complete a review', () => {
  const deck = input(), document = signed(deck);
  const missing = structuredClone(document);
  delete missing.cards[card.name];
  assert.deepEqual(reviewCardProperties(deck, missing).missing, [card.name]);
  assert.equal(reviewCardProperties(deck, missing).complete, false);
  const stale = reviewCardProperties(input({ ...card, oracle_text: 'Changed' }), document);
  assert.deepEqual(stale.stale, [card.name]);
  assert.deepEqual(stale.cards[0].roles, []);
  assert.equal(reviewCardProperties({ ...deck, unknown: [{ name: 'Unknown', quantity: 1 }] }, document).complete, false);
  const noText = input({ ...card, oracle_text: null });
  assert.equal(reviewCardProperties(noText, signed(noText)).cards[0].status, 'unknown_facts');
});

test('normalizes names, reports extras, and keeps command-zone quantities separate', () => {
  const deck = { ...input(), commanders: [{ card, quantity: 1 }] };
  const document = signed(deck);
  document.cards = { ' TEST ENGINE ': document.cards[card.name], Extra: document.cards[card.name] };
  const review = reviewCardProperties(deck, document);
  assert.equal(review.complete, true);
  assert.deepEqual(review.extra, ['Extra']);
  assert.deepEqual(review.cards.map(row => [row.section, row.quantity]), [['commander', 1], ['main', 2]]);
  document.cards[card.name] = document.cards[' TEST ENGINE '];
  assert.throws(() => reviewCardProperties(deck, document), /duplicate/);
});

test('rejects invalid dates, malformed roles, conditions, hash and document versions', () => {
  const deck = input();
  for (const date of ['2026-02-30', '2026-13-01', 'not-a-date']) assert.throws(() => reviewCardProperties(deck, { ...signed(deck), date }), /date/);
  for (const update of [{ roles: ['invented'] }, { roles: ['draw', 'draw'] }, { conditions: 'conditional' },
    { notes: null }, { facts_hash: 'bad' }, { roles: [1] }]) {
    const document = signed(deck);
    Object.assign(document.cards[card.name], update);
    assert.throws(() => reviewCardProperties(deck, document), /row/);
  }
  assert.throws(() => reviewCardProperties(deck, { ...signed(deck), schema_version: 2 }), /document/);
});

test('single-faced hashes stay byte-identical to the pre-#1047 formula', () => {
  const single = { oracle_id: 'single-id', name: 'Single Face', mana_cost: '{1}{G}', cmc: 2,
    type_line: 'Creature — Elf', oracle_text: 'When this enters, draw a card.', produced_mana: null,
    color_identity: ['G'], layout: 'normal', flavor_text: 'Art and flavor are not rules.', illustration_id: 'art-id' };
  assert.equal(cardFactsHash(single), legacyFactsHash(single));
  const nullFaces = { ...single, faces: null };
  assert.equal(cardFactsHash(nullFaces), legacyFactsHash(nullFaces));
});

test('faces hash rules fields only, so art, flavor and empty stats cannot move the hash', () => {
  const multi = { oracle_id: 'multi-id', name: 'Front // Back', cmc: 2, layout: 'split',
    type_line: 'Instant // Sorcery', oracle_text: 'Deal 1 damage. // Draw a card.',
    faces: [
      { name: 'Front', mana_cost: '{1}{R}', type_line: 'Instant', oracle_text: 'Deal 1 damage.', produced_mana: null, colors: ['R'] },
      { name: 'Back', mana_cost: '{2}{U}', type_line: 'Sorcery', oracle_text: 'Draw a card.', produced_mana: null, colors: ['U'] },
    ] };
  const enriched = structuredClone(multi);
  enriched.faces[0].flavor_text = 'Fresh art direction.';
  enriched.faces[0].illustration_id = 'new-art-id';
  enriched.faces[0].loyalty = null;
  enriched.faces[1].defense = null;
  assert.equal(cardFactsHash(enriched), cardFactsHash(multi));
  const changed = structuredClone(multi);
  changed.faces[1].oracle_text = 'Draw two cards.';
  assert.notEqual(cardFactsHash(changed), cardFactsHash(multi));
});
