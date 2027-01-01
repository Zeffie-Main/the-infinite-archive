import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildDecks } from '../lib/deck-builder.mjs';
import { COMMANDER_CARDS_FILE, loadCommanderCards, manaLimitFor, referenceDecksFor, writtenDecks } from '../lib/commander-cards.mjs';
import { createNameIndex, loadCards, resolveName } from '../lib/data.mjs';
import { parseDeckText, resolveDeck } from '../lib/deck.mjs';
import { buildBuySuggestions, buildCutSuggestions } from '../lib/suggestions.mjs';
import { validateDeck } from '../lib/validate.mjs';
import { ROOT, isLand, normalizeName } from '../lib/util.mjs';

let seq = 0;
function card(name, {
  type = 'Sorcery',
  cost = '{2}{G}',
  cmc = 3,
  text = '',
  colors = ['G'],
  identity = ['G'],
  price = '1.00',
  produced = [],
} = {}) {
  seq += 1;
  return {
    oracle_id: `commander-cards-test-${seq}`,
    name,
    mana_cost: cost,
    cmc,
    type_line: type,
    oracle_text: text,
    colors,
    color_identity: identity,
    keywords: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: price },
    produced_mana: produced,
    set: 'TST',
    released_at: '2021-01-01',
    faces: [],
  };
}

function land(name, produced, { identity = produced, text = null, basic = false } = {}) {
  const basicType = produced[0] === 'W' ? 'Plains' : produced[0] === 'U' ? 'Island' : produced[0] === 'B' ? 'Swamp' : produced[0] === 'R' ? 'Mountain' : 'Forest';
  return card(name, {
    type: basic ? `Basic Land — ${basicType}` : 'Land',
    cost: '',
    cmc: undefined,
    text: text ?? (basic ? `({T}: Add {${produced.join('} or }{')}}.)` : `{T}: Add ${produced.map((color) => `{${color}}`).join(' or ')}.`),
    colors: [],
    identity,
    produced,
    price: '0.10',
  });
}

function builderWorld() {
  const commander = card('Green Written Commander', {
    type: 'Legendary Creature — Elf Druid',
    cost: '{1}{G}',
    cmc: 2,
    text: 'Whenever you cast a spell, draw a card.',
    colors: ['G'],
    identity: ['G'],
  });
  const lands = [
    land('Forest', ['G'], { basic: true }),
    ...Array.from({ length: 36 }, (_, index) => land(`Test Land ${index + 1}`, ['G'])),
  ];
  const ramps = Array.from({ length: 10 }, (_, index) => card(`Test Ramp ${index + 1}`, {
    type: 'Artifact', cost: '{1}', cmc: 1, text: '{T}: Add {G}.', colors: [], identity: ['G'],
  }));
  const draws = Array.from({ length: 11 }, (_, index) => card(`Test Draw ${index + 1}`, {
    type: 'Sorcery', cost: '{1}{G}', cmc: 2, text: 'Draw two cards.', identity: ['G'],
  }));
  const removals = Array.from({ length: 6 }, (_, index) => card(`Test Removal ${index + 1}`, {
    type: 'Instant', cost: '{1}{G}', cmc: 2, text: 'Destroy target creature.', identity: ['G'],
  }));
  const wipes = Array.from({ length: 2 }, (_, index) => card(`Test Wipe ${index + 1}`, {
    type: 'Sorcery', cost: '{2}{G}{G}', cmc: 4, text: 'Destroy all creatures.', identity: ['G'],
  }));
  const fillers = Array.from({ length: 32 }, (_, index) => card(`Fixed Filler ${index + 1}`, {
    type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: 'Scry 1.', identity: ['G'],
  }));
  const alpha = card('Alpha Equal', { type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: 'Scry 1.', identity: ['G'] });
  const zulu = card('Zulu Listed', { type: 'Creature — Elf', cost: '{1}{G}', cmc: 2, text: 'Scry 1.', identity: ['G'] });
  const cards = [commander, ...lands, ...ramps, ...draws, ...removals, ...wipes, ...fillers, alpha, zulu];
  const roles = new Map([
    [commander.name, []],
    ...ramps.map((entry) => [entry.name, ['ramp']]),
    ...draws.map((entry) => [entry.name, ['draw']]),
    ...removals.map((entry) => [entry.name, ['removal']]),
    ...wipes.map((entry) => [entry.name, ['wipes']]),
    ...[...fillers, alpha, zulu].map((entry) => [entry.name, []]),
    ...lands.map((entry) => [entry.name, []]),
  ]);
  const review = { reviewer: 'Commander cards test', date: '2026-11-16', cards: Object.fromEntries(roles) };
  const keep = [...lands, ...ramps, ...draws, ...removals, ...wipes, ...fillers].map((entry) => entry.name);
  return { commander, lands, ramps, draws, removals, wipes, fillers, alpha, zulu, cards, review, keep };
}

