import test from 'node:test';
import assert from 'node:assert/strict';
import { parseManaCost, payCost, simulateDeck } from '../lib/sim.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

const card = { oracle_id: 'synthetic-compound', name: 'Synthetic Joined Ramp', type_line: 'Artifact', mana_cost: '{0} // {0}', cmc: 0, oracle_text: '{T}: Add {G}.', produced_mana: ['G'] };
const plains = { oracle_id: 'synthetic-plains', name: 'Synthetic Plains', type_line: 'Basic Land — Plains', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {W}.', produced_mana: ['W'] };
const island = { oracle_id: 'synthetic-island', name: 'Synthetic Island', type_line: 'Basic Land — Island', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {U}.', produced_mana: ['U'] };
const mountain = { oracle_id: 'synthetic-mountain', name: 'Synthetic Mountain', type_line: 'Basic Land — Mountain', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {R}.', produced_mana: ['R'] };
const deck = (commanders, main) => ({ commanders, main, entries: [...commanders, ...main], unknown: [] });
const commanderDeck = (commander, land = island) => deck([{ card: commander, quantity: 1 }], [{ card: land, quantity: 99 }]);
// Real Oracle text with clearly fictional names, so these fixtures test parsing, not card facts.
const affinityCommander = { oracle_id: 'synthetic-affinity', name: 'Synthetic Affinity Commander', type_line: 'Legendary Creature — Merfolk Wizard', mana_cost: '{2}{U}', cmc: 3, oracle_text: "Affinity for artifacts (This spell costs {1} less to cast for each artifact you control.)\nWhen this creature enters, mill four cards." };
const battlefieldCommander = { oracle_id: 'synthetic-battlefield-wrath', name: 'Synthetic Battlefield Wrath', type_line: 'Legendary Creature — Dragon', mana_cost: '{8}{R}', cmc: 9, oracle_text: 'This spell costs {1} less to cast for each creature on the battlefield.\nWhen this creature enters, it deals 13 damage to each creature.' };
const plainCommander = { oracle_id: 'synthetic-plain-commander', name: 'Synthetic Plain Commander', type_line: 'Legendary Creature — Human', mana_cost: '{2}{U}', cmc: 3, oracle_text: '' };

test('joined display costs are unsupported while separate base costs remain payable', () => {
  for (const joined of ['{6}{G} // {2}{G}', '{W}//{U}', '{0} // {0}']) assert.equal(parseManaCost(joined), null);
  assert.deepEqual(parseManaCost('{2}{G}'), { generic: 2, hard: ['G'], hybrids: [] });
  const sources = Array.from({ length: 3 }, () => ({ colours: ['G'] }));
  assert.notEqual(payCost(sources, parseManaCost('{2}{G}')), null);
  assert.equal(payCost(sources, parseManaCost('{6}{G} // {2}{G}')), null);
});

test('compound ramp cannot create mana and reports its real quantity without mutating facts', () => {
  const input = deck([], [{ card, quantity: 99 }]), original = structuredClone(input);
  const result = simulateDeck(input, { games: 2, turns: 2, seed: 1 });
  assert.equal(result.manaAvailable[2].median, 0);
  assert.deepEqual(result.unknownCards, [{ name: card.name, quantity: 99, reason: 'unsupported compound mana_cost; choose a supported face or mode' }]);
  assert.equal(result.modelCoverage.face_representation, 'limited');
  assert.deepEqual(input, original);
});

test('unsupported compound commander casting stays unknown rather than a measured failure', () => {
  const commander = { ...card, name: 'Synthetic Compound Commander', mana_cost: '{W} // {W}', cmc: 2, type_line: 'Legendary Creature' };
  const result = simulateDeck(deck([{ card: commander, quantity: 1 }], [{ card: plains, quantity: 99 }]), { games: 2, turns: 3, seed: 1 });
  assert.ok(Object.values(result.commanderCast.byTurn).every(value => value === null));
  assert.equal(result.commanderCast.neverCastRate, null);
  assert.equal(result.unknownCards[0].reason, 'unsupported compound mana_cost; choose a supported face or mode');
  assert.doesNotMatch(result.unknownCards[0].reason, /missing|unresolved/);
});

test('known-transform front cost is prepared before the compound-cost guard', () => {
  const front = { name: 'Synthetic Front', type_line: 'Legendary Creature', mana_cost: '{W}', oracle_text: '' };
  const commander = { ...card, mana_cost: '{W} // {9}{W}', cmc: 1, type_line: 'Legendary Creature // Artifact', faces: [front, { name: 'Synthetic Back', type_line: 'Artifact', mana_cost: '{9}{W}', oracle_text: '' }] };
  const result = simulateDeck(deck([{ card: commander, quantity: 1, source_layout: 'transform' }], [{ card: plains, quantity: 99 }]), { games: 2, turns: 2, seed: 1 });
  assert.equal(result.commanderCast.byTurn[2], 1);
  assert.deepEqual(result.unknownCards, []);
  assert.equal(result.modelProjection.applied.length, 1);
  assert.equal(result.modelCoverage.face_representation, 'limited');
});

test('board-dependent cost reduction is a named limit and pays the printed cost by default', () => {
  const result = simulateDeck(commanderDeck(affinityCommander), { games: 1, seed: 1, turns: 3 });
  assert.equal(result.unknownCards.length, 1);
  assert.equal(result.unknownCards[0].name, affinityCommander.name);
  assert.match(result.unknownCards[0].reason, /^board-dependent cost reduction not modelled: "Affinity for artifacts/);
  assert.equal(result.commanderCast.byTurn[2], null);
  assert.equal(result.commanderCast.byTurn[3], null);
});

test('affinity for an unmodelled subject names its limit and pays the printed cost', () => {
  // Cantankerous Keepers' affinity text on a fictional commander; Elves are not a supported board assumption.
  const keepers = { ...affinityCommander, name: 'Synthetic Elf Affinity Commander', mana_cost: '{5}{G}', cmc: 6, oracle_text: "Affinity for Elves (This spell costs {1} less to cast for each Elf you control.)\nWhen this creature enters, mill four cards, then put all Elf cards from among them into your hand." };
  const result = simulateDeck(commanderDeck(keepers), { games: 1, seed: 1, turns: 3, boardAssumptions: { creatures: 5 } });
  assert.equal(result.unknownCards.length, 1);
  assert.match(result.unknownCards[0].reason, /^board-dependent cost reduction not modelled: "Affinity for Elves/);
});

test('declared supported board state changes the payable cost reproducibly', () => {
  const options = { games: 2, seed: 7, turns: 3, boardAssumptions: { artifacts: 3 } };
  const first = simulateDeck(commanderDeck(affinityCommander), options);
  assert.deepEqual(first, simulateDeck(commanderDeck(affinityCommander), options));
  assert.deepEqual(first.unknownCards, []);
  assert.equal(first.commanderCast.byTurn[2], 1);
});

test('missing board state keeps the unsupported cost and pays the full printed cost', () => {
  const result = simulateDeck(commanderDeck(affinityCommander), {
    games: 1, seed: 1, turns: 3, boardAssumptions: { creatures: 5 },
  });
  assert.equal(result.unknownCards.length, 1);
  assert.match(result.unknownCards[0].reason, /^board-dependent cost reduction not modelled: "Affinity for artifacts/);
  assert.equal(result.commanderCast.byTurn[2], null);
  assert.equal(result.commanderCast.byTurn[3], null);
});

test('board assumptions reject unknown keys and invalid counts instead of guessing', () => {
  const input = commanderDeck(affinityCommander);
  assert.throws(() => simulateDeck(input, { boardAssumptions: { artifact: 3 } }), /unknown board assumption: artifact/);
  assert.throws(() => simulateDeck(input, { boardAssumptions: { artifacts: -1 } }), /non-negative integer/);
  assert.throws(() => simulateDeck(input, { boardAssumptions: { artifacts: 1.5 } }), /non-negative integer/);
  assert.throws(() => simulateDeck(input, { boardAssumptions: [] }), /must be an object/);
});

test('a battlefield-count reduction is modelled only from an explicit total creature assumption', () => {
  const full = simulateDeck(commanderDeck(battlefieldCommander, mountain), { games: 1, seed: 1, turns: 3 });
  const reduced = simulateDeck(commanderDeck(battlefieldCommander, mountain), {
    games: 1, seed: 1, turns: 3, boardAssumptions: { creaturesOnBattlefield: 7 },
  });
  assert.equal(full.commanderCast.byTurn[2], null);
  assert.match(full.unknownCards[0].reason, /^board-dependent cost reduction not modelled: "This spell costs \{1\} less to cast for each creature on the battlefield\."/);
  assert.equal(reduced.commanderCast.byTurn[2], 1);
  assert.deepEqual(reduced.unknownCards, []);
});

test('unused declared board assumptions are reported and absent assumptions are not', async () => {
  const options = { games: 5, seed: 3, turns: 4 };
  const input = makeDeck(await fixtureCards(), { main: [['Sol Ring', 7]] });
  const declared = simulateDeck(input, { ...options, boardAssumptions: { artifacts: 9, creaturesOnBattlefield: 12 } });
  const absent = simulateDeck(input, options);
  assert.match(declared.approximations.find(line => line.startsWith('board cost assumptions')), /artifacts=9, creaturesOnBattlefield=12; no card used them/);
  assert.equal(absent.approximations.some(line => line.startsWith('board cost assumptions')), false);
  assert.deepEqual({ ...declared, approximations: absent.approximations }, absent);
});

test('unsupported reduction shapes, static reducers and alternative costs keep their quoted text', () => {
  const wizardCost = { oracle_id: 'synthetic-wizard-cost', name: 'Synthetic Wizard Cost', type_line: 'Creature — Wizard', mana_cost: '{1}{U}', cmc: 2, oracle_text: 'This spell costs {1} less to cast if you control a Wizard.' };
  // #814: a plain generic reducer is modelled now; a counted or conditional one is still a quoted limit.
  const staticReducer = { oracle_id: 'synthetic-static-reducer', name: 'Synthetic Static Reducer', type_line: 'Creature — Goblin Wizard', mana_cost: '{1}{R}', cmc: 2, oracle_text: 'Creature spells you cast with power 4 or greater cost {2} less to cast.' };
  const convoke = { oracle_id: 'synthetic-convoke', name: 'Synthetic Convoke Spell', type_line: 'Sorcery', mana_cost: '{3}{W}', cmc: 4, oracle_text: "Convoke (Your creatures can help cast this spell. Each creature you tap while casting this spell pays for {1} or one mana of that creature's color.)\nCreate two 1/1 white Soldier creature tokens." };
  const input = deck([], [{ card: wizardCost, quantity: 1 }, { card: staticReducer, quantity: 1 }, { card: convoke, quantity: 1 }, { card: island, quantity: 96 }]);
  const result = simulateDeck(input, { games: 0, turns: 2 });
  const reasons = result.unknownCards.map((entry) => entry.reason);
  assert.equal(reasons.length, 3);
  assert.ok(reasons.some((reason) => reason.startsWith('board-dependent cost reduction not modelled: "This spell costs {1} less to cast if you control a Wizard."')));
  assert.ok(reasons.some((reason) => reason.startsWith('static cost reduction not modelled: "Creature spells you cast with power 4 or greater cost {2} less to cast."')));
  assert.ok(reasons.some((reason) => reason.startsWith('board-dependent alternative cost not modelled: "Convoke ')));
});

test('an alternative-cost keyword after another keyword on the line is named', () => {
  // Angel of Salvation-style text: the keyword line is "Flash; convoke (…)", not a prose sentence.
  const angel = { oracle_id: 'synthetic-flash-convoke', name: 'Synthetic Flash Convoke', type_line: 'Creature — Angel', mana_cost: '{5}{W}{W}', cmc: 7,
    oracle_text: "Flash; convoke (Your creatures can help cast this spell. Each creature you tap while casting this spell pays for {1} or one mana of that creature's color.)\nFlying" };
  const result = simulateDeck(deck([], [{ card: angel, quantity: 1 }, { card: plains, quantity: 99 }]), { games: 1, seed: 1, turns: 2 });
  assert.equal(result.unknownCards.length, 1);
  assert.equal(result.unknownCards[0].name, angel.name);
  assert.match(result.unknownCards[0].reason, /^board-dependent alternative cost not modelled: "convoke \(/);
});

test('a grantor gets its own limit label instead of being named as its own cost', () => {
  const statuary = { oracle_id: 'synthetic-improvise-grantor', name: 'Synthetic Improvise Grantor', type_line: 'Artifact', mana_cost: '{3}', cmc: 3,
    oracle_text: 'Nonartifact spells you cast have improvise. (Your artifacts can help cast those spells. Each artifact you tap after you\'re done activating mana abilities pays for {1}.)' };
  const result = simulateDeck(deck([], [{ card: statuary, quantity: 1 }, { card: island, quantity: 99 }]), { games: 1, seed: 1, turns: 3 });
  assert.equal(result.unknownCards.length, 1);
  assert.equal(result.unknownCards[0].reason, 'cost grantor not modelled: "Nonartifact spells you cast have improvise."');
  assert.doesNotMatch(result.unknownCards[0].reason, /alternative cost/);
});
