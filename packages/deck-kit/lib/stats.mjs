import { mulberry32 } from './sim.mjs';

const Z95 = 1.959963984540054;
// Gaussian prior precision on theta: 0.25 is a prior SD of 2 logits.
const DEFAULT_RIDGE = 0.25;
const MAX_NEWTON_ITERATIONS = 100;

// Shrink a small sample toward a prior worth `strength` pseudo-games; null when either is unknown.
export function adjustedRate(wins, games, prior, strength = 10) {
  if (games === 0 || prior == null) return null;
  return (wins + strength * prior) / (games + strength);
}

export function winRateInterval(wins, games) {
  if (!Number.isSafeInteger(wins) || !Number.isSafeInteger(games) || wins < 0 || games < wins) {
    throw new RangeError('wins and games must be nonnegative integers with wins <= games');
  }
  if (games === 0) return { rate: null, low: null, high: null };
  const rate = wins / games;
  const z2 = Z95 ** 2;
  const denominator = 1 + z2 / games;
  const center = (rate + z2 / (2 * games)) / denominator;
  const margin = Z95 * Math.sqrt(rate * (1 - rate) / games + z2 / (4 * games ** 2)) / denominator;
  return { rate, low: wins === 0 ? 0 : center - margin, high: wins === games ? 1 : center + margin };
}

export function compareWinRates(a, b) {
  const first = winRateInterval(a.wins, a.games);
  const second = winRateInterval(b.wins, b.games);
  if (first.rate === null || second.rate === null) {
    return { difference: null, low: null, high: null, verdict: 'unclear' };
  }
  const difference = second.rate - first.rate;
  const low = difference - Math.hypot(second.rate - second.low, first.high - first.rate);
  const high = difference + Math.hypot(second.high - second.rate, first.rate - first.low);
  return { difference, low, high, verdict: low > 0 ? 'better' : high < 0 ? 'worse' : 'unclear' };
}

// Acklam's inverse-normal approximation avoids a dependency for the power quantile.
function normalQuantile(p) {
  if (p < 0.02425 || p > 0.97575) {
    const q = Math.sqrt(-2 * Math.log(Math.min(p, 1 - p)));
    const value = (((((-0.007784894002430293 * q - 0.3223964580411365) * q - 2.400758277161838) * q - 2.549732539343734) * q + 4.374664141464968) * q + 2.938163982698783) /
      ((((0.007784695709041462 * q + 0.3224671290700398) * q + 2.445134137142996) * q + 3.754408661907416) * q + 1);
    return p < 0.5 ? value : -value;
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((-39.69683028665376 * r + 220.9460984245205) * r - 275.9285104469687) * r + 138.3577518672690) * r - 30.66479806614716) * r + 2.506628277459239) * q /
    (((((-54.47609879822406 * r + 161.5858368580409) * r - 155.6989798598866) * r + 66.80131188771972) * r - 13.28068155288572) * r + 1);
}

export function gamesNeeded(baseRate, difference, { power = 0.8 } = {}) {
  const otherRate = baseRate + difference;
  if (!Number.isFinite(baseRate) || baseRate < 0 || baseRate > 1 ||
      !Number.isFinite(difference) || otherRate < 0 || otherRate > 1 ||
      !Number.isFinite(power) || power <= 0.5 || power >= 1) {
    throw new RangeError('rates must be in [0, 1] and power in (0.5, 1)');
  }
  if (difference === 0) return Infinity;
  const pooled = (baseRate + otherRate) / 2;
  // Equal groups: n = [z(.975) sqrt(2 pbar(1-pbar)) + z(power) sqrt(p1(1-p1)+p2(1-p2))]^2 / (p2-p1)^2.
  return Math.ceil((Z95 * Math.sqrt(2 * pooled * (1 - pooled)) +
    normalQuantile(power) * Math.sqrt(baseRate * (1 - baseRate) + otherRate * (1 - otherRate))) ** 2 / difference ** 2);
}

function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const value = Math.exp(x);
  return value / (1 + value);
}

function logSigmoid(x) {
  return x >= 0 ? -Math.log1p(Math.exp(-x)) : x - Math.log1p(Math.exp(x));
}

function logSumExp(values) {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  if (max === -Infinity) return max;
  let sum = 0;
  for (const value of values) sum += Math.exp(value - max);
  return max + Math.log(sum);
}

