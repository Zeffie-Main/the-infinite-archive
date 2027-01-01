import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';
import { preconSimulationExclusions } from '../lib/precon-deck.mjs';

const island = { oracle_id: 'synthetic-island', name: 'Synthetic Island', type_line: 'Basic Land — Island', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {U}.', produced_mana: ['U'] };
const commander = { oracle_id: 'synthetic-big-commander', name: 'Synthetic Big Commander', type_line: 'Legendary Creature — Human', mana_cost: '{3}{U}', cmc: 4, colors: ['U'], oracle_text: '' };
const reducerWith = (text, extra = {}) => ({ oracle_id: 'synthetic-reducer', name: 'Synthetic Reducer', type_line: 'Creature — Goblin', mana_cost: '{U}', cmc: 1, colors: ['U'], oracle_text: text, ...extra });
// 30 copies make an early reducer near certain, so the commander turn separates with and without it.
const plains = { ...island, oracle_id: 'synthetic-plains', name: 'Synthetic Plains', type_line: 'Basic Land — Plains', oracle_text: '{T}: Add {W}.', produced_mana: ['W'] };
const run = (reducer, cmd = commander, options = {}, land = island) => {
  const main = [{ card: reducer, quantity: 30 }, { card: land, quantity: 69 }];
  const deck = { commanders: [{ card: cmd, quantity: 1 }], main, entries: [{ card: cmd, quantity: 1 }, ...main], unknown: [] };
  return { deck, report: simulateDeck(deck, { games: 40, turns: 6, seed: 1, ...options }) };
};
const none = run(reducerWith(''));

test('an unsupported commander cost leaves timing unknown while fixed costs remain measurable', () => {
  const uncertain = { ...commander, oracle_text: 'This spell costs {X} less to cast, where X is the total power of creatures you control.' };
  const report = run(reducerWith(''), uncertain).report;
  assert.ok(report.unknownCards.some(card => card.name === commander.name && /cost reduction not modelled/.test(card.reason)));
  assert.equal(report.commanderCast.medianTurn, null);
  assert.equal(report.commanderCast.neverCastRate, null);
  assert.ok(Object.values(report.commanderCast.byTurn).every(value => value === null));
  assert.equal(report.intervals.commanderNeverCast, null);
  assert.notEqual(none.report.commanderCast.medianTurn, null);
  assert.notEqual(none.report.commanderCast.neverCastRate, null);
});

test('a generic reducer on the battlefield lowers the commander cast turn, and its absence does not', () => {
  assert.equal(none.report.commanderCast.medianTurn, 4);
  for (const text of ['Creature spells you cast cost {2} less to cast.', 'Spells you cast cost {2} less to cast.', 'Human spells you cast cost {2} less to cast.']) {
    const result = run(reducerWith(text));
    assert.deepEqual(result.report.unknownCards, [], text);
    assert.ok(result.report.commanderCast.medianTurn < 4, text);
    assert.match(result.report.approximations.find(line => line.startsWith('static cost reducers')), /Synthetic Reducer x30/);
  }
});

test('a reducer only discounts spells its subject names, and never the coloured part', () => {
  for (const text of ['Artifact spells you cast cost {2} less to cast.', 'Red spells you cast cost {2} less to cast.', 'Noncreature spells you cast cost {2} less to cast.', 'Goblin spells you cast cost {2} less to cast.']) {
    const result = run(reducerWith(text));
    assert.deepEqual(result.report.unknownCards, [], text);
    assert.equal(result.report.commanderCast.medianTurn, 4, text);
  }
  // A free reducer with {5} less: the commander's generic part is gone, so one blue source casts it. The sim casts the commander before other spells, so the reducer helps from the next turn (2); without blue it is never cast.
  const free = reducerWith('Creature spells you cast cost {5} less to cast.', { mana_cost: '{0}', cmc: 0 });
  assert.equal(run(free).report.commanderCast.medianTurn, 2);
  assert.equal(run(free, commander, {}, plains).report.commanderCast.neverCastRate, 1);
});

test('coloured, counted, conditional, zone and instant-speed reducers stay unsupported with their reason', () => {
  const unsupported = [
    ['Creature spells you cast cost {R} less to cast.', 'Creature'],
    ['Creature spells you cast with power 4 or greater cost {2} less to cast.', 'Creature'],
    ['Creature spells you cast cost {1} less to cast for each creature you control with a +1/+1 counter on it.', 'Creature'],
    ['Creature spells you cast of the chosen type cost {1} less to cast.', 'Creature'],
    ['Spells you cast from your graveyard cost {2} less to cast.', 'Creature'],
    ['Face-down creature spells you cast cost {1} less to cast.', 'Creature'],
    ['Historic spells you cast cost {1} less to cast.', 'Creature'],
    ['Universes Beyond spells you cast cost {1} less to cast.', 'Creature'],
    ['Eminence — As long as This is in the command zone or on the battlefield, other Sphinx spells you cast cost {1} less to cast.', 'Creature'],
    ['Creature spells you cast cost {1} less to cast.', 'Sorcery'],
  ];
  for (const [text, type] of unsupported) {
    const result = run(reducerWith(text, { type_line: type === 'Creature' ? 'Creature — Goblin' : type }));
    assert.equal(result.report.unknownCards.length, 1, text);
    assert.match(result.report.unknownCards[0].reason, /^static cost reduction not modelled: /, text);
    assert.equal(result.report.commanderCast.medianTurn, 4, text);
  }
});

test('the speed screen passes a modelled reducer and keeps an unmodelled one excluded', () => {
  const screen = ({ deck, report }, options) => preconSimulationExclusions({ total: 100, commanders: deck.commanders, unknown_names: [], simulations: [report] }, options);
  const modelled = run(reducerWith('Creature spells you cast cost {1} less to cast.'));
  assert.deepEqual(screen(modelled), []);
  assert.deepEqual(screen(modelled, { speedFields: true }), []);
  const counted = run(reducerWith('Creature spells you cast with power 4 or greater cost {2} less to cast.'));
  assert.deepEqual(screen(counted, { speedFields: true }), ['simulation_exceptions']);
});

test('a modelled reducer also applies when board costs are tracked', () => {
  const tracked = run(reducerWith('Creature spells you cast cost {2} less to cast.'), commander, { trackBoard: true });
  assert.ok(tracked.report.commanderCast.medianTurn < 4);
  assert.deepEqual(tracked.report.unknownCards, []);
});

test('a subtype word is checked against real type lines, not a hand deny list', () => {
  for (const text of ['Universes Beyond spells you cast cost {1} less to cast.', 'Historic spells you cast cost {1} less to cast.']) {
    const result = run(reducerWith(text));
    assert.equal(result.report.unknownCards.length, 1, text);
    assert.match(result.report.unknownCards[0].reason, /^static cost reduction not modelled: /, text);
    assert.equal(result.report.commanderCast.medianTurn, 4, text);
  }
  // Human is a real subtype on the commander's type line, so this clause is modelled.
  const real = run(reducerWith('Human spells you cast cost {1} less to cast.'));
  assert.deepEqual(real.report.unknownCards, []);
  assert.ok(real.report.commanderCast.medianTurn < 4);
});

test('a chosen creature subtype is the deck’s most common creature subtype', () => {
  const horn = reducerWith("As this artifact enters, choose a creature type.\nCreature spells you cast of the chosen type cost {1} less to cast.", { type_line: 'Artifact', name: 'Synthetic Horn' });
  const human = run(horn);
  assert.deepEqual(human.report.unknownCards, []);
  assert.ok(human.report.commanderCast.medianTurn < 4);
  assert.match(human.report.approximations.find(line => line.startsWith('static cost reducers')), /most common creature subtype \(human\)/i);

  // The reducer is a Goblin, so Goblin is the most common subtype and the Human commander is not discounted.
  const goblin = reducerWith("As this creature enters, choose a creature type.\nCreature spells you cast of the chosen type cost {1} less to cast.");
  const other = run(goblin);
  assert.deepEqual(other.report.unknownCards, []);
  assert.equal(other.report.commanderCast.medianTurn, 4);
  assert.match(other.report.approximations.find(line => line.startsWith('static cost reducers')), /most common creature subtype \(goblin\)/i);
});

test('a chosen card type is the deck’s most common nonland card type', () => {
  const key = reducerWith("As this artifact enters, choose artifact, creature, enchantment, instant, or sorcery.\nSpells you cast of the chosen type cost {1} less to cast.", { type_line: 'Artifact', name: 'Synthetic Key' });
  const artifactCommander = { ...commander, type_line: 'Legendary Artifact Creature — Human' };
  const artifact = run(key, artifactCommander);
  assert.deepEqual(artifact.report.unknownCards, []);
  assert.ok(artifact.report.commanderCast.medianTurn < 4);
  assert.match(artifact.report.approximations.find(line => line.startsWith('static cost reducers')), /most common nonland card type \(artifact\)/i);

  // 30 Keys are artifacts, so the Artifact choice does not discount a plain Human commander.
  const human = run(key);
  assert.deepEqual(human.report.unknownCards, []);
  assert.equal(human.report.commanderCast.medianTurn, 4);
});

const colourlessReduction = 'Colorless spells you cast cost {5} less to cast.';
const blueReduction = 'Blue spells you cast cost {5} less to cast.';

test('a spell with missing colours matches neither a colour word nor colorless', () => {
  const unknown = { ...commander, oracle_id: 'synthetic-unknown-colours', name: 'Synthetic Unknown Colours', mana_cost: '{6}', cmc: 6 };
  delete unknown.colors;
  // A six-mana commander with no reducer arrives on turn 6; an unknown colour list must not pass as colourless.
  assert.equal(run(reducerWith(''), unknown).report.commanderCast.medianTurn, 6);
  assert.equal(run(reducerWith(colourlessReduction), unknown).report.commanderCast.medianTurn, 6);
  // Its blue pip is not a known colour list, so it cannot stand in for one.
  const unknownBlue = { ...unknown, mana_cost: '{5}{U}', cmc: 6 };
  assert.equal(run(reducerWith(blueReduction), unknownBlue).report.commanderCast.medianTurn, 6);
});

test('a legacy multi-face colours [] row is unknown, not colourless', () => {
  const legacy = { ...commander, oracle_id: 'synthetic-legacy-faces', name: 'Synthetic Legacy Faces', mana_cost: '{6}', cmc: 6,
    colors: [], layout: 'transform', faces: [
      { name: 'Synthetic Legacy Faces', mana_cost: '{6}', type_line: 'Legendary Creature — Human', oracle_text: '', colors: [] },
      { name: 'Synthetic Legacy Back', mana_cost: '', type_line: 'Legendary Creature — Human', oracle_text: '', colors: null },
    ] };
  assert.equal(run(reducerWith(''), legacy).report.commanderCast.medianTurn, 6);
  assert.equal(run(reducerWith(colourlessReduction), legacy).report.commanderCast.medianTurn, 6);
  // A known blue front face with a legacy back face stays unknown, so the colour word does not match either.
  const legacyBlue = { ...legacy, mana_cost: '{5}{U}', cmc: 6, faces: [
    { name: 'Synthetic Legacy Faces', mana_cost: '{5}{U}', type_line: 'Legendary Creature — Human', oracle_text: '', colors: ['U'] },
    { name: 'Synthetic Legacy Back', mana_cost: '', type_line: 'Legendary Creature — Human', oracle_text: '', colors: null },
  ] };
  assert.equal(run(reducerWith(blueReduction), legacyBlue).report.commanderCast.medianTurn, 6);
});

test('a genuinely colourless spell and a known coloured spell still match their words', () => {
  const colorless = { ...commander, oracle_id: 'synthetic-colourless', name: 'Synthetic Colourless', mana_cost: '{6}', cmc: 6, colors: [] };
  assert.equal(run(reducerWith(''), colorless).report.commanderCast.medianTurn, 6);
  assert.ok(run(reducerWith(colourlessReduction), colorless).report.commanderCast.medianTurn < 4);
  const blue = { ...commander, oracle_id: 'synthetic-blue', name: 'Synthetic Blue', mana_cost: '{5}{U}', cmc: 6, colors: ['U'] };
  assert.equal(run(reducerWith(''), blue).report.commanderCast.medianTurn, 6);
  assert.ok(run(reducerWith(blueReduction), blue).report.commanderCast.medianTurn < 4);
});

test('a colour or colorless reducer meeting a spell of unknown colours is reported with its count', () => {
  const unknown = { ...commander, oracle_id: 'synthetic-unknown-colours-report', name: 'Synthetic Unknown Colours Report', mana_cost: '{6}', cmc: 6 };
  delete unknown.colors;
  const unknownBlue = { ...unknown, mana_cost: '{5}{U}' };
  const lineFor = (report) => report.approximations.find(line => line.startsWith('colour and colorless static reducers met spells with missing colours'));
  for (const [reducer, spell] of [[reducerWith(colourlessReduction), unknown], [reducerWith(blueReduction), unknownBlue]]) {
    const result = run(reducer, spell);
    // No discount: the six-mana spell still arrives on turn 6.
    assert.equal(result.report.commanderCast.medianTurn, 6);
    const line = lineFor(result.report);
    assert.ok(line, spell.name);
    const count = Number(line.match(/: (\d+) reducer\/spell meetings/)?.[1]);
    assert.ok(Number.isSafeInteger(count) && count > 0, line);
  }
  // Known colours report nothing new.
  const known = run(reducerWith(colourlessReduction), { ...commander, mana_cost: '{6}', cmc: 6, colors: ['U'] });
  assert.equal(lineFor(known.report), undefined);
});

test('"of the chosen type" without "you cast" is parsed and modelled', () => {
  const incubator = reducerWith("As this artifact enters, choose a creature type.\nCreature spells of the chosen type cost {2} less to cast.", { type_line: 'Artifact', name: 'Synthetic Incubator' });
  const result = run(incubator);
  assert.deepEqual(result.report.unknownCards, []);
  assert.ok(result.report.commanderCast.medianTurn < 4);
  assert.match(result.report.approximations.find(line => line.startsWith('static cost reducers')), /most common creature subtype \(human\)/i);
});
