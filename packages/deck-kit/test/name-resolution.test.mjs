import test from 'node:test';
import assert from 'node:assert/strict';
import { indexByName } from '../lib/data.mjs';
import { parseDeckText, resolveDeck } from '../lib/deck.mjs';
import { parseCollectionText, resolveCollection } from '../lib/pool.mjs';
import { validateDeck } from '../lib/validate.mjs';

const card = (id, name, type = 'Creature', rest = {}) => ({ oracle_id: id, name, type_line: type, ...rest });

test('a token or placeholder cannot displace the unique ordinary card with that full name', () => {
  const normal = card('normal', 'Collision', 'Land');
  const cards = [card('token', 'Collision', 'Token Land'), card('theme', 'Collision', 'Card'), normal];
  for (const order of [cards, cards.slice().reverse()]) assert.equal(indexByName(order).get('collision'), normal);
});

test('a genuine full-name ambiguity stays unknown and cannot fall through to a face', () => {
  const legal = { legalities: { commander: 'legal' } };
  const cards = [card('a', 'Same', 'Sorcery', legal), card('b', 'Same', 'Sorcery', legal),
    card('face', 'Same // Other', 'Sorcery // Land', { faces: [{ name: 'Same' }] })];
  for (const order of [cards, cards.slice().reverse()]) assert.equal(indexByName(order).has('same'), false);
});

test('a playtest or not-legal print does not hide the single Commander-legal card with the same name', () => {
  const real = card('real', 'Pick Your Poison', 'Sorcery', { legalities: { commander: 'legal' } });
  const playtest = card('playtest', 'Pick Your Poison', 'Sorcery', { legalities: { commander: 'not_legal' } });
  const banned = card('banned', 'Banned One', 'Sorcery', { legalities: { commander: 'banned' } });
  const joke = card('joke', 'Banned One', 'Sorcery', { legalities: { commander: 'not_legal' } });
  for (const order of [[real, playtest], [playtest, real]]) assert.equal(indexByName(order).get('pick your poison'), real);
  assert.equal(indexByName([joke, banned]).get('banned one'), banned);
});

test('a face name shared with a not-legal print resolves to the legal card, but two legal cards stay unknown', () => {
  const faces = [{ name: 'Fast' }, { name: 'Furious' }];
  const real = card('real', 'Fast // Furious', 'Instant // Sorcery', { faces, legalities: { commander: 'legal' } });
  const silver = card('silver', 'Fast // Furious', 'Instant // Instant', { faces, legalities: { commander: 'not_legal' } });
  for (const order of [[real, silver], [silver, real]]) assert.equal(indexByName(order).get('fast'), real);
  const legal = { legalities: { commander: 'legal' } };
  const a = card('a', 'One // Peer Review', 'Creature // Sorcery', { faces: [{ name: 'One' }, { name: 'Peer Review' }], ...legal });
  const b = card('b', 'Two // Peer Review', 'Creature // Sorcery', { faces: [{ name: 'Two' }, { name: 'Peer Review' }], ...legal });
  assert.equal(indexByName([a, b]).has('peer review'), false);
});

test('face aliases prefer a unique ordinary card over joined placeholders; genuine face ties stay unknown', () => {
  const normal = card('normal', 'Front // Back', 'Creature // Land', { faces: [{ name: 'Front' }, { name: 'Back' }] });
  const placeholder = card('placeholder', 'Front // Front', 'Card // Card', { faces: [{ name: 'Front' }, { name: 'Front' }] });
  for (const order of [[placeholder, normal], [normal, placeholder]]) assert.equal(indexByName(order).get('front'), normal);
  assert.equal(indexByName([normal, card('other', 'Front // Else', 'Creature // Land', { faces: [{ name: 'Front' }] })]).has('front'), false);
  const exact = card('exact', 'Front', 'Instant');
  assert.equal(indexByName([normal, exact]).get('front'), exact);
});