// Gaussian elimination with partial pivoting. Mutates the matrix and vector.
function solveLinear(matrix, vector) {
  const size = vector.length;
  for (let column = 0; column < size; column++) {
    let pivot = column;
    for (let row = column + 1; row < size; row++) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    }
    if (Math.abs(matrix[pivot][column]) < 1e-12) return null;
    if (pivot !== column) {
      [matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
      [vector[column], vector[pivot]] = [vector[pivot], vector[column]];
    }
    const divisor = matrix[column][column];
    for (let row = column + 1; row < size; row++) {
      const factor = matrix[row][column] / divisor;
      if (factor === 0) continue;
      for (let k = column; k < size; k++) matrix[row][k] -= factor * matrix[column][k];
      vector[row] -= factor * vector[column];
    }
  }
  const solution = new Float64Array(size);
  for (let row = size - 1; row >= 0; row--) {
    let sum = vector[row];
    for (let k = row + 1; k < size; k++) sum -= matrix[row][k] * solution[k];
    solution[row] = sum / matrix[row][row];
  }
  return solution;
}

function thetaValue(theta, deck) {
  return theta instanceof Map ? theta.get(deck) : theta?.[deck];
}

function thetaEntries(theta) {
  return theta instanceof Map ? [...theta.entries()] : Object.entries(theta ?? {});
}

function percentile(sorted, p) {
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (position - low) * (sorted[high] - sorted[low]);
}

function pairKey(a, b) {
  return JSON.stringify([String(a), String(b)].sort());
}

function resolveRidge(ridge) {
  if (!Number.isFinite(ridge) || ridge < 0) throw new RangeError('ridge must be a finite nonnegative number');
  return ridge;
}

function isValidDeckId(deck) {
  return (typeof deck === 'string' && deck.length > 0) ||
    (typeof deck === 'number' && Number.isFinite(deck));
}

const SEAT_ORDER_WARNING = 'seat order is confounded with deck strength; each pair needs both seat orders';

// gamma is unidentified exactly when some deck potential phi gives phi[a] - phi[b] = 1 for every
// game (a starts): then a theta shift absorbs gamma. One-sided pairs alone don't cause this.
function seatOrdersConfounded(observations, n) {
  const edges = Array.from({ length: n }, () => []);
  for (const { a, b } of observations) {
    edges[a].push([b, -1]);
    edges[b].push([a, 1]);
  }
  const phi = new Array(n).fill(null);
  for (let root = 0; root < n; root++) {
    if (phi[root] !== null) continue;
    phi[root] = 0;
    const queue = [root];
    while (queue.length) {
      const deck = queue.pop();
      for (const [other, delta] of edges[deck]) {
        if (phi[other] === null) {
          phi[other] = phi[deck] + delta;
          queue.push(other);
        } else if (phi[other] !== phi[deck] + delta) {
          return false;
        }
      }
    }
  }
  return true;
}

