import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adjustedRate, sequentialLook, OBF_LOOKS,
  winRateInterval, compareWinRates, gamesNeeded,
  fitBradleyTerry, fitLuceWinner, pairBlockBootstrap, expectedFieldRate,
} from '../lib/stats.mjs';
import { mulberry32 } from '../lib/sim.mjs';

const sigmoid = x => 1 / (1 + Math.exp(-x));

// Play every ordered pair `repeats` times; a is always the starting seat.
function simulateRoundRobin(theta, { gamma = 0, repeats = 1, seed = 1 } = {}) {
  const decks = Object.keys(theta);
  const rng = mulberry32(seed);
  const games = [];
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const a of decks) {
      for (const b of decks) {
        if (a === b) continue;
        const probability = sigmoid(theta[a] - theta[b] + gamma);
        games.push({ a, b, winner: rng() < probability ? a : b });
      }
    }
  }
  return games;
}

test('adjusted rate shrinks toward a prior worth ten pseudo-games', () => {
  // 2 wins in 3 games with a 25% prior: (2 + 10 * 0.25) / (3 + 10).
  assert.equal(adjustedRate(2, 3, 0.25), 4.5 / 13);
  assert.equal(adjustedRate(0, 0, 0.25), null);
  assert.equal(adjustedRate(2, 3, null), null);
  assert.equal(adjustedRate(2, 3, undefined), null);
});

test('adjusted rate converges to the raw rate as games grow', () => {
  const raw = 2 / 3;
  const early = adjustedRate(2, 3, 0.25);
  const later = adjustedRate(2000, 3000, 0.25);
  assert.ok(Math.abs(later - raw) < Math.abs(early - raw));
  assert.ok(Math.abs(later - raw) < 0.01);
  assert.equal(adjustedRate(2, 20, 0.25), 4.5 / 30);
});

test('Wilson matches the NIST formula at 50/100 and at the boundaries', () => {
  // https://www.itl.nist.gov/div898/handbook/prc/section2/prc241.htm
  const middle = winRateInterval(50, 100);
  assert.equal(middle.rate, 0.5);
  assert.ok(Math.abs(middle.low - 0.4038315304) < 1e-10);
  assert.ok(Math.abs(middle.high - 0.5961684696) < 1e-10);
  assert.deepEqual(winRateInterval(0, 0), { rate: null, low: null, high: null });
  assert.equal(winRateInterval(0, 10).low, 0);
  assert.equal(winRateInterval(0, 10).high.toFixed(4), '0.2775');
  assert.equal(winRateInterval(10, 10).low.toFixed(4), '0.7225');
  assert.equal(winRateInterval(10, 10).high, 1);
});

test('Newcombe method 10 matches the worked example and reverses direction', () => {
  // Method 10 reproduced at https://joseph.research.mcgill.ca/PBelisle/ProportionsDiffCIsNewcombe.html
  const a = { wins: 48, games: 80 };
  const b = { wins: 56, games: 70 };
  const result = compareWinRates(a, b);
  assert.ok(Math.abs(result.difference - 0.2) < 1e-15);
  assert.equal(result.low.toFixed(4), '0.0524');
  assert.equal(result.high.toFixed(4), '0.3339');
  assert.equal(result.verdict, 'better');
  const reverse = compareWinRates(b, a);
  assert.equal(reverse.difference, -result.difference);
  assert.equal(reverse.low, -result.high);
  assert.equal(reverse.high, -result.low);
  assert.equal(reverse.verdict, 'worse');
});

test('Newcombe handles unknown, zero wins, all wins, and overlapping intervals', () => {
  const empty = { wins: 0, games: 0 };
  const zero = { wins: 0, games: 10 };
  const all = { wins: 10, games: 10 };
  for (const [a, b] of [[empty, all], [all, empty], [empty, empty]]) {
    assert.deepEqual(compareWinRates(a, b), { difference: null, low: null, high: null, verdict: 'unclear' });
  }
  const extremes = compareWinRates(zero, all);
  assert.equal(extremes.low.toFixed(4), '0.6075');
  assert.equal(extremes.high, 1);
  assert.equal(extremes.verdict, 'better');
  for (const side of [zero, all]) {
    const equal = compareWinRates(side, side);
    assert.equal(equal.difference, 0);
    assert.equal(equal.low.toFixed(4), '-0.2775');
    assert.equal(equal.high.toFixed(4), '0.2775');
    assert.equal(equal.verdict, 'unclear');
  }
  assert.equal(compareWinRates({ wins: 50, games: 100 }, { wins: 51, games: 100 }).verdict, 'unclear');
});

