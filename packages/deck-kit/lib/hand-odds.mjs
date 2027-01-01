import { reviewCardProperties } from './card-properties.mjs';
import { hypergeometricAtLeast } from './odds.mjs';
import { ambiguousLand, choose, isLand, normalizeName } from './util.mjs';

const MAX_LIBRARY_SIZE = 10_000;
const MAX_DRAWS = 100;
const MAX_REQUIREMENTS = 12;
const MAX_GROUPS = 2_000;
const MAX_STATES = 100_000;
const MAX_TRANSITIONS = 2_000_000;

/** Exact composition odds for a seven-card opener and one natural draw each turn. */
export function drawConsistency(deck, properties) {
  const size = deck.main.reduce((total, entry) => total + entry.quantity, 0);
  if (size < 40 || size > MAX_LIBRARY_SIZE || deck.unknown.length ||
      deck.main.some(({ card }) => !card.type_line?.trim() || ambiguousLand(card))) return null;

  const lands = deck.main.reduce((total, { card, quantity }) => total + (isLand(card) ? quantity : 0), 0);
  const opener = 7;
  const turnThree = opener + 3;
  const landGroups = [{ count: lands, tags: ['land'] }, { count: size - lands, tags: [] }];
  const result = {
    assumptions: [
      `${size}-card library, 7-card opener, a draw each turn starting on turn 1, no mulligans`,
      'Playable land faces count as lands',
    ],
    keepableOpener: jointHandProbability(landGroups, { draws: opener, requirements: { land: { min: 2, max: 4 } } }),
    threeLandsByTurnThree: hypergeometricAtLeast(size, lands, turnThree, 3),
    averageLandsInOpener: opener * lands / size,
  };

  const commander = deck.commanders[0];
  const manaValue = commander?.card.cmc;
  if (deck.commanders.length === 1 && commander.quantity === 1 && commander.card.type_line?.trim() &&
      Number.isSafeInteger(manaValue) && manaValue >= 1) {
    result.commanderOnCurve = hypergeometricAtLeast(size, lands, Math.min(size, opener + manaValue), manaValue);
    result.assumptions.push('Lands for the commander count land drops only and ignore colors, tapped lands and other mana sources');
  }

  const review = properties == null ? null : reviewCardProperties(deck, properties);
  if (review?.complete) {
    const rampNames = new Set(review.cards.filter(row => row.section === 'main' && row.roles.includes('ramp'))
      .map(row => normalizeName(row.name)));
    const ramp = deck.main.reduce((total, { card, quantity }) =>
      total + (rampNames.has(normalizeName(card.name)) ? quantity : 0), 0);
    result.rampByTurnThree = hypergeometricAtLeast(size, ramp, turnThree);
    result.twoRampByTurnThree = hypergeometricAtLeast(size, ramp, turnThree, 2);
    result.assumptions.push('Ramp means drawing a card tagged as ramp in a complete signed review');
  }
  return result;
}

/**
 * Exact combinatorial probability under a uniformly random, without-replacement
 * draw. This models the opening sample only: no mulligan or card sequencing.
 * Throws if input size or DP work exceeds the documented finite numeric limits.
 */