// P(a beats b) = sigmoid(theta_a - theta_b + gamma). A game's a is the starter,
// so `starter: false` drops gamma and fits plain Bradley-Terry.
// `draws: 'half'` keeps drawn games and gives each side half a win; the default
// excludes them from the fit while still reporting the count.
export function fitBradleyTerry(games, { starter = true, ridge = DEFAULT_RIDGE, draws = 'exclude' } = {}) {
  if (!Array.isArray(games)) throw new TypeError('games must be an array');
  ridge = resolveRidge(ridge);
  if (draws !== 'exclude' && draws !== 'half') throw new RangeError("draws must be 'exclude' or 'half'");

  const decks = [];
  const index = new Map();
  const addDeck = deck => {
    if (!index.has(deck)) {
      index.set(deck, decks.length);
      decks.push(deck);
    }
    return index.get(deck);
  };
  const observations = [];
  let skipped = 0, drawn = 0;
  for (const game of games) {
    if (!game || !isValidDeckId(game.a) || !isValidDeckId(game.b) || game.a === game.b) {
      skipped++;
      continue;
    }
    const a = addDeck(game.a);
    const b = addDeck(game.b);
    if (game.draw || game.winner === 'draw') {
      drawn++;
      if (draws === 'exclude') {
        skipped++;
        continue;
      }
      observations.push({ a, b, y: 0.5 });
      continue;
    }
    // Accept a deck id as the winner, or the literal seat labels 'a' / 'b'.
    const side = game.winner === game.a ? 'a' : game.winner === game.b ? 'b'
      : game.winner === 'a' ? 'a' : game.winner === 'b' ? 'b' : null;
    if (!side) {
      skipped++;
      continue;
    }
    observations.push({ a, b, y: side === 'a' ? 1 : 0 });
  }

  const n = decks.length;
  const theta = new Map(decks.map(deck => [deck, 0]));
  if (observations.length === 0) {
    return { theta, gamma: 0, iterations: 0, converged: true, skipped, draws: drawn };
  }
  const confounded = starter && seatOrdersConfounded(observations, n);

  const size = n + (starter ? 1 : 0);
  const params = new Float64Array(size);
  const penalized = values => {
    let result = 0;
    for (let k = 0; k < n; k++) result -= 0.5 * ridge * values[k] ** 2;
    for (const { a, b, y } of observations) {
      const eta = values[a] - values[b] + (starter ? values[n] : 0);
      result += y === 0.5 ? 0.5 * (logSigmoid(eta) + logSigmoid(-eta)) : logSigmoid(y ? eta : -eta);
    }
    return result;
  };

  let iterations = 0;
  let converged = false;
  for (let iteration = 0; iteration < MAX_NEWTON_ITERATIONS; iteration++) {
    const gradient = new Float64Array(size);
    const information = Array.from({ length: size }, () => new Float64Array(size));
    for (let k = 0; k < n; k++) {
      information[k][k] += ridge;
      gradient[k] -= ridge * params[k];
    }
    for (const { a, b, y } of observations) {
      const eta = params[a] - params[b] + (starter ? params[n] : 0);
      const probability = sigmoid(eta);
      const weight = probability * (1 - probability);
      const residual = y - probability;
      gradient[a] += residual;
      gradient[b] -= residual;
      if (starter) gradient[n] += residual;
      information[a][a] += weight;
      information[b][b] += weight;
      information[a][b] -= weight;
      information[b][a] -= weight;
      if (starter) {
        information[a][n] += weight;
        information[n][a] += weight;
        information[b][n] -= weight;
        information[n][b] -= weight;
        information[n][n] += weight;
      }
    }
    const step = solveLinear(information, gradient);
    if (!step) break;
    const current = penalized(params);
    let next = null;
    let scale = 1;
    for (let attempt = 0; attempt < 30; attempt++) {
      next = new Float64Array(size);
      for (let k = 0; k < size; k++) next[k] = params[k] + scale * step[k];
      if (penalized(next) >= current - 1e-12 * Math.max(1, Math.abs(current))) break;
      scale /= 2;
      next = null;
    }
    if (!next) break;
    let maxStep = 0;
    for (let k = 0; k < size; k++) {
      maxStep = Math.max(maxStep, Math.abs(next[k] - params[k]));
      params[k] = next[k];
    }
    iterations++;
    if (maxStep < 1e-9) {
      converged = true;
      break;
    }
  }

  // The likelihood is shift-invariant, and the penalized score equations sum
  // to -ridge * sum(theta), so the optimum already has mean 0; centring is exact.
  let mean = 0;
  for (let k = 0; k < n; k++) mean += params[k];
  mean /= n;
  for (let k = 0; k < n; k++) theta.set(decks[k], params[k] - mean);
  return {
    theta,
    gamma: starter ? params[n] : 0,
    iterations,
    converged: converged && !confounded,
    skipped,
    draws: drawn,
    ...(confounded ? { warning: SEAT_ORDER_WARNING } : {}),
  };
}

// Luce winner model for pods: P(i wins) = exp(theta_i) / sum(exp(theta)).
export function fitLuceWinner(pods, options = {}) {
  return fitLuce(pods, options, false);
}

export function fitLuceOrder(pods, options = {}) {
  return fitLuce(pods, options, true);
}