test('missing identity and competing unknown type or duplicate objects are not silent tie-breaks', () => {
  assert.equal(indexByName([card(null, 'Missing')]).has('missing'), false);
  const normal = card('normal', 'Same');
  assert.equal(indexByName([normal, card('unknown', 'Same', null)]).has('same'), false);
  assert.equal(indexByName([normal, { ...normal, type_line: 'Land' }]).has('same'), false);
  assert.equal(indexByName([normal, normal]).get('same'), normal);
  const token = card('token', 'Only Token', 'Token Creature');
  assert.equal(indexByName([token]).get('only token'), token);
  assert.equal(indexByName([token, card('other-token', 'Only Token', 'Token Creature')]).has('only token'), false);
});

test('deck and collection callers preserve unknown quantities and known lot metadata', () => {
  const normal = card('normal', 'Collision', 'Land');
  const cards = [card('token', 'Collision', 'Token Land'), normal, card('a', 'Same'), card('b', 'Same')];
  const deck = resolveDeck(parseDeckText('Deck\n2 Collision\n3 Same\n1 Same'), cards);
  assert.equal(deck.main[0].card, normal);
  assert.equal(deck.main[0].quantity, 2);
  assert.deepEqual(deck.unknown, [{ name: 'Same', quantity: 4 }]);
  const pool = resolveCollection(parseCollectionText('Name,Quantity,Scryfall ID,Set Code,Collector Number,Foil,Language\nCollision,2,synthetic,SYN,7,foil,en\nSame,4,,,,,\n').rows, cards);
  assert.equal(pool.matched[0].card, normal);
  assert.equal(pool.matchedQuantity, 2);
  assert.equal(pool.totalInput, 6);
  assert.deepEqual(pool.unmatched, [{ name: 'Same', quantity: 4 }]);
  assert.deepEqual(pool.matched[0].lots, [{ setCode: 'SYN', collectorNumber: '7', finish: 'foil', language: 'en', scryfall_id: 'synthetic', quantity: 2 }]);
});

test('a uniquely identified banned card remains known for the legality check', () => {
  const banned = card('banned', 'Banned Card', 'Artifact', { legalities: { commander: 'banned' } });
  const deck = resolveDeck(parseDeckText('Deck\n1 Banned Card'), [banned]);
  assert.equal(deck.main[0].card, banned);
  assert.equal(validateDeck(deck).checks.find(check => check.id === 'banned').status, 'fail');
});

test('a collection row from a token printing is not the split card sharing its face name', () => {
  const split = card('split', 'Flesh // Blood', 'Sorcery // Sorcery', { set: 'dgm', faces: [{ name: 'Flesh' }, { name: 'Blood' }] });
  const token = card('token', 'Blood', 'Token Artifact — Blood', { set: 'tinr' });
  const csv = 'Name,Quantity,Set Code\nBlood,2,TINR\nBlood,1,DGM\nBlood,1,\n';
  const pool = resolveCollection(parseCollectionText(csv).rows, [token, split]);
  assert.deepEqual(pool.unmatched, []);
  assert.deepEqual(pool.tokens, [{ name: 'Blood', quantity: 2 }]);
  assert.equal(pool.matched[0].card, split);
  assert.equal(pool.matched[0].quantity, 2);
  // deck text keeps the face-name alias
  assert.equal(resolveDeck(parseDeckText('Deck\n1 Blood'), [token, split]).main[0].card, split);
});
import { createNameIndex, resolveName, unknownNameMessage } from '../lib/data.mjs';

test('shared resolver prefers ordinary cards and resolves face and prefix names', () => {
  const normal = card('normal', 'Collision', 'Creature', { faces: [{ name: 'Front' }] });
  const index = createNameIndex([card('token', 'Collision', 'Token Creature'), normal]);
  assert.equal(resolveName(index, 'Collision').card, normal);
  assert.equal(resolveName(index, 'Coll').card, normal);
  assert.equal(resolveName(index, 'Front').card, normal);
  assert.deepEqual(resolveName(index, 'missing'), { unknown: true });
  assert.equal(unknownNameMessage('missing'), 'no card found for "missing"');
});

test('shared resolver reports every ordinary card in a genuine ambiguity', () => {
  const a = card('a', 'Same');
  const b = card('b', 'Same');
  assert.deepEqual(resolveName(createNameIndex([a, b]), 'Same'), { ambiguous: ['Same', 'Same'], matches: [a, b] });
});
