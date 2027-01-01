import test from 'node:test';
import assert from 'node:assert/strict';
import { hypergeometricAtLeast, tappedProbability } from '../lib/odds.mjs';
import { choose } from '../lib/util.mjs';

// Pre-fix implementations, copied verbatim as the bit-for-bit oracle.
function oldChoose(n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) return 0;
  k = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return result;
}

function oldHypergeometricAtLeast(population, successes, draws, atLeast = 1) {
  if (atLeast <= 0) return 1;
  let probability = 0;
  const maximum = Math.min(successes, draws);
  for (let hits = atLeast; hits <= maximum; hits += 1) {
    probability += (oldChoose(successes, hits) * oldChoose(population - successes, draws - hits)) / oldChoose(population, draws);
  }
  return Math.min(1, Math.max(0, probability));
}

function oldTappedProbability(lands, tapped, first = 3) {
  return 1 - oldChoose(lands - tapped, first) / oldChoose(lands, first);
}

// Exact BigInt reference: the same tail sum evaluated with integers only.
function bigChoose(n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) return 0n;
  k = Math.min(k, n - k);
  let result = 1n;
  for (let i = 1; i <= k; i += 1) result = (result * BigInt(n - k + i)) / BigInt(i);
  return result;
}

function bigRatio(numerator, denominator) {
  if (numerator === 0n) return 0;
  const shift = denominator.toString(2).length - numerator.toString(2).length + 60;
  if (shift >= 0) return Number((numerator << BigInt(shift)) / denominator) / 2 ** shift;
  return Number(numerator / (denominator << BigInt(-shift))) * 2 ** -shift;
}

function bigHypergeometricAtLeast(population, successes, draws, atLeast) {
  const failures = population - successes;
  const maximum = Math.min(successes, draws);
  const start = Math.max(atLeast, Math.max(0, draws - failures));
  if (start > maximum) return 0;
  let term = bigChoose(successes, start) * bigChoose(failures, draws - start);
  let total = term;
  for (let hits = start; hits < maximum && term !== 0n; hits += 1) {
    term = (term * BigInt(successes - hits) * BigInt(draws - hits))
      / BigInt(hits + 1) / BigInt(failures - draws + hits + 1);
    total += term;
  }
  return bigRatio(total, bigChoose(population, draws));
}