function fitLuce(pods, { ridge = DEFAULT_RIDGE } = {}, useOrder) {
  if (!Array.isArray(pods)) throw new TypeError('pods must be an array');
  ridge = resolveRidge(ridge);

  const decks = [];
  const index = new Map();
  const addDeck = deck => {
    if (!index.has(deck)) {
      index.set(deck, decks.length);
      decks.push(deck);
    }
    return index.get(deck);
  };
  const observations = [];
  let skipped = 0, order_games = 0, winner_only_games = 0;
  for (const pod of pods) {
    const players = pod?.players;
    if (!Array.isArray(players) || players.length < 2 || !players.every(isValidDeckId)) {
      skipped++;
      continue;
    }
    for (const player of players) addDeck(player);
    if (new Set(players).size !== players.length || !players.includes(pod.winner)) {
      skipped++;
      continue;
    }
    const losers = players.filter(player => player !== pod.winner);
    const rounds = losers.map(player => pod.elimination_rounds?.[player]);
    const full = useOrder && rounds.every(round => Number.isFinite(round) && round > 0) && new Set(rounds).size === losers.length;
    if (full) {
      order_games++;
      const order = [pod.winner, ...losers.sort((a, b) => pod.elimination_rounds[b] - pod.elimination_rounds[a])];
      for (let i = 0; i < order.length - 1; i++) observations.push({ players: order.slice(i).map(player => index.get(player)), winner: 0 });
    } else {
      winner_only_games++;
      observations.push({ players: players.map(player => index.get(player)), winner: players.indexOf(pod.winner) });
    }
  }

  const n = decks.length;
  const theta = new Map(decks.map(deck => [deck, 0]));
  if (observations.length === 0) {
    return { theta, iterations: 0, converged: true, skipped, ...(useOrder ? { order_games, winner_only_games } : {}) };
  }

  const params = new Float64Array(n);
  const penalized = values => {
    let result = 0;
    for (let k = 0; k < n; k++) result -= 0.5 * ridge * values[k] ** 2;
    for (const { players, winner } of observations) {
      const etas = players.map(player => values[player]);
      result += etas[winner] - logSumExp(etas);
    }
    return result;
  };

  let iterations = 0;
  let converged = false;
  for (let iteration = 0; iteration < MAX_NEWTON_ITERATIONS; iteration++) {
    const gradient = new Float64Array(n);
    const information = Array.from({ length: n }, () => new Float64Array(n));
    for (let k = 0; k < n; k++) {
      information[k][k] += ridge;
      gradient[k] -= ridge * params[k];
    }
    for (const { players, winner } of observations) {
      const logDenominator = logSumExp(players.map(player => params[player]));
      const probabilities = players.map(player => Math.exp(params[player] - logDenominator));
      for (let i = 0; i < players.length; i++) {
        gradient[players[i]] += (i === winner ? 1 : 0) - probabilities[i];
        for (let j = 0; j < players.length; j++) {
          information[players[i]][players[j]] += (i === j ? probabilities[i] : 0) - probabilities[i] * probabilities[j];
        }
      }
    }
    const step = solveLinear(information, gradient);
    if (!step) break;
    const current = penalized(params);
    let next = null;
    let scale = 1;
    for (let attempt = 0; attempt < 30; attempt++) {
      next = new Float64Array(n);
      for (let k = 0; k < n; k++) next[k] = params[k] + scale * step[k];
      if (penalized(next) >= current - 1e-12 * Math.max(1, Math.abs(current))) break;
      scale /= 2;
      next = null;
    }
    if (!next) break;
    let maxStep = 0;
    for (let k = 0; k < n; k++) {
      maxStep = Math.max(maxStep, Math.abs(next[k] - params[k]));
      params[k] = next[k];
    }
    iterations++;
    if (maxStep < 1e-9) {
      converged = true;
      break;
    }
  }

  // As in Bradley-Terry, the penalized score equations imply mean(theta) = 0.
  let mean = 0;
  for (let k = 0; k < n; k++) mean += params[k];
  mean /= n;
  for (let k = 0; k < n; k++) theta.set(decks[k], params[k] - mean);
  return { theta, iterations, converged, skipped, ...(useOrder ? { order_games, winner_only_games } : {}) };
}