test('sample sizes match the two-proportion normal approximation', () => {
  // Formula: https://www.stata.com/manuals/pss-2powertwoproportions.pdf (equal allocation).
  assert.equal(gamesNeeded(0.1, 0.1), 199);
  assert.equal(gamesNeeded(0.5, 0.1), 388);
  assert.equal(gamesNeeded(0.25, 0.05), 1251);
  assert.equal(gamesNeeded(0.5, 0.1, { power: 0.9 }), 519);
  assert.equal(gamesNeeded(0.5, 0.1, { power: 0.99 }), 905);
  assert.equal(gamesNeeded(0.6, -0.1), 388);
  assert.equal(gamesNeeded(0.5, 0), Infinity);
  assert.ok(Number.isFinite(gamesNeeded(0, 0.1)));
  assert.ok(Number.isFinite(gamesNeeded(1, -0.1)));
});

test('invalid counts and planning inputs are rejected', () => {
  for (const [wins, games] of [[-1, 10], [11, 10], [0, -1], [0.5, 10], [0, NaN], [0, Infinity]]) {
    assert.throws(() => winRateInterval(wins, games), RangeError);
    assert.throws(() => compareWinRates({ wins, games }, { wins: 0, games: 0 }), RangeError);
  }
  for (const args of [[-0.1, 0.1], [1.1, -0.1], [0.9, 0.2], [0.1, -0.2], [NaN, 0.1], [0.5, Infinity],
    [0.5, 0.1, { power: 0 }], [0.5, 0.1, { power: 1 }], [0.5, 0.1, { power: NaN }]]) {
    assert.throws(() => gamesNeeded(...args), RangeError);
  }
});

test('Bradley-Terry recovers simulated strengths and the starter edge', () => {
  const truth = { A: 1, B: 0.7, C: 0.4, D: 0.1, E: -0.1, F: -0.4, G: -0.7, H: -1 };
  const gamma = 0.3;
  const games = simulateRoundRobin(truth, { gamma, repeats: 20, seed: 20261110 });
  const fit = fitBradleyTerry(games);
  assert.equal(fit.skipped, 0);
  assert.ok(fit.converged);
  assert.ok(Math.abs(fit.gamma - gamma) < 0.2, `gamma ${fit.gamma}`);
  for (const [deck, value] of Object.entries(truth)) {
    assert.ok(Math.abs(fit.theta.get(deck) - value) < 0.3, `${deck}: fitted ${fit.theta.get(deck)}, true ${value}`);
  }
});

test('fitted order matches score order on a balanced round robin', () => {
  const truth = { A: 1.5, B: 0.75, C: 0, D: -0.75, E: -1.5 };
  const games = simulateRoundRobin(truth, { gamma: 0.2, repeats: 10, seed: 7 });
  const fit = fitBradleyTerry(games);
  const wins = new Map(Object.keys(truth).map(deck => [deck, 0]));
  for (const game of games) wins.set(game.winner, wins.get(game.winner) + 1);
  const byTheta = [...fit.theta].sort((a, b) => b[1] - a[1]).map(([deck]) => deck);
  const byScore = [...wins].sort((a, b) => b[1] - a[1]).map(([deck]) => deck);
  assert.deepEqual(byTheta, byScore);
  assert.equal(new Set(wins.values()).size, Object.keys(truth).length);
});

test('the ridge keeps a zero-win deck finite', () => {
  const order = { A: 0, B: 1, C: 2, D: 3 };
  const games = [];
  for (const a of Object.keys(order)) {
    for (const b of Object.keys(order)) {
      if (a !== b) games.push({ a, b, winner: order[a] < order[b] ? a : b });
    }
  }
  const fit = fitBradleyTerry(games, { ridge: 0.25 });
  assert.ok(Number.isFinite(fit.theta.get('D')));
  assert.ok(Math.abs(fit.theta.get('D')) < 5);
  assert.ok(fit.theta.get('D') < fit.theta.get('A'));
});