function builderRequest(world, overrides = {}) {
  return {
    intent: 'build',
    commanders: [world.commander.name],
    pool: { kind: 'any' },
    variants: 1,
    themes: { preferred: [] },
    seed: 7,
    keep: world.keep,
    ...overrides,
  };
}

function writtenStore(commander, names) {
  return { source: 'test', byName: new Map([[normalizeName(commander), names]]) };
}

function suggestionsWorld() {
  const cards = [];
  const review = { reviewer: 'Commander cards test', date: '2026-11-16', cards: {} };
  const add = (name, facts = {}) => {
    const entry = {
      oracle_id: `commander-cards-suggest-${name}`,
      name,
      mana_cost: '{1}',
      cmc: 1,
      type_line: 'Artifact',
      oracle_text: '',
      produced_mana: null,
      color_identity: [],
      legalities: { commander: 'legal' },
      game_changer: false,
      prices: { usd: '1.00' },
      ...facts,
    };
    cards.push(entry);
    return entry;
  };
  add('Written Suggest Commander', {
    mana_cost: '{2}{W}', cmc: 3, type_line: 'Legendary Creature — Human Soldier',
    oracle_text: 'Flying', color_identity: ['W'],
  });
  review.cards['Written Suggest Commander'] = [];
  add('Plains', {
    mana_cost: null, cmc: 0, type_line: 'Basic Land — Plains', oracle_text: '({T}: Add {W}.)',
    color_identity: ['W'], produced_mana: ['W'], prices: { usd: '0.10' },
  });
  const main = [];
  for (let index = 0; index < 14; index += 1) {
    const name = `Ramp ${index}`;
    add(name, { type_line: 'Artifact', oracle_text: '{T}: Add {W}.' });
    review.cards[name] = ['ramp'];
    main.push(name);
  }
  for (let index = 0; index < 11; index += 1) {
    const name = `Draw ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Draw a card.', color_identity: ['W'] });
    review.cards[name] = ['draw'];
    main.push(name);
  }
  for (let index = 0; index < 6; index += 1) {
    const name = `Removal ${index}`;
    add(name, { type_line: 'Instant', oracle_text: 'Exile target creature.', color_identity: ['W'] });
    review.cards[name] = ['removal'];
    main.push(name);
  }
  for (let index = 0; index < 2; index += 1) {
    const name = `Wipe ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Destroy all creatures.', color_identity: ['W'], cmc: 4, mana_cost: '{3}{W}' });
    review.cards[name] = ['wipes'];
    main.push(name);
  }
  add('Vanilla Test', { mana_cost: '{1}{W}', cmc: 2, type_line: 'Creature — Human', color_identity: ['W'] });
  review.cards['Vanilla Test'] = [];
  main.push('Vanilla Test');
  for (let index = 0; index < 28; index += 1) {
    const name = `Filler ${index}`;
    add(name, { mana_cost: '{4}{W}', cmc: 5, type_line: 'Creature — Human', color_identity: ['W'] });
    review.cards[name] = [];
    main.push(name);
  }
  const deckLines = [
    'Commander', '1 Written Suggest Commander', 'Deck',
    ...main.map((name) => `1 ${name}`),
    ...Array.from({ length: 99 - main.length }, () => '1 Plains'),
  ];
  const deck = resolveDeck(parseDeckText(deckLines.join('\n')), cards);
  for (const name of ['Written Buy Listed', 'Written Buy Unlisted']) {
    const entry = add(name, { oracle_text: '{T}: Add {W}{W}.', color_identity: ['W'], prices: { usd: '1.00' } });
    entry.edhrec_rank = 5000;
    review.cards[name] = ['ramp'];
  }
  return { cards, review, deck, pool: { matched: [], basics: [], unmatched: [], tokens: [] } };
}