// Hold all games with the same four decks together, including seat rotations.
export function compareLuceHeldOut(games, { folds = 5, seed = 1, reps = 2000 } = {}) {
  if (!Array.isArray(games)) throw new TypeError('games must be an array');
  if (!Number.isInteger(folds) || folds < 2 || !Number.isInteger(reps) || reps < 1 || !Number.isFinite(seed)) throw new RangeError('invalid comparison options');
  const blocks = new Map();
  for (const game of games) {
    if (!Array.isArray(game?.players) || game.players.length !== 4 || !game.players.every(isValidDeckId) || new Set(game.players).size !== 4 || !game.players.includes(game.winner)) throw new Error('expected valid four-player games');
    const key = JSON.stringify([...game.players].sort());
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push(game);
  }
  const pods = [...blocks.values()], rng = mulberry32(seed);
  for (let i = pods.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pods[i], pods[j]] = [pods[j], pods[i]]; }
  if (pods.length < 2) return { pods: pods.length, games: games.length, verdict: 'underpowered' };
  const scores = [];
  let unseen_games = 0;
  for (let fold = 0; fold < Math.min(folds, pods.length); fold++) {
    const train = pods.filter((_, i) => i % Math.min(folds, pods.length) !== fold).flat();
    const winner = fitLuceWinner(train), order = fitLuceOrder(train);
    if (!winner.converged || !order.converged) return { pods: pods.length, games: games.length, verdict: 'fit did not converge' };
    const loss = (game, fit) => {
      const values = game.players.map(p => fit.theta.get(p) ?? 0);
      return logSumExp(values) - values[game.players.indexOf(game.winner)];
    };
    for (let i = fold; i < pods.length; i += Math.min(folds, pods.length)) {
      const block = pods[i];
      unseen_games += block.filter(g => g.players.some(p => !winner.theta.has(p))).length;
      scores.push({ n: block.length, winner: block.reduce((s, g) => s + loss(g, winner), 0), order: block.reduce((s, g) => s + loss(g, order), 0) });
    }
  }
  const mean = (sample, key) => sample.reduce((s, x) => s + x[key], 0) / sample.reduce((s, x) => s + x.n, 0);
  const winner_loss = mean(scores, 'winner'), order_loss = mean(scores, 'order');
  const samples = [];
  for (let r = 0; r < reps; r++) {
    const sample = Array.from({ length: scores.length }, () => scores[Math.floor(rng() * scores.length)]);
    samples.push(mean(sample, 'winner') - mean(sample, 'order'));
  }
  samples.sort((a, b) => a - b);
  const low = percentile(samples, 0.025), high = percentile(samples, 0.975);
  return { pods: pods.length, games: games.length, unseen_games, winner_loss, order_loss, uniform_loss: Math.log(4), difference: winner_loss - order_loss, low, high,
    verdict: pods.length < 40 ? 'underpowered' : low > 0 ? 'order predicts better' : high < 0 ? 'winner-only predicts better' : 'unclear' };
}

// Resample whole unordered-pair blocks (both seat orders together), refit, and
// return percentile intervals. `fit` takes a game sample and returns { theta }.
export function pairBlockBootstrap(games, fit, { reps = 1000, seed = 1, level = 0.95 } = {}) {
  if (!Array.isArray(games)) throw new TypeError('games must be an array');
  if (typeof fit !== 'function') throw new TypeError('fit must be a function returning { theta }');
  if (!Number.isInteger(reps) || reps < 1) throw new RangeError('reps must be a positive integer');
  if (!Number.isFinite(level) || level <= 0 || level >= 1) throw new RangeError('level must be between 0 and 1');

  const blocks = new Map();
  const decks = [];
  const seen = new Set();
  for (const game of games) {
    if (!game || !isValidDeckId(game.a) || !isValidDeckId(game.b) || game.a === game.b) continue;
    for (const deck of [game.a, game.b]) {
      if (!seen.has(deck)) {
        seen.add(deck);
        decks.push(deck);
      }
    }
    const key = pairKey(game.a, game.b);
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push(game);
  }
  const samples = [...blocks.values()];
  if (samples.length === 0) return new Map();

  const rng = mulberry32(seed);
  const values = new Map(decks.map(deck => [deck, []]));
  for (let rep = 0; rep < reps; rep++) {
    const sample = [];
    for (let block = 0; block < samples.length; block++) {
      sample.push(...samples[Math.floor(rng() * samples.length)]);
    }
    const result = fit(sample);
    for (const deck of decks) {
      const value = thetaValue(result?.theta, deck);
      if (Number.isFinite(value)) values.get(deck).push(value);
    }
  }

  const tail = (1 - level) / 2;
  const intervals = new Map();
  for (const deck of decks) {
    const sorted = values.get(deck).sort((a, b) => a - b);
    intervals.set(deck, sorted.length
      ? { low: percentile(sorted, tail), high: percentile(sorted, 1 - tail) }
      : { low: null, high: null });
  }
  return intervals;
}

