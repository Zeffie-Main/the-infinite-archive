import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePreconDeck } from '../lib/precon-deck.mjs';
import { CACHED_PRECON_SOURCES, selectCachedPrecon } from '../lib/refs.mjs';

const cards = [
  { oracle_id: 'meld-front', name: 'Meld Front', mana_cost: '{2}{W}', cmc: 3, faces: null },
  { oracle_id: 'normal', name: 'Normal Card', mana_cost: '{1}', cmc: 1, faces: null },
  { oracle_id: 'placeholder', name: 'Normal Card // Normal Card', mana_cost: null, cmc: 0, faces: [{ name: 'Normal Card' }, { name: 'Normal Card' }] },
];
const row = (name, id, rest = {}) => ({ name, count: 1, identifiers: { scryfallOracleId: id }, ...rest });

test('structured precons resolve meld/reversible rows by verified identity and retain provenance', () => {
  const deck = resolvePreconDeck({ commander: [row('Meld Front // Meld Back', 'meld-front', { faceName: 'Meld Front', layout: 'meld' })],
    mainBoard: [row('Normal Card // Normal Card', 'normal', { faceName: 'Normal Card', layout: 'reversible_card', count: 2 })] }, cards);
  assert.equal(deck.commanders[0].card.oracle_id, 'meld-front');
  assert.equal(deck.main[0].card.oracle_id, 'normal');
  assert.equal(deck.main[0].quantity, 2);
  assert.equal(deck.main[0].inputName, 'Normal Card // Normal Card');
  assert.equal(deck.unknown.length, 0);
  assert.equal(deck.joins.length, 2);
  assert.ok(deck.joins.every(j => j.method === 'oracle_id_verified_name'));
});

test('missing, absent, ambiguous or contradictory identity remains unknown instead of name guessing', () => {
  const rows = [
    row('Normal Card', undefined), row('Normal Card', 'not-cached'),
    row('Different Card', 'normal'), row('Normal Card', 'normal', { faceName: 'Different Card' }),
    row('Meld Front // Wrong Back', 'meld-front', { faceName: 'Meld Front', layout: 'split' }),
  ];
  const deck = resolvePreconDeck({ commander: [], mainBoard: rows }, cards);
  assert.equal(deck.entries.length, 0);
  assert.equal(deck.unknown.reduce((n, r) => n + r.quantity, 0), rows.length);
  const ambiguous = resolvePreconDeck({ commander: [], mainBoard: [row('Normal Card', 'normal')] }, [...cards, { ...cards[1] }]);
  assert.equal(ambiguous.unknown.length, 1);
  assert.equal(ambiguous.joins[0].status, 'unknown');
});

test('ordinary and genuine multi-face names preserve exact identity, sections and quantities', () => {
  const face = { oracle_id: 'two-faces', name: 'Front // Back', faces: [{ name: 'Front' }, { name: 'Back' }] };
  const deck = resolvePreconDeck({ commander: [row('Normal Card', 'normal')], mainBoard: [row('Front // Back', 'two-faces', { faceName: 'Front' })] }, [...cards, face]);
  assert.equal(deck.entries.length, 2);
  assert.equal(deck.main[0].card, face);
  assert.equal(deck.commanders[0].section, 'commander');
  assert.equal(deck.main[0].section, 'main');
  assert.throws(() => resolvePreconDeck({ commander: [], mainBoard: [row('Normal Card', 'normal', { count: 0 })] }, cards), /quantity/);
});

test('explicit identity avoids a same-named token or theme card earlier in the cache', () => {
  const token = { oracle_id: 'token', name: 'Collision', type_line: 'Token Creature', legalities: { commander: 'not_legal' } };
  const normal = { oracle_id: 'playable', name: 'Collision', type_line: 'Creature', legalities: { commander: 'legal' } };
  const deck = resolvePreconDeck({ commander: [], mainBoard: [row('Collision', 'playable')] }, [token, normal]);
  assert.equal(deck.main[0].card, normal);
  assert.equal(deck.unknown.length, 0);
});

const cached = {
  decks: [
    {
      source: 'precons', name: 'Printed Precon', commanders: ['Test Commander One'],
      cards: [{ name: 'Sol Ring', quantity: 2 }, { name: 'Arcane Signet', quantity: 1 }, { name: 'Plains', quantity: 7 }],
    },
    {
      source: 'forge-precons', name: 'Forge Precon [C99] [1999]', commanders: ['Test Commander Two'],
      cards: [{ name: 'Sol Ring', quantity: 1 }, { name: 'Island', quantity: 9 }],
    },
    { source: 'precons', name: 'Split Precon Alpha', commanders: ['Split Commander A'], cards: [{ name: 'Forest', quantity: 1 }] },
    { source: 'precons', name: 'Split Precon Beta', commanders: ['Split Commander B'], cards: [{ name: 'Mountain', quantity: 1 }] },
    { source: 'pfirpfel', name: 'Printed Precon Online', commanders: ['Test Commander One'], cards: [] },
  ],
};

test('a cached official precon is selected by title or commander with its cached counts (#954)', () => {
  assert.deepEqual(CACHED_PRECON_SOURCES, ['precons', 'forge-precons']);
  const byTitle = selectCachedPrecon(cached, 'Printed Precon');
  assert.equal(byTitle.status, 'found');
  assert.equal(byTitle.deck.source, 'precons');
  assert.deepEqual(byTitle.deck.commanders, ['Test Commander One']);
  assert.deepEqual(byTitle.deck.cards, [
    { name: 'Sol Ring', quantity: 2 }, { name: 'Arcane Signet', quantity: 1 }, { name: 'Plains', quantity: 7 },
  ]);
  assert.equal(byTitle.deck.cards.reduce((sum, card) => sum + card.quantity, 0), 10);

  const byCommander = selectCachedPrecon(cached, 'Test Commander Two');
  assert.equal(byCommander.status, 'found');
  assert.equal(byCommander.deck.name, 'Forge Precon [C99] [1999]');
  assert.equal(byCommander.deck.source, 'forge-precons');

  assert.equal(selectCachedPrecon(cached, 'Printed Precon Online').status, 'missing');
});

test('a missing or ambiguous cached precon returns a diagnostic, never a deck (#954)', () => {
  const missing = selectCachedPrecon(cached, 'No Such Precon');
  assert.equal(missing.status, 'missing');
  assert.match(missing.reason, /no cached official precon matches "No Such Precon"/);
  assert.deepEqual(missing.sources, ['precons', 'forge-precons']);

  const ambiguous = selectCachedPrecon(cached, 'Split Precon');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.matches.map((entry) => entry.name), ['Split Precon Alpha', 'Split Precon Beta']);
  assert.equal('deck' in ambiguous, false);

  assert.equal(selectCachedPrecon(cached, '').status, 'missing');
});

test('an exact cached precon title wins over longer titles that contain it (#954)', () => {
  const refs = { decks: [
    { source: 'precons', name: 'Exact Title', commanders: ['A'], cards: [{ name: 'Forest', quantity: 1 }] },
    { source: 'precons', name: 'Exact Title Two', commanders: ['B'], cards: [{ name: 'Island', quantity: 1 }] },
  ] };
  const exact = selectCachedPrecon(refs, 'Exact Title');
  assert.equal(exact.status, 'found');
  assert.equal(exact.deck.name, 'Exact Title');
  assert.equal(selectCachedPrecon(refs, 'Exact').status, 'ambiguous');
});