test('the shipped written card lists load with their source', () => {
  const store = loadCommanderCards();
  assert.equal(loadCommanderCards(COMMANDER_CARDS_FILE), store);
  assert.equal(store.byName.size, 3376);
  assert.match(store.source, /AI model/);
  const cards = store.byName.get(normalizeName('Bruvac the Grandiloquent'));
  assert.ok(Array.isArray(cards) && cards.length > 0);
  assert.equal(cards[0], 'Maddening Cacophony');
});

test('malformed written card lists throw with the file name and a missing file is empty', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'commander-cards-'));
  try {
    const missing = loadCommanderCards(path.join(dir, 'missing.json'));
    assert.equal(missing.source, '');
    assert.equal(missing.byName.size, 0);

    const cases = [
      ['{', /not valid JSON/],
      [JSON.stringify({ schema_version: 2, source: 'test', lists: {} }), /schema_version must be 1/],
      [JSON.stringify({ schema_version: 1, lists: {} }), /source must be text/],
      [JSON.stringify({ schema_version: 1, source: 'test', lists: [] }), /"lists" must be an object/],
      [JSON.stringify({ schema_version: 1, source: 'test', lists: { Commander: 'not a list' } }), /array of non-empty card names/],
      [JSON.stringify({ schema_version: 1, source: 'test', lists: { Commander: ['Card', 3] } }), /array of non-empty card names/],
      [JSON.stringify({ schema_version: 1, source: 'test', lists: { Commander: ['Card', '  '] } }), /array of non-empty card names/],
    ];
    for (const [index, [contents, pattern]] of cases.entries()) {
      const file = path.join(dir, `bad-${index}.json`);
      await writeFile(file, contents, 'utf8');
      assert.throws(() => loadCommanderCards(file), (error) => pattern.test(error.message) && error.message.includes(file));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writtenDecks gives nested 40, 60 and all lists only for one known commander', () => {
  const names = Array.from({ length: 80 }, (_, index) => `Written Card ${index + 1}`);
  const store = writtenStore('Test Commander', names);
  const decks = writtenDecks(store, ['Test Commander']);
  assert.equal(decks.length, 3);
  assert.deepEqual(decks.map((deck) => deck.cards.length), [40, 60, 80]);
  for (const deck of decks) {
    assert.equal(deck.source, 'written');
    assert.equal(deck.name, 'Test Commander');
    assert.deepEqual(deck.commanders, ['Test Commander']);
    assert.ok(deck.cards.every((entry) => entry.quantity === 1));
  }
  assert.equal(decks[0].cards.at(-1).name, 'Written Card 40');
  assert.equal(decks[1].cards.at(-1).name, 'Written Card 60');
  assert.equal(decks[2].cards.at(-1).name, 'Written Card 80');
  assert.deepEqual(writtenDecks(store, ['Test Commander', 'Other Commander']), []);
  assert.deepEqual(writtenDecks(store, ['Unknown Commander']), []);
  assert.deepEqual(writtenDecks(null, ['Test Commander']), []);
});

