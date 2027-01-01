import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ambiguousDeckCards, excludedSummary, parseDeckText, resolveDeck } from '../lib/deck.mjs';
import { analyzeDeck } from '../lib/analysis.mjs';
import { validateDeck } from '../lib/validate.mjs';
import { fixtureCards } from '../test-support/helpers.mjs';

test('decklist parsing handles sections, comments, x, set info, and unmatched names', async () => {
  const text = await readFile(new URL('./fixtures/decklist.txt', import.meta.url), 'utf8');
  const parsed = parseDeckText(text);
  assert.equal(parsed.entries.find((entry) => entry.inputName === 'Atraxa, Grand Unifier').section, 'commander');
  assert.equal(parsed.entries.find((entry) => entry.inputName === 'Sol Ring').quantity, 2);
  assert.equal(parsed.entries.find((entry) => entry.inputName === 'Sol Ring').section, 'main');
  assert.ok(!parsed.entries.some((entry) => entry.inputName === 'tiny test deck'));
  assert.ok(!parsed.entries.some((entry) => entry.inputName.includes('*F*')));

  const cards = await fixtureCards();
  const deck = resolveDeck(parsed, cards);
  assert.deepEqual(deck.commanders.map((entry) => entry.card.name), ['Atraxa, Grand Unifier']);
  assert.equal(deck.main.find((entry) => entry.card.name === 'Sol Ring').quantity, 2);
  assert.deepEqual(deck.unknown.map((entry) => entry.name), ['Ghostly Prison']);
});

test('--commander adds a commander without a Commander section', async () => {
  const cards = await fixtureCards();
  const parsed = parseDeckText('Deck\n1 Sol Ring', { commanders: ['Atraxa, Grand Unifier'] });
  const deck = resolveDeck(parsed, cards);
  assert.deepEqual(deck.commanders.map((entry) => entry.card.name), ['Atraxa, Grand Unifier']);
  assert.equal(deck.main.length, 1);
});

test('sideboard, maybeboard and companion headings stay out of the main deck', async () => {
  const cards = await fixtureCards();
  const parsed = parseDeckText([
    'Commander',
    '1 Atraxa, Grand Unifier',
    'Deck',
    '1 Sol Ring',
    'Sideboard',
    '1 Arcane Signet',
    '1 Sol Ring',
    'maybeboard:',
    '1 Cultivate',
    'COMPANION',
    "1 Thassa's Oracle",
  ].join('\n'));
  assert.equal(parsed.entries.find((entry) => entry.inputName === 'Arcane Signet').section, 'sideboard');
  assert.equal(parsed.entries.find((entry) => entry.inputName === 'Cultivate').section, 'maybeboard');
  assert.equal(parsed.entries.find((entry) => entry.inputName === "Thassa's Oracle").section, 'companion');

  const deck = resolveDeck(parsed, cards);
  assert.deepEqual(deck.main.map((entry) => entry.card.name), ['Sol Ring']);
  assert.deepEqual(
    deck.excluded.map((entry) => [entry.card.name, entry.section]),
    [['Arcane Signet', 'sideboard'], ['Sol Ring', 'sideboard'], ['Cultivate', 'maybeboard'], ["Thassa's Oracle", 'companion']],
  );
  assert.equal(excludedSummary(deck), 'Sideboard 2, Maybeboard 1, Companion 1');

  const validation = validateDeck(deck);
  assert.equal(validation.checks.find((check) => check.id === 'total').detail, '2 cards');
  assert.equal(validation.checks.find((check) => check.id === 'singleton').status, 'pass');
  assert.equal(analyzeDeck(deck).total, 2);
});

const listCard = (id, name, type = 'Creature', rest = {}) => ({ oracle_id: id, name, type_line: type, ...rest });

test('a name matching two cache cards is ambiguous, not unknown', () => {
  const cards = [listCard('twin-a', 'Twin Card'), listCard('twin-b', 'twin card')];
  const parsed = parseDeckText('1 Twin Card');
  assert.deepEqual(ambiguousDeckCards(parsed, cards), [{ name: 'Twin Card', matches: ['Twin Card', 'twin card'] }]);
  assert.deepEqual(resolveDeck(parsed, cards).unknown.map((entry) => entry.name), ['Twin Card']);
});

