import { choose, chooseExact } from './util.mjs';

// Convert an exact BigInt ratio to a double without overflowing either side.
// Scaling leaves ~60 significant bits, so the result is accurate to roughly
// 1e-16 relative; ratios too small for a double underflow to zero.
function exactRatio(numerator, denominator) {
  if (numerator === 0n) return 0;
  if (denominator === 0n) return Number.NaN;
  const shift = denominator.toString(2).length - numerator.toString(2).length + 60;
  if (shift >= 0) return Number((numerator << BigInt(shift)) / denominator) / 2 ** shift;
  return Number(numerator / (denominator << BigInt(-shift))) * 2 ** -shift;
}

// BigInt form of the same tail sum, used only when a direct term is non-finite.
// Consecutive terms are exact integer ratios, so this stays exact for
// populations in the thousands where choose(N, n) exceeds the double range.
function exactAtLeast(population, successes, draws, atLeast) {
  const failures = population - successes;
  const maximum = Math.min(successes, draws);
  const minimum = Math.max(0, draws - failures);
  const start = Math.max(atLeast, minimum);
  if (start > maximum) return 0;
  let term = chooseExact(successes, start) * chooseExact(failures, draws - start);
  let total = term;
  for (let hits = start; hits < maximum && term !== 0n; hits += 1) {
    term = (term * BigInt(successes - hits) * BigInt(draws - hits))
      / BigInt(hits + 1) / BigInt(failures - draws + hits + 1);
    total += term;
  }
  return exactRatio(total, chooseExact(population, draws));
}

export function hypergeometricAtLeast(population, successes, draws, atLeast = 1) {
  if (population < 0 || successes < 0 || successes > population || draws < 0 || draws > population) {
    throw new Error('hypergeometric inputs are out of range');
  }
  if (atLeast <= 0) return 1;
  const total = choose(population, draws);
  if (!Number.isFinite(total)) return exactAtLeast(population, successes, draws, atLeast);
  let probability = 0;
  const maximum = Math.min(successes, draws);
  for (let hits = atLeast; hits <= maximum; hits += 1) {
    const term = (choose(successes, hits) * choose(population - successes, draws - hits)) / total;
    if (!Number.isFinite(term)) return exactAtLeast(population, successes, draws, atLeast);
    probability += term;
  }
  return Math.min(1, Math.max(0, probability));
}

export function tappedProbability(lands, tapped, first = 3) {
  if (lands < first) return null;
  if (tapped < 0 || tapped > lands) throw new Error('tapped lands must be between 0 and total lands');
  const ratio = choose(lands - tapped, first) / choose(lands, first);
  if (Number.isFinite(ratio)) return 1 - ratio;
  return 1 - exactRatio(chooseExact(lands - tapped, first), chooseExact(lands, first));
}