test('builder puts a listed card above an equal unlisted one and reports the written list', () => {
  const world = builderWorld();
  const request = builderRequest(world);
  const baseline = buildDecks(request, { cards: world.cards, review: world.review, maxEvaluations: 0 }).variants[0];
  const baselineNames = baseline.deck.main.map((entry) => entry.card.name);
  assert.ok(baselineNames.includes('Alpha Equal'), 'the baseline tie-break picks the unlisted card');
  assert.ok(!baselineNames.includes('Zulu Listed'));

  const store = writtenStore(world.commander.name, [
    'Zulu Listed',
    ...Array.from({ length: 60 }, (_, index) => `Unused Written ${index + 1}`),
  ]);
  const listed = buildDecks(request, {
    cards: world.cards,
    review: world.review,
    commanderCards: store,
    maxEvaluations: 0,
  }).variants[0];
  const listedNames = listed.deck.main.map((entry) => entry.card.name);
  assert.ok(listedNames.includes('Zulu Listed'));
  assert.ok(!listedNames.includes('Alpha Equal'));
  assert.equal(listed.total, 100);
  assert.equal(listed.scoring.reference_decks, 0);
  assert.equal(listed.scoring.written_list, true);
  assert.ok(listed.scoring.added.some((entry) => entry.name === 'Zulu Listed' && entry.inclusion === 1));
  assert.equal(baseline.scoring.reference_decks, 0);
  assert.equal(baseline.scoring.written_list, false);
});

test('builder ignores the written list when a real deck is on file', () => {
  const world = builderWorld();
  const request = builderRequest(world);
  const refs = {
    fetched_at: '2026-11-16T12:00:00Z',
    decks: [{ source: 'test', commanders: [world.commander.name], cards: [{ name: 'Alpha Equal', quantity: 1 }] }],
  };
  const withoutCards = buildDecks(request, { cards: world.cards, review: world.review, refs, maxEvaluations: 0 }).variants[0];
  const withCards = buildDecks(request, {
    cards: world.cards,
    review: world.review,
    refs,
    commanderCards: writtenStore(world.commander.name, [
      'Zulu Listed',
      ...Array.from({ length: 60 }, (_, index) => `Unused Written ${index + 1}`),
    ]),
    maxEvaluations: 0,
  }).variants[0];
  assert.equal(withCards.deck_text, withoutCards.deck_text);
  assert.equal(withCards.scoring.reference_decks, 1);
  assert.equal(withCards.scoring.written_list, false);
});

test('a precon-only commander counts both its precon cards and its written-list cards', () => {
  const world = builderWorld();
  const refs = {
    fetched_at: '2026-11-16T12:00:00Z',
    decks: [{ source: 'precons', name: 'Test Precon', commanders: [world.commander.name], cards: [{ name: 'Alpha Equal', quantity: 1 }] }],
  };
  const store = writtenStore(world.commander.name, [
    'Zulu Listed',
    ...Array.from({ length: 60 }, (_, index) => `Unused Written ${index + 1}`),
  ]);
  const variant = buildDecks({ ...builderRequest(world), keep: world.keep.slice(0, -2) }, {
    cards: world.cards,
    review: world.review,
    refs,
    commanderCards: store,
    maxEvaluations: 0,
  }).variants[0];
  const names = variant.deck.main.map((entry) => entry.card.name);
  assert.equal(variant.total, 100);
  assert.equal(variant.scoring.reference_decks, 1);
  assert.equal(variant.scoring.written_list, true);
  assert.ok(names.includes('Alpha Equal'), 'the precon card counts');
  assert.ok(names.includes('Zulu Listed'), 'the written-list card counts');
  const alpha = variant.scoring.added.find((entry) => entry.name === 'Alpha Equal');
  const zulu = variant.scoring.added.find((entry) => entry.name === 'Zulu Listed');
  assert.ok(alpha && alpha.inclusion > 0);
  assert.ok(zulu && zulu.inclusion > 0);
});

