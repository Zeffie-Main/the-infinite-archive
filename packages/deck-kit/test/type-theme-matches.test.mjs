import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDecks } from '../lib/deck-builder.mjs';
import { resolveCollection } from '../lib/pool.mjs';
import { makeDeck } from '../test-support/helpers.mjs';

let seq = 0;
function card(name, {
  type = 'Sorcery',
  cost = '{2}{G}',
  cmc = 3,
  text = '',
  colors = ['G'],
  identity = ['G'],
  price = '1.00',
  gameChanger = false,
  produced = [],
  legalities = { commander: 'legal' },
  priceEvidence = null,
  rarities = null,
  firstReleased = null,
} = {}) {
  seq += 1;
  return {
    oracle_id: `type-theme-test-${seq}`,
    name,
    mana_cost: cost,
    cmc,
    type_line: type,
    oracle_text: text,
    colors,
    color_identity: identity,
    keywords: [],
    legalities,
    game_changer: gameChanger,
    prices: { usd: price },
    price_evidence: priceEvidence ?? undefined,
    produced_mana: produced,
    set: 'TST',
    released_at: '2021-01-01',
    rarities,
    first_released: firstReleased,
    faces: [],
  };
}

function rankedCard(name, options, edhrecRank) {
  return { ...card(name, options), edhrec_rank: edhrecRank };
}

function land(name, produced, { identity = produced, basic = false } = {}) {
  return card(name, {
    type: basic ? `Basic Land — ${produced[0] === 'G' ? 'Forest' : 'Island'}` : 'Land',
    cost: '',
    cmc: undefined,
    text: `{T}: Add ${produced.map((color) => `{${color}}`).join(' or ')}.`,
    colors: [],
    identity,
    produced,
    price: '1.00',
  });
}

function request(preferred, overrides = {}) {
  return {
    intent: 'build',
    commanders: ['Type leader'],
    pool: { kind: 'any' },
    themes: { plan: null, preferred },
    complexity: {},
    seed: 7,
    variants: 1,
    ...overrides,
  };
}

function badgerFixture({ commanderType = 'Legendary Creature — Human', commanderText = 'Badgers you control get +1/+1.', printed = 1 } = {}) {
  const commander = rankedCard('Type leader', {
    type: commanderType, cost: '{1}{G}', cmc: 2, text: commanderText,
  }, 90000);
  commander.keywords = /\bChangeling\b/i.test(commanderText) ? ['Changeling'] : [];
  const printedBadgers = Array.from({ length: printed }, (_, index) => rankedCard(`Printed badger ${index}`, {
    type: 'Creature — Badger', cost: '{1}{G}', cmc: 2, text: '',
  }, 80000));
  const naming = rankedCard('Type-naming payoff', {
    type: 'Sorcery', cost: '{1}{G}', cmc: 2, text: 'Badgers you control get +1/+1.',
  }, 80000);
  const changeling = rankedCard('Weak changeling', {
    type: 'Creature — Shapeshifter', cost: '{1}{G}', cmc: 2, text: 'Changeling (This card is every creature type.)',
  }, 90000);
  changeling.keywords = ['Changeling'];
  const everyType = rankedCard('Weak every-type card', {
    type: 'Artifact', cost: '{1}{G}', cmc: 2, text: 'Creatures you control are every creature type.',
  }, 90000);
  const good = Array.from({ length: 120 }, (_, index) => rankedCard(`Good card ${index}`, {
    type: 'Creature — Human', cost: '{1}{G}', cmc: 2, text: '',
  }, index + 1));
  return { commander, printedBadgers, naming, changeling, everyType, good, cards: [commander, ...printedBadgers, naming, changeling, everyType, ...good, land('Forest', ['G'], { basic: true })] };
}