function assertClose(actual, expected, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected a finite value, got ${actual}`);
  const error = Math.abs(actual - expected) / Math.abs(expected);
  assert.ok(error < 1e-12, `${label}: ${actual} differs from ${expected} by ${error}`);
}

test('normal deck sizes stay bit-for-bit identical to the pre-fix helpers', () => {
  for (const [n, k] of [[10, 3], [37, 3], [37, 12], [60, 24], [99, 7], [250, 100], [250, 125]]) {
    assert.equal(choose(n, k), oldChoose(n, k), `choose(${n}, ${k})`);
  }
  for (const [population, successes, draws, atLeast] of [
    [10, 3, 2, 1],
    [60, 24, 7, 1],
    [99, 37, 7, 3],
    [250, 125, 7, 1],
    [250, 50, 60, 20],
  ]) {
    assert.equal(
      hypergeometricAtLeast(population, successes, draws, atLeast),
      oldHypergeometricAtLeast(population, successes, draws, atLeast),
      `hypergeometricAtLeast(${population}, ${successes}, ${draws}, ${atLeast})`,
    );
  }
  for (const [lands, tapped, first] of [[37, 12, 3], [37, 9, 3], [99, 33, 5], [250, 100, 20]]) {
    assert.equal(tappedProbability(lands, tapped, first), oldTappedProbability(lands, tapped, first),
      `tappedProbability(${lands}, ${tapped}, ${first})`);
  }
});

test('huge populations return the exact finite tail probability', () => {
  for (const [population, successes, draws, atLeast] of [
    [5000, 2500, 2500, 1250],
    [10000, 5000, 5000, 2500],
    [10000, 5000, 500, 250],
    [10000, 3000, 7000, 2100],
    [10000, 10, 5000, 1],
  ]) {
    const actual = hypergeometricAtLeast(population, successes, draws, atLeast);
    const expected = bigHypergeometricAtLeast(population, successes, draws, atLeast);
    assertClose(actual, expected, `P(X >= ${atLeast}) for ${population}/${successes}/${draws}`);
  }
});

test('huge populations keep tapped-land odds finite', () => {
  for (const [lands, tapped, first] of [[10000, 7, 1000], [5000, 2500, 2500], [10000, 5000, 1000]]) {
    const actual = tappedProbability(lands, tapped, first);
    const expected = 1 - bigRatio(bigChoose(lands - tapped, first), bigChoose(lands, first));
    assertClose(actual, expected, `tappedProbability(${lands}, ${tapped}, ${first})`);
  }
});

// Independent exact oracle: literal tail sum of C(K,k)*C(N-K,n-k) / C(N,n)
// with members computed directly, then a scaled BigInt division.
function exactChoose(n, k) {
  if (k < 0 || k > n) return 0n;
  let value = 1n;
  for (let i = 1; i <= Math.min(k, n - k); i += 1) {
    value = (value * BigInt(n - Math.min(k, n - k) + i)) / BigInt(i);
  }
  return value;
}

function exactScaledRatio(numerator, denominator) {
  if (numerator === 0n) return 0;
  const shift = BigInt(denominator.toString(2).length - numerator.toString(2).length + 60);
  if (shift >= 0n) return Number((numerator << shift) / denominator) / 2 ** Number(shift);
  return Number(numerator / (denominator << -shift)) * 2 ** Number(-shift);
}

function tailOracle(population, successes, draws, atLeast) {
  const failures = population - successes;
  const maximum = Math.min(successes, draws);
  const minimum = Math.max(0, draws - failures);
  const start = Math.max(atLeast, minimum);
  if (start > maximum) return 0;
  let numerator = 0n;
  for (let hits = start; hits <= maximum; hits += 1) {
    numerator += exactChoose(successes, hits) * exactChoose(failures, draws - hits);
  }
  return exactScaledRatio(numerator, exactChoose(population, draws));
}

function relativeDifference(actual, expected) {
  assert.ok(Number.isFinite(actual), `expected a finite value, got ${actual}`);
  return Math.abs(actual - expected) / Math.abs(expected);
}

test('overflowing denominator returns the known positive value for N=1028', () => {
  const value = hypergeometricAtLeast(1028, 514, 514, 257);
  assert.ok(value > 0);
  assert.ok(relativeDifference(value, 0.524867186718132) < 1e-12);
});

test('tiny tail probability for N=1200 matches the exact oracle relatively', () => {
  const value = hypergeometricAtLeast(1200, 600, 600, 560);
  const oracle = tailOracle(1200, 600, 600, 560);
  assert.ok(value > 0);
  assert.ok(oracle > 1e-235 && oracle < 1e-234);
  assert.ok(relativeDifference(value, oracle) < 1e-9);
});

test('monotonic tails around N=1028 are non-increasing and match the oracle', () => {
  let previous = Infinity;
  for (let atLeast = 250; atLeast <= 264; atLeast += 1) {
    const value = hypergeometricAtLeast(1028, 514, 514, atLeast);
    const oracle = tailOracle(1028, 514, 514, atLeast);
    assert.ok(value <= previous, `tail increased at atLeast=${atLeast}`);
    assert.ok(relativeDifference(value, oracle) < 1e-12, `mismatch at atLeast=${atLeast}`);
    previous = value;
  }
});

test('ordinary-size control matches the exact oracle relatively', () => {
  const value = hypergeometricAtLeast(99, 36, 10, 3);
  const oracle = tailOracle(99, 36, 10, 3);
  assert.ok(relativeDifference(value, oracle) < 1e-12);
});