test('a player reference deck keeps the written list off, with or without a precon beside it', () => {
  const world = builderWorld();
  const request = builderRequest(world);
  const store = writtenStore(world.commander.name, [
    'Zulu Listed',
    ...Array.from({ length: 60 }, (_, index) => `Unused Written ${index + 1}`),
  ]);
  const player = {
    source: 'pfirpfel', name: 'Player deck', commanders: [world.commander.name],
    cards: [{ name: 'Alpha Equal', quantity: 1 }],
  };
  const precon = {
    source: 'forge-precons', name: 'Official precon', commanders: [world.commander.name],
    cards: [{ name: 'Fixed Filler 1', quantity: 1 }],
  };
  const cases = [
    { label: 'player deck only', decks: [player], real: 1 },
    { label: 'player deck beside a precon', decks: [player, precon], real: 2 },
    { label: 'player deck merged into a precon', decks: [{ ...precon, provenance: ['forge-precons', 'pfirpfel'] }], real: 1 },
    { label: 'archidekt player deck', decks: [{ ...player, source: 'archidekt' }], real: 1 },
  ];
  for (const entry of cases) {
    const refs = { fetched_at: '2026-11-16T12:00:00Z', decks: entry.decks };
    const withoutStore = buildDecks(request, { cards: world.cards, review: world.review, refs, maxEvaluations: 0 }).variants[0];
    const withStore = buildDecks(request, {
      cards: world.cards,
      review: world.review,
      refs,
      commanderCards: store,
      maxEvaluations: 0,
    }).variants[0];
    assert.equal(withStore.deck_text, withoutStore.deck_text, entry.label);
    assert.equal(withStore.scoring.reference_decks, entry.real, entry.label);
    assert.equal(withStore.scoring.written_list, false, entry.label);
  }
});

test('a precon-only commander with no written list matches a build without a store', () => {
  const world = builderWorld();
  const request = builderRequest(world);
  const precon = { source: 'precons', name: 'Test Precon', commanders: [world.commander.name], cards: [{ name: 'Zulu Listed', quantity: 1 }] };
  const refs = { fetched_at: '2026-11-16T12:00:00Z', decks: [precon] };
  const emptyStore = { source: '', byName: new Map(), manaLimits: new Map() };
  const chosen = referenceDecksFor([precon], emptyStore, [world.commander.name]);
  assert.deepEqual(chosen.written, []);
  assert.equal(chosen.decks.length, 1);
  assert.equal(chosen.decks[0], precon);
  const withoutStore = buildDecks(request, { cards: world.cards, review: world.review, refs, maxEvaluations: 0 }).variants[0];
  const withEmptyStore = buildDecks(request, {
    cards: world.cards,
    review: world.review,
    refs,
    commanderCards: emptyStore,
    maxEvaluations: 0,
  }).variants[0];
  assert.equal(withEmptyStore.deck_text, withoutStore.deck_text);
  assert.equal(withEmptyStore.scoring.reference_decks, 1);
  assert.equal(withEmptyStore.scoring.written_list, false);
  const names = withEmptyStore.deck.main.map((entry) => entry.card.name);
  assert.ok(names.includes('Zulu Listed'), 'the precon card is counted');
  assert.ok(!names.includes('Alpha Equal'));
});

test('a written list with unknown, off-colour and unusable land names still builds a complete legal deck', () => {
  const world = builderWorld();
  const offColour = card('Blue Written Spell', {
    type: 'Sorcery', cost: '{U}', cmc: 1, text: 'Draw two cards.', colors: ['U'], identity: ['U'],
  });
  const unusableLand = land('Blue Written Land', ['U'], { identity: ['U'] });
  const cards = [...world.cards, offColour, unusableLand];
  const review = { ...world.review, cards: { ...world.review.cards, [offColour.name]: [], [unusableLand.name]: [] } };
  const store = writtenStore(world.commander.name, ['No Such Written Card', offColour.name, unusableLand.name, 'Zulu Listed']);
  const variant = buildDecks(builderRequest(world, { keep: undefined }), {
    cards,
    review,
    commanderCards: store,
    maxEvaluations: 0,
  }).variants[0];
  const names = variant.deck.main.map((entry) => entry.card.name);
  assert.notEqual(variant.status, 'incomplete', JSON.stringify([variant.shortfalls, variant.open]));
  assert.equal(variant.total, 100);
  assert.equal(variant.scoring.reference_decks, 0);
  assert.equal(variant.scoring.written_list, true);
  assert.equal(validateDeck(variant.deck).failed, 0);
  assert.equal(validateDeck(variant.deck).unknown, 0);
  assert.ok(!names.includes('No Such Written Card'));
  assert.ok(!names.includes(offColour.name));
  assert.ok(!names.includes(unusableLand.name));
});