test('a single-type deck does not treat Changeling or every-creature-type cards as theme matches', () => {
  const fixture = badgerFixture();
  const variant = buildDecks(request(['Badger'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const names = new Set(variant.deck.main.map((entry) => entry.card.name));
  assert.ok(names.has(fixture.printedBadgers[0].name), 'printed member still counts and is picked');
  assert.ok(names.has(fixture.naming.name), 'a card whose text names the type still counts and is picked');
  assert.ok(names.has('Good card 0'), 'an ordinary better card is picked before the weak every-type cards');
  assert.ok(!names.has(fixture.changeling.name), 'Changeling is not picked before ordinary better cards');
  assert.ok(!names.has(fixture.everyType.name), 'the every-creature-type card is not picked before ordinary better cards');
  assert.ok(variant.theme_matches.count >= 2, 'printed and type-naming cards remain theme matches');
});

function twoTypeFixture() {
  const commander = rankedCard('Type leader', {
    type: 'Legendary Creature — Human', cost: '{1}{G}', cmc: 2,
    text: 'Elves you control get +1/+1. Goblins you control get +1/+1.',
  }, 90000);
  const changeling = rankedCard('Weak changeling', {
    type: 'Creature — Shapeshifter', cost: '{1}{G}', cmc: 2, text: 'Changeling (This card is every creature type.)',
  }, 90000);
  changeling.keywords = ['Changeling'];
  const everyType = rankedCard('Weak every-type card', {
    type: 'Artifact', cost: '{1}{G}', cmc: 2, text: 'Creatures you control are every creature type.',
  }, 90000);
  const good = Array.from({ length: 120 }, (_, index) => rankedCard(`Good card ${index}`, {
    type: 'Creature — Human', cost: '{1}{G}', cmc: 2, text: '',
  }, index + 1));
  return {
    commander, changeling, everyType,
    cards: [
      commander, changeling, everyType,
      rankedCard('Printed elf', { type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: '' }, 80000),
      rankedCard('Printed goblin', { type: 'Creature — Goblin', cost: '{1}{G}', cmc: 2, text: '' }, 80000),
      ...good, land('Forest', ['G'], { basic: true }),
    ],
  };
}

test('a commander that names two creature types keeps the old theme matches', () => {
  const fixture = twoTypeFixture();
  const variant = buildDecks(request(['Elf'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const names = new Set(variant.deck.main.map((entry) => entry.card.name));
  assert.ok(names.has(fixture.changeling.name), 'Changeling still counts when the commander names two types');
  assert.ok(names.has(fixture.everyType.name), 'every-creature-type card still counts when the commander names two types');
});

test('a commander that is itself a Changeling keeps the old theme matches', () => {
  const fixture = badgerFixture({
    commanderType: 'Legendary Creature — Shapeshifter',
    commanderText: 'Changeling (This card is every creature type.)\nBadgers you control get +1/+1.',
  });
  const variant = buildDecks(request(['Badger'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const names = new Set(variant.deck.main.map((entry) => entry.card.name));
  assert.ok(names.has(fixture.changeling.name), 'Changeling still counts for a Changeling commander');
  assert.ok(names.has(fixture.everyType.name), 'every-creature-type card still counts for a Changeling commander');
});

test('a small creature type warns with the printed count and a zero count gives only that warning', () => {
  const two = badgerFixture({ printed: 2 });
  const small = buildDecks(request(['badger'], { commanders: [two.commander.name] }), { cards: two.cards, maxEvaluations: 0 }).variants[0];
  const smallWarnings = small.warnings.filter((entry) => entry.code === 'theme-few-cards');
  assert.deepEqual(smallWarnings.map((entry) => entry.message), ['only 2 Badger cards fit this deck, so the rest is other good cards']);
  assert.deepEqual(smallWarnings.map(({ actual, type }) => ({ actual, type })), [{ actual: 2, type: 'Badger' }]);
  assert.ok(!small.shortfalls.some((entry) => entry.code === 'theme-few-cards'));
  assert.ok(!small.open.some((entry) => entry.code === 'theme-few-cards'));
  const one = badgerFixture({ printed: 1 });
  const single = buildDecks(request(['Badger'], { commanders: [one.commander.name] }), { cards: one.cards, maxEvaluations: 0 }).variants[0];
  const singleWarnings = single.warnings.filter((entry) => entry.code === 'theme-few-cards');
  assert.deepEqual(singleWarnings.map((entry) => entry.message), ['only 1 Badger card fits this deck, so most of it is other good cards']);
  assert.deepEqual(singleWarnings.map(({ actual, type }) => ({ actual, type })), [{ actual: 1, type: 'Badger' }]);
  const large = badgerFixture({ printed: 40 });
  const big = buildDecks(request(['Badger'], { commanders: [large.commander.name] }), { cards: large.cards, maxEvaluations: 0 }).variants[0];
  assert.ok(!big.warnings.some((entry) => entry.code === 'theme-few-cards'), 'a large type gives no theme-few-cards warning');
  const zero = badgerFixture({ printed: 0 });
  const offColour = rankedCard('Off-colour badger', { type: 'Creature — Badger', identity: ['R'], colors: ['R'] }, 80000);
  const zeroCards = [...zero.cards, offColour];
  const none = buildDecks(request(['Badger'], { commanders: [zero.commander.name] }), { cards: zeroCards, maxEvaluations: 0 }).variants[0];
  assert.equal(none.total, 100);
  const noneWarnings = none.warnings.filter((entry) => entry.code === 'theme-few-cards');
  assert.deepEqual(noneWarnings.map((entry) => entry.message), ['no Badger cards fit this deck, so it is filled with other good cards']);
  assert.deepEqual(noneWarnings.map(({ actual, type }) => ({ actual, type })), [{ actual: 0, type: 'Badger' }]);
  assert.ok(!none.warnings.some((entry) => entry.code === 'theme-no-matches'), 'zero members give only the theme-few-cards warning');
});

test('the theme-few-cards count respects the collection pool and budget availability', () => {
  const fixture = badgerFixture({ printed: 2 });
  const missing = fixture.printedBadgers[1];
  const pool = resolveCollection(fixture.cards.filter((entry) => entry !== missing).map((entry) => ({ name: entry.name, quantity: 1 })), fixture.cards);
  const pooled = buildDecks(request(['Badger'], { commanders: [fixture.commander.name], pool: { kind: 'csv', path: 'owned.csv' } }), { cards: fixture.cards, pool, maxEvaluations: 0 }).variants[0];
  assert.deepEqual(pooled.warnings.filter((entry) => entry.code === 'theme-few-cards').map((entry) => entry.message), ['only 1 Badger card fits this deck, so most of it is other good cards']);
  assert.deepEqual(pooled.warnings.filter((entry) => entry.code === 'theme-few-cards').map(({ actual, type }) => ({ actual, type })), [{ actual: 1, type: 'Badger' }]);

  const budgeted = badgerFixture({ printed: 2 });
  budgeted.cards = budgeted.cards.map((entry) => {
    if (entry.name === budgeted.printedBadgers[0].name) return { ...entry, prices: { usd: '100.00' } };
    if (entry.name !== budgeted.commander.name) return { ...entry, prices: { usd: '0.01' } };
    return entry;
  });
  const capped = buildDecks(request(['Badger'], { commanders: [budgeted.commander.name], budget: { maxPerCard: 5 } }), { cards: budgeted.cards, maxEvaluations: 0 }).variants[0];
  assert.deepEqual(capped.warnings.filter((entry) => entry.code === 'theme-few-cards').map((entry) => entry.message), ['only 1 Badger card fits this deck, so most of it is other good cards']);
  assert.deepEqual(capped.warnings.filter((entry) => entry.code === 'theme-few-cards').map(({ actual, type }) => ({ actual, type })), [{ actual: 1, type: 'Badger' }]);
  const totalCapped = buildDecks(request(['Badger'], { commanders: [budgeted.commander.name], budget: { maxTotal: 5 } }), { cards: budgeted.cards, maxEvaluations: 0 }).variants[0];
  assert.deepEqual(totalCapped.warnings.filter((entry) => entry.code === 'theme-few-cards').map((entry) => entry.message), ['only 1 Badger card fits this deck, so most of it is other good cards']);
});

test('theme-no-matches carries a structured type only for a resolved creature type', () => {
  const fixture = badgerFixture();
  const variant = buildDecks(request(['Made-up theme'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const warning = variant.warnings.find((entry) => entry.code === 'theme-no-matches');
  assert.ok(warning);
  assert.equal('type' in warning, false);
});

test('a type member excluded by a no-go does not count as available', () => {
  const fixture = badgerFixture({ printed: 2 });
  fixture.printedBadgers[0].oracle_text = 'Take an extra turn after this one.';
  const variant = buildDecks(request(['Badger'], { commanders: [fixture.commander.name], noGos: ['extra-turns'] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  assert.match(variant.warnings.find((entry) => entry.code === 'theme-few-cards').message, /only 1 Badger card/);
  assert.deepEqual(
    variant.warnings.filter((entry) => entry.code === 'theme-few-cards').map(({ actual, type }) => ({ actual, type })),
    [{ actual: 1, type: 'Badger' }],
  );
});

function multiTypeFixture({
  commanderText = 'Badgers you control get +1/+1. Elves you control get +1/+1.',
  printed = true,
  everyTypeCount = 10,
  everyTypeRank = 90000,
  anyNumberEveryType = false,
  goodCount = 120,
  goodRank = 1,
} = {}) {
  const commander = rankedCard('Type leader', {
    type: 'Legendary Creature — Human', cost: '{1}{G}', cmc: 2, text: commanderText,
  }, 90000);
  const printedCards = printed ? [
    rankedCard('Printed badger', { type: 'Creature — Badger', cost: '{1}{G}', cmc: 2, text: '' }, 80000),
    rankedCard('Printed elf', { type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: '' }, 80000),
  ] : [
    rankedCard('Off-colour badger', { type: 'Creature — Badger', cost: '{1}{R}', cmc: 2, colors: ['R'], identity: ['R'], text: '' }, 80000),
    rankedCard('Off-colour elf', { type: 'Creature — Elf', cost: '{1}{R}', cmc: 2, colors: ['R'], identity: ['R'], text: '' }, 80000),
  ];
  const everyTypeCards = Array.from({ length: everyTypeCount }, (_, index) => {
    const changeling = index % 2 === 0 || anyNumberEveryType;
    const rules = changeling ? 'Changeling (This card is every creature type.)' : 'Creatures you control are every creature type.';
    const entry = rankedCard(`Every-type card ${index}`, {
      type: changeling ? 'Creature — Shapeshifter' : 'Artifact',
      cost: '{1}{G}',
      cmc: 2,
      text: anyNumberEveryType ? `${rules}\nA deck can have any number of cards named Every-type card ${index}.` : rules,
    }, everyTypeRank + index);
    if (changeling) entry.keywords = ['Changeling'];
    return entry;
  });
  const good = Array.from({ length: goodCount }, (_, index) => rankedCard(`Good card ${index}`, {
    type: 'Creature — Human', cost: '{1}{G}', cmc: 2, text: '',
  }, goodRank + index));
  return {
    commander, printedCards, everyTypeCards, good,
    cards: [commander, ...printedCards, ...everyTypeCards, ...good, land('Forest', ['G'], { basic: true })],
  };
}

function everyTypeMain(variant, fixture) {
  const names = new Set(fixture.everyTypeCards.map((entry) => entry.name));
  return variant.deck.main
    .filter((entry) => names.has(entry.card.name))
    .reduce((sum, entry) => sum + entry.quantity, 0);
}

test('#2207 caps automatically selected every-type cards at seven main-deck copies', () => {
  const fixture = multiTypeFixture();
  const variant = buildDecks(request(['Badger'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  assert.equal(variant.total, 100);
  assert.equal(everyTypeMain(variant, fixture), 7, 'only seven of the ten theme-matching every-type candidates are added');
  // Badger 0.25, seven every-type cards 0.25 each, and the Elf, which only the commander's text hints at, 0.125 (#2280).
  assert.equal(variant.preferences.theme.value, 2.125, 'each every-type card counts once for the theme, even when both seeds match it');
});

test('#2207 prefers the requested type over the commander-inferred type and counts a Changeling once', () => {
  const fixture = multiTypeFixture({ printed: false, everyTypeCount: 1 });
  const variant = buildDecks(request(['Badger'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const names = new Set(variant.deck.main.map((entry) => entry.card.name));
  assert.ok(names.has(fixture.everyTypeCards[0].name));
  assert.ok(!variant.warnings.some((entry) => entry.code === 'theme-no-matches'), 'the requested Badger seed keeps the Changeling-only match');
  assert.equal(variant.preferences.theme.value, 0.25, 'the Changeling-only match earns one theme bonus');
});

test('#2207 counts an automatic multi-type Changeling-only match once', () => {
  const commander = rankedCard('Type leader', {
    type: 'Legendary Creature — Human', cost: '{1}{G}', cmc: 2, text: 'Elves you control get +1/+1. Goblins you control get +1/+1.',
  }, 90000);
  const changeling = rankedCard('Weak changeling', {
    type: 'Creature — Shapeshifter', cost: '{1}{G}', cmc: 2, text: 'Changeling (This card is every creature type.)',
  }, 90000);
  changeling.keywords = ['Changeling'];
  const elves = Array.from({ length: 70 }, (_, index) => rankedCard(`Strong elf ${index}`, {
    type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: '', price: '0.01',
  }, 80000));
  const offColourGoblin = rankedCard('Off-colour goblin', {
    type: 'Creature — Goblin', cost: '{1}{R}', cmc: 2, colors: ['R'], identity: ['R'], text: '',
  }, 80000);
  const cards = [commander, changeling, offColourGoblin, ...elves, land('Forest', ['G'], { basic: true })];
  const variant = buildDecks(request([], { commanders: [commander.name] }), { cards, maxEvaluations: 0 }).variants[0];
  const names = new Set(variant.deck.main.map((entry) => entry.card.name));
  assert.ok(!names.has(changeling.name), 'a single-seed Changeling is weaker than the same-strength-band printed members');
});

test('#2207 caps automatic multi-type decks at seven every-type copies', () => {
  const fixture = multiTypeFixture({ printed: false, everyTypeCount: 10, everyTypeRank: 1, goodRank: 90000 });
  const variant = buildDecks(request([], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  assert.equal(variant.total, 100);
  assert.equal(everyTypeMain(variant, fixture), 7);
});

test('#2207 keeps required every-type cards and accepts a supplied list already over seven', () => {
  const fixture = multiTypeFixture();
  const keep = fixture.everyTypeCards.slice(0, 9).map((entry) => entry.name);
  const built = buildDecks(request(['Badger'], { commanders: [fixture.commander.name], keep }), { cards: fixture.cards, maxEvaluations: 0 }).variants[0];
  const builtNames = new Set(built.deck.main.map((entry) => entry.card.name));
  assert.ok(keep.every((name) => builtNames.has(name)), 'required keep cards are never removed');
  assert.equal(everyTypeMain(built, fixture), 9, 'no further every-type cards are added when required copies already exceed the cap');
  assert.equal(built.total, 100);
  assert.equal(built.validation.failed, 0);
  assert.ok(!built.shortfalls.some((entry) => /every-type/i.test(entry.code)));

  const copies = multiTypeFixture({ printed: false, everyTypeCount: 8, anyNumberEveryType: true });
  const partial = makeDeck(copies.cards, {
    commanders: [copies.commander.name],
    main: [[copies.everyTypeCards[0].name, 4]],
  });
  const filled = buildDecks(request(['Badger'], { intent: 'fill', commanders: [copies.commander.name] }), { cards: copies.cards, partialDeck: partial, maxEvaluations: 0 }).variants[0];
  assert.equal(filled.total, 100);
  assert.equal(everyTypeMain(filled, copies), 7, 'locked copies count toward the seven-copy cap');
  assert.equal(filled.validation.failed, 0);

  const over = makeDeck(copies.cards, {
    commanders: [copies.commander.name],
    main: [[copies.everyTypeCards[0].name, 8]],
  });
  const preserved = buildDecks(request(['Badger'], { intent: 'fill', commanders: [copies.commander.name] }), { cards: copies.cards, partialDeck: over, maxEvaluations: 0 }).variants[0];
  assert.equal(preserved.total, 100);
  assert.equal(everyTypeMain(preserved, copies), 8, 'an existing list over the cap is kept as supplied');
  assert.equal(preserved.deck.main.find((entry) => entry.card.name === copies.everyTypeCards[0].name).quantity, 8);
  assert.equal(preserved.validation.failed, 0);
});

test('#2207 keeps the cap during repair and swap searches without discarding budget limits', () => {
  const fixture = multiTypeFixture();
  const repaired = buildDecks(request(['Badger'], { commanders: [fixture.commander.name] }), { cards: fixture.cards, maxEvaluations: 60 });
  assert.ok(repaired.search.evaluations > 1, 'the repair and swap search ran');
  assert.equal(repaired.variants[0].total, 100);
  assert.ok(everyTypeMain(repaired.variants[0], fixture) <= 7);

  const priced = multiTypeFixture();
  priced.cards = priced.cards.map((entry) => (
    priced.everyTypeCards.some((card) => card.name === entry.name)
      ? { ...entry, prices: { usd: '5.00' } }
      : { ...entry, prices: { usd: '0.01' } }
  ));
  const budgeted = buildDecks(request(['Badger'], { commanders: [priced.commander.name], budget: { maxPerCard: 1 } }), { cards: priced.cards, maxEvaluations: 0 }).variants[0];
  assert.equal(everyTypeMain(budgeted, priced), 0, 'the per-card budget still excludes every-type candidates');
  assert.equal(budgeted.total, 100);
});

test('#2207 leaves single-type, no-type and every-type-commander builds unchanged', () => {
  const single = multiTypeFixture({
    commanderText: 'Badgers you control get +1/+1.', printed: false, everyTypeCount: 10, everyTypeRank: 1, goodRank: 90000,
  });
  const singleVariant = buildDecks(request(['Badger'], { commanders: [single.commander.name] }), { cards: single.cards, maxEvaluations: 0 }).variants[0];
  assert.equal(everyTypeMain(singleVariant, single), 10, 'a single-type deck has no seven-copy cap');

  const none = multiTypeFixture({
    commanderText: '', printed: false, everyTypeCount: 10, everyTypeRank: 1, goodRank: 90000,
  });
  const noneVariant = buildDecks(request([], { commanders: [none.commander.name] }), { cards: none.cards, maxEvaluations: 0 }).variants[0];
  assert.equal(everyTypeMain(noneVariant, none), 10, 'a deck with no type seed has no seven-copy cap');

  const everyTypeCommander = multiTypeFixture({
    commanderText: 'Badgers you control get +1/+1.', printed: false, everyTypeCount: 10, everyTypeRank: 1, goodRank: 90000,
  });
  const commander = { ...everyTypeCommander.commander, type_line: 'Legendary Creature — Shapeshifter', oracle_text: 'Changeling (This card is every creature type.)\nBadgers you control get +1/+1.', keywords: ['Changeling'] };
  const cards = everyTypeCommander.cards.map((entry) => (entry.name === commander.name ? commander : entry));
  const commanderVariant = buildDecks(request(['Badger'], { commanders: [commander.name] }), { cards, maxEvaluations: 0 }).variants[0];
  assert.equal(everyTypeMain(commanderVariant, everyTypeCommander), 10, 'an every-type commander keeps the old behavior');
});
