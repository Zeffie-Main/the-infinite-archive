import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck, prepareSimulationDeck, assessSimulationFaces } from '../lib/sim.mjs';

// Oracle text below is quoted from the card data (node kit.mjs card "<name>"), 2026-11-16 snapshot.
const PREPARED = "This creature enters prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)";
const RAMPANT_GROWTH = 'Search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.';
const forest = { name: 'Forest', type_line: 'Basic Land — Forest', cmc: 0, mana_cost: null, produced_mana: ['G'], oracle_text: '{T}: Add {G}.' };
const studious = {
  oracle_id: 'prepare-studious',
  name: 'Studious First-Year // Rampant Growth',
  layout: 'prepare',
  mana_cost: '{G} // {1}{G}',
  cmc: 1,
  type_line: 'Creature — Bear Wizard // Sorcery',
  oracle_text: `${PREPARED}\n//\n${RAMPANT_GROWTH}`,
  faces: [
    { name: 'Studious First-Year', mana_cost: '{G}', type_line: 'Creature — Bear Wizard', oracle_text: PREPARED },
    { name: 'Rampant Growth', mana_cost: '{1}{G}', type_line: 'Sorcery', oracle_text: RAMPANT_GROWTH },
  ],
};
// Mechanism fixture, not a printed card: zero cost so one game can enter enough copies to reach the copy budget.
const budgetCard = {
  oracle_id: 'prepare-budget-fixture',
  name: 'Test Copy Budget Hoarder // Test Copy Budget Cache',
  layout: 'prepare',
  mana_cost: '{0} // {0}',
  cmc: 0,
  type_line: 'Creature — Test // Sorcery',
  oracle_text: `${PREPARED}\n//\n${RAMPANT_GROWTH}`,
  faces: [
    { name: 'Test Copy Budget Hoarder', mana_cost: '{0}', type_line: 'Creature — Test', oracle_text: PREPARED },
    { name: 'Test Copy Budget Cache', mana_cost: '{0}', type_line: 'Sorcery', oracle_text: RAMPANT_GROWTH },
  ],
};
const deck = (card, quantity = 1, lands = 20) => {
  const main = [{ card: forest, quantity: lands }, { card, quantity }];
  return { main, entries: main, commanders: [], unknown: [] };
};
const run = (card, opts = {}, quantity = 1, lands = 20) => simulateDeck(deck(card, quantity, lands),
  { games: 1, seed: 1, turns: 8, keepRule: () => true, cardCastability: true, ...opts });
const row = result => result.cardCastability.cards.find(card => card.name === 'Studious First-Year // Rampant Growth');
const faces = (result, turn) => row(result).byTurn[turn].faces;

test('a verified prepare card projects its creature front and one printed spell back', () => {
  const prepared = prepareSimulationDeck(deck(studious));
  const view = prepared.deck.main[1].card;
  assert.deepEqual([view.face_name, view.mana_cost, view.cmc, view.type_line], ['Studious First-Year', '{G}', 1, 'Creature — Bear Wizard']);
  assert.deepEqual([view.prepare.face_name, view.prepare.mana_cost, view.prepare.cmc, view.prepare.type_line],
    ['Rampant Growth', '{1}{G}', 2, 'Sorcery']);
  assert.deepEqual(prepared.modelProjection.prepares.map(({ front_name, spell_name, spell_mana_cost }) => [front_name, spell_name, spell_mana_cost]),
    [['Studious First-Year', 'Rampant Growth', '{1}{G}']]);
  assert.match(prepared.modelProjection.prepare_policy, /ephemeral copy/);
  assert.match(prepared.modelProjection.prepare_policy, /physical card stays on the battlefield/);
  assert.equal(prepared.modelProjection.skipped.length, 0);
  assert.equal(studious.mana_cost, '{G} // {1}{G}', 'the source card is not mutated');
  assert.equal(assessSimulationFaces(deck(studious)).limits.length, 0);
  assert.ok(run(studious).approximations.some(line => /verified prepare cards/.test(line) && /copy budget/.test(line)));
});