test('suggestions use written-list wording and fields instead of reference decks', () => {
  const world = suggestionsWorld();
  const store = writtenStore('Written Suggest Commander', ['Filler 5', 'Written Buy Listed']);

  const cuts = buildCutSuggestions({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    commanderCards: store,
    limit: 100,
  });
  assert.ok(cuts.cuts.every((cut) => cut.strength.reference_decks === 0 && cut.strength.written_list === true));
  const listedCut = cuts.cuts.find((cut) => cut.name === 'Filler 5');
  const unlistedCut = cuts.cuts.find((cut) => cut.name === 'Filler 6');
  assert.ok(listedCut && unlistedCut);
  assert.match(listedCut.reason, /on the written list for this commander/);
  assert.match(unlistedCut.reason, /not on the written list for this commander/);
  assert.doesNotMatch(JSON.stringify(cuts), /reference decks/i);

  const buys = buildBuySuggestions({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    commanderCards: store,
    pool: world.pool,
    limit: 50,
  });
  assert.ok(buys.buys.every((buy) => buy.strength.reference_decks === 0 && buy.strength.written_list === true));
  const listedBuy = buys.buys.find((buy) => buy.name === 'Written Buy Listed');
  const unlistedBuy = buys.buys.find((buy) => buy.name === 'Written Buy Unlisted');
  assert.ok(listedBuy && unlistedBuy);
  assert.match(listedBuy.reason, /on the written list for this commander/);
  assert.match(unlistedBuy.reason, /not on the written list for this commander/);
  assert.doesNotMatch(JSON.stringify(buys), /reference decks/i);
});

test('suggestions use mixed precon and written-list wording', () => {
  const world = suggestionsWorld();
  const store = writtenStore('Written Suggest Commander', ['Filler 5', 'Written Buy Listed']);
  const refs = {
    fetched_at: '2026-11-16T12:00:00Z',
    decks: [{ source: 'precons', name: 'Test Precon', commanders: ['Written Suggest Commander'], cards: [{ name: 'Filler 0', quantity: 1 }] }],
  };
  const listed = 'in the official precon or on the written list for this commander';
  const unlisted = 'not in the official precon or on the written list for this commander';

  const cuts = buildCutSuggestions({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    refs,
    commanderCards: store,
    limit: 100,
  });
  assert.ok(cuts.cuts.every((cut) => cut.strength.reference_decks === 1 && cut.strength.written_list === true));
  const listedCut = cuts.cuts.find((cut) => cut.name === 'Filler 5');
  const unlistedCut = cuts.cuts.find((cut) => cut.name === 'Filler 6');
  assert.ok(listedCut && unlistedCut);
  assert.ok(listedCut.reason.includes(`, ${listed}`));
  assert.ok(unlistedCut.reason.includes(`, ${unlisted}`));

  const buys = buildBuySuggestions({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    refs,
    commanderCards: store,
    pool: world.pool,
    limit: 50,
  });
  assert.ok(buys.buys.every((buy) => buy.strength.reference_decks === 1 && buy.strength.written_list === true));
  const listedBuy = buys.buys.find((buy) => buy.name === 'Written Buy Listed');
  const unlistedBuy = buys.buys.find((buy) => buy.name === 'Written Buy Unlisted');
  assert.ok(listedBuy && unlistedBuy);
  assert.ok(listedBuy.reason.includes(`, ${listed}`));
  assert.ok(unlistedBuy.reason.includes(`, ${unlisted}`));
});

