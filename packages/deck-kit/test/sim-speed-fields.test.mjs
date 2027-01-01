import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeck } from '../lib/sim.mjs';
import { preconSimulationExclusions } from '../lib/precon-deck.mjs';

const island = { oracle_id: 'synthetic-island', name: 'Synthetic Island', type_line: 'Basic Land — Island', mana_cost: null, cmc: 0, oracle_text: '{T}: Add {U}.', produced_mana: ['U'] };
const commander = { oracle_id: 'synthetic-plain-commander', name: 'Synthetic Plain Commander', type_line: 'Legendary Creature — Human', mana_cost: '{2}{U}', cmc: 3, oracle_text: '' };
const convokeText = "Convoke (Your creatures can help cast this spell. Each creature you tap while casting this spell pays for {1} or one mana of that creature's color.)";
const convokeSpell = { oracle_id: 'synthetic-convoke', name: 'Synthetic Convoke Spell', type_line: 'Sorcery', mana_cost: '{3}{W}', cmc: 4, oracle_text: convokeText };
const convokeCommander = { ...commander, oracle_id: 'synthetic-convoke-commander', name: 'Synthetic Convoke Commander', oracle_text: convokeText };
const affinityRock = { oracle_id: 'synthetic-affinity-rock', name: 'Synthetic Affinity Rock', type_line: 'Artifact', mana_cost: '{3}', cmc: 3, produced_mana: ['C'],
  oracle_text: 'Affinity for artifacts (This spell costs {1} less to cast for each artifact you control.)\n{T}: Add {C}.' };
const staticReducer = { oracle_id: 'synthetic-static-reducer', name: 'Synthetic Static Reducer', type_line: 'Creature — Goblin Wizard', mana_cost: '{1}{R}', cmc: 2, oracle_text: 'Creature spells you cast with power 4 or greater cost {2} less to cast.' };
const conditional = { oracle_id: 'synthetic-wizard-cost', name: 'Synthetic Wizard Cost', type_line: 'Creature — Wizard', mana_cost: '{1}{U}', cmc: 2, oracle_text: 'This spell costs {1} less to cast if you control a Wizard.' };
const deckOf = (cmd, extra) => ({ commanders: [{ card: cmd, quantity: 1 }], main: [...extra.map(card => ({ card, quantity: 1 })), { card: island, quantity: 99 - extra.length }], unknown: [] });
const run = (cmd, extra, options = {}) => {
  const deck = { ...deckOf(cmd, extra) }; deck.entries = [...deck.commanders, ...deck.main];
  return { deck, report: simulateDeck(deck, { games: 4, turns: 4, seed: 1, ...options }) };
};
const screen = ({ deck, report }, options) => preconSimulationExclusions({ total: 100, commanders: deck.commanders, unknown_names: [], simulations: [report] }, options);

test('a non-ramp, non-commander card own cost clause is a limit but cannot move the measured speed fields', () => {
  const result = run(commander, [convokeSpell, conditional]);
  assert.equal(result.report.unknownCards.length, 2);
  assert.deepEqual(result.report.speedUnknownCards, []);
  assert.deepEqual(screen(result), ['simulation_exceptions']);
  assert.deepEqual(screen(result, { speedFields: true }), []);
});

test('the commander, a ramp card, a static reducer and a tracked board stay limits for the speed fields', () => {
  assert.deepEqual(run(convokeCommander, []).report.speedUnknownCards.map(entry => entry.name), [convokeCommander.name]);
  assert.deepEqual(run(commander, [affinityRock]).report.speedUnknownCards.map(entry => entry.name), [affinityRock.name]);
  const reducer = run(commander, [staticReducer]);
  assert.match(reducer.report.speedUnknownCards[0].reason, /^static cost reduction not modelled/);
  assert.deepEqual(screen(reducer, { speedFields: true }), ['simulation_exceptions']);
  // trackBoard reads the board other spells build, so a card it cannot model is never set aside.
  assert.deepEqual(run(commander, [conditional], { trackBoard: true }).report.speedUnknownCards.map(entry => entry.name), [conditional.name]);
});

test('a screened own-cost clause leaves speedUnknownCards in tracked mode only, and only on an exact match', () => {
  const clause = 'This spell costs {1} less to cast if you control a Wizard.';
  const tracked = (screenedOwnCost, trackBoard = true) => run(commander, [conditional], { trackBoard, screenedOwnCost }).report;
  const report = tracked([{ name: conditional.name, clause }]);
  assert.deepEqual(report.speedUnknownCards, []);
  assert.equal(report.unknownCards.length, 1);
  assert.equal(tracked([{ name: conditional.name, clause: 'other clause' }]).speedUnknownCards.length, 1);
  assert.equal(tracked([{ name: 'Another Card', clause }]).speedUnknownCards.length, 1);
  assert.deepEqual(tracked([{ name: conditional.name, clause }], false).speedUnknownCards, []);
  assert.equal(tracked([], true).speedUnknownCards.length, 1);
});

test('a report without speedUnknownCards falls back to every unknown card', () => {
  const report = { unknownCards: [{ name: 'X', quantity: 1, reason: 'cost reduction not modelled' }] };
  const input = { total: 100, commanders: [{}], unknown_names: [], simulations: [report] };
  assert.ok(preconSimulationExclusions(input, { speedFields: true }).includes('simulation_exceptions'));
});

test('a screened commander own-cost clause keeps cast timing in tracked mode (#922, #903)', () => {
  const clause = 'This spell costs {1} less to cast if you control a Wizard.';
  const wizardCommander = { ...commander, oracle_id: 'synthetic-wizard-commander', name: 'Synthetic Wizard Commander', oracle_text: clause };
  const screened = run(wizardCommander, [], { trackBoard: true, screenedOwnCost: [{ name: wizardCommander.name, clause }] }).report;
  assert.deepEqual(screened.speedUnknownCards, []);
  assert.notEqual(screened.commanderCast.medianTurn, null);
  const unscreened = run(wizardCommander, [], { trackBoard: true }).report;
  assert.equal(unscreened.commanderCast.medianTurn, null);
  assert.equal(unscreened.commanderCast.neverCastRate, null);
});