// Mean win probability against every other deck, averaged over both seat orders.
export function expectedFieldRate(theta, deck, { gamma = 0 } = {}) {
  const own = thetaValue(theta, deck);
  if (!Number.isFinite(own)) throw new RangeError('deck is not present in theta');
  if (!Number.isFinite(gamma)) throw new RangeError('gamma must be a finite number');
  let total = 0;
  let opponents = 0;
  for (const [other, value] of thetaEntries(theta)) {
    if (other === deck || !Number.isFinite(value)) continue;
    const difference = own - value;
    total += (sigmoid(difference + gamma) + sigmoid(difference - gamma)) / 2;
    opponents++;
  }
  return opponents ? total / opponents : NaN;
}

// Pod-cluster bootstrap for B minus A: games in one pod share opponents and seats, so resample whole pods.
// Each pod is { a: { wins, games }, b: { wins, games } }; returns a percentile interval and a verdict.
export function podBootstrapDifference(pods, { reps = 2000, seed = 1, level = 0.95 } = {}) {
  const usable = pods.filter((pod) => pod.a.games + pod.b.games > 0);
  const rate = (sample, arm) => {
    let wins = 0;
    let games = 0;
    for (const pod of sample) {
      wins += pod[arm].wins;
      games += pod[arm].games;
    }
    return games ? wins / games : null;
  };
  const difference = usable.length && rate(usable, 'a') != null && rate(usable, 'b') != null ? rate(usable, 'b') - rate(usable, 'a') : null;
  // Under two pods, resampling pods says nothing; report the point estimate only.
  if (difference == null || usable.length < 2) return { difference, low: null, high: null, verdict: 'unclear', pods: usable.length };
  const rng = mulberry32(seed);
  const values = [];
  for (let rep = 0; rep < reps; rep++) {
    const sample = Array.from({ length: usable.length }, () => usable[Math.floor(rng() * usable.length)]);
    const a = rate(sample, 'a');
    const b = rate(sample, 'b');
    if (a != null && b != null) values.push(b - a);
  }
  values.sort((x, y) => x - y);
  const tail = (1 - level) / 2;
  const low = percentile(values, tail);
  const high = percentile(values, 1 - tail);
  return { difference, low, high, verdict: low > 0 ? 'better' : high < 0 ? 'worse' : 'unclear', pods: usable.length };
}

export const OBF_LOOKS = 4;

// Paired pod-cluster sandwich standard error for the difference of pooled rates.
export function sequentialLook(pods, { look, looks = OBF_LOOKS, alpha = 0.05, minPods = 10 }) {
  // shortcut: only four equally spaced looks at two-sided 5%, upgrade when other designs are calibrated.
  if (looks !== OBF_LOOKS || alpha !== 0.05) throw new RangeError('only four looks at alpha 0.05 are supported');
  if (!Number.isInteger(look) || look < 1 || look > looks) throw new RangeError('look must be an integer between 1 and looks');
  if (!Number.isInteger(minPods) || minPods < 2) throw new RangeError('minPods must be an integer of at least 2');
  const usable = pods.filter(pod => pod.a.games + pod.b.games > 0);
  const totals = { a: { wins: 0, games: 0 }, b: { wins: 0, games: 0 } };
  for (const pod of usable) {
    for (const arm of ['a', 'b']) {
      totals[arm].wins += pod[arm].wins;
      totals[arm].games += pod[arm].games;
    }
  }
  const a = totals.a.games ? totals.a.wins / totals.a.games : null;
  const b = totals.b.games ? totals.b.wins / totals.b.games : null;
  const difference = a == null || b == null ? null : b - a;
  const result = { look, looks, pods: usable.length, difference, se: null, z: null, boundary: 2.024 * Math.sqrt(looks / look), stop: false, verdict: 'continue', reason: null };
  if (difference == null) return { ...result, reason: 'no data' };
  if (usable.length < minPods) return { ...result, reason: 'too few pods' };
  let sumSquares = 0;
  for (const pod of usable) {
    const residual = (pod.b.wins - b * pod.b.games) / totals.b.games - (pod.a.wins - a * pod.a.games) / totals.a.games;
    sumSquares += residual * residual;
  }
  const se = Math.sqrt(usable.length / (usable.length - 1) * sumSquares);
  if (se === 0) return { ...result, se, reason: 'no variation' };
  const z = difference / se;
  if (Math.abs(z) > result.boundary) return { ...result, se, z, stop: true, verdict: z > 0 ? 'better' : 'worse', reason: 'boundary crossed' };
  if (look === looks) return { ...result, se, z, stop: true, verdict: 'unclear', reason: 'final look' };
  return { ...result, se, z };
}