test('malformed mana limits throw and a file without mana_limits gives an empty map', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'commander-cards-limits-'));
  try {
    const base = { schema_version: 1, source: 'test', lists: { Commander: ['Card'] } };
    const cases = [
      [{ ...base, mana_limits: [] }, /"mana_limits" must be an object/],
      [{ ...base, mana_limits: { Other: 4.2 } }, /mana_limits commander Other has no list/],
      [{ ...base, mana_limits: { Commander: '4.2' } }, /finite number above 3.52/],
      [{ ...base, mana_limits: { Commander: 3.4 } }, /finite number above 3.52/],
    ];
    for (const [index, [data, pattern]] of cases.entries()) {
      const file = path.join(dir, `limit-bad-${index}.json`);
      await writeFile(file, JSON.stringify(data), 'utf8');
      assert.throws(() => loadCommanderCards(file), (error) => pattern.test(error.message) && error.message.includes(file));
    }
    const plainFile = path.join(dir, 'plain.json');
    await writeFile(plainFile, JSON.stringify(base), 'utf8');
    assert.equal(loadCommanderCards(plainFile).manaLimits.size, 0);
    assert.equal(loadCommanderCards(path.join(dir, 'missing.json')).manaLimits.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manaLimitFor returns the limit only for exactly one mapped commander', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'commander-cards-limit-for-'));
  try {
    const file = path.join(dir, 'limits.json');
    await writeFile(file, JSON.stringify({
      schema_version: 1,
      source: 'test',
      lists: { Commander: ['Card'], Other: ['Card'] },
      mana_limits: { Commander: 4.2 },
    }), 'utf8');
    const store = loadCommanderCards(file);
    assert.equal(store.manaLimits.get(normalizeName('Commander')), 4.2);
    assert.equal(manaLimitFor(store, ['Commander']), 4.2);
    assert.equal(manaLimitFor(store, [{ name: 'Commander' }]), 4.2);
    assert.equal(manaLimitFor(store, ['Other']), null);
    assert.equal(manaLimitFor(store, ['Commander', 'Other']), null);
    assert.equal(manaLimitFor(null, ['Commander']), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shipped mana_limits match the recomputed first-60 averages', { skip: !existsSync(path.join(ROOT, 'data', 'cards.json')) && 'needs data/cards.json' }, async () => {
  const cards = await loadCards(path.join(ROOT, 'data'));
  const index = createNameIndex(cards);
  const resolve = (name) => resolveName(index, name).card;
  const data = JSON.parse(readFileSync(COMMANDER_CARDS_FILE, 'utf8'));
  const expected = new Map();
  for (const [commander, list] of Object.entries(data.lists)) {
    const cmd = resolve(commander);
    assert.ok(cmd, commander);
    const cmcs = list.slice(0, 60).map(resolve).filter((card) => card && !isLand(card) && typeof card.cmc === 'number').map((card) => card.cmc);
    assert.ok(cmcs.length > 0, commander);
    const average = cmcs.reduce((sum, cmc) => sum + cmc, 0) / cmcs.length;
    if ((cmd.color_identity.includes('G') || cmd.color_identity.length === 0) && average > 3.6) expected.set(commander, average);
  }
  const limits = data.mana_limits ?? {};
  assert.deepEqual(Object.keys(limits).sort(), [...expected.keys()].sort());
  for (const [commander, average] of expected) {
    assert.ok(Math.abs(limits[commander] - average) < 0.0001, `${commander}: ${limits[commander]} vs ${average}`);
  }
  const store = loadCommanderCards();
  assert.deepEqual([...store.manaLimits.keys()].sort(), [...expected.keys()].map(normalizeName).sort());
});