test('the prepared creature offers one spell copy at its printed cost, and casting it unprepares the creature', () => {
  const r = run(studious);
  assert.deepEqual(faces(r, 1), ['Studious First-Year'], 'the physical card is the creature in hand');
  assert.deepEqual(faces(r, 2), ['Rampant Growth'], 'the exiled copy is offered at {1}{G}');
  for (const turn of [3, 4, 5, 6, 7, 8]) assert.deepEqual(faces(r, turn), [], `no second copy on turn ${turn}`);
  assert.equal(r.manaAvailable[2].median, 2, 'the copy is not payable at one mana');
  assert.equal(r.manaAvailable[3].median, 4, 'two lands plus one Rampant Growth basic, once');
  assert.equal(r.manaAvailable[8].median, 9, 'eight lands plus one fetched basic');
  assert.ok(r.cardCastability.limits.some(line => /prepare spell copies/.test(line)));
});

test('a second entry creates a new independent prepared state without duplicating the physical card', () => {
  const r = run(studious, { seed: 4 }, 2);
  assert.deepEqual(faces(r, 1), ['Studious First-Year']);
  assert.deepEqual(faces(r, 2), ['Studious First-Year', 'Rampant Growth'], 'the first entry makes its own copy');
  assert.deepEqual(faces(r, 3), ['Studious First-Year'], 'the second creature enters after the first copy is spent');
  assert.deepEqual(faces(r, 4), ['Rampant Growth'], 'the second entry makes a new copy');
  assert.deepEqual(faces(r, 5), [], 'both copies are gone; no third copy appears');
  assert.equal(r.manaAvailable[8].median, 10, 'two entries, two fetched basics, never four');
});

test('incomplete prepare faces stay unsupported with a named limit', () => {
  const noCost = { ...studious, faces: [studious.faces[0], { ...studious.faces[1], mana_cost: '' }] };
  const noEnterRow = { ...studious, faces: [{ ...studious.faces[0], oracle_text: 'Flying' }, studious.faces[1]] };
  const oneFace = { ...studious, faces: [studious.faces[0]] };
  const backNotSpell = { ...studious, faces: [studious.faces[0], { ...studious.faces[1], type_line: 'Creature — Bear' }] };
  for (const card of [noCost, noEnterRow, oneFace, backNotSpell]) {
    const prepared = prepareSimulationDeck(deck(card));
    assert.equal(prepared.modelProjection.prepares, undefined, card.name);
    assert.equal(prepared.modelProjection.skipped[0].reason, 'prepare_face_unverified');
    const limits = assessSimulationFaces(deck(card)).limits;
    assert.deepEqual(limits.map(limit => limit.kind), ['prepare_face_unverified'], card.name);
    assert.equal(row(run(card)).status, 'unsupported');
  }
});

test('the per-game copy budget fails explicitly instead of truncating copies', () => {
  const card = budgetCard;
  assert.equal(prepareSimulationDeck(deck(card)).modelProjection.prepares.length, 1);
  assert.throws(() => simulateDeck(deck(card, 101, 20), { games: 1, seed: 0, turns: 200, keepRule: () => true }),
    /goldfish copy budget exceeded/);
});

test('a deck with no prepare cards gains no keys, lines or limits', () => {
  const plain = { name: 'Plain Rock', oracle_id: 'rock', type_line: 'Artifact', mana_cost: '{2}', cmc: 2, oracle_text: '{T}: Add {G}.', produced_mana: ['G'] };
  const r = run(plain);
  assert.equal(r.modelProjection.prepares, undefined);
  assert.equal(r.modelProjection.prepare_policy, undefined);
  assert.ok(!JSON.stringify(r.approximations).includes('prepare'));
  assert.ok(!JSON.stringify(r.cardCastability.limits).includes('prepare'));
});

