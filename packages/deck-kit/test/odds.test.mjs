import test from 'node:test';
import assert from 'node:assert/strict';
import { hypergeometricAtLeast, tappedProbability } from '../lib/odds.mjs';

test('tapped-land probability matches the authored 37-land checks', () => {
  assert.equal(tappedProbability(37, 12).toFixed(4), '0.7040');
  assert.equal(tappedProbability(37, 9).toFixed(4), '0.5784');
});

test('hypergeometric probability has a known value', () => {
  assert.equal(hypergeometricAtLeast(10, 3, 2, 1).toFixed(6), '0.533333');
  assert.equal(hypergeometricAtLeast(10, 3, 2, 2).toFixed(6), '0.066667');
  assert.equal(hypergeometricAtLeast(10, 3, 2, 0), 1);
});
