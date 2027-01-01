import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';
import { CREATURE_TYPE_VOCABULARY, KNOWN_SUBTYPE_VOCABULARY } from '../lib/creature-types.mjs';

// #839: a real creature type is not the same as a type this deck happens to print, and a changeling is every real one.
const island = { oracle_id: 'synthetic-island', name: 'Synthetic Island', type_line: 'Basic Land — Island', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {U}.', produced_mana: ['U'] };
const commanderOf = (typeLine, text = '') => ({ oracle_id: 'synthetic-commander', name: 'Synthetic Commander', type_line: typeLine, mana_cost: '{3}{U}', cmc: 4, colors: ['U'], oracle_text: text });
const human = commanderOf('Legendary Creature — Human');
const changelingCommander = commanderOf('Legendary Creature — Shapeshifter', 'Changeling (This card is every creature type.)');
const piece = (name, typeLine, text) => ({ oracle_id: `synthetic-${name}`, name, type_line: typeLine, mana_cost: '{U}', cmc: 1, colors: ['U'], oracle_text: text });
const run = (commander, spells, options = {}) => {
  const main = [...spells.map(card => ({ card, quantity: 30 })), { card: island, quantity: 99 - 30 * spells.length }];
  const deck = { commanders: [{ card: commander, quantity: 1 }], main, entries: [{ card: commander, quantity: 1 }, ...main], unknown: [] };
  return simulateDeck(deck, { games: 40, turns: 6, seed: 1, ...options });
};
const reducer = (clause, typeLine = 'Creature — Elf') => piece('Synthetic Reducer', typeLine, clause);
const horn = (clause = 'Creature spells you cast of the chosen type cost {2} less to cast.') =>
  piece('Synthetic Horn', 'Artifact', `As this artifact enters, choose a creature type.\n${clause}`);
const baseline = run(human, [reducer('')]).commanderCast.medianTurn;

test('the vocabulary holds real creature types and no other kind of word', () => {
  for (const word of ['goblin', 'human', 'shapeshifter', 'dragon', 'elf']) assert.ok(CREATURE_TYPE_VOCABULARY.has(word), word);
  for (const word of ['equipment', 'aura', 'forest', 'background', 'historic', 'legendary', 'snorp']) assert.ok(!CREATURE_TYPE_VOCABULARY.has(word), word);
  // "Time Lord" is one subtype; its two words are not subtypes on their own.
  assert.ok(CREATURE_TYPE_VOCABULARY.has('time lord'));
  for (const word of ['time', 'lord']) assert.ok(!CREATURE_TYPE_VOCABULARY.has(word), word);
});

test('the known-subtypes vocabulary holds the non-creature type-line words and no made-up word', () => {
  for (const word of ['equipment', 'aura', 'forest', 'background', 'saga', 'jace', 'goblin']) assert.ok(KNOWN_SUBTYPE_VOCABULARY.has(word), word);
  for (const word of ['historic', 'legendary', 'universes', 'snorp']) assert.ok(!KNOWN_SUBTYPE_VOCABULARY.has(word), word);
});

test('a real creature type no deck card has is modelled, and a made-up word stays unknown', () => {
  assert.equal(baseline, 4);
  const absent = run(human, [reducer('Dragon spells you cast cost {2} less to cast.')]);
  assert.deepEqual(absent.unknownCards, []);
  assert.equal(absent.commanderCast.medianTurn, baseline);
  const fake = run(human, [reducer('Snorp spells you cast cost {2} less to cast.')]);
  assert.equal(fake.unknownCards.length, 1);
  assert.match(fake.unknownCards[0].reason, /^static cost reduction not modelled: /);
});

test('punctuated and composite subtype names are read whole', () => {
  const assembly = commanderOf('Legendary Creature — Assembly-Worker');
  const assemblyBaseline = run(assembly, [reducer('')]).commanderCast.medianTurn;
  const assemblyRun = run(assembly, [reducer('Assembly-Worker spells you cast cost {2} less to cast.')]);
  assert.deepEqual(assemblyRun.unknownCards, []);
  assert.ok(assemblyRun.commanderCast.medianTurn < assemblyBaseline);

  const urza = commanderOf("Legendary Creature — Urza's");
  const urzaBaseline = run(urza, [reducer('')]).commanderCast.medianTurn;
  const urzaRun = run(urza, [reducer("Urza's spells you cast cost {2} less to cast.")]);
  assert.deepEqual(urzaRun.unknownCards, []);
  assert.ok(urzaRun.commanderCast.medianTurn < urzaBaseline);

  const timeLord = commanderOf('Legendary Creature — Time Lord Doctor');
  const timeLordBaseline = run(timeLord, [reducer('')]).commanderCast.medianTurn;
  const complete = run(timeLord, [reducer('Time Lord spells you cast cost {2} less to cast.')]);
  assert.deepEqual(complete.unknownCards, []);
  assert.ok(complete.commanderCast.medianTurn < timeLordBaseline);
  // A word that is only part of a composite is not a subtype of its own, and still cannot match a Time Lord.
  for (const text of ['Lord spells you cast cost {2} less to cast.', 'Time spells you cast cost {2} less to cast.']) {
    const isolated = run(timeLord, [reducer(text)]);
    assert.equal(isolated.unknownCards.length, 1, text);
    assert.match(isolated.unknownCards[0].reason, /^static cost reduction not modelled: /, text);
    assert.equal(isolated.commanderCast.medianTurn, timeLordBaseline, text);
  }
  const doctor = run(timeLord, [reducer('Doctor spells you cast cost {2} less to cast.')]);
  assert.deepEqual(doctor.unknownCards, []);
  assert.ok(doctor.commanderCast.medianTurn < timeLordBaseline);
});

test('a changeling matches complete creature-type names but not a non-creature subtype', () => {
  for (const name of ['Time Lord', 'Assembly-Worker']) {
    const result = run(changelingCommander, [reducer(`${name} spells you cast cost {2} less to cast.`)]);
    assert.deepEqual(result.unknownCards, [], name);
    assert.ok(result.commanderCast.medianTurn < baseline, name);
  }
  const urza = run(changelingCommander, [reducer("Urza's spells you cast cost {2} less to cast.")]);
  assert.deepEqual(urza.unknownCards, []);
  assert.equal(urza.commanderCast.medianTurn, baseline);
});

test('a changeling matches a named real creature type its type line never prints', () => {
  const named = reducer('Goblin spells you cast cost {2} less to cast.');
  const changeling = run(changelingCommander, [named]);
  assert.deepEqual(changeling.unknownCards, []);
  assert.ok(changeling.commanderCast.medianTurn < baseline);
  // The same reducer does nothing for a plain Human commander.
  assert.equal(run(human, [named]).commanderCast.medianTurn, baseline);
});

test('a changeling matches neither Equipment nor a made-up word', () => {
  const equipment = run(changelingCommander, [reducer('Equipment spells you cast cost {2} less to cast.', 'Artifact — Equipment')]);
  assert.deepEqual(equipment.unknownCards, []);
  assert.equal(equipment.commanderCast.medianTurn, baseline);
  const fake = run(changelingCommander, [reducer('Snorp spells you cast cost {2} less to cast.')]);
  assert.equal(fake.unknownCards.length, 1);
  assert.equal(fake.commanderCast.medianTurn, baseline);
});

test('an absent real non-creature subtype stays modelled, and one made-up word makes the whole clause unsupported', () => {
  // No deck card is Equipment, so the clause matches nothing and is still modelled (not an unknown).
  const absent = run(human, [reducer('Equipment spells you cast cost {2} less to cast.')]);
  assert.deepEqual(absent.unknownCards, []);
  assert.equal(absent.commanderCast.medianTurn, baseline);
  // A real word beside a made-up one leaves the clause unsupported, even though the Equipment group alone is real.
  const mixed = run(human, [reducer('Equipment and Snorp spells you cast cost {2} less to cast.')]);
  assert.equal(mixed.unknownCards.length, 1);
  assert.match(mixed.unknownCards[0].reason, /^static cost reduction not modelled: /);
  assert.equal(mixed.commanderCast.medianTurn, baseline);
  const mixedCreature = run(human, [reducer('Goblin and Snorp spells you cast cost {2} less to cast.')]);
  assert.equal(mixedCreature.unknownCards.length, 1);
});

test('a changeling counts toward the chosen type without inflating its printed type', () => {
  // Without the change the Ally changeling counts as an Ally and ties the Human commander, and "ally" sorts first.
  const allyChangeling = piece('Synthetic Ally Changeling', 'Creature — Ally', 'Changeling');
  const report = run(human, [horn(), allyChangeling]);
  assert.deepEqual(report.unknownCards, []);
  assert.match(report.approximations.find(line => line.startsWith('static cost reducers')), /most common creature subtype \(human\)/i);
  assert.ok(report.commanderCast.medianTurn < baseline);
});

test('a tie between chosen types breaks by name, whatever the deck order', () => {
  const goblin = piece('Synthetic Goblin', 'Creature — Goblin', '');
  const elf = piece('Synthetic Elf', 'Creature — Elf', '');
  for (const order of [[goblin, elf], [elf, goblin]]) {
    const report = run(commanderOf('Legendary Creature — Giant'), [horn(), ...order]);
    assert.match(report.approximations.find(line => line.startsWith('static cost reducers')), /most common creature subtype \(elf\)/i);
  }
});