export function jointHandProbability(groups, { draws = 7, requirements } = {}) {
  if (!Array.isArray(groups)) throw new TypeError('groups must be an array');
  if (!Number.isSafeInteger(draws) || draws < 0 || draws > MAX_DRAWS) {
    throw new RangeError(`draws must be an integer from 0 to ${MAX_DRAWS}`);
  }
  if (groups.length > MAX_GROUPS) throw new RangeError(`groups cannot exceed ${MAX_GROUPS}`);

  let librarySize = 0;
  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw new TypeError('each group must be an object');
    }
    if (!Number.isSafeInteger(group.count) || group.count < 0) {
      throw new TypeError('group count must be a nonnegative safe integer');
    }
    if (!Array.isArray(group.tags) || group.tags.some((tag) => typeof tag !== 'string' || tag.length === 0)) {
      throw new TypeError('group tags must be an array of nonempty strings');
    }
    if (new Set(group.tags).size !== group.tags.length) throw new TypeError('group tags must not contain duplicates');
    librarySize += group.count;
    if (!Number.isSafeInteger(librarySize) || librarySize > MAX_LIBRARY_SIZE) {
      throw new RangeError(`library size cannot exceed ${MAX_LIBRARY_SIZE}`);
    }
  }

  if (requirements === undefined) requirements = {};
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) {
    throw new TypeError('requirements must be an object');
  }
  const entries = Object.entries(requirements);
  if (entries.length > MAX_REQUIREMENTS) throw new RangeError(`requirements cannot exceed ${MAX_REQUIREMENTS} tags`);
  const constraints = entries.map(([tag, requirement]) => {
    if (!tag || !requirement || typeof requirement !== 'object' || Array.isArray(requirement)) {
      throw new TypeError('each requirement must be an object keyed by a nonempty tag');
    }
    if (Object.keys(requirement).some(key => key !== 'min' && key !== 'max')) throw new TypeError('requirement bounds must use min or max');
    const min = Object.hasOwn(requirement, 'min') ? requirement.min : 0;
    const max = requirement.max;
    if (!Number.isSafeInteger(min) || min < 0 || (max !== undefined && (!Number.isSafeInteger(max) || max < 0))) {
      throw new TypeError('requirement min and max must be nonnegative safe integers');
    }
    return { tag, min, max };
  });

  if (draws > librarySize) return 0;
  if (constraints.some(({ min, max }) => max !== undefined && min > max)) return 0;
  if (constraints.some(({ tag, min }) => min > 0 && !groups.some((group) => group.count > 0 && group.tags.includes(tag)))) return 0;
  if (constraints.length === 0) return 1;

  const denominator = choose(librarySize, draws);
  if (!Number.isFinite(denominator) || denominator <= 0) {
    throw new RangeError('draw count exceeds finite combinatorial numeric support');
  }

  // Keep only counts needed to decide whether each bound is satisfied.
  const dimensions = constraints.map((constraint) => ({
    ...constraint,
    cap: constraint.max === undefined ? constraint.min : Math.min(constraint.max, draws) + 1,
  }));
  let states = new Map([[Array(constraints.length + 1).fill(0).join(','), { counts: Array(constraints.length + 1).fill(0), ways: 1 }]]);
  let transitions = 0;

  for (const group of groups) {
    if (group.count === 0) continue;
    const tagIndexes = dimensions.flatMap(({ tag }, index) => group.tags.includes(tag) ? [index + 1] : []);
    const next = new Map();
    for (const { counts, ways } of states.values()) {
      const maxSelected = Math.min(group.count, draws - counts[0]);
      for (let selected = 0; selected <= maxSelected; selected += 1) {
        transitions += 1;
        if (transitions > MAX_TRANSITIONS) throw new RangeError(`dynamic program exceeds ${MAX_TRANSITIONS} transitions`);
        const updated = counts.slice();
        updated[0] += selected;
        let rejected = false;
        for (const index of tagIndexes) {
          const dimension = dimensions[index - 1];
          updated[index] = Math.min(dimension.cap, updated[index] + selected);
          if (dimension.max !== undefined && updated[index] > dimension.max) rejected = true;
        }
        if (rejected) continue;

        const weight = ways * choose(group.count, selected);
        if (!Number.isFinite(weight)) throw new RangeError('dynamic program exceeds finite combinatorial numeric support');
        const key = updated.join(',');
        const existing = next.get(key);
        const totalWays = (existing?.ways ?? 0) + weight;
        if (!Number.isFinite(totalWays)) throw new RangeError('dynamic program exceeds finite combinatorial numeric support');
        if (existing) existing.ways = totalWays;
        else {
          if (next.size >= MAX_STATES) throw new RangeError(`dynamic program exceeds ${MAX_STATES} states`);
          next.set(key, { counts: updated, ways: totalWays });
        }
      }
    }
    states = next;
    if (states.size === 0) return 0;
  }

  let favorable = 0;
  for (const { counts, ways } of states.values()) {
    if (counts[0] !== draws) continue;
    if (dimensions.every(({ min, max }, index) => counts[index + 1] >= min && (max === undefined || counts[index + 1] <= max))) {
      favorable += ways;
      if (!Number.isFinite(favorable)) throw new RangeError('favorable outcomes exceed finite combinatorial numeric support');
    }
  }
  return Math.min(1, Math.max(0, favorable / denominator));
}