test('perfect-winner data converges to the penalized ridge optimum', () => {
  const decks = ['A', 'B', 'C', 'D'];
  const rank = new Map(decks.map((deck, index) => [deck, index]));
  const games = [];
  for (let repeat = 0; repeat < 10; repeat++) {
    for (const a of decks) {
      for (const b of decks) {
        if (a !== b) games.push({ a, b, winner: rank.get(a) < rank.get(b) ? a : b });
      }
    }
  }
  const ridge = 0.25;
  const fit = fitBradleyTerry(games, { ridge });
  assert.equal(fit.converged, true);
  assert.equal(fit.warning, undefined);
  const optimum = { A: 4.293, B: 1.348, C: -1.348, D: -4.293 };
  for (const [deck, value] of Object.entries(optimum)) {
    assert.ok(Math.abs(fit.theta.get(deck) - value) < 0.01, `${deck}: ${fit.theta.get(deck)}`);
  }
  // Penalized score equations: sum of residuals - ridge * theta = 0.
  const score = new Map(decks.map(deck => [deck, 0]));
  let gammaScore = 0;
  for (const { a, b, winner } of games) {
    const probability = sigmoid(fit.theta.get(a) - fit.theta.get(b) + fit.gamma);
    const residual = (winner === a ? 1 : 0) - probability;
    score.set(a, score.get(a) + residual);
    score.set(b, score.get(b) - residual);
    gammaScore += residual;
  }
  for (const deck of decks) {
    assert.ok(Math.abs(score.get(deck) - ridge * fit.theta.get(deck)) < 1e-9, `${deck} score`);
  }
  assert.ok(Math.abs(gammaScore) < 1e-9);
});

test('a design where a theta shift absorbs gamma reports confounding', () => {
  // A and C always start against B and D, so theta(A,C) - theta(B,D) and gamma trade off.
  const games = [
    { a: 'A', b: 'B', winner: 'B' },
    { a: 'A', b: 'D', winner: 'A' },
    { a: 'C', b: 'B', winner: 'C' },
    { a: 'C', b: 'D', winner: 'D' },
  ];
  const fit = fitBradleyTerry(games);
  assert.equal(fit.converged, false);
  assert.equal(typeof fit.warning, 'string');
  assert.ok(fit.warning.length > 0);
});

test('one-sided pairs alone do not flag confounding', () => {
  // A transitive one-order round robin still identifies gamma, as does a balanced one missing a game.
  const oneOrder = [
    { a: 'A', b: 'B', winner: 'B' },
    { a: 'A', b: 'C', winner: 'A' },
    { a: 'B', b: 'C', winner: 'C' },
  ];
  assert.equal(fitBradleyTerry(oneOrder).warning, undefined);
  const decks = ['A', 'B', 'C', 'D'];
  const balanced = [];
  for (const a of decks) for (const b of decks) if (a !== b) balanced.push({ a, b, winner: a < b ? a : b });
  balanced.pop();
  const fit = fitBradleyTerry(balanced);
  assert.equal(fit.warning, undefined);
  assert.equal(fit.converged, true);
});

test('Luce with two players equals Bradley-Terry without a starter term', () => {
  const rng = mulberry32(42);
  const games = [];
  const pods = [];
  for (let game = 0; game < 60; game++) {
    const winner = rng() < 0.65 ? 'A' : 'B';
    games.push({ a: 'A', b: 'B', winner });
    pods.push({ players: ['A', 'B'], winner });
  }
  const bt = fitBradleyTerry(games, { starter: false });
  const luce = fitLuceWinner(pods);
  assert.ok(bt.converged && luce.converged);
  assert.equal(bt.gamma, 0);
  for (const deck of ['A', 'B']) {
    assert.ok(Math.abs(bt.theta.get(deck) - luce.theta.get(deck)) < 1e-6, deck);
  }
});

test('Luce perfect-winner data converges to the penalized ridge optimum', () => {
  const pods = Array.from({ length: 10 }, () => ({ players: ['A', 'B', 'C', 'D'], winner: 'A' }));
  const ridge = 0.25;
  const fit = fitLuceWinner(pods, { ridge });
  assert.equal(fit.converged, true);
  const score = new Map(['A', 'B', 'C', 'D'].map(deck => [deck, 0]));
  for (const { players, winner } of pods) {
    const denominator = players.reduce((sum, deck) => sum + Math.exp(fit.theta.get(deck)), 0);
    for (const deck of players) {
      const probability = Math.exp(fit.theta.get(deck)) / denominator;
      score.set(deck, score.get(deck) + (deck === winner ? 1 : 0) - probability);
    }
  }
  for (const [deck, value] of score) {
    assert.ok(Math.abs(value - ridge * fit.theta.get(deck)) < 1e-9, `${deck} score`);
  }
});

test('pair-block bootstrap is deterministic and covers the true strengths', () => {
  const truth = { A: 1.2, B: 0.4, C: -0.4, D: -1.2 };
  const games = simulateRoundRobin(truth, { repeats: 8, seed: 99 });
  const fit = sample => fitBradleyTerry(sample, { starter: false });
  const first = pairBlockBootstrap(games, fit, { reps: 120, seed: 5 });
  const second = pairBlockBootstrap(games, fit, { reps: 120, seed: 5 });
  assert.deepEqual(first, second);
  for (const [deck, value] of Object.entries(truth)) {
    const interval = first.get(deck);
    assert.ok(interval.low <= value && value <= interval.high, `${deck}: [${interval.low}, ${interval.high}] vs ${value}`);
    assert.ok(interval.low < interval.high);
  }
});