const spellingCards = [
  listCard('channeler', 'Aether Channeler'),
  listCard('waterskin', "Bender's Waterskin", 'Artifact'),
  listCard('barkchannel', 'Barkchannel Pathway // Tidechannel Pathway', 'Land // Land'),
  listCard('wax', 'Wax // Wane', 'Instant // Instant'),
];

test('the probe spellings resolve to the same cards as their ASCII forms', () => {
  const pairs = [
    ['1 Bender’s Waterskin', "1 Bender's Waterskin"],
    ['Aether Channeler x1', '1 Aether Channeler'],
    ['Aether Channeler ×1', '1 Aether Channeler'],
    ['1 Barkchannel Pathway / Tidechannel Pathway', '1 Barkchannel Pathway // Tidechannel Pathway'],
    ['1 Wax / Wane', '1 Wax // Wane'],
  ];
  for (const [probe, ascii] of pairs) {
    const probeDeck = resolveDeck(parseDeckText(`Deck\n${probe}`), spellingCards);
    const asciiDeck = resolveDeck(parseDeckText(`Deck\n${ascii}`), spellingCards);
    assert.deepEqual(probeDeck.unknown, []);
    assert.equal(probeDeck.main.length, 1);
    assert.equal(probeDeck.main[0].card, asciiDeck.main[0].card);
    assert.equal(probeDeck.main[0].quantity, asciiDeck.main[0].quantity);
  }
});

test('a trailing x1 count and a leading count give the same deck', () => {
  const parsed = parseDeckText('Deck\nAether Channeler x1');
  const leading = parseDeckText('Deck\n1 Aether Channeler');
  assert.equal(parsed.entries[0].quantity, leading.entries[0].quantity);
  assert.equal(parsed.entries[0].inputName, leading.entries[0].inputName);

  const trailingDeck = resolveDeck(parsed, spellingCards).main;
  const leadingDeck = resolveDeck(leading, spellingCards).main;
  assert.equal(trailingDeck.length, 1);
  assert.equal(trailingDeck[0].card, leadingDeck[0].card);
  assert.equal(trailingDeck[0].quantity, leadingDeck[0].quantity);
});

test('a real single-slash name resolves to itself before the split retry', () => {
  const exact = listCard('exact', 'Slash / Name');
  const split = listCard('split', 'Slash // Name', 'Creature // Creature');
  const deck = resolveDeck(parseDeckText('Deck\n1 Slash / Name'), [exact, split]);
  assert.equal(deck.main[0].card, exact);
});

test('an unknown name still fails and keeps the line as written', () => {
  const text = 'Deck\n1 Bender’s Waterskinn (TLA) 255';
  const parsed = parseDeckText(text);
  const deck = resolveDeck(parsed, spellingCards);
  assert.deepEqual(deck.unknown, [{ name: 'Bender’s Waterskinn', quantity: 1 }]);
  assert.equal(parsed.entries[0].raw, '1 Bender’s Waterskinn (TLA) 255');
  const detail = validateDeck(deck).checks.find((check) => check.id === 'card_names').detail;
  assert.match(detail, /Bender’s Waterskinn x1/);
});

test('existing counts, printings, foil markers and comments still parse', () => {
  const parsed = parseDeckText([
    '# a comment',
    'Deck',
    '4x Aether Channeler',
    '1 Aether Channeler (J25) 283 *F*',
    '// another comment',
    '',
  ].join('\n'));
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(
    parsed.entries.map(({ inputName, quantity, setCode, collectorNumber, finish }) => ({ inputName, quantity, setCode, collectorNumber, finish })),
    [
      { inputName: 'Aether Channeler', quantity: 4, setCode: null, collectorNumber: null, finish: null },
      { inputName: 'Aether Channeler', quantity: 1, setCode: 'J25', collectorNumber: '283', finish: 'foil' },
    ],
  );
  const deck = resolveDeck(parsed, spellingCards);
  assert.deepEqual(deck.unknown, []);
  assert.equal(deck.main.length, 2);
});