// Real trigger-prepared cards whose trigger the goldfish reaches (#560). Face facts below are
// quoted from the card data (node kit.mjs card "<name>"), 2026-11-18 snapshot.
const TRIGGER_PREPARED = [
  {
    name: "Inspired Skypainter // Maestro's Gift",
    trigger: 'enters',
    triggerText: 'When this creature enters and whenever one or more creature tokens you control deal combat damage to a player, this creature becomes prepared.',
    front: { name: 'Inspired Skypainter', mana_cost: '{U}{R}', type_line: 'Creature — Lizard Wizard',
      oracle_text: "Flying\nWhen this creature enters and whenever one or more creature tokens you control deal combat damage to a player, this creature becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: "Maestro's Gift", mana_cost: '{3}{U}{R}', type_line: 'Sorcery',
      oracle_text: "Create a token that's a copy of target creature you control. That token gains haste until end of turn." },
  },
  {
    name: 'Tam, Observant Sequencer // Deep Sight',
    trigger: 'landfall',
    triggerText: 'Landfall — Whenever a land you control enters, Tam becomes prepared.',
    front: { name: 'Tam, Observant Sequencer', mana_cost: '{2}{G}{U}', type_line: 'Legendary Creature — Gorgon Wizard',
      oracle_text: "Landfall — Whenever a land you control enters, Tam becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Deep Sight', mana_cost: '{G}{U}', type_line: 'Sorcery', oracle_text: 'You draw a card and gain 1 life.' },
  },
  {
    name: 'Scathing Shadelock // Venomous Words',
    trigger: 'first_main',
    triggerText: 'At the beginning of your first main phase, this creature becomes prepared.',
    front: { name: 'Scathing Shadelock', mana_cost: '{4}{B}', type_line: 'Creature — Snake Warlock',
      oracle_text: "At the beginning of your first main phase, this creature becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Venomous Words', mana_cost: '{B}', type_line: 'Sorcery',
      oracle_text: 'Target creature you control gets +2/+0 and gains deathtouch until end of turn.' },
  },
  {
    name: 'Paradox Shaper // Omit Variables',
    trigger: 'upkeep',
    triggerText: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared.",
    front: { name: 'Paradox Shaper', mana_cost: '{1}{U/B}', type_line: 'Creature — Octopus Wizard',
      oracle_text: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared.\n{2}: Put target card from your graveyard on the bottom of your library." },
    back: { name: 'Omit Variables', mana_cost: '{U/B}', type_line: 'Sorcery',
      oracle_text: 'Mill three cards. (Put the top three cards of your library into your graveyard.)' },
  },
  {
    name: 'Stingerquill Voxmancer // Vicious Verse',
    trigger: 'upkeep',
    triggerText: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared.",
    front: { name: 'Stingerquill Voxmancer', mana_cost: '{B/R}', type_line: 'Creature — Goblin Sorcerer',
      oracle_text: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Vicious Verse', mana_cost: '{B/R}', type_line: 'Sorcery',
      oracle_text: 'Vicious Verse deals 1 damage to target opponent.' },
  },
  {
    name: 'Woodwork Prodigy // Soul Tether',
    trigger: 'upkeep',
    triggerText: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared.",
    front: { name: 'Woodwork Prodigy', mana_cost: '{2}{R/G}', type_line: 'Creature — Cat Druid',
      oracle_text: "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Soul Tether', mana_cost: '{2}{R/G}', type_line: 'Sorcery',
      oracle_text: 'Create a Heartwood token. (It\'s a red and green artifact with "{T}: Add {R} or {G}.")' },
  },
  {
    name: 'Abigale, Poet Laureate // Heroic Stanza',
    trigger: 'cast_creature',
    triggerText: 'Whenever you cast a creature spell, Abigale becomes prepared.',
    front: { name: 'Abigale, Poet Laureate', mana_cost: '{1}{W}{B}', type_line: 'Legendary Creature — Bird Bard',
      oracle_text: "Flying\nWhenever you cast a creature spell, Abigale becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Heroic Stanza', mana_cost: '{1}{W/B}', type_line: 'Sorcery',
      oracle_text: 'Put a +1/+1 counter on target creature.' },
  },
  {
    name: 'Emeritus of Conflict // Lightning Bolt',
    trigger: 'third_spell',
    triggerText: 'Whenever you cast your third spell each turn, this creature becomes prepared.',
    front: { name: 'Emeritus of Conflict', mana_cost: '{1}{R}', type_line: 'Creature — Human Wizard',
      oracle_text: "First strike\nWhenever you cast your third spell each turn, this creature becomes prepared. (While it's prepared, you may cast a copy of its spell. Doing so unprepares it.)" },
    back: { name: 'Lightning Bolt', mana_cost: '{R}', type_line: 'Instant', oracle_text: 'Lightning Bolt deals 3 damage to any target.' },
  },
  {
    name: 'Dirgur Focusmage // Braingeyser',
    trigger: 'cast_instant_sorcery_mv5',
    triggerText: 'Whenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared.',
    front: { name: 'Dirgur Focusmage', mana_cost: '{2}{U}', type_line: 'Creature — Djinn Monk',
      oracle_text: 'Instant and sorcery spells you cast cost {1} less to cast.\nWhenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared.' },
    back: { name: 'Braingeyser', mana_cost: '{X}{U}{U}', type_line: 'Sorcery', oracle_text: 'Target player draws X cards.' },
  },
];

const prepareCard = ({ name, front, back }) => ({
  oracle_id: `prepare-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
  name,
  layout: 'prepare',
  mana_cost: `${front.mana_cost} // ${back.mana_cost}`,
  type_line: `${front.type_line} // ${back.type_line}`,
  oracle_text: `${front.oracle_text}\n//\n${back.oracle_text}`,
  faces: [front, back],
});

test('each goldfish-reached trigger-prepared card quotes its real trigger and is modelled', () => {
  for (const entry of TRIGGER_PREPARED) {
    const card = prepareCard(entry);
    const prepared = prepareSimulationDeck(deck(card));
    assert.equal(prepared.modelProjection.skipped.length, 0, entry.name);
    assert.equal(prepared.modelProjection.prepares.length, 1, entry.name);
    assert.equal(prepared.modelProjection.prepares[0].trigger, entry.trigger, entry.name);
    assert.equal(prepared.modelProjection.prepares[0].spell_name, entry.back.name, entry.name);
    assert.ok(entry.front.oracle_text.includes(entry.triggerText), `${entry.name} quotes its real trigger`);
    const extraClause = /and whenever/.test(entry.triggerText) ? 1 : 0;
    assert.equal(assessSimulationFaces(deck(card)).limits.length, extraClause, entry.name);
  }
  assert.match(prepareSimulationDeck(deck(prepareCard(TRIGGER_PREPARED[0]))).modelProjection.prepare_policy, /reviewed trigger/);
});

test('a modelled prepare line with a second unmodelled clause keeps its copy and names the limit', () => {
  // Inspired Skypainter-shaped: the enters half is modelled, the combat-damage half is not.
  const card = triggerFixture('Enters And Combat', 'When this creature enters and whenever one or more creature tokens you control deal combat damage to a player, this creature becomes prepared.');
  const prepared = prepareSimulationDeck(sevenCards([{ card, quantity: 1 }]));
  assert.equal(prepared.modelProjection.skipped.length, 0);
  assert.equal(prepared.modelProjection.prepares[0].trigger, 'enters');
  assert.deepEqual(prepared.modelProjection.prepare_limits.map(({ name, reason }) => [name, /also needs combat/.test(reason)]), [[card.name, true]]);
  const limits = assessSimulationFaces(sevenCards([{ card, quantity: 1 }])).limits;
  assert.deepEqual(limits.map(limit => limit.kind), ['prepare_clause_unverified']);
  assert.match(limits[0].reason, /also needs combat/);
  const r = runSmall([{ card, quantity: 1 }, { card: forest, quantity: 6 }]);
  assert.match(r.unknownCards[0].reason, /^prepare trigger also needs combat/);
  assertSmallCopy(r, card.name, 2, 'the enters copy still happens');

  // The real card carries the same shape and still keeps its enters trigger.
  const skypainter = prepareCard(TRIGGER_PREPARED[0]);
  const real = prepareSimulationDeck(deck(skypainter));
  assert.equal(real.modelProjection.prepares[0].trigger, 'enters');
  assert.match(real.modelProjection.prepare_limits[0].reason, /creature tokens you control deal combat damage/);
});

test('a modelled prepare line with no second clause adds no prepare limit', () => {
  assert.deepEqual(run(studious).unknownCards, []);
  assert.equal(prepareSimulationDeck(deck(studious)).modelProjection.prepare_limits, undefined);
});

test('other second-clause shapes keep the modelled trigger and name the limit', () => {
  const cases = [
    'When this creature enters or attacks, this creature becomes prepared.',
    'When this creature enters and you gain life, this creature becomes prepared.',
    'When this creature enters, this creature becomes prepared, then draw a card.',
    'When this creature enters; whenever you cast a spell, this creature becomes prepared.',
  ];
  for (const text of cases) {
    const card = triggerFixture('Extra', text);
    const projection = prepareSimulationDeck(sevenCards([{ card, quantity: 1 }])).modelProjection;
    assert.equal(projection.prepares[0].trigger, 'enters', text);
    assert.equal(projection.prepare_limits.length, 1, text);
    assert.match(projection.prepare_limits[0].reason, /^prepare trigger also/, text);
    assert.equal(assessSimulationFaces(sevenCards([{ card, quantity: 1 }])).limits[0].kind, 'prepare_clause_unverified', text);
  }
});

test('or within the modelled instant or sorcery trigger is not another clause', () => {
  const card = triggerFixture('Near Miss', 'Whenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared.');
  assert.equal(prepareSimulationDeck(sevenCards([{ card, quantity: 1 }])).modelProjection.prepare_limits, undefined);
  const named = triggerFixture('Named', 'Test Named Prepared enters prepared.');
  assert.equal(prepareSimulationDeck(sevenCards([{ card: named, quantity: 1 }])).modelProjection.prepare_limits, undefined);
});

// Mechanism fixtures, not printed cards: a real trigger sentence on a test creature whose
// back is Rampant Growth, so the copy is castable and the timing is visible.
const triggerFixture = (label, triggerText, manaCost = '{0}') => prepareCard({
  name: `Test ${label} Prepared // Rampant Growth`,
  front: { name: `Test ${label} Prepared`, mana_cost: manaCost, type_line: 'Creature — Test', oracle_text: triggerText },
  back: { name: 'Rampant Growth', mana_cost: '{1}{G}', type_line: 'Sorcery', oracle_text: RAMPANT_GROWTH },
});
const sevenCards = (entries) => {
  const main = entries;
  return { main, entries: main, commanders: [], unknown: [] };
};
const runSmall = (entries, opts = {}) => simulateDeck(sevenCards(entries),
  { games: 1, seed: 1, turns: 8, keepRule: () => true, cardCastability: true, ...opts });
const smallRow = (result, name) => result.cardCastability.cards.find(card => card.name === name);
const smallFaces = (result, name, turn) => smallRow(result, name).byTurn[turn]?.faces ?? [];
const assertSmallCopy = (result, name, turn, label) => {
  assert.ok(smallFaces(result, name, turn).includes('Rampant Growth'), `${label}: copy offered on turn ${turn}`);
};

test('an upkeep trigger prepares the creature again after its copy is spent', () => {
  const card = triggerFixture('Upkeep', "At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared.");
  const r = runSmall([{ card, quantity: 1 }, { card: forest, quantity: 6 }]);
  assert.deepEqual(smallFaces(r, card.name, 1), ['Test Upkeep Prepared'], 'the card itself is in hand during the first upkeep');
  for (const turn of [2, 3, 4]) assertSmallCopy(r, card.name, turn, 'upkeep');
});

test('a landfall trigger makes a copy whenever a land enters', () => {
  const card = triggerFixture('Landfall', 'Landfall — Whenever a land you control enters, this creature becomes prepared.');
  const r = runSmall([{ card, quantity: 1 }, { card: forest, quantity: 6 }]);
  assert.deepEqual(smallFaces(r, card.name, 1), ['Test Landfall Prepared'], 'the land drop happens before the creature enters');
  for (const turn of [2, 3, 4]) assertSmallCopy(r, card.name, turn, 'landfall');
});

test('a first-main-phase trigger makes one copy on the next first main phase', () => {
  const card = triggerFixture('First Main', 'At the beginning of your first main phase, this creature becomes prepared.');
  const r = runSmall([{ card, quantity: 1 }, { card: forest, quantity: 6 }]);
  assert.deepEqual(smallFaces(r, card.name, 1), ['Test First Main Prepared'], 'the first main phase already passed when the creature entered');
  for (const turn of [2, 3, 4]) assertSmallCopy(r, card.name, turn, 'first main');
});

test('a creature-spell trigger prepares after an existing creature spell, not its own entry', () => {
  const card = triggerFixture('Cast Creature', 'Whenever you cast a creature spell, this creature becomes prepared.');
  const bear = { name: 'Test Two-Mana Bear', oracle_id: 'test-two-mana-bear', type_line: 'Creature — Test', mana_cost: '{2}', cmc: 2, oracle_text: '' };
  const r = runSmall([{ card, quantity: 1 }, { card: bear, quantity: 1 }, { card: forest, quantity: 5 }]);
  assert.deepEqual(smallFaces(r, card.name, 1), ['Test Cast Creature Prepared'], 'the card itself is cast before a second creature');
  assert.deepEqual(smallFaces(r, card.name, 2), [], 'the trigger is created during the spell phase, after this turn\'s ramp cast');
  assertSmallCopy(r, card.name, 3, 'cast creature');
  assert.deepEqual(smallFaces(r, card.name, 4), [], 'the copy was cast and no later creature spell prepares another');
});

test('a third-spell trigger prepares on the third spell of a turn', () => {
  const card = triggerFixture('Third Spell', 'Whenever you cast your third spell each turn, this creature becomes prepared.', '{1}');
  const spell = n => ({ name: `Test Zero-Cost Spell ${n}`, oracle_id: `test-zero-cost-spell-${n}`, type_line: 'Sorcery', mana_cost: '{0}', cmc: 0, oracle_text: '' });
  const r = runSmall([{ card, quantity: 1 }, { card: spell(1), quantity: 1 }, { card: spell(2), quantity: 1 }, { card: spell(3), quantity: 1 }, { card: forest, quantity: 3 }]);
  assert.deepEqual(smallFaces(r, card.name, 1), ['Test Third Spell Prepared'], 'the card itself is the first spell');
  assertSmallCopy(r, card.name, 2, 'third spell');
  assert.deepEqual(smallFaces(r, card.name, 3), [], 'the copy was cast and the turn count resets');
});

test('a five-mana instant-or-sorcery trigger prepares only from a hand cast', () => {
  const card = triggerFixture('Big Spell', 'Whenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared.');
  const big = { name: 'Test Five-Mana Spell', oracle_id: 'test-five-mana-spell', type_line: 'Sorcery', mana_cost: '{5}', cmc: 5, oracle_text: '' };
  const r = runSmall([{ card, quantity: 1 }, { card: big, quantity: 1 }, { card: forest, quantity: 5 }]);
  assert.deepEqual(smallFaces(r, card.name, 5), [], 'the big spell is cast during the spell phase');
  assertSmallCopy(r, card.name, 6, 'big spell');
  assert.deepEqual(smallFaces(r, card.name, 7), [], 'the copy was cast and only one hand cast qualified');
});

test('a trigger the goldfish does not reach stays a named limit and makes no copy', () => {
  const cases = [
    ['combat', 'Whenever this creature attacks, it becomes prepared.', /needs combat/],
    ['opponent', 'Whenever an opponent draws their second card each turn, this creature becomes prepared.', /needs an opponent/],
    ['enters conditional', 'When this creature enters, if an opponent controls more creatures than you, this creature becomes prepared.', /needs an opponent/],
    ['player', 'At the beginning of your upkeep, if a player has one or fewer cards in hand, this creature becomes prepared.', /another player's hidden state/],
    ['life', 'Whenever you gain life for the first time each turn, this creature becomes prepared.', /needs life totals/],
    ['graveyard', 'At the beginning of your upkeep, if there are three or more artifact and/or creature cards in your graveyard, this creature becomes prepared.', /graveyard or library/],
    ['tokens', 'Whenever one or more tokens you control enter, this creature becomes prepared.', /needs tokens entering/],
    ['conjure', 'Whenever you conjure one or more cards, this creature becomes prepared.', /needs conjuring/],
    ['activated', 'Sacrifice an artifact: this creature becomes prepared.', /activated ability/],
    ['end step', 'At the beginning of your end step, if you control eight or more lands, this creature becomes prepared.', /end-step board state/],
    ['unknown', 'Whenever a spell is cast, this creature becomes prepared.', /not modelled/],
  ];
  for (const [label, text, reason] of cases) {
    const card = triggerFixture(label, text);
    const prepared = prepareSimulationDeck(sevenCards([{ card, quantity: 1 }]));
    assert.equal(prepared.modelProjection.prepares, undefined, label);
    assert.equal(prepared.modelProjection.skipped[0].reason, 'prepare_trigger_unverified', label);
    assert.match(prepared.modelProjection.skipped[0].detail, reason, label);
    const limits = assessSimulationFaces(sevenCards([{ card, quantity: 1 }])).limits;
    assert.deepEqual(limits.map(limit => limit.kind), ['prepare_trigger_unverified'], label);
    assert.match(limits[0].reason, reason, label);
    const r = runSmall([{ card, quantity: 1 }, { card: forest, quantity: 6 }]);
    assert.ok(!JSON.stringify(r.approximations).includes('verified prepare cards'), label);
    assert.equal(smallRow(r, card.name).status, 'unsupported', label);
    assert.equal(smallRow(r, card.name).byTurn, null, label);
  }
});
