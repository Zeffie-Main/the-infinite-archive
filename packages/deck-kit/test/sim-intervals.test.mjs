import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedSimulationDifferences, simulateDeck } from '../lib/sim.mjs';
import { winRateInterval } from '../lib/stats.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

const cards = await fixtureCards();
const deck = makeDeck(cards, {
  commanders: ['Giada, Font of Hope'],
  main: [['Plains', 60], ['Lightning Bolt', 36], 'Sol Ring', 'Arcane Signet', 'Swords to Plowshares'],
});

const fakeReport = (perGame) => ({
  games: perGame.length,
  turns: 10,
  mulligan: { rate: null },
  screwRate: 0,
  floodRate: 0,
  colourScrewRate: 0,
  commanderCast: { neverCastRate: 0 },
  perGame,
});

test('sim rates carry 95% Wilson intervals matching winRateInterval', () => {
  const games = 400;
  const report = simulateDeck(deck, { games, seed: 9 });
  const cases = [
    ['mulligan', report.mulligan.rate, report.intervals.mulligan],
    ['screw', report.screwRate, report.intervals.screw],
    ['flood', report.floodRate, report.intervals.flood],
    ['colourScrew', report.colourScrewRate, report.intervals.colourScrew],
    ['commanderNeverCast', report.commanderCast.neverCastRate, report.intervals.commanderNeverCast],
  ];
  for (const [name, rate, interval] of cases) {
    assert.equal(typeof interval.low, 'number', name);
    assert.equal(typeof interval.high, 'number', name);
    const expected = winRateInterval(Math.round(rate * games), games);
    assert.ok(Math.abs(interval.low - expected.low) < 1e-12, name);
    assert.ok(Math.abs(interval.high - expected.high) < 1e-12, name);
    assert.ok(interval.low <= rate && rate <= interval.high, name);
  }
});

test('per-game outcomes appear only on request and match the aggregate rates', () => {
  const games = 40;
  assert.equal(simulateDeck(deck, { games, seed: 4 }).perGame, undefined);
  const report = simulateDeck(deck, { games, seed: 4, perGame: true });
  assert.equal(report.perGame.length, games);
  for (const row of report.perGame) {
    assert.equal(row.length, 5);
    for (let index = 0; index < 4; index += 1) assert.equal(typeof row[index], 'boolean');
    assert.ok(row[4] === null || (Number.isInteger(row[4]) && row[4] >= 1 && row[4] <= report.turns));
  }
  const count = (index) => report.perGame.filter((row) => row[index]).length;
  assert.equal(count(0), Math.round(report.mulligan.rate * games));
  assert.equal(count(1), Math.round(report.screwRate * games));
  assert.equal(count(2), Math.round(report.floodRate * games));
  assert.equal(count(3), Math.round(report.colourScrewRate * games));
  assert.equal(report.perGame.filter((row) => row[4] == null).length, Math.round(report.commanderCast.neverCastRate * games));
});

test('paired comparison is B minus A with a normal 95% interval', () => {
  const row = (mulligan, screw, flood, colour, commanderTurn) => [mulligan, screw, flood, colour, commanderTurn];
  const a = fakeReport([
    row(false, false, false, false, 3),
    row(false, true, false, false, 3),
    row(false, false, false, false, 3),
    row(false, false, false, false, 3),
  ]);
  const b = fakeReport([
    row(true, true, false, false, 4),
    row(false, true, false, false, 4),
    row(false, false, false, false, 4),
    row(true, true, false, false, 4),
  ]);
  const result = pairedSimulationDifferences(a, b);
  // Screw differs by 1, 0, 0, 1: mean 0.5, sample SD sqrt(1/3), so the interval crosses 0.
  const margin = 1.96 * Math.sqrt(1 / 3) / 2;
  assert.equal(result.screw.a, 0.25);
  assert.equal(result.screw.b, 0.75);
  assert.ok(Math.abs(result.screw.difference - 0.5) < 1e-12);
  assert.ok(Math.abs(result.screw.low - (0.5 - margin)) < 1e-12);
  assert.ok(Math.abs(result.screw.high - (0.5 + margin)) < 1e-12);
  assert.equal(result.screw.verdict, 'unclear');
});

test('a paired interval entirely above zero is clear', () => {
  const a = fakeReport(Array.from({ length: 10 }, () => [false, false, false, false, 2]));
  const b = fakeReport(Array.from({ length: 10 }, () => [true, true, true, true, null]));
  const result = pairedSimulationDifferences(a, b);
  for (const key of ['mulligan', 'screw', 'flood', 'colourScrew', 'commanderNeverCast']) {
    assert.equal(result[key].difference, 1, key);
    assert.equal(result[key].low, 1, key);
    assert.equal(result[key].high, 1, key);
    assert.equal(result[key].verdict, 'higher', key);
  }
});

test('paired comparison leaves metrics null when the run cannot measure them', () => {
  const report = { ...fakeReport([[false, false, false, false, null]]), turns: 2, commanderCast: { neverCastRate: null } };
  const result = pairedSimulationDifferences(report, report);
  assert.equal(result.mulligan.low, null);
  assert.equal(result.mulligan.verdict, 'unclear');
  for (const key of ['screw', 'flood', 'colourScrew', 'commanderNeverCast']) assert.equal(result[key], null, key);
});

test('two identical seeded runs pair to a zero difference', () => {
  const a = simulateDeck(deck, { games: 30, seed: 2, perGame: true });
  const b = simulateDeck(deck, { games: 30, seed: 2, perGame: true });
  for (const [key, entry] of Object.entries(pairedSimulationDifferences(a, b))) {
    assert.ok(entry, key);
    assert.equal(entry.difference, 0, key);
    assert.equal(entry.low, 0, key);
    assert.equal(entry.high, 0, key);
  }
});