test('draws and unknown results are skipped and counted', () => {
  const games = [
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'B' },
    { a: 'A', b: 'B', winner: null },
    { a: 'A', b: 'B', winner: 'draw' },
    { a: 'B', b: 'A' },
  ];
  const fit = fitBradleyTerry(games);
  assert.equal(fit.skipped, 3);
  assert.equal(fit.draws, 1);
  assert.equal(fit.theta.size, 2);
});

test('half-win draws give each side half a win and default excludes them', () => {
  // A beats B twice and B beats A once; the fourth game is a draw. With no starter
  // term and a negligible ridge, the symmetric two-deck optimum is theta_A = logit(p) / 2.
  const games = [
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'A' },
    { a: 'A', b: 'B', winner: 'B' },
    { a: 'A', b: 'B', draw: true },
  ];
  const binary = fitBradleyTerry(games, { starter: false, ridge: 1e-9 });
  const half = fitBradleyTerry(games, { starter: false, ridge: 1e-9, draws: 'half' });
  assert.equal(binary.draws, 1);
  assert.equal(half.draws, 1);
  assert.equal(binary.skipped, 1);
  assert.equal(half.skipped, 0);
  assert.ok(Math.abs(binary.theta.get('A') - Math.LN2 / 2) < 1e-9);
  assert.ok(Math.abs(binary.theta.get('B') + Math.LN2 / 2) < 1e-9);
  assert.ok(Math.abs(half.theta.get('A') - Math.log(5 / 3) / 2) < 1e-9);
  assert.ok(Math.abs(half.theta.get('B') + Math.log(5 / 3) / 2) < 1e-9);
});

test('the default draw option leaves the binary fit unchanged', () => {
  const games = [
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'B' },
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'B' },
  ];
  const implicit = fitBradleyTerry(games);
  const explicit = fitBradleyTerry(games, { draws: 'exclude' });
  assert.throws(() => fitBradleyTerry(games, { draws: 'include' }), RangeError);
  assert.deepEqual([...implicit.theta], [...explicit.theta]);
  assert.equal(implicit.gamma, explicit.gamma);
  assert.equal(implicit.skipped, explicit.skipped);
  assert.equal(implicit.draws, 0);
  assert.equal(explicit.draws, 0);
});

test('non-finite deck ids are skipped and counted', () => {
  const games = [
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'B' },
    { a: NaN, b: 'B', winner: 'B' },
    { a: 'A', b: NaN, winner: 'A' },
    { a: null, b: 'C', winner: 'C' },
    { a: 'C', b: '', winner: 'C' },
    { a: Infinity, b: 'B', winner: 'B' },
    { a: {}, b: 'B', winner: 'B' },
  ];
  const fit = fitBradleyTerry(games);
  assert.equal(fit.skipped, 6);
  assert.deepEqual([...fit.theta.keys()].sort(), ['A', 'B']);

  const pods = [
    { players: ['A', 'B'], winner: 'A' },
    { players: ['A', NaN], winner: 'A' },
    { players: [null, 'B'], winner: 'B' },
    { players: ['A', ''], winner: 'A' },
    { players: ['A', Infinity], winner: 'A' },
  ];
  const luce = fitLuceWinner(pods);
  assert.equal(luce.skipped, 4);
  assert.deepEqual([...luce.theta.keys()].sort(), ['A', 'B']);

  const bootstrap = pairBlockBootstrap([
    { a: 'A', b: 'B', winner: 'A' },
    { a: 'B', b: 'A', winner: 'B' },
    { a: NaN, b: 'C', winner: 'C' },
    { a: 'C', b: null, winner: 'C' },
  ], sample => fitBradleyTerry(sample, { starter: false }), { reps: 10, seed: 3 });
  assert.deepEqual([...bootstrap.keys()].sort(), ['A', 'B']);
});

test('finite numeric deck ids are accepted', () => {
  const fit = fitBradleyTerry([
    { a: 1, b: 2, winner: 1 },
    { a: 2, b: 1, winner: 2 },
  ]);
  assert.equal(fit.skipped, 0);
  assert.deepEqual([...fit.theta.keys()].sort(), [1, 2]);
});