// #938: pasted lists carry bracketed MTGO headings, commented headings, x1
// prefixes and trailing hash comments; none of them may become a card name.
test('bracketed and commented section headings keep their zones and quantities', async () => {
  const cards = await fixtureCards();
  const parsed = parseDeckText([
    '[Commander]',
    '1 Atraxa, Grand Unifier',
    '[Main]',
    '1 Sol Ring',
    '2 Arcane Signet',
    '# Sideboard',
    '1 Sol Ring',
    '// Maybeboard',
    '1 Cultivate',
  ].join('\n'));
  const deck = resolveDeck(parsed, cards);
  assert.deepEqual(deck.commanders.map((entry) => entry.card.name), ['Atraxa, Grand Unifier']);
  assert.deepEqual(deck.main.map((entry) => [entry.card.name, entry.quantity]), [['Sol Ring', 1], ['Arcane Signet', 2]]);
  assert.deepEqual(
    deck.excluded.map((entry) => [entry.card.name, entry.section, entry.quantity]),
    [['Sol Ring', 'sideboard', 1], ['Cultivate', 'maybeboard', 1]],
  );
});

test('a blank line ends the commander block when no Deck heading follows', async () => {
  const cards = await fixtureCards();
  const parsed = parseDeckText([
    'Commander',
    '1 Atraxa, Grand Unifier',
    '',
    '1 Sol Ring',
    '1 Arcane Signet',
  ].join('\n'));
  const deck = resolveDeck(parsed, cards);
  assert.deepEqual(deck.commanders.map((entry) => entry.card.name), ['Atraxa, Grand Unifier']);
  assert.deepEqual(deck.main.map((entry) => entry.card.name), ['Sol Ring', 'Arcane Signet']);

  // An empty line between the heading and its card does not empty the block.
  const leading = resolveDeck(parseDeckText('Commander\n\n1 Atraxa, Grand Unifier\n'), cards);
  assert.deepEqual(leading.commanders.map((entry) => entry.card.name), ['Atraxa, Grand Unifier']);
});

test('x1 prefixes and trailing hash comments keep the name, printing and quantity', () => {
  const parsed = parseDeckText([
    'Deck # main deck',
    'x1 Sol Ring (C21) 270',
    '1 Arcane Signet (C21) 269 # ramp',
    '1 Cultivate # more ramp',
  ].join('\n'));
  assert.deepEqual(
    parsed.entries.map(({ inputName, quantity, setCode, collectorNumber, section }) => ({ inputName, quantity, setCode, collectorNumber, section })),
    [
      { inputName: 'Sol Ring', quantity: 1, setCode: 'C21', collectorNumber: '270', section: 'main' },
      { inputName: 'Arcane Signet', quantity: 1, setCode: 'C21', collectorNumber: '269', section: 'main' },
      { inputName: 'Cultivate', quantity: 1, setCode: null, collectorNumber: null, section: 'main' },
    ],
  );
});

test('split-card names stay intact through headings, x1 and comments', () => {
  const parsed = parseDeckText('[Main]\nx1 Barkchannel Pathway // Tidechannel Pathway # land');
  assert.equal(parsed.entries[0].inputName, 'Barkchannel Pathway // Tidechannel Pathway');
  assert.equal(parsed.entries[0].quantity, 1);
  const deck = resolveDeck(parsed, spellingCards);
  assert.deepEqual(deck.unknown, []);
  assert.equal(deck.main[0].card.name, 'Barkchannel Pathway // Tidechannel Pathway');
});

test('a genuine unknown name stays unresolved after the wider headings', () => {
  const parsed = parseDeckText('Deck\nx1 No Such Card # typo');
  const deck = resolveDeck(parsed, spellingCards);
  assert.deepEqual(deck.unknown, [{ name: 'No Such Card', quantity: 1 }]);
  assert.equal(parsed.entries[0].raw, 'x1 No Such Card # typo');
});
