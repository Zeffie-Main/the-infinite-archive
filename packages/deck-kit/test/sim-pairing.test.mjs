import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedSimulationDifferences, simulateDeck, simulationGameSeed } from '../lib/sim.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

const cards = await fixtureCards();
const build = (main) => makeDeck(cards, { commanders: ['Giada, Font of Hope'], main });

const first = build([
  ['Plains', 36],
  'Sol Ring',
  'Arcane Signet',
  'Swords to Plowshares',
  'Wrath of God',
  'Serra Ascendant',
]);
// A different list, so the two decks diverge as soon as their cards differ.
const second = build([
  ['Plains', 24],
  ['Tranquil Cove', 12],
  'Sol Ring',
  'Arcane Signet',
  'Swords to Plowshares',
  'Wrath of God',
  'Serra Ascendant',
]);

test('reordering equivalent entries preserves seeded games and duplicate copies', () => {
  const reordered = { ...first, main: [...first.main].reverse() };
  const options = { games: 80, seed: 19, perGame: true };
  const a = simulateDeck(first, options), b = simulateDeck(reordered, options);
  assert.deepEqual(a.perGame, b.perGame);
  assert.deepEqual(a.mulligan, b.mulligan);
  assert.deepEqual(a.commanderCast, b.commanderCast);
  assert.deepEqual(a.manaAvailable, b.manaAvailable);
  assert.notDeepEqual(a.perGame, simulateDeck({ ...first, main: first.main.map((entry, i) => i === 0 ? { ...entry, quantity: entry.quantity - 1 } : entry) }, options).perGame);
});

test('identical decks under paired simulation give a zero difference on every metric', () => {
  const games = 120;
  const a = simulateDeck(first, { games, seed: 3, perGame: true });
  const b = simulateDeck(first, { games, seed: 3, perGame: true });
  const differences = pairedSimulationDifferences(a, b);
  for (const [key, entry] of Object.entries(differences)) {
    assert.ok(entry, `${key} must be measurable`);
    assert.equal(entry.a, entry.b, key);
    assert.equal(entry.difference, 0, key);
    assert.equal(entry.low, 0, key);
    assert.equal(entry.high, 0, key);
  }
});

test('every paired game replays from its own derived seed for both decks', () => {
  const games = 6;
  const seed = 7;
  for (const deck of [first, second]) {
    const run = simulateDeck(deck, { games, seed, perGame: true });
    for (const game of [0, 2, 5]) {
      const replay = simulateDeck(deck, { games: 1, seed: simulationGameSeed(seed, game), perGame: true });
      assert.deepEqual(replay.perGame[0], run.perGame[game], `game ${game} did not start from its derived seed`);
    }
  }
  assert.notEqual(simulationGameSeed(seed, 1), simulationGameSeed(seed, 2));
});

test('plain sim pins its per-game-seeded output', () => {
  const report = simulateDeck(first, { games: 400, seed: 7 });
  assert.equal(report.perGame, undefined);
  assert.deepEqual(
    {
      mulligan: report.mulligan,
      landDropEveryTurn: report.landDropEveryTurn,
      commanderCast: report.commanderCast,
      manaAvailable: report.manaAvailable,
      screwRate: report.screwRate,
      floodRate: report.floodRate,
      colourScrewRate: report.colourScrewRate,
      deploy8: report.deploy8,
    },
    {
      mulligan: { rate: 0.865, averageHandSize: 5.89 },
      landDropEveryTurn: { 2: 1, 3: 1, 4: 1, 5: 1 },
      commanderCast: {
        byTurn: { 2: 0.7075, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1 },
        medianTurn: 2,
        neverCastRate: 0,
      },
      manaAvailable: {
        1: { median: 1, p10: 1, p90: 1 },
        2: { median: 2, p10: 2, p90: 3 },
        3: { median: 3, p10: 3, p90: 4 },
        4: { median: 5, p10: 4, p90: 5 },
        5: { median: 6, p10: 5, p90: 7 },
        6: { median: 7, p10: 6, p90: 8 },
        7: { median: 8, p10: 7, p90: 9 },
        8: { median: 9, p10: 8, p90: 10 },
      },
      screwRate: 0,
      floodRate: 1,
      colourScrewRate: 0,
      deploy8: { medianTurn: 4, neverRate: 0.78 },
    },
  );
});

test('standalone sim equals its paired side at the same seed and game count', () => {
  const games = 120;
  const seed = 11;
  const standalone = simulateDeck(first, { games, seed });
  const paired = simulateDeck(first, { games, seed, perGame: true });
  for (const key of ['mulligan', 'landDropEveryTurn', 'commanderCast', 'manaAvailable', 'screwRate', 'floodRate', 'colourScrewRate', 'deploy8']) {
    assert.deepEqual(standalone[key], paired[key], key);
  }
  assert.equal(standalone.perGame, undefined);
  assert.equal(paired.perGame.length, games);
});