test('expected field rate averages both seat orders', () => {
  const theta = new Map([['A', 0.5], ['B', -0.2], ['C', -0.3]]);
  const gamma = 0.25;
  const opponents = [-0.2, -0.3];
  const expected = opponents.reduce((sum, other) =>
    sum + (sigmoid(0.5 - other + gamma) + sigmoid(0.5 - other - gamma)) / 2, 0) / opponents.length;
  assert.ok(Math.abs(expectedFieldRate(theta, 'A', { gamma }) - expected) < 1e-12);
  assert.throws(() => expectedFieldRate(theta, 'missing'), RangeError);
});

// Simulate independent games within correlated pods, inspecting only the four planned looks.
function simulateSequential(effect, seed) {
  const rng = mulberry32(seed);
  let rejected = 0;
  let early = 0;
  for (let run = 0; run < 2000; run++) {
    const pods = [];
    for (let i = 0; i < 40; i++) {
      const u = 0.08 * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
      const p = Math.max(0, Math.min(1, 0.25 + u));
      const q = Math.max(0, Math.min(1, p + effect));
      const pod = { a: { wins: 0, games: 10 }, b: { wins: 0, games: 10 } };
      for (let game = 0; game < 10; game++) {
        pod.a.wins += rng() < p;
        pod.b.wins += rng() < q;
      }
      pods.push(pod);
      if ((i + 1) % 10 === 0) {
        const result = sequentialLook(pods, { look: (i + 1) / 10 });
        if (result.verdict === 'better' || result.verdict === 'worse') {
          rejected++;
          if (i < 39) early++;
          break;
        }
      }
    }
  }
  return { rate: rejected / 2000, early };
}

test('sequential looks control false alarms and detect a ten-point difference', (t) => {
  const nullResult = simulateSequential(0, 12345);
  const power = simulateSequential(0.1, 54321);
  t.diagnostic(`false-alarm rate: ${nullResult.rate}; power: ${power.rate}; early: ${power.early}`);
  // Allow simulation noise around the 0.05 target, without relaxing the acceptance threshold.
  assert.ok(nullResult.rate <= 0.065);
  assert.ok(power.rate >= 0.6);
  assert.ok(power.early > 0);
});


test('sequential boundaries, stopping decisions and missing data', () => {
  assert.equal(OBF_LOOKS, 4);
  const pods = Array.from({ length: 10 }, (_, i) => ({ a: { wins: i % 3, games: 10 }, b: { wins: i % 4, games: 10 } }));
  for (const [index, expected] of [4.048, 2.862, 2.337, 2.024].entries()) {
    assert.ok(Math.abs(sequentialLook(pods, { look: index + 1 }).boundary - expected) < 0.001);
  }
  assert.equal(sequentialLook([], { look: 1 }).reason, 'no data');
  assert.equal(sequentialLook(pods.slice(0, 9), { look: 1 }).reason, 'too few pods');
  assert.equal(sequentialLook(pods.slice(0, 9), { look: 4 }).stop, false);
  const identical = Array.from({ length: 10 }, () => ({ a: { wins: 1, games: 10 }, b: { wins: 2, games: 10 } }));
  assert.equal(sequentialLook(identical, { look: 4 }).reason, 'no variation');
  const final = sequentialLook(pods, { look: 4 });
  assert.equal(final.stop, true);
  assert.equal(final.verdict, 'unclear');
  assert.equal(final.reason, 'final look');
  assert.throws(() => sequentialLook(pods, { look: 1, looks: 3 }), RangeError);
  assert.throws(() => sequentialLook(pods, { look: 1, alpha: 0.1 }), RangeError);
  assert.throws(() => sequentialLook(pods, { look: 0 }), RangeError);
});

test('sequential look uses pooled rates and paired residuals for unequal pod sizes', () => {
  const pods = [
    { a: { wins: 1, games: 2 }, b: { wins: 2, games: 3 } },
    { a: { wins: 1, games: 4 }, b: { wins: 1, games: 2 } },
    { a: { wins: 0, games: 0 }, b: { wins: 0, games: 0 } },
  ];
  const result = sequentialLook(pods, { look: 1, minPods: 2 });
  const expectedSe = Math.sqrt(2 * (((2 - 3/5 * 3)/5 - (1 - 2/6 * 2)/6) ** 2 + ((1 - 3/5 * 2)/5 - (1 - 2/6 * 4)/6) ** 2));
  assert.equal(result.pods, 2);
  assert.ok(Math.abs(result.difference - (3/5 - 2/6)) < 1e-12);
  assert.ok(Math.abs(result.se - expectedSe) < 1e-12);
});
