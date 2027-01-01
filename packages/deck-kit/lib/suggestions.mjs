import { analyzeDeck, classifyLand, classifyLandEntry, classifyRamp, FLOOR_ROLES, landSupport, LOW_CURVE, PRECON, ROLE_LABELS, ROLE_PATTERNS, roleFloorFor } from './analysis.mjs';
import { buildEffectGraph, loadReviewedEffects } from './card-effects.mjs';
import { commanderMechanicTerms } from './commander-mechanics.mjs';
import { createNameIndex, resolveName, unknownNameMessage } from './data.mjs';
import { strengthParts } from './strength.mjs';
import { budgetPrice } from './prices.mjs';
import { referenceDecksFor } from './commander-cards.mjs';
import { countInclusion, matchRefDecks } from './refs.mjs';
import {
  assessSocialPolicy,
  normalizeLegacySocialPreferences,
  normalizeSocialPolicy,
  socialExclusionConflicts,
  socialPolicyReport,
  tableNoGoCheck,
} from './social-policy.mjs';
import { applySwaps, colourAccessChanges, colourAccessText } from './swaps.mjs';
import { conceptSeedMatchNames, suggestThemePlan } from './theme-plan.mjs';
import { formatPrice, isBasicLand, isLand, isSpellLand, isSuppliedBasic, normalizeName, singletonLimit } from './util.mjs';
import { validateDeck, validatePool } from './validate.mjs';

// Ordered objectives from the ticket. A lower objective only breaks ties inside
// the tolerance of every higher one; unknowns stay unknown and never become a
// measured value. Fun has no percentage tolerance: it is an explicit yes/no list.
// #38 puts the structured social policy right after fun; it ranks, never rejects.
export const OBJECTIVE_ORDER = Object.freeze(['fun', 'social', 'theme', 'strength', 'consistency']);
export const OBJECTIVE_TOLERANCES = Object.freeze({ fun: 0, social: 0.1, theme: 0.1, strength: 0.05, consistency: 2 });
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 5;
export const DEFAULT_MAX_CANDIDATES = 240;
export const DEFAULT_MAX_CUTS = 16;
export const PLAY_RATE_MARGIN = 0.05;
const UNKNOWN_PRICE_CAP = 10;
const mechanicNamesCache = new WeakMap(); // loaded card arrays are not changed after loading

const ROLE_FLOOR_KEYS = ['ramp', 'draw', 'removal', 'wipes'];
const NON_DECK_TYPE = /\b(?:Token|Emblem|Stickers?|Attraction|Contraption|Phenomenon|Plane|Scheme|Vanguard|Conspiracy|Dungeon)\b/i;
const NO_GO_ALIASES = new Map([
  ['mld', 'mass-land-denial'],
  ['mass-land-denial', 'mass-land-denial'],
  ['land-destruction', 'mass-land-denial'],
  ['land denial', 'mass-land-denial'],
  ['extra-turns', 'extra-turns'],
  ['extra turns', 'extra-turns'],
  ['game-changers', 'game-changers'],
  ['game changers', 'game-changers'],
  ['gc', 'game-changers'],
  ['two-card-combos', 'two-card-combos'],
  ['infinite-combos', 'two-card-combos'],
  ['combos', 'two-card-combos'],
  ['tutors', 'tutors'],
  ['stax', 'stax'],
  ['board-wipes', 'board-wipes'],
  ['board wipes', 'board-wipes'],
  ['board wipe', 'board-wipes'],
  ['wipes', 'board-wipes'],
  ['theft', 'theft'],
  ['control-magic', 'theft'],
  ['control magic', 'theft'],
]);
const NO_GO_LABELS = Object.freeze({
  'mass-land-denial': 'mass land denial',
  'extra-turns': 'extra turns',
  'game-changers': 'Game Changers',
  'two-card-combos': 'two-card combos / infinite combos',
  tutors: 'tutors',
  stax: 'stax / rule-of-law effects',
  'board-wipes': 'board wipes',
  theft: 'theft / control magic',
});

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function roleInfoFor(card, { review = null, tags = null } = {}) {
  const reviewed = review?.cards && Object.entries(review.cards).find(([name]) => normalizeName(name) === normalizeName(card?.name));
  if (reviewed) return { roles: Array.isArray(reviewed[1]) ? [...new Set(reviewed[1])] : [], source: 'reviewed' };
  const roles = [];
  for (const role of FLOOR_ROLES) {
    if (role === 'ramp') {
      if (classifyRamp(card, { tags }).isRamp) roles.push(role);
    } else if (ROLE_PATTERNS[role](card)) roles.push(role);
  }
  return { roles, source: 'seed' };
}

function roleMatches(card, role, context) {
  return roleInfoFor(card, context).roles.includes(role);
}

// #1023: the plan names playbooks; a card's bucket is its current playbook entry's roles, else the playbook's seed rules.
const themeBucket = (context, card) => context.theme?.bucketOf(card) ?? null;
// A card with no Oracle text on any face cannot be matched by a playbook's seed rules, so its theme is unknown.
const themeUncheckable = (card) => card.oracle_text == null && !(card.faces ?? []).some((face) => face.oracle_text != null);
const UNCHECKED = 'theme playbooks could not be checked (missing card data)';

function creatureTypes(card) {
  const line = String(card?.type_line ?? '');
  const afterDash = line.includes('—') ? line.split('—').slice(1).join('—') : '';
  return new Set(afterDash.split(/[\s,/]+/).map((word) => word.trim().toLowerCase()).filter(Boolean));
}

function sharedCommanderType(card, commanderCards) {
  const types = creatureTypes(card);
  for (const commander of commanderCards) {
    for (const type of creatureTypes(commander)) {
      if (type && types.has(type)) return type;
    }
  }
  return null;
}

const playRateOf = (card) => strengthParts(card, {}).popularity;

function fitsCommander(card, context) {
  if (!card) return false;
  const name = normalizeName(card.name);
  if (themeBucket(context, card)) return true;
  if (context.hook?.commanderHits?.has(name) || context.deckHook?.commanderHits?.has(name)) return true;
  if (sharedCommanderType(card, context.deck.commanders.map((entry) => entry.card))) return true;
  if (context.mechanicNames?.has(name)) return true;
  return false;
}

function uniqueCards(cards) {
  const seen = new Set();
  return cards.filter((card) => {
    const key = card?.oracle_id ?? normalizeName(card?.name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function deckCopies(deck, card) {
  const name = normalizeName(card?.name);
  if (!name) return 0;
  return [...(deck?.commanders ?? []), ...(deck?.main ?? [])]
    .filter((entry) => normalizeName(entry.card?.name) === name)
    .reduce((total, entry) => total + (entry.quantity ?? 1), 0);
}

// A one-card change cannot create a combo the baseline almostIncluded list did
// not already see. Filtering that exact list by the exact resulting card names
// is therefore exact for included combos, without another network call.
function comboAfterChange(baseline, deck, add, cut) {
  if (!baseline || !Array.isArray(baseline.included) || !Array.isArray(baseline.almostIncluded)) return null;
  const names = new Set([...(deck.commanders ?? []), ...(deck.main ?? [])].map((entry) => normalizeName(entry.card.name)));
  if (deckCopies(deck, cut.entry.card) <= 1) names.delete(normalizeName(cut.entry.card.name));
  names.add(normalizeName(add.name));
  const seen = new Set();
  const included = [];
  for (const combo of [...(baseline.included ?? []), ...(baseline.almostIncluded ?? [])]) {
    if (!Array.isArray(combo.cards) || !combo.cards.length) continue;
    if (!combo.cards.every((name) => names.has(normalizeName(name)))) continue;
    const key = combo.id ?? [...combo.cards].map(normalizeName).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    included.push({ ...combo, count: combo.count ?? combo.cards.length });
  }
  return { identity: baseline.identity ?? null, included, almostIncluded: [] };
}

function collectionQuantity(collection, card) {
  if (!collection) return null;
  if (collection.available instanceof Map) {
    return collection.available.get(card.oracle_id ?? normalizeName(card.name)) ?? collection.available.get(normalizeName(card.name)) ?? 0;
  }
  if (Array.isArray(collection.matched)) {
    const found = collection.matched.find((entry) => entry.card.oracle_id && entry.card.oracle_id === card.oracle_id);
    return found?.quantity ?? 0;
  }
  if (collection instanceof Map) return collection.get(card.oracle_id ?? normalizeName(card.name)) ?? 0;
  if (typeof collection === 'object') return collection[card.oracle_id] ?? collection[normalizeName(card.name)] ?? 0;
  return null;
}

function poolEvidenceFor(deck, pool) {
  if (!pool) return { shortfalls: [], unmatched: 0 };
  if (Array.isArray(pool.matched)) {
    const result = validatePool([deck], pool);
    return { shortfalls: result.shortfalls, unmatched: result.poolUnmatched?.length ?? 0 };
  }
  const shortfalls = [];
  const used = new Map();
  for (const entry of [...(deck.commanders ?? []), ...(deck.main ?? [])]) {
    if (isSuppliedBasic(entry.card)) continue;
    const key = entry.card.oracle_id ?? normalizeName(entry.card.name);
    used.set(key, (used.get(key) ?? 0) + entry.quantity);
  }
  for (const entry of [...(deck.commanders ?? []), ...(deck.main ?? [])]) {
    if (isSuppliedBasic(entry.card)) continue;
    const key = entry.card.oracle_id ?? normalizeName(entry.card.name);
    const available = collectionQuantity(pool, entry.card) ?? 0;
    if ((used.get(key) ?? 0) > available) {
      shortfalls.push({ name: entry.card.name, needed: used.get(key), available, short: used.get(key) - available });
    }
  }
  return { shortfalls: shortfalls.sort((a, b) => a.name.localeCompare(b.name)), unmatched: 0 };
}

function poolRegression(before, after) {
  const beforeByCard = new Map((before ?? []).map((entry) => [normalizeName(entry.name), entry.short]));
  return (after ?? []).filter((entry) => entry.short > (beforeByCard.get(normalizeName(entry.name)) ?? 0));
}

function metricOf(analysis, key) {
  return analysis?.precon?.metrics?.find((metric) => metric.key === key) ?? null;
}

function floorForRole(role, analysis) {
  return role === 'ramp' && analysis?.precon?.lowCurve ? LOW_CURVE.ramp : roleFloorFor(role, analysis?.colorIdentity);
}

// Weakest measured floor first: failing static and reviewed role floors, then
// seed-only role gaps as provisional targets. Ties are deterministic.
export function selectSuggestionTargets(analysis) {
  const targets = [];
  const add = (target) => targets.push(target);
  const lands = metricOf(analysis, 'lands');
  if (lands?.status === 'fail') {
    const low = lands.value < PRECON.lands.min;
    add({
      key: 'static:lands', metricKey: 'lands', kind: 'static', direction: low ? 'add-land' : 'cut-land',
      label: 'lands', floor: low ? PRECON.lands.min : PRECON.lands.max, before: lands.value,
      status: 'fail', reviewed: true, source: 'static floor',
      severity: Math.abs(low ? PRECON.lands.min - lands.value : lands.value - PRECON.lands.max) / PRECON.lands.max,
    });
  }
  const tappedFetch = metricOf(analysis, 'tappedAlwaysFetch');
  if (tappedFetch?.status === 'fail') {
    add({
      key: 'static:tappedAlwaysFetch', metricKey: 'tappedAlwaysFetch', kind: 'static', direction: 'replace-tapped',
      label: 'tapped lands (always+fetch)', floor: PRECON.tappedAlwaysFetch, before: tappedFetch.value,
      status: 'fail', reviewed: true, source: 'static floor',
      severity: (tappedFetch.value - PRECON.tappedAlwaysFetch) / PRECON.tappedAlwaysFetch,
    });
  }
  const tappedFirst = metricOf(analysis, 'tappedFirstThree');
  if (tappedFirst?.status === 'fail') {
    add({
      key: 'static:tappedFirstThree', metricKey: 'tappedFirstThree', kind: 'static', direction: 'replace-tapped',
      label: 'P(tapped in first three lands)', floor: PRECON.tappedFirstThree, before: tappedFirst.value,
      status: 'fail', reviewed: true, source: 'static floor',
      severity: (tappedFirst.value - PRECON.tappedFirstThree) / PRECON.tappedFirstThree,
    });
  }
  const curve = metricOf(analysis, 'nonlandAverageMv');
  if (curve?.status === 'fail') {
    add({
      key: 'static:nonlandAverageMv', metricKey: 'nonlandAverageMv', kind: 'static', direction: 'lower-curve',
      label: 'nonland average MV', floor: analysis.manaLimit ?? PRECON.nonlandAverageMv, before: curve.value,
      status: 'fail', reviewed: true, source: 'static floor',
      severity: (curve.value - (analysis.manaLimit ?? PRECON.nonlandAverageMv)) / (analysis.manaLimit ?? PRECON.nonlandAverageMv),
    });
  }
  for (const role of ROLE_FLOOR_KEYS) {
    const metric = metricOf(analysis, role);
    const floor = floorForRole(role, analysis);
    if (metric?.status === 'fail') {
      add({
        key: `role:${role}`, metricKey: role, kind: 'role', role, direction: 'role',
        label: ROLE_LABELS[role] ?? role, floor, before: metric.value, seed: metric.seed,
        status: 'fail', reviewed: analysis?.review?.complete === true, source: 'reviewed role counts',
        severity: (floor - metric.value) / Math.max(1, floor),
      });
    } else if (metric?.status === 'unreviewed' && typeof metric.seed === 'number' && metric.seed < floor) {
      add({
        key: `role:${role}`, metricKey: role, kind: 'role', role, direction: 'role',
        label: ROLE_LABELS[role] ?? role, floor, before: metric.seed, seed: metric.seed,
        status: 'unreviewed', reviewed: false, source: 'seed only; role review incomplete',
        severity: ((floor - metric.seed) / Math.max(1, floor)) * 0.5,
      });
    }
  }
  return targets.sort((a, b) => {
    const rank = (target) => (target.status === 'fail' ? 0 : 1);
    return rank(a) - rank(b) || b.severity - a.severity || a.key.localeCompare(b.key);
  });
}

export function normalizeNoGos(values = []) {
  const result = [];
  const unknown = [];
  for (const raw of values) {
    for (const part of String(raw).split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)) {
      const normalized = NO_GO_ALIASES.get(part);
      if (!normalized) unknown.push(part);
      else if (!result.includes(normalized)) result.push(normalized);
    }
  }
  if (unknown.length) throw new Error(`unknown --no-go value(s): ${unknown.join(', ')}; use ${[...new Set(NO_GO_ALIASES.values())].join(', ')}`);
  return result;
}

// Compare two objective score records. A known higher-preference difference
// decides before any lower objective is read. Unknown never becomes zero.
export function compareObjectiveScores(left, right) {
  for (const key of OBJECTIVE_ORDER) {
    const a = left?.[key];
    const b = right?.[key];
    const tolerance = OBJECTIVE_TOLERANCES[key] ?? 0;
    if (!a?.known && !b?.known) continue;
    // A social preference is a soft ranking signal. If either side's evidence
    // is unknown, do not claim the unknown side is worse; let a lower objective
    // decide instead of reading missing evidence as a penalty.
    if (key === 'social' && (!a?.known || !b?.known)) continue;
    if (a?.known && !b?.known) return -1;
    if (!a?.known && b?.known) return 1;
    const difference = Number(a.value) - Number(b.value);
    if (!Number.isFinite(difference) || Math.abs(difference) <= tolerance) continue;
    return difference > 0 ? -1 : 1;
  }
  return 0;
}

// Colour regressions rank last; objective ties then break by price and name.
export function compareProposals(left, right) {
  return Number(left.colour_access?.changes.some((change) => change.regression) ?? false)
      - Number(right.colour_access?.changes.some((change) => change.regression) ?? false)
    || compareObjectiveScores(left.preferences, right.preferences)
    || (left.add.price.incremental_price == null ? Infinity : left.add.price.incremental_price)
      - (right.add.price.incremental_price == null ? Infinity : right.add.price.incremental_price)
    || left.add.name.localeCompare(right.add.name);
}

function strengthScore(card, target, context) {
  if (!target) {
    const playRate = playRateOf(card);
    return {
      known: playRate != null,
      value: playRate,
      proxy: true,
      components: { play_rate: playRate },
      note: 'play rate, a popularity signal; actual strength unknown',
    };
  }
  const info = roleInfoFor(card, context);
  let roleFill = 0;
  if (target?.kind === 'role') roleFill = info.roles.includes(target.role) ? (info.source === 'reviewed' ? 1 : 0.6) : 0;
  else if (target) roleFill = targetMatches(card, target, context) ? 1 : 0;
  const cmc = typeof card.cmc === 'number' ? card.cmc : null;
  const efficiency = cmc == null ? 0.5 : clamp(1 - cmc / 8, 0, 1);
  return {
    known: true,
    value: clamp(roleFill * 0.7 + efficiency * 0.3, 0, 1),
    proxy: true,
    components: { role_fill: roleFill, role_source: info.source, efficiency, cmc },
    note: 'Role/efficiency proxy only; actual card strength is unknown and no win rate is claimed.',
  };
}

export function consistencyScore(analysis) {
  // manaSourceLedger checks carry short/probability, not a status. A null
  // probability is unknown; it must not be read as a pass or a failure.
  const checks = analysis?.manaSources?.checks ?? [];
  const total = checks.length;
  const short = checks.filter((check) => check.short === true).length;
  const unknown = checks.filter((check) => check.probability == null).length;
  const manaStatus = analysis?.manaSources?.status ?? null;
  const tapped = analysis?.tapped?.probability;
  const average = analysis?.nonlandAverageMv;
  let value = 100;
  if (total) value -= (short / total) * 25 + (unknown / total) * 10;
  else if (manaStatus === 'unknown') value -= 25;
  if (typeof tapped === 'number') value -= tapped * 40;
  if (typeof average === 'number') value -= Math.max(0, average - (analysis.manaLimit ?? PRECON.nonlandAverageMv)) * 10;
  return {
    known: Number.isFinite(value) && manaStatus !== 'unknown' && (total > 0 || typeof tapped === 'number' || typeof average === 'number'),
    value: clamp(value, 0, 100),
    proxy: true,
    components: {
      mana_checks: total,
      short,
      unknown,
      mana_status: manaStatus,
      tapped_probability: tapped ?? null,
      nonland_average_mv: average ?? null,
    },
    note: 'Analyzed mana/curve proxy (percentage points); short checks and null probabilities are counted directly; no goldfish simulation was run.',
  };
}

function targetMatches(card, target, context) {
  switch (target.direction) {
    case 'role':
      return roleMatches(card, target.role, context);
    case 'add-land':
      return isLand(card);
    case 'cut-land':
      return !isLand(card);
    case 'replace-tapped':
      return isLand(card) && classifyLand(card, context.landSupport) === 'none';
    case 'lower-curve':
      return !isLand(card) && typeof card.cmc === 'number' && card.cmc < target.before;
    default:
      return false;
  }
}

function candidateEligibility(card, { deck, analysis, pool, excluded = new Set(), requireOwned = true }) {
  if (!card) return { ok: false, code: 'unknown-card', reason: 'card not found in card data' };
  if (excluded.has(normalizeName(card.name))) return { ok: false, code: 'excluded-card', reason: 'explicitly excluded by the social policy' };
  if (NON_DECK_TYPE.test(card.type_line ?? '')) return { ok: false, code: 'non-deck-card', reason: `type "${card.type_line}" is not a card that can be included in a Commander deck` };
  if (deck.commanders.some((entry) => normalizeName(entry.card.name) === normalizeName(card.name))) {
    return { ok: false, code: 'commander-card', reason: 'commanders are fixed and cannot be added as a main-deck card' };
  }
  const existing = [...deck.commanders, ...deck.main].find((entry) => normalizeName(entry.card.name) === normalizeName(card.name));
  if (existing) {
    const limit = isBasicLand(card) ? Number.POSITIVE_INFINITY : singletonLimit(card);
    if (existing.quantity + 1 > limit) return { ok: false, code: 'duplicate', reason: 'already in the deck and singleton rules forbid another copy' };
  }
  const legality = card.legalities?.commander;
  if (legality !== 'legal') return { ok: false, code: legality === 'banned' ? 'banned' : 'legality', reason: `Commander legality is ${legality ?? 'unknown'}` };
  if (!Array.isArray(card.color_identity)) return { ok: false, code: 'identity-unknown', reason: 'color identity is unknown' };
  if (analysis.colorIdentity != null) {
    const outside = card.color_identity.filter((color) => !analysis.colorIdentity.includes(color));
    if (outside.length) return { ok: false, code: 'color-identity', reason: `outside commander identity (${outside.join('')})` };
  }
  if (pool && !isSuppliedBasic(card)) {
    const owned = collectionQuantity(pool, card) ?? 0;
    if (requireOwned && owned < 1) return { ok: false, code: 'pool-unowned', reason: 'not in the collection pool' };
    if (!requireOwned && owned > 0) return { ok: false, code: 'pool-owned', reason: 'already owned in the collection pool' };
  }
  return { ok: true };
}

function explicitCandidateCards(cards, names, deck, context) {
  const rejected = [];
  const found = [];
  const seen = new Set();
  const index = createNameIndex(cards);
  for (const name of names) {
    const result = resolveName(index, name);
    if (!result.card) {
      const reason = result.ambiguous?.length
        ? `ambiguous name; matches ${result.ambiguous.join(', ')}`
        : unknownNameMessage(name);
      rejected.push({ name, code: 'unknown-card', reason });
      continue;
    }
    if (seen.has(result.card.oracle_id ?? result.card.name)) continue;
    seen.add(result.card.oracle_id ?? result.card.name);
    const eligibility = candidateEligibility(result.card, { deck, analysis: context.before, keep: context.keep, pool: context.pool, excluded: context.socialExcluded });
    if (!eligibility.ok) {
      rejected.push({ name: result.card.name, code: eligibility.code, reason: eligibility.reason });
      continue;
    }
    found.push(result.card);
  }
  return { cards: found, rejected };
}

function collectAutoCandidates(cards, target, context) {
  const matches = [];
  for (const card of cards) {
    if (!card || !targetMatches(card, target, context)) continue;
    const eligibility = candidateEligibility(card, { deck: context.deck, analysis: context.before, keep: context.keep, pool: context.pool, excluded: context.socialExcluded });
    if (!eligibility.ok) continue;
    const info = roleInfoFor(card, context);
    const priority = target.kind === 'role' && info.roles.includes(target.role)
      ? (info.source === 'reviewed' ? 0 : 1)
      : target.kind === 'static' ? 0 : 2;
    const landRank = target.kind === 'role' && isLand(card) ? 1 : 0;
    matches.push({ card, priority, landRank, cmc: typeof card.cmc === 'number' ? card.cmc : 99 });
  }
  matches.sort((a, b) => a.priority - b.priority || a.landRank - b.landRank || a.cmc - b.cmc || a.card.name.localeCompare(b.card.name));
  const bounded = matches.slice(0, context.maxCandidates);
  return {
    cards: bounded.map((entry) => entry.card),
    omitted: matches.length - bounded.length,
    rejected: [],
  };
}

function collectThemeCandidates(cards, context) {
  const byName = new Map();
  for (const card of cards) {
    if (!card) continue;
    const key = normalizeName(card.name);
    if (!byName.has(key)) byName.set(key, card);
  }
  const names = new Map();
  if (context.theme) {
    for (const card of cards) {
      if (card && themeBucket(context, card)) names.set(normalizeName(card.name), card);
    }
  }
  for (const name of context.hookCorpusNames ?? []) {
    const key = normalizeName(name);
    if (!names.has(key)) names.set(key, byName.get(key) ?? null);
  }
  for (const name of context.mechanicNames ?? []) {
    const key = normalizeName(name);
    if (!names.has(key)) names.set(key, byName.get(key) ?? null);
  }
  const found = [];
  const omitted = [];
  for (const [name, knownCard] of names) {
    const card = knownCard ?? byName.get(name);
    if (!card || (isLand(card) && !isSpellLand(card))) continue;
    const eligibility = candidateEligibility(card, { deck: context.deck, analysis: context.before, keep: context.keep, pool: context.pool, excluded: context.socialExcluded });
    if (!eligibility.ok) {
      omitted.push({ name: card.name, code: eligibility.code, reason: eligibility.reason });
      continue;
    }
    if (!context.before.commanders.length) continue;
    found.push(card);
  }
  // Commander creature-type candidates are a bounded heuristic, not theme proof.
  const commanderTypes = new Set(context.deck.commanders.flatMap((entry) => [...creatureTypes(entry.card)]));
  if (commanderTypes.size) {
    const seen = new Set(found.map((card) => normalizeName(card.name)));
    for (const card of cards) {
      if (!card || (isLand(card) && !isSpellLand(card)) || seen.has(normalizeName(card.name))) continue;
      if (![...creatureTypes(card)].some((type) => commanderTypes.has(type))) continue;
      if (!candidateEligibility(card, { deck: context.deck, analysis: context.before, keep: context.keep, pool: context.pool, excluded: context.socialExcluded }).ok) continue;
      found.push(card);
      seen.add(normalizeName(card.name));
    }
  }
  // Play rate ranks the whole candidate set before the cap; an unknown rate stays last.
  found.sort((a, b) => {
    const left = playRateOf(a);
    const right = playRateOf(b);
    if (left == null && right != null) return 1;
    if (left != null && right == null) return -1;
    if (left != null && right != null && left !== right) return right - left;
    return (typeof a.cmc === 'number' ? a.cmc : 99) - (typeof b.cmc === 'number' ? b.cmc : 99)
      || a.name.localeCompare(b.name);
  });
  const bounded = found.slice(0, context.maxCandidates);
  return { cards: bounded, omitted: omitted.length + Math.max(0, found.length - bounded.length), rejected: omitted };
}

function hookEvidence(deck, candidateCards) {
  const cards = uniqueCards([...deck.commanders.map((entry) => entry.card), ...deck.main.map((entry) => entry.card), ...candidateCards]);
  try {
    const graph = buildEffectGraph(cards);
    const candidateNames = new Set(candidateCards.map((card) => normalizeName(card.name)));
    const commanderNames = new Set(deck.commanders.map((entry) => normalizeName(entry.card.name)));
    const nodeNames = new Map((graph.nodes ?? []).map((node) => [node.id, normalizeName(node.name)]));
    const hits = new Map();
    const commanderHits = new Set();
    for (const edge of graph.edges ?? []) {
      const names = [nodeNames.get(edge.from), nodeNames.get(edge.to)].filter(Boolean);
      const touchesCommander = names.some((name) => commanderNames.has(name));
      for (const name of candidateNames) {
        if (!names.includes(name)) continue;
        const list = hits.get(name) ?? [];
        list.push(edge);
        hits.set(name, list);
        if (touchesCommander) commanderHits.add(name);
      }
    }
    const reviewed = (graph.cards ?? []).filter((row) => ['reviewed', 'partial'].includes(row.status)).length;
    return {
      state: graph.complete ? 'complete' : 'partial',
      signed: graph.signed === true,
      reviewer: graph.reviewer ?? null,
      date: graph.date ?? null,
      reviewed_cards: reviewed,
      edges: graph.edges?.length ?? 0,
      hits,
      commanderHits,
      limits: graph.limits ?? [],
    };
  } catch (error) {
    return { state: 'unknown', error: error.message, hits: new Map(), commanderHits: new Set(), reviewed_cards: 0, edges: 0, limits: [] };
  }
}

function themeScore(card, hook, context) {
  const name = normalizeName(card.name);
  const bucket = themeBucket(context, card);
  const edge = hook?.hits?.get(name) ?? null;
  const tribe = sharedCommanderType(card, context.deck.commanders.map((entry) => entry.card));
  if (bucket || edge?.length) {
    return {
      known: true,
      value: 1,
      source: [bucket ? `theme plan:${bucket}` : null, edge?.length ? `reviewed #32 hook edge:${edge[0].hook}` : null].filter(Boolean).join('; '),
      hook: edge?.length ? { hook: edge[0].hook, edges: edge.length, conditional: true } : null,
      bucket,
    };
  }
  if (context.theme && themeUncheckable(card)) return { known: false, value: null, source: UNCHECKED, hook: null, bucket: null };
  if (context.theme) return { known: true, value: 0, source: 'not in the plan\'s playbooks', hook: null, bucket: null };
  if (tribe) return { known: true, value: 0.4, source: `commander shares creature type ${tribe} (heuristic; not theme proof)`, hook: null, bucket: null };
  return { known: false, value: null, source: 'no theme plan and no reviewed hook edge', hook: null, bucket: null };
}

// What the cut takes away. This is deliberately scored, not folded into a
// weighted cut cost: fun and theme are higher objectives than strength.
function themeLossScore(cut, hook, context) {
  const name = normalizeName(cut.entry.card.name);
  const bucket = themeBucket(context, cut.entry.card);
  const edge = hook?.hits?.get(name) ?? null;
  const tribe = sharedCommanderType(cut.entry.card, context.deck.commanders.map((entry) => entry.card));
  if (bucket) return { known: true, value: 1, bucket, source: `theme plan:${bucket}` };
  if (edge?.length) return { known: true, value: 1, bucket: null, source: `reviewed #32 hook edge:${edge[0].hook}` };
  if (context.theme && themeUncheckable(cut.entry.card)) return { known: false, value: null, bucket: null, source: UNCHECKED };
  if (context.theme) return { known: true, value: 0, bucket: null, source: 'not in the plan\'s playbooks' };
  if (tribe) return { known: true, value: 0.4, bucket: null, source: `commander shares creature type ${tribe} (heuristic)` };
  return { known: false, value: null, bucket: null, source: 'no theme evidence for the cut' };
}

function themeRegression(add, cut, context) {
  const cutBucket = themeBucket(context, cut.entry.card);
  if (!cutBucket) return null;
  const addBucket = themeBucket(context, add);
  if (addBucket === cutBucket) return null;
  return {
    code: 'theme-regression',
    reason: `would remove theme ${cutBucket} ${cut.entry.card.name} without replacing that ${cutBucket} role (add is ${addBucket ? `a ${addBucket}, not a ${cutBucket}` : 'not in the theme plan'})`,
  };
}

function cutCandidates(deck, target, context) {
  const candidates = [];
  for (const entry of deck.main) {
    if (context.keep.has(normalizeName(entry.card.name))) continue;
    if (target?.kind === 'role' && roleMatches(entry.card, target.role, context)) continue;
    if (target?.direction === 'replace-tapped') {
      const tapped = isLand(entry.card) ? classifyLandEntry(entry.card, context.landSupport).tapped : 'none';
      if (!['always', 'fetch'].includes(tapped)) continue;
    }
    if (target?.direction === 'cut-land' && !isLand(entry.card)) continue;
    if (target?.direction === 'add-land' && isLand(entry.card)) continue;
    if (target?.direction === 'lower-curve' && (isLand(entry.card) || typeof entry.card.cmc !== 'number')) continue;
    const info = roleInfoFor(entry.card, context);
    const bucket = themeBucket(context, entry.card);
    const fun = context.fun.has(normalizeName(entry.card.name));
    candidates.push({
      entry,
      fun_loss: fun ? 1 : 0,
      theme_loss: bucket ? 1 : 0,
      role_loss: info.roles.filter((role) => FLOOR_ROLES.includes(role)).length,
      land_loss: isLand(entry.card) && !['cut-land', 'replace-tapped'].includes(target?.direction) ? 1 : 0,
      curve_loss: target?.direction === 'lower-curve' ? -(entry.card.cmc ?? 0) : 0,
      commander_fit: fitsCommander(entry.card, context),
      play_rate: playRateOf(entry.card),
      roles: info.roles,
      role_source: info.source,
      theme_bucket: bucket,
      fun,
    });
  }
  // Lexicographic by objective loss, never a weighted score that can trade an
  // explicit fun/theme card for strength. The first valid cut is the least
  // costly one in that order.
  const cutRate = (cut) => cut.play_rate ?? Infinity;
  candidates.sort((a, b) => a.fun_loss - b.fun_loss
    || a.theme_loss - b.theme_loss
    || a.role_loss - b.role_loss
    || a.land_loss - b.land_loss
    || a.curve_loss - b.curve_loss
    || Number(a.commander_fit) - Number(b.commander_fit)
    || cutRate(a) - cutRate(b)
    || a.entry.card.name.localeCompare(b.entry.card.name));
  return { all: candidates, used: candidates.slice(0, context.maxCuts) };
}

// #451: a land change is a package against both tapped floors and colour access,
// not a single number. Unknown support or a missing metric stays unknown.
const TAPPED_FLOORS = Object.freeze([
  { key: 'tappedAlwaysFetch', label: 'tapped lands (always+fetch)', floor: PRECON.tappedAlwaysFetch },
  { key: 'tappedFirstThree', label: 'P(tapped in first three lands)', floor: PRECON.tappedFirstThree },
]);

function landMetricText(key, value) {
  if (!Number.isFinite(value)) return 'unknown';
  return key === 'tappedFirstThree' ? `${(value * 100).toFixed(2)}%` : String(value);
}

export function landPackageCheck(before, after, direction) {
  const metrics = TAPPED_FLOORS.map(({ key, label, floor }) => {
    const from = metricOf(before, key);
    const to = metricOf(after, key);
    return {
      key,
      label,
      floor,
      before: from?.value ?? null,
      after: to?.value ?? null,
      before_pass: typeof from?.pass === 'boolean' ? from.pass : null,
      pass: typeof to?.pass === 'boolean' ? to.pass : null,
      status: to?.pass === true ? 'pass' : to?.pass === false ? 'fail' : 'unknown',
    };
  });
  const colour = colourAccessChanges(before?.manaSources, after?.manaSources);
  const regressions = colour.changes.filter((change) => change.regression);
  const missed = metrics.filter((metric) => direction === 'replace-tapped'
    ? metric.before_pass === false
      && (metric.before == null || metric.after == null || metric.after >= metric.before)
    : (metric.before != null && metric.after != null && metric.after > metric.before)
      || (metric.before_pass === true && metric.status === 'fail'));
  const missedWithState = missed.map((metric) => ({
    ...metric,
    state: metric.before == null || metric.after == null
      ? 'unknown'
      : metric.after > metric.before ? 'worse' : 'unchanged',
  }));
  const blocking = metrics.filter((metric) => metric.status !== 'pass');
  const status = blocking.some((metric) => metric.status === 'fail')
    ? 'fail'
    : blocking.length || colour.status === 'unknown' ? 'unknown' : 'pass';
  return {
    status,
    metrics,
    tapped: metrics[0],
    first_three: metrics[1],
    colour: { status: colour.status, changes: colour.changes, regressions },
    blocking: blocking.map((metric) => metric.label),
    missed: missedWithState,
    missed_improvement: missedWithState.map((metric) => metric.label),
  };
}

export function landPackageRejectionReason(landPackage) {
  const clauses = landPackage.missed.map((metric) => {
    const numbers = `${landMetricText(metric.key, metric.before)} → ${landMetricText(metric.key, metric.after)}`;
    if (metric.state === 'unknown') return `cannot be checked: ${metric.label} (${numbers})`;
    if (metric.state === 'worse') return `makes ${metric.label} worse (${numbers})`;
    return `does not improve ${metric.label} (${numbers})`;
  });
  return `land package ${clauses.join(' and ')}: ${landPackageBlockingText(landPackage)}`;
}

function landPackageSummary(landPackage) {
  const row = (metric) =>
    `${metric.label} ${landMetricText(metric.key, metric.before)} → ${landMetricText(metric.key, metric.after)} (floor ${landMetricText(metric.key, metric.floor)}; ${metric.status})`;
  const colour = landPackage.colour.status === 'unknown'
    ? 'colour access unknown'
    : landPackage.colour.regressions.length
      ? `colour access regression: ${landPackage.colour.regressions.map(colourAccessText).join('; ')}`
      : landPackage.colour.changes.length
        ? `colour access: ${landPackage.colour.changes.map(colourAccessText).join('; ')}`
        : 'colour access unchanged';
  return `land package: ${row(landPackage.tapped)}; ${row(landPackage.first_three)}; ${colour}`;
}

function landPackageBlockingText(landPackage) {
  return landPackage.metrics
    .filter((metric) => metric.status !== 'pass' || landPackage.missed_improvement.includes(metric.label))
    .map((metric) => `${metric.label} ${landMetricText(metric.key, metric.before)} → ${landMetricText(metric.key, metric.after)} (floor ${landMetricText(metric.key, metric.floor)}; ${metric.status})`)
    .join('; ');
}

function priceProvenance(card, context) {
  const evidence = card.price_evidence ?? null;
  const market = budgetPrice(card);
  const ownedCopies = collectionQuantity(context.owned ?? context.pool, card);
  // Copies already in the deck use the owned copies first. Only a spare beyond
  // those is free; this includes any-number cards with several copies.
  const retainedCopies = deckCopies(context.deck, card);
  const spareCopies = ownedCopies == null ? null : Math.max(0, ownedCopies - retainedCopies);
  let incremental = market;
  let state = market == null ? 'unknown' : 'known';
  let note = null;
  if (isSuppliedBasic(card)) {
    incremental = 0;
    state = 'basic-supply';
    note = 'Plains, Island, Swamp, Mountain, Forest and Wastes are supplied, not priced as purchases.';
  } else if (spareCopies != null && spareCopies > 0) {
    incremental = 0;
    state = 'owned';
    note = `Owned spare copy after ${retainedCopies} already in the deck (${ownedCopies} owned); incremental purchase price is $0.00.`;
  } else if (ownedCopies != null && ownedCopies > 0) {
    note = `All ${ownedCopies} owned copy/copies are already used by the retained deck; one more copy must be bought.`;
  } else if (market == null) {
    note = 'No usable minimum price; unknown is never treated as free.';
  }
  return {
    currency: 'USD',
    market_price: market,
    incremental_price: incremental,
    state,
    owned_copies: ownedCopies,
    retained_copies: retainedCopies,
    spare_copies: spareCopies,
    source: evidence?.source ?? 'card prices.usd fallback',
    snapshot: evidence?.snapshot ?? null,
    freshness: evidence?.freshness ?? 'unknown',
    coverage: evidence?.coverage ?? 'incomplete',
    cache_state: evidence?.cache_state ?? 'missing',
    missing_finishes: evidence?.missing_finishes ?? null,
    note,
  };
}

// One basis for a role count (the caller passes only a signed review): cards it names use the review's
// roles, and cards it omits use the seed. The review intentionally omits lands
// (lib/review.mjs), so an omitted land has no role. The per-card basis is kept
// so a count that mixes evidence can never look like a reviewed pass.
function roleBasisCount(deck, role, { review = null, tags = null } = {}) {
  const reviewCards = review?.cards && typeof review.cards === 'object' ? review.cards : null;
  const byName = reviewCards
    ? new Map(Object.entries(reviewCards).map(([name, roles]) => [normalizeName(name), Array.isArray(roles) ? roles : []]))
    : null;
  const cards = [];
  for (const entry of [...(deck?.commanders ?? []), ...(deck?.main ?? [])]) {
    const card = entry?.card;
    if (!card) continue;
    const quantity = entry.quantity ?? 1;
    const key = normalizeName(card.name);
    let basis;
    let matches;
    if (byName?.has(key)) {
      basis = 'review';
      matches = byName.get(key).includes(role);
    } else if (byName && isLand(card)) {
      basis = 'review';
      matches = false;
    } else {
      basis = 'seed';
      matches = roleInfoFor(card, { tags }).roles.includes(role);
    }
    if (!matches) continue;
    cards.push({ name: card.name, quantity, basis });
  }
  cards.sort((a, b) => a.name.localeCompare(b.name));
  const countFor = (basis) => cards.filter((card) => card.basis === basis).reduce((total, card) => total + card.quantity, 0);
  return { count: cards.reduce((total, card) => total + card.quantity, 0), review: countFor('review'), seed: countFor('seed'), cards };
}

function targetResult(target, before, after, evidence = {}) {
  if (!target) return { known: true, before: null, after: null, floor: null, pass: true, improved: true, status: 'not-requested', source: 'theme/consistency only' };
  if (target.kind === 'role') {
    const beforeCount = roleBasisCount(evidence.beforeDeck, target.role, evidence);
    const afterCount = roleBasisCount(evidence.afterDeck, target.role, evidence);
    // Any seed-only card in the after count makes the floor unreviewed. Unknown
    // never passes, even when the count reaches or clears the floor.
    const known = afterCount.seed === 0;
    const status = known ? (afterCount.count >= target.floor ? 'pass' : 'fail') : 'unreviewed';
    return {
      known,
      before: beforeCount.count,
      after: afterCount.count,
      floor: target.floor,
      pass: known && status === 'pass',
      improved: afterCount.count > beforeCount.count,
      status,
      basis: afterCount.seed === 0 ? 'review' : afterCount.review === 0 ? 'seed' : 'mixed',
      cards: afterCount.cards,
      before_cards: beforeCount.cards,
      unreviewed: afterCount.cards.filter((card) => card.basis === 'seed').map((card) => card.name),
      source: afterCount.seed === 0 ? 'reviewed role counts' : afterCount.review === 0 ? 'seed counts only' : 'review + seed role counts',
      provisional: status === 'unreviewed',
    };
  }
  const afterMetric = metricOf(after, target.metricKey);
  const value = afterMetric?.value ?? null;
  const known = value != null;
  const higherIsBetter = target.direction === 'add-land';
  const pass = known && (higherIsBetter ? value >= target.floor : value <= target.floor);
  const improved = known && (target.direction === 'add-land' ? value > target.before : value < target.before);
  return { known, before: target.before, after: value, floor: target.floor, pass, improved, status: known ? (pass ? 'pass' : 'fail') : 'unknown', source: 'static metric' };
}

// Exported for the #34 cumulative budget search. Keeping this single helper means
// multi-add states protect the same original passing floors as one-swap #33.
export function floorPreservation(before, after) {
  const afterMap = new Map(after.precon.metrics.map((metric) => [metric.key, metric]));
  const regressions = [];
  const unverified = [];
  const changes = [];
  for (const metric of before.precon.metrics) {
    const next = afterMap.get(metric.key);
    if (!next) continue;
    if (metric.status === 'pass') {
      const retainedRoleFloor = ROLE_FLOOR_KEYS.includes(metric.key)
        && after.review != null
        && after.review.complete !== true;
      if (retainedRoleFloor) {
        // An added card without a review cannot be credited, but it also cannot
        // erase the reviewed cards still retained. Their count is a valid lower
        // bound for protecting a floor that passed before the change.
        const retained = after.review.counts[metric.key].count;
        const floor = floorForRole(metric.key, after);
        if (retained < floor) {
          regressions.push({
            key: metric.key,
            label: metric.label,
            before: metric.value,
            after: retained,
            retained_review_lower_bound: true,
          });
        }
      } else if (next.status === 'fail') {
        regressions.push({ key: metric.key, label: metric.label, before: metric.value, after: next.value });
      } else if (next.status !== 'pass') {
        unverified.push({ key: metric.key, label: metric.label, after_status: next.status });
      }
    }
    if (metric.value !== next.value || metric.status !== next.status) {
      changes.push({ key: metric.key, label: metric.label, before: metric.value, after: next.value, before_status: metric.status, after_status: next.status });
    }
  }
  return {
    status: regressions.length ? 'fail' : unverified.length ? 'unknown' : 'pass',
    regressions,
    unverified,
    changes,
  };
}

// #302: a pace mismatch prompts discussion. Bracket 5 includes non-cEDH tables.
export const BRACKET_EVIDENCE_CEDH_NEAR_ZERO = 0.10;
const FAST_SPEED_LEANS = new Set(['faster', 'much faster']);

function bracketPlayEvidence(after) {
  const axes = after?.bracket?.estimate?.axes ?? {};
  const lean = axes.speed?.lean;
  const score = axes.cedh?.score;
  const speedLean = typeof lean === 'string' ? lean : null;
  const cedhOverlap = typeof score === 'number' && Number.isFinite(score) ? score : null;
  const status = ['much faster', 'faster', 'precon pace'].includes(speedLean) && cedhOverlap != null
    ? 'known'
    : 'unknown';
  return { speed_lean: speedLean, cedh_overlap: cedhOverlap, status };
}

function bracketReadoutText(status, reason, evidence) {
  const rules = status === 'pass' ? 'compatible'
    : status === 'fail' ? `broken${reason ? ` (${reason})` : ''}`
      : status === 'unknown' ? `unknown${reason ? ` (${reason})` : ''}`
        : 'not requested';
  const play = evidence.status === 'known'
    ? `${evidence.speed_lean}, cEDH overlap ${Math.round(evidence.cedh_overlap * 100)}%`
    : 'unknown';
  return { rules: `rules: ${rules}`, play_evidence: `play evidence: ${play}` };
}

function bracketEvidenceConflict(status, targetBracket, evidence, readout) {
  if (status !== 'pass' || evidence.status !== 'known') return null;
  const nearZero = Math.round(BRACKET_EVIDENCE_CEDH_NEAR_ZERO * 100);
  if (targetBracket === 5 && evidence.speed_lean === 'precon pace' && evidence.cedh_overlap <= BRACKET_EVIDENCE_CEDH_NEAR_ZERO) {
    return {
      code: 'bracket-evidence-conflict',
      message: `${readout.rules}; ${readout.play_evidence} (near-zero threshold ${nearZero}%); conflict: bracket 5 includes non-cEDH decks, but precon pace may be slow for an Unlimited table. Check the intended pace with the group.`,
    };
  }
  if ((targetBracket === 1 || targetBracket === 2) && FAST_SPEED_LEANS.has(evidence.speed_lean)) {
    return {
      code: 'bracket-evidence-conflict',
      message: `${readout.rules}; ${readout.play_evidence}; conflict: bracket ${targetBracket} expects ${targetBracket === 1 ? '9+' : '8+'} turn games, so a faster-than-precon goldfish lean disagrees with the requested bracket — you decide whether to keep bracket ${targetBracket} or raise it.`,
    };
  }
  return null;
}

export function bracketCheck(after, targetBracket) {
  const evidence = bracketPlayEvidence(after);
  if (targetBracket == null) {
    return { status: 'not-requested', rules: [], evidence, conflict: null, readout: bracketReadoutText('not-requested', null, evidence) };
  }
  const bracket = after.bracket?.brackets?.find((entry) => entry.number === targetBracket);
  if (!bracket) {
    const reason = `bracket ${targetBracket} was not assessed`;
    return { status: 'unknown', reason, rules: [], evidence, conflict: null, readout: bracketReadoutText('unknown', reason, evidence) };
  }
  const flagged = bracket.rules.filter((rule) => rule.status === 'flagged');
  if (flagged.length) {
    const reason = flagged.map((rule) => rule.label).join('; ');
    const readout = bracketReadoutText('fail', reason, evidence);
    return { status: 'fail', rules: flagged, reason, evidence, conflict: bracketEvidenceConflict('fail', targetBracket, evidence, readout), readout };
  }
  const unknown = bracket.rules.filter((rule) => rule.status === 'unknown');
  if (unknown.length) {
    const reason = unknown.map((rule) => rule.label).join('; ');
    const readout = bracketReadoutText('unknown', reason, evidence);
    return { status: 'unknown', rules: unknown, reason, evidence, conflict: bracketEvidenceConflict('unknown', targetBracket, evidence, readout), readout };
  }
  const readout = bracketReadoutText('pass', null, evidence);
  return { status: 'pass', rules: bracket.rules, evidence, conflict: bracketEvidenceConflict('pass', targetBracket, evidence, readout), readout };
}

export function noGoCheck(after, noGos, combosKnown) {
  if (!noGos.length) return { status: 'not-requested', checks: [] };
  const ruleStatus = (id) => after.bracket?.brackets?.[0]?.rules?.find((rule) => rule.id === id)?.status ?? null;
  const checks = [];
  for (const noGo of noGos) {
    if (noGo === 'mass-land-denial') {
      const count = after.roles?.massLandDenial?.count ?? 0;
      const status = count > 0 || ruleStatus('mass_land_denial') === 'flagged' ? 'fail'
        : ruleStatus('mass_land_denial') === 'clear' ? 'pass' : 'unknown';
      checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status, detail: count > 0 ? `${count} mass-land-denial detection(s)` : 'no mass-land-denial detection; tag coverage may be incomplete' });
    } else if (noGo === 'extra-turns') {
      // A single extra turn can fit the bracket and still break an explicit no-go.
      const evidence = after.bracket?.brackets?.[0]?.rules?.find((rule) => rule.id === 'extra_turns')?.evidence;
      const count = Math.max(after.roles?.extraTurns?.count ?? 0, after.bracket?.counts?.extraTurns ?? 0,
        evidence?.tagged ?? 0, evidence?.forge ?? 0, evidence?.spellbook ?? 0);
      const status = count > 0 || ruleStatus('extra_turns') === 'flagged' ? 'fail'
        : ruleStatus('extra_turns') === 'clear' ? 'pass' : 'unknown';
      checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status, detail: count > 0 ? `${count} extra-turn detection(s)` : 'no extra-turn detection; tag coverage may be incomplete' });
    } else if (noGo === 'game-changers') {
      const known = after.gameChangerCount ?? 0;
      const unknown = after.unknownGameChangerCount ?? 0;
      checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status: known > 0 ? 'fail' : unknown > 0 ? 'unknown' : 'pass', detail: known > 0 ? `${known} Game Changer(s)` : unknown > 0 ? `${unknown} card(s) with unknown Game Changer status` : 'none known' });
    } else if (noGo === 'two-card-combos') {
      const listed = after.bracket?.forge_lists?.combos?.length ?? 0;
      const found = after.combos?.twoCardCombos?.length ?? 0;
      if (listed > 0) {
        const count = Math.max(listed, found);
        checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status: 'fail', detail: count === listed ? `${listed} two-card combo(s) in the Forge list` : `${count} two-card combo(s) (${listed} in the Forge list)` });
      } else if (!combosKnown) checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status: 'unknown', detail: 'combo check was not run' });
      else {
        const count = found;
        checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status: count > 0 ? 'fail' : 'pass', detail: count > 0 ? `${count} two-card combo(s)` : 'no included two-card combo found' });
      }
    } else if (noGo === 'tutors') {
      const seed = after.roles?.tutors?.count ?? 0;
      const tagged = after.bracket?.warp_info?.tutors?.count ?? 0;
      const count = Math.max(seed, tagged);
      const status = count > 0 ? 'fail' : after.bracket?.warp_info ? 'pass' : 'unknown';
      checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status, detail: count > 0 ? `${count} tutor detection(s)` : 'no tutor detection; tag coverage may be incomplete' });
    } else if (noGo === 'stax') {
      const count = after.bracket?.warp_info?.stax?.count ?? null;
      checks.push({ no_go: noGo, label: NO_GO_LABELS[noGo], status: count == null ? 'unknown' : count > 0 ? 'fail' : 'pass', detail: count == null ? 'tag data unavailable' : `${count} stax / rule-of-law card(s)` });
    } else if (noGo === 'board-wipes' || noGo === 'theft') {
      // #946: named matches fail; incomplete wipe/theft classification can never
      // certify absence. A missing table is unknown, not a pass.
      const check = tableNoGoCheck(after, noGo, { socialFlags: after.socialFlags ?? null });
      if (check) checks.push(check);
    }
  }
  if (checks.some((check) => check.status === 'fail')) return { status: 'fail', checks, reason: checks.filter((check) => check.status === 'fail').map((check) => check.label).join('; ') };
  if (checks.some((check) => check.status === 'unknown')) return { status: 'unknown', checks, reason: checks.filter((check) => check.status === 'unknown').map((check) => check.label).join('; ') };
  return { status: 'pass', checks };
}

// #934: an explicitly named card is scored even when it does not match the
// weakest floor. The hypothetical pairing uses the least-loss neutral cut, so
// the card's own contribution is visible without claiming a floor fix.
function explicitContribution({ add, cut, after, before, target, targetAfter, context, hook }) {
  const addInfo = roleInfoFor(add, context);
  const cutInfo = roleInfoFor(cut.entry.card, context);
  const addRoles = addInfo.roles.filter((role) => FLOOR_ROLES.includes(role));
  const cutRoles = cutInfo.roles.filter((role) => FLOOR_ROLES.includes(role));
  const gained = addRoles.filter((role) => !cutRoles.includes(role));
  const lost = cutRoles.filter((role) => !addRoles.includes(role));
  const addTheme = themeScore(add, hook, context);
  const cutTheme = themeLossScore(cut, hook, context);
  const themeBetter = addTheme.known && cutTheme.known && addTheme.value > cutTheme.value;
  const addFun = context.fun.has(normalizeName(add.name));
  const cutFun = context.fun.has(normalizeName(cut.entry.card.name));
  const funBetter = addFun && !cutFun;
  const beforeConsistency = consistencyScore(before);
  const afterConsistency = consistencyScore(after);
  const consistencyDelta = beforeConsistency.known && afterConsistency.known
    ? afterConsistency.value - beforeConsistency.value
    : null;
  const consistencyBetter = consistencyDelta != null && consistencyDelta >= OBJECTIVE_TOLERANCES.consistency;
  const relevant = gained.length > 0 || themeBetter || funBetter || consistencyBetter;
  const parts = [];
  if (gained.length) parts.push(`adds ${gained.join(', ')}`);
  if (lost.length) parts.push(`loses ${lost.join(', ')} from the cut`);
  if (!gained.length && !lost.length) parts.push('no floor-role change');
  parts.push(themeBetter ? 'more theme evidence' : addTheme.known && cutTheme.known ? 'no theme gain' : 'theme unknown');
  parts.push(consistencyDelta == null ? 'consistency unknown' : `consistency ${consistencyDelta >= 0 ? '+' : ''}${consistencyDelta.toFixed(1)} pp`);
  if (funBetter) parts.push('adds an explicit fun card');
  return {
    name: add.name,
    swap: { out: cut.entry.card.name, in: add.name },
    target: target ? {
      key: target.key,
      label: target.label,
      floor: target.floor,
      before: target.before,
      after: targetAfter?.after ?? null,
      status: targetAfter?.status ?? 'unknown',
      known: targetAfter?.known === true,
      improved: targetAfter?.improved === true,
      pass: targetAfter?.pass === true,
    } : null,
    roles: { add: addRoles, cut: cutRoles, gained, lost, source: addInfo.source },
    theme: { add: addTheme, cut: cutTheme, better: themeBetter },
    fun: { add: addFun, cut: cutFun, better: funBetter },
    consistency: {
      before: beforeConsistency.value,
      after: afterConsistency.value,
      delta: consistencyDelta,
      better: consistencyBetter,
      known: consistencyDelta != null,
    },
    strength: {
      proxy: true,
      role_gain: gained.length,
      role_loss: lost.length,
      note: 'Floor-role count only; actual card strength is unknown and no win rate is claimed.',
    },
    relevant,
    summary: parts.join('; '),
  };
}

// #1255: the deck screen shows one plain sentence, never the measured numbers.
export function proposalReasonSummary(target, targetAfter) {
  if (!target?.reviewed || !targetAfter?.known || !targetAfter.improved) return null;
  switch (target.key) {
    case 'static:lands':
      return target.direction === 'add-land' ? 'Adds a land the deck needs.' : 'Trims the excess lands.';
    case 'static:tappedAlwaysFetch':
      return 'Leaves the deck with fewer tapped lands.';
    case 'static:tappedFirstThree':
      return 'Makes early tapped lands less likely.';
    case 'static:nonlandAverageMv':
      return 'Lowers the average mana cost of spells.';
  }
  const sentences = {
    'role:ramp': ['Adds the ramp this deck is missing.', 'Helps ramp, but not fully.'],
    'role:draw': ['Adds card draw this deck is missing.', 'Helps card draw, but not fully.'],
    'role:removal': ['Adds removal this deck is missing.', 'Helps removal, but not fully.'],
    'role:wipes': ['Adds board wipes this deck is missing.', 'Helps board wipes, but not fully.'],
  }[target.key];
  return sentences ? sentences[targetAfter.pass ? 0 : 1] : null;
}

function proposalRationale({ target, targetAfter, cut, add, price, strengths, context }) {
  const parts = [];
  if (target) parts.push(`${target.label} ${target.before} → ${targetAfter.after}${target.floor == null ? '' : ` (floor ${target.floor})`}`);
  else {
    const addRate = playRateOf(add);
    const cutRate = playRateOf(cut.entry.card);
    const addFits = fitsCommander(add, context);
    const cutFits = fitsCommander(cut.entry.card, context);
    const fitText = addFits && !cutFits
      ? 'add fits the commander and the cut does not'
      : addFits && cutFits
        ? 'both add and cut fit the commander'
        : addFits
          ? 'add fits the commander'
          : cutFits
            ? 'add does not fit the commander and the cut does'
            : 'neither add nor cut fits the commander';
    const rate = (value) => value == null ? 'unknown' : value.toFixed(4);
    const rateComparison = addRate != null && cutRate != null
      ? `play rate comparison: add ${rate(addRate)} vs cut ${rate(cutRate)} (difference ${(addRate - cutRate).toFixed(4)})`
      : `play rate comparison: add ${rate(addRate)} vs cut ${rate(cutRate)}`;
    parts.push('all measured floors already pass');
    parts.push(`commander fit: ${fitText}`);
    parts.push(rateComparison);
  }
  if (targetAfter.pass === false) parts.push('one swap improves but does not fully fix the floor');
  parts.push(`cut ${cut.entry.card.name} (${cut.roles.length ? `roles: ${cut.roles.join(', ')}` : 'no reviewed/seed floor role'})`);
  if (cut.fun) parts.push('cut loses an explicit fun card');
  if (cut.theme_bucket) parts.push(`cut loses a theme ${cut.theme_bucket}`);
  if (price.incremental_price === 0) parts.push('no incremental purchase cost');
  else if (price.incremental_price == null) parts.push('incremental price unknown');
  else parts.push(`add costs $${price.incremental_price.toFixed(2)}`);
  if (target) parts.push(`strength is a role/efficiency proxy (${strengths.value.toFixed(2)}), not proof`);
  else parts.push('play rate is a popularity signal, not proof');
  return parts.join('; ');
}

// #936: the checks summary reports the floors after the whole change, not only
// whether a previously passing floor regressed. A target that moved closer but
// still misses a floor stays failing, and an unverified target can never pass.
function floorStatusAfterChange(preservationStatus, targetAfter) {
  if (preservationStatus === 'fail') return 'fail';
  if (targetAfter && targetAfter.status === 'fail') return targetAfter.improved ? 'improved, still failing' : 'fail';
  if (targetAfter && targetAfter.known === false && targetAfter.status !== 'not-requested') return 'unknown';
  return preservationStatus;
}

function proposalFor({ target, targetAfter, add, cut, after, afterValidation, beforeValidation, floors, price, context, hook, bracket, noGos, pool, social }) {
  const provisional = [];
  const colourAccess = colourAccessChanges(context.before?.manaSources, after.manaSources);
  const landPackage = isLand(add) || isLand(cut.entry?.card) ? landPackageCheck(context.before, after, target?.direction) : null;
  if (colourAccess.status === 'unknown') provisional.push('colour access comparison is unknown');
  if (colourAccess.changes.some((change) => change.regression)) {
    provisional.push(`colour access regression: ${colourAccess.changes.filter((change) => change.regression).map(colourAccessText).join('; ')}`);
  }
  if (landPackage?.blocking.length) {
    provisional.push(`land package does not pass ${landPackage.blocking.join(' and ')}: ${landPackageBlockingText(landPackage)}`);
  }
  if (target?.kind === 'role' && !target.reviewed) provisional.push('target uses seed role counts; the role review is not complete, so the floor is not certified');
  if (!targetAfter.known) provisional.push(`target not verified after the change (${targetAfter.source})`);
  if (targetAfter.known && !targetAfter.pass) provisional.push('one swap improves the target but does not fully fix it');
  if (floors.status === 'unknown') provisional.push(`could not re-verify ${floors.unverified.map((entry) => entry.label).join(', ')}`);
  if ((afterValidation.unknown ?? 0) > 0) provisional.push(`${afterValidation.unknown} validation check(s) unknown after the change`);
  if ((after.unknownGameChangerCount ?? 0) > 0) provisional.push(`Game Changer status unknown on ${after.unknownGameChangerCount} card(s)`);
  if (bracket.status === 'unknown') provisional.push(`bracket ${context.targetBracket} not fully checked: ${bracket.reason}`);
  if (bracket.conflict) provisional.push(bracket.conflict.message);
  if (noGos.status === 'unknown') provisional.push(`table no-go not fully checked: ${noGos.reason}`);
  if (pool.status === 'unknown') provisional.push(pool.reason);
  if (price.state === 'unknown') provisional.push('incremental price unknown; cost/budget cannot be verified');
  if (after.manaSources?.status === 'unknown') provisional.push('mana-source ledger is unknown after the change; consistency is not verified');
  const addStrength = strengthScore(add, target, context);
  const cutStrength = strengthScore(cut.entry.card, target, context);
  const strength = target
    ? {
      known: true,
      value: clamp(addStrength.value - cutStrength.value, -1, 1),
      proxy: true,
      components: { add: addStrength.components, cut: cutStrength.components },
      note: 'Net role/efficiency proxy (add minus cut); actual card strength is unknown and no win rate is claimed.',
    }
    : {
      known: addStrength.known && cutStrength.known,
      value: addStrength.known && cutStrength.known ? clamp(addStrength.value - cutStrength.value, -1, 1) : null,
      proxy: true,
      components: { add: addStrength.components, cut: cutStrength.components },
      note: 'Net play rate (add minus cut): play rate, a popularity signal; actual strength unknown',
    };
  const consistency = consistencyScore(after);
  const addTheme = themeScore(add, hook, context);
  const cutTheme = themeLossScore(cut, context.cutHook ?? hook, context);
  const themeKnown = addTheme.known && cutTheme.known;
  const theme = {
    known: themeKnown,
    value: themeKnown ? clamp(addTheme.value - cutTheme.value, -1, 1) : null,
    source: cutTheme.value ? `${addTheme.source}; cut loses ${cutTheme.source}` : addTheme.source,
    add: addTheme,
    cut: cutTheme,
    hook: addTheme.hook,
    bucket: addTheme.bucket,
  };
  const addFun = context.fun.has(normalizeName(add.name));
  const cutFun = context.fun.has(normalizeName(cut.entry.card.name));
  const funKnown = context.fun.size > 0;
  const fun = {
    known: funKnown,
    value: funKnown ? (addFun ? 1 : 0) - (cutFun ? 1 : 0) : null,
    source: funKnown ? 'explicit --fun list' : 'not supplied',
    add: addFun,
    cut: cutFun,
  };
  const preferences = { fun, social, theme, strength, consistency };
  const rationale = [proposalRationale({ target, targetAfter, cut, add, price, strengths: strength, context }), landPackage ? landPackageSummary(landPackage) : null]
    .filter(Boolean)
    .join('; ');
  const hooks = hook?.hits?.get(normalizeName(add.name)) ?? [];
  const effects = {
    state: hook?.state ?? 'unknown',
    reviewed_cards: hook?.reviewed_cards ?? 0,
    edges: hooks.length,
    hooks: [...new Set(hooks.map((edge) => edge.hook))],
    conditional: true,
    source: hook?.state === 'unknown' ? 'effects review unavailable' : `reviewed effects corpus ${hook?.reviewer ?? 'unknown reviewer'} ${hook?.date ?? ''}`.trim(),
    limits: hook?.limits ?? [],
  };
  const openCoverage = [];
  if (!context.combosKnown) openCoverage.push('combo check was not run; combo-based constraints stay unknown');
  if (effects.state !== 'complete') openCoverage.push('effects corpus is partial; hook edges are not a full interaction check');
  if (price.state === 'unknown') openCoverage.push('incremental price is unknown');
  if (after.manaSources?.status === 'unknown') openCoverage.push('mana-source ledger is unknown');
  if ((after.unknownGameChangerCount ?? 0) > 0) openCoverage.push(`${after.unknownGameChangerCount} card(s) have unknown Game Changer status`);
  if ((afterValidation.unknown ?? 0) > 0) openCoverage.push(`${afterValidation.unknown} validation check(s) are unknown`);
  return {
    status: provisional.length ? 'provisional' : 'checked',
    target: target ? {
      key: target.key,
      label: target.label,
      before: targetAfter.before,
      after: targetAfter.after,
      floor: target.floor,
      pass: targetAfter.pass,
      known: targetAfter.known,
      improved: targetAfter.improved,
      status: targetAfter.status,
      basis: targetAfter.basis ?? null,
      reviewed: target.reviewed,
      source: targetAfter.source,
      cards: targetAfter.cards ?? [],
      unreviewed: targetAfter.unreviewed ?? [],
    } : null,
    land_package: landPackage,
    add: {
      name: add.name,
      mana_cost: add.mana_cost ?? null,
      cmc: add.cmc ?? null,
      type_line: add.type_line ?? null,
      color_identity: Array.isArray(add.color_identity) ? add.color_identity : null,
      roles: roleInfoFor(add, context),
      theme,
      effects,
      price,
    },
    cut: {
      name: cut.entry.card.name,
      roles: cut.roles,
      role_source: cut.role_source,
      theme_bucket: cut.theme_bucket,
      fun: cut.fun,
      quantity: cut.entry?.quantity ?? 1,
    },
    floors: {
      status: floorStatusAfterChange(floors.status, targetAfter),
      preservation_status: floors.status,
      regressions: floors.regressions,
      unverified: floors.unverified,
      changes: floors.changes,
    },
    colour_access: colourAccess,
    constraints: {
      validation: { before_failed: beforeValidation.failed, before_unknown: beforeValidation.unknown, after_failed: afterValidation.failed, after_unknown: afterValidation.unknown },
      commander_fixed: true,
      pool,
      bracket,
      no_gos: noGos,
      social_policy: {
        mode: 'ranking-only',
        state: context.socialPolicy?.state ?? 'neutral',
        excluded_cards: context.socialPolicy?.excludedCards ?? [],
      },
      combos: {
        known: context.combosKnown === true,
        basis: context.comboBasis ?? 'unknown',
        included_after: after.combos?.included?.length ?? null,
        two_card_after: after.combos?.twoCardCombos?.length ?? null,
      },
      price_known: price.state !== 'unknown',
    },
    preferences,
    swap: { out: cut.entry.card.name, in: add.name, reason: rationale },
    reason_summary: proposalReasonSummary(target, targetAfter),
    rationale,
    full_constraint_status: openCoverage.length ? 'partial' : 'verified',
    open_coverage: openCoverage,
    provisional_reasons: provisional,
  };
}

function priceSummary(cards, context) {
  const states = cards.map((card) => priceProvenance(card, context));
  return {
    source: states[0]?.source ?? 'Scryfall daily USD paper estimates',
    cache_state: states[0]?.cache_state ?? 'missing',
    coverage: 'incomplete',
    snapshot: states[0]?.snapshot ?? null,
    evaluated: states.length,
    unknown: states.filter((state) => state.state === 'unknown').length,
    owned_free: states.filter((state) => state.state === 'owned' || state.state === 'basic-supply').length,
  };
}

// The same strength evidence the deck builder reads: popularity plus inclusion
// in the reference decks for this commander. A missing piece stays null.
function strengthContextFor(deck, refs, commanderCards = null) {
  const commanderNames = deck.commanders.map((entry) => entry.card.name);
  const realDecks = matchRefDecks(refs?.decks ?? [], commanderNames);
  const { decks: refDecks, written } = referenceDecksFor(realDecks, commanderCards, commanderNames);
  return {
    refCount: refDecks.length,
    referenceDecks: realDecks.length,
    written: written.length > 0,
    inclusion: new Map(countInclusion(refDecks).map((row) => [normalizeName(row.name), row.count])),
  };
}

function themeCutText(theme) {
  if (!theme?.known) return `theme unknown (${theme?.source ?? 'no theme evidence'})`;
  if (theme.bucket) return `on-theme theme ${theme.bucket}`;
  if (theme.source?.startsWith('reviewed #32 hook edge')) return `on-theme (${theme.source})`;
  return 'off-theme';
}

// Theme fit for a cut: the plan's playbooks (a current entry, else the seed rules) or a reviewed hook edge is
// evidence. Without either, the card is off-theme when the plan names playbooks and unknown when it names none.
function cutThemeFit(card, hook, theme) {
  const name = normalizeName(card.name);
  const bucket = theme?.bucketOf(card) ?? null;
  const edge = hook?.hits?.get(name) ?? null;
  if (bucket) return { known: true, value: 1, bucket, source: `theme plan:${bucket}` };
  if (edge?.length) return { known: true, value: 1, bucket: null, source: `reviewed #32 hook edge:${edge[0].hook}` };
  if (!theme) return { known: false, value: null, bucket: null, source: 'no plan or reviewed hook evidence' };
  if (themeUncheckable(card)) return { known: false, value: null, bucket: null, source: UNCHECKED };
  return { known: true, value: 0, bucket: null, source: 'not in the plan\'s playbooks' };
}

// The plan's ratio has pass/fail wording here; missing inputs stay unknown. Seed counts never read as pass/fail,
// and a multi-playbook plan (whose top-level ratio is null by design) names each playbook's own ratio (#1023).
export function planRatioLine(plan) {
  if (!plan) return null;
  const theme = typeof plan.theme === 'string' && plan.theme.trim() ? ` (${plan.theme.trim()}${plan.state === 'seed' ? '; seed counts, not reviewed' : ''})` : '';
  const statusWord = (status) => status === 'ok' ? 'pass' : status === 'check' ? 'fail' : 'unknown';
  const reading = (entry) => `${entry.id} ${entry.ratio == null ? 'unknown (no payoffs)' : entry.ratio.toFixed(2)} ${plan.state === 'seed' ? 'seed' : statusWord(entry.ratio_status)}`;
  if (Array.isArray(plan.playbooks) && plan.playbooks.length > 1) {
    return `Theme plan ratio${theme}: ${plan.playbooks.map(reading).join(', ')}; aim for about 1.5.`;
  }
  if (plan.ratio == null) return `Theme plan ratio${theme}: unknown (no payoffs); aim for about 1.5.`;
  const status = plan.state === 'seed' ? 'seed' : statusWord(plan.ratio_status);
  return `Theme plan ratio${theme}: ${plan.ratio.toFixed(2)} ${status}; aim for about 1.5.`;
}

function strengthCutText(parts, context) {
  if (parts.popularity == null && parts.inclusion == null) {
    return 'strength unknown (no popularity rank or reference-deck inclusion)';
  }
  const popularity = parts.popularity == null ? 'popularity unknown' : `popularity ${parts.popularity.toFixed(2)}`;
  const inclusion = parts.inclusion == null
    ? 'reference inclusion unknown'
    : context.written
      ? context.referenceDecks > 0
        ? (parts.inclusion > 0 ? 'in the official precon or on the written list for this commander' : 'not in the official precon or on the written list for this commander')
        : (parts.inclusion > 0 ? 'on the written list for this commander' : 'not on the written list for this commander')
      : `in ${Math.round(parts.inclusion * context.refCount)}/${context.refCount} reference decks`;
  return `low strength (${popularity}, ${inclusion})`;
}

function cutReason(theme, strength, roles, roleSource) {
  const roleText = roles.length
    ? `${roleSource === 'reviewed' ? 'role' : 'seed role (unreviewed)'}: ${roles.join(', ')}`
    : `${roleSource === 'reviewed' ? 'no counted role' : 'no seed role (unreviewed)'}`;
  return [themeCutText(theme), strengthCutText(strength, strength.context), roleText].join(', ');
}

// #300: every failed nonland average MV floor gets a curve report. --curve asks
// for the same evidence even when the floor passes. The metric's own status and
// the analyzed average/count are the source, so unknown cards stay unknown.
// Effect is the drop in the average when one copy is cut.
function curveCutReport(deck, analysis, keepSet, { mode = false } = {}) {
  const metric = analysis.precon?.metrics?.find((entry) => entry.key === 'nonlandAverageMv');
  const unknownManaValues = analysis.nonlandMvUnknown ?? 0;
  const unknownNames = analysis.unknownNames ?? [];
  const unknownCards = unknownManaValues + unknownNames.length;
  const status = unknownCards > 0 ? 'unknown' : metric?.status ?? 'unknown';
  const report = {
    mode,
    status,
    average: analysis.nonlandAverageMv ?? null,
    floor: analysis.manaLimit ?? PRECON.nonlandAverageMv,
    nonland_cards: analysis.nonlandMvCards ?? null,
    unknown_cards: unknownCards,
    unknown_mana_values: unknownManaValues,
    unknown_names: unknownNames,
    contributors: [],
    cuts: [],
    package: null,
  };
  if (!mode && status !== 'fail') return report;
  if (status === 'unknown') {
    report.reason = unknownCards > 0
      ? `${unknownCards} card(s) have an unknown mana value, so the average-MV package is unknown`
      : 'the nonland average mana value is unknown';
    return report;
  }
  const count = analysis.nonlandMvCards;
  const average = analysis.nonlandAverageMv;
  if (average == null || !(count > 1)) return { ...report, status: 'unknown', reason: 'the nonland average mana value or card count is unknown' };
  const cuttable = new Map();
  for (const entry of deck.main) {
    const card = entry.card;
    if (!card || !(!isLand(card) || isSpellLand(card)) || typeof card.cmc !== 'number') continue;
    const key = normalizeName(card.name);
    if (keepSet.has(key)) continue;
    const row = cuttable.get(key) ?? { name: card.name, mana_value: card.cmc, copies: 0 };
    row.copies += entry.quantity;
    cuttable.set(key, row);
  }
  const cards = [...cuttable.values()];
  report.contributors = cards
    .map((row) => {
      const effect = (row.mana_value - average) / (count - 1);
      return { ...row, effect, after: average - effect };
    })
    .filter((row) => row.effect > 0)
    .sort((a, b) => b.effect - a.effect || a.name.localeCompare(b.name));
  if (status !== 'fail') return report;
  const total = average * count;
  const byMv = new Map();
  for (const row of cards) {
    if (row.mana_value > report.floor) byMv.set(row.mana_value, (byMv.get(row.mana_value) ?? 0) + row.copies);
  }
  report.cuts = [...byMv.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([manaValue, available]) => ({
      mana_value: manaValue,
      count: Math.ceil((total - report.floor * count) / (manaValue - report.floor) - 1e-9),
      available,
    }))
    .filter((row) => row.count > 0 && row.count <= row.available)
    .map(({ mana_value, count }) => ({ mana_value, count }));
  return report;
}

// The average-MV change of one chosen cut package. Counts and totals come from
// the analysis; a card without a known mana value keeps the whole package unknown.
function curvePackageFor(analysis, chosen) {
  const floor = analysis?.manaLimit ?? PRECON.nonlandAverageMv;
  const before = analysis?.nonlandAverageMv ?? null;
  const count = analysis?.nonlandMvCards ?? null;
  const unknown = (analysis?.nonlandMvUnknown ?? 0) + (analysis?.unknownNames?.length ?? 0);
  const names = chosen.map((candidate) => candidate.name);
  if (!chosen.length) {
    return {
      known: before != null && unknown === 0,
      cut_count: 0,
      names,
      before,
      after: before,
      delta: before == null ? null : 0,
      floor,
      status: before == null || unknown > 0 ? 'unknown' : before > floor ? 'fail' : 'pass',
      reason: 'no cut was chosen',
    };
  }
  const covered = chosen.every((candidate) => typeof candidate.entry.card.cmc === 'number'
    && (!isLand(candidate.entry.card) || isSpellLand(candidate.entry.card)));
  const known = before != null && count != null && count > chosen.length && unknown === 0 && covered;
  if (!known) {
    return {
      known: false,
      cut_count: chosen.length,
      names,
      before,
      after: null,
      delta: null,
      floor,
      status: 'unknown',
      reason: unknown > 0
        ? `${unknown} card(s) have an unknown mana value`
        : before == null || count == null
          ? 'the nonland average mana value or card count is unknown'
          : 'a chosen cut has no known nonland mana value',
    };
  }
  const removed = chosen.reduce((total, candidate) => total + candidate.entry.card.cmc, 0);
  const after = (before * count - removed) / (count - chosen.length);
  const delta = after - before;
  return {
    known: true,
    cut_count: chosen.length,
    names,
    before,
    after,
    delta,
    floor,
    status: after > floor ? 'fail' : 'pass',
  };
}

// Rank the cards to cut: worst theme fit, then lowest strength, then cards with
// no counted role. Role floors come from the signed review only; the land floor
// is a known count and protects with or without a review.
export function buildCutSuggestions({
  deck,
  cards,
  tags = null,
  review = null,
  theme = null,
  refs = null,
  commanderCards = null,
  keep = [],
  limit = 10,
  curve = false,
} = {}) {
  if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.commanders)) throw new Error('cut suggestions need a resolved deck');
  if (!Array.isArray(cards)) throw new Error('cut suggestions need the card facts array');
  if (!Number.isInteger(limit) || limit < 1) throw new Error('cuts must be a positive integer');
  if (typeof curve !== 'boolean') throw new Error('curve mode must be true or false');
  const validation = validateDeck(deck);
  const analysisContext = { combos: null, spellbook: null, review, plan: theme, tags };
  const before = analyzeDeck(deck, analysisContext);
  const reviewed = before.review?.complete === true;
  const keepSet = new Set(keep.map((name) => normalizeName(name)));
  const strengthContext = strengthContextFor(deck, refs, commanderCards);
  const hook = hookEvidence(deck, deck.main.map((entry) => entry.card));
  const landFloor = before.precon.lowCurve ? LOW_CURVE.lands : PRECON.lands.min;
  const floors = {
    lands: { floor: landFloor, count: before.lands, seed: null },
    ...Object.fromEntries(FLOOR_ROLES.map((role) => [
      role,
      {
        floor: floorForRole(role, before),
        count: before.role_counts[role].source === 'reviewed' ? before.role_counts[role].count : null,
        seed: before.roles?.[role]?.count ?? null,
      },
    ])),
  };
  const protectionReason = reviewed
    ? `signed review by ${before.review.reviewer} (${before.review.date})`
    : !review
      ? 'no role review'
      : !before.review?.signed
        ? 'the role review is unsigned'
        : `the role review is incomplete (${before.review.missing.length} card(s) missing)`;
  const base = {
    schema_version: 1,
    scope: 'ranked_cut_candidates',
    writes: false,
    valid: validation.failed === 0,
    cuts: [],
    protected_count: 0,
    protection: {
      status: reviewed ? 'reviewed' : 'unknown',
      reviewed,
      signed: before.review?.signed === true,
      reason: protectionReason,
      floors,
    },
    plan: before.plan ? { theme: before.plan.theme, state: before.plan.state, ratio: before.plan.ratio, ratio_status: before.plan.ratio_status, playbooks: before.plan.playbooks } : null,
    curve_mode: curve,
    curve: curveCutReport(deck, before, keepSet, { mode: curve }),
    limits: [
      'Bounded cut ranking, not proof that these are the best cuts or that the rest of the deck is strong.',
      'Theme fit uses a supplied theme plan and reviewed hook edges; a missing signal is unknown and earns no credit.',
      'Strength is popularity plus reference-deck inclusion; an unknown component earns no credit, never a free pass.',
      'The land floor is a known count and is protected with or without a review; role floors need a signed, complete review.',
      "Role seed counts are the deck's starting counts, the same basis analyze prints; only reviewed role counts are reduced by the listed cuts.",
      'Protection is cumulative across the ranked cuts: a card is protected when its cut, plus the higher-ranked cuts chosen, would cross a floor.',
      'Curve contributors are the drop in the analyzed nonland average from cutting one copy; unknown cards keep the average unknown.',
      '--curve ranks theme fit first, then the average-MV drop; it never cuts a card protected by a floor and still reports theme/role cost per card.',
      'No file is written and no cut is applied automatically.',
    ],
  };
  if (!base.valid) {
    const failures = validation.checks.filter((check) => check.status === 'fail').map((check) => check.label);
    return { ...base, reason: `Deck fails validation before any cut (${failures.join('; ')}). Fix legality/count/identity first.` };
  }
  const candidates = [];
  for (const entry of deck.main) {
    const card = entry.card;
    if (!card || isSuppliedBasic(card)) continue;
    const key = normalizeName(card.name);
    if (keepSet.has(key)) continue;
    if (deck.commanders.some((commander) => normalizeName(commander.card.name) === key)) continue;
    // Curve cuts are a nonland package by definition: a land has no nonland MV
    // to remove, and an unknown mana value cannot report an average change.
    if (curve && (typeof card.cmc !== 'number' || (isLand(card) && !isSpellLand(card)))) continue;
    let roles;
    let roleSource;
    if (reviewed) {
      roles = FLOOR_ROLES.filter((role) => before.role_counts[role].cards.some((row) => normalizeName(row.name) === key));
      roleSource = 'reviewed';
    } else {
      roles = roleInfoFor(card, { tags }).roles.filter((role) => FLOOR_ROLES.includes(role));
      roleSource = 'seed';
    }
    const themeFit = cutThemeFit(card, hook, theme);
    const parts = strengthParts(card, strengthContext);
    const known = parts.popularity != null || parts.inclusion != null;
    const strength = { ...parts, known, context: strengthContext };
    const curveKnown = curve && before.nonlandAverageMv != null && before.nonlandMvCards > 1
      && (before.nonlandMvUnknown ?? 0) === 0 && typeof card.cmc === 'number'
      && (!isLand(card) || isSpellLand(card));
    candidates.push({
      entry,
      name: card.name,
      roles,
      roleSource,
      theme: themeFit,
      strength,
      themeRank: themeFit.known ? (themeFit.value > 0 ? 2 : 0) : 1,
      strengthRank: known ? parts.strength : 0,
      roleRank: roles.length ? 1 : 0,
      curveEffect: curveKnown ? (card.cmc - before.nonlandAverageMv) / (before.nonlandMvCards - 1) : null,
    });
  }
  if (curve) {
    // Theme fit still outranks raw curve (theme is a higher objective). Inside
    // equal theme, the explicit curve request ranks by the drop in the analyzed
    // average, so high-MV cards surface; strength and role only break ties.
    candidates.sort((a, b) => a.themeRank - b.themeRank
      || (b.curveEffect ?? -Infinity) - (a.curveEffect ?? -Infinity)
      || (b.entry.card.cmc ?? -1) - (a.entry.card.cmc ?? -1)
      || a.strengthRank - b.strengthRank
      || a.roleRank - b.roleRank
      || a.name.localeCompare(b.name));
  } else {
    candidates.sort((a, b) => a.themeRank - b.themeRank
      || a.strengthRank - b.strengthRank
      || a.roleRank - b.roleRank
      || a.name.localeCompare(b.name));
  }
  const removed = Object.fromEntries(FLOOR_ROLES.map((role) => [role, 0]));
  let removedLands = 0;
  const chosen = [];
  // The list is cut together, so protection has to count the higher-ranked cuts
  // already chosen. The walk stops once n cuts are chosen, so "protected" counts
  // only cards that would otherwise have been listed.
  for (const candidate of candidates) {
    if (chosen.length === limit) break;
    const roleBlock = reviewed
      ? candidate.roles.map((role) => ({
        role,
        remaining: before.role_counts[role].count - removed[role],
        floor: floorForRole(role, before),
      })).find((row) => row.remaining - 1 < row.floor) ?? null
      : null;
    const landBlock = isLand(candidate.entry.card) && before.lands - removedLands - 1 < landFloor;
    if (roleBlock || landBlock) {
      base.protected_count += 1;
      continue;
    }
    if (isLand(candidate.entry.card)) removedLands += 1;
    for (const role of candidate.roles) removed[role] += 1;
    chosen.push(candidate);
  }
  for (const role of FLOOR_ROLES) {
    // The seed count stays the deck's starting count, the same basis analyze prints.
    // Only a signed review count is reduced by the listed cuts; a seed count never
    // certifies a floor.
    if (floors[role].count != null) floors[role].count = before.role_counts[role].count - removed[role];
  }
  floors.lands.count = before.lands - removedLands;
  if (curve) base.curve = { ...base.curve, package: curvePackageFor(before, chosen) };
  base.cuts = chosen.map((candidate, index) => ({
    rank: index + 1,
    name: candidate.name,
    reason: cutReason(candidate.theme, candidate.strength, candidate.roles, candidate.roleSource),
    roles: candidate.roles,
    role_source: candidate.roleSource,
    mana_value: typeof candidate.entry.card.cmc === 'number' ? candidate.entry.card.cmc : null,
    ...(curve ? {
      curve: {
        known: candidate.curveEffect != null,
        before: before.nonlandAverageMv ?? null,
        after: candidate.curveEffect == null ? null : (before.nonlandAverageMv - candidate.curveEffect),
        delta: candidate.curveEffect == null ? null : -candidate.curveEffect,
        floor: before.manaLimit ?? PRECON.nonlandAverageMv,
        note: candidate.curveEffect == null
          ? 'curve effect unknown for this card'
          : 'drop in the nonland average from cutting one copy of this card',
      },
    } : {}),
    theme: {
      known: candidate.theme.known,
      value: candidate.theme.value,
      bucket: candidate.theme.bucket ?? null,
      source: candidate.theme.source,
    },
    strength: {
      known: candidate.strength.known,
      value: candidate.strength.known ? candidate.strength.strength : null,
      popularity: candidate.strength.popularity,
      inclusion: candidate.strength.inclusion,
      reference_decks: strengthContext.referenceDecks,
      written_list: strengthContext.written,
    },
  }));
  return {
    ...base,
    total_candidates: candidates.length,
    omitted: Math.max(0, candidates.length - base.cuts.length),
  };
}

function buyStrengthText(strength) {
  if (!strength.known) return 'strength unknown (no popularity rank or reference-deck inclusion)';
  const popularity = strength.popularity == null ? 'popularity unknown' : `popularity ${strength.popularity.toFixed(2)}`;
  const inclusion = strength.inclusion == null
    ? 'reference inclusion unknown'
    : strength.written_list
      ? strength.reference_decks > 0
        ? (strength.inclusion > 0 ? 'in the official precon or on the written list for this commander' : 'not in the official precon or on the written list for this commander')
        : (strength.inclusion > 0 ? 'on the written list for this commander' : 'not on the written list for this commander')
      : `in ${Math.round(strength.inclusion * strength.reference_decks)}/${strength.reference_decks} reference decks`;
  return `${popularity}, ${inclusion}`;
}

function buyReason(entry, roleFloors) {
  const roleText = entry.gain_roles.length
    ? `adds ${entry.gain_roles.join(' + ')} (${entry.gain_roles.map((role) => `${role} ${roleFloors[role].count}/${roleFloors[role].floor}`).join(', ')})`
    : `no failing floor role${Object.values(roleFloors).some((row) => row.below) ? ' (floor gaps remain)' : ''}`;
  const parts = [
    roleText,
    themeCutText(entry.theme),
    buyStrengthText(entry.strength),
    formatPrice(entry.price.market_price),
    valuePerDollarText(entry.value_per_dollar),
    buyCurveText(entry.curve),
  ];
  if (entry.theme.warning) parts.push(`warning: ${entry.theme.warning}`);
  return parts.join(', ');
}

function knownValue(value) {
  return value?.known === true && Number.isFinite(value.value);
}

// Higher known values sort first. A missing value is never read as zero; inside
// the tolerance the two values are a tie.
function compareKnownDescending(a, b, tolerance = 0) {
  const leftKnown = knownValue(a);
  const rightKnown = knownValue(b);
  if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
  if (!leftKnown) return 0;
  const difference = a.value - b.value;
  if (Math.abs(difference) <= tolerance) return 0;
  return difference > 0 ? -1 : 1;
}

// Value per dollar is the row's existing strength score divided by its known
// market price. It is a fallback below strength, not a new objective above it.
function compareBuyCandidates(a, b) {
  return b.floor_gain - a.floor_gain
    || compareKnownDescending(a.theme, b.theme, OBJECTIVE_TOLERANCES.theme)
    || compareKnownDescending(a.strength, b.strength, OBJECTIVE_TOLERANCES.strength)
    || compareKnownDescending(a.value_per_dollar, b.value_per_dollar)
    || (a.price.market_price ?? Infinity) - (b.price.market_price ?? Infinity)
    || a.name.localeCompare(b.name);
}

function valuePerDollarFor(strength, price) {
  const strengthValue = strength?.known === true && Number.isFinite(strength.value) ? strength.value : null;
  if (strengthValue == null) {
    return { known: false, value: null, strength: null, price: price ?? null, currency: 'USD', reason: 'strength unknown' };
  }
  if (!Number.isFinite(price)) {
    return { known: false, value: null, strength: strengthValue, price: null, currency: 'USD', reason: 'price unknown' };
  }
  if (price <= 0) {
    return { known: false, value: null, strength: strengthValue, price, currency: 'USD', reason: 'price is not positive, so value per dollar is undefined' };
  }
  return {
    known: true,
    value: strengthValue / price,
    strength: strengthValue,
    price,
    currency: 'USD',
    basis: 'strength score / market price',
  };
}

function valuePerDollarText(value) {
  if (!value?.known) return `value per dollar unknown (${value?.reason ?? 'no evidence'})`;
  return `value per dollar ${value.value.toFixed(4)} (strength ${value.strength.toFixed(3)} / ${formatPrice(value.price)})`;
}

// One hypothetical copy added before any cut: the same nonland average formula
// analyze uses, so the before/after pair is measured, not a heuristic score.
// A land that is not a spell land leaves the nonland average unchanged.
function buyCurveFor(card, analysis) {
  const floor = analysis?.manaLimit ?? PRECON.nonlandAverageMv;
  const before = Number.isFinite(analysis?.nonlandAverageMv) ? analysis.nonlandAverageMv : null;
  const count = Number.isInteger(analysis?.nonlandMvCards) ? analysis.nonlandMvCards : null;
  const unknown = (analysis?.nonlandMvUnknown ?? 0) > 0 || (analysis?.unknownNames?.length ?? 0) > 0;
  const nonland = !isLand(card) || isSpellLand(card);
  const reason = unknown
    ? 'the deck has cards with unknown mana value'
    : before == null || count == null || count < 1
      ? 'the before nonland average mana value is unknown'
      : nonland && typeof card?.cmc !== 'number'
        ? 'the added card has no known mana value'
        : null;
  if (reason) {
    return {
      known: false, before, after: null, delta: null, floor,
      status: 'unknown', floor_risk: null, crossed_floor: null,
      source: 'hypothetical one-copy add before any cut', reason,
    };
  }
  const after = nonland ? (before * count + card.cmc) / (count + 1) : before;
  const delta = after - before;
  const overFloor = after > floor;
  // A deck already over the floor should not flag every buy. The risk flag is
  // for a buy that makes the average worse while still ending over the floor.
  const floorRisk = overFloor && delta > 0;
  return {
    known: true,
    before,
    after,
    delta,
    floor,
    status: overFloor ? 'fail' : 'pass',
    floor_risk: floorRisk,
    crossed_floor: before <= floor && overFloor,
    source: 'hypothetical one-copy add before any cut',
  };
}

function buyCurveText(curve) {
  if (!curve?.known) return `nonland average MV unknown (${curve?.reason ?? 'no curve evidence'})`;
  const moves = `nonland average MV ${curve.before.toFixed(2)} → ${curve.after.toFixed(2)}`;
  if (curve.floor_risk) return `${moves} (over floor ${curve.floor.toFixed(2)}, floor risk)`;
  if (curve.after > curve.floor) {
    const effect = curve.delta < 0 ? 'lowers the average' : 'no change';
    return `${moves} (still over floor ${curve.floor.toFixed(2)}; ${effect})`;
  }
  return `${moves} (within floor ${curve.floor.toFixed(2)})`;
}

function buyEntry(card, { roleFloors, strengthContext, review, tags, theme, before }) {
  const info = roleInfoFor(card, { review, tags });
  const gainRoles = FLOOR_ROLES.filter((role) => info.roles.includes(role) && roleFloors[role].below);
  const parts = strengthParts(card, strengthContext);
  const known = parts.popularity != null || parts.inclusion != null;
  const evidence = card.price_evidence ?? null;
  const market = budgetPrice(card);
  const strength = {
    known,
    value: known ? parts.strength : null,
    popularity: parts.popularity,
    inclusion: parts.inclusion,
    reference_decks: strengthContext.referenceDecks,
    written_list: strengthContext.written,
  };
  return {
    name: card.name,
    roles: info.roles,
    role_source: info.source,
    floor_gain: gainRoles.length,
    theme: cutThemeFit(card, null, theme),
    gain_roles: gainRoles,
    strength,
    value_per_dollar: valuePerDollarFor(strength, market),
    curve: buyCurveFor(card, before),
    price: {
      market_price: market,
      basis: 'cheapest printing',
      source: evidence?.source ?? 'card prices.usd fallback',
      snapshot: evidence?.snapshot ?? null,
      freshness: evidence?.freshness ?? 'unknown',
      coverage: evidence?.coverage ?? 'incomplete',
      cache_state: evidence?.cache_state ?? 'missing',
    },
  };
}

// Read-only buys: rank unowned, legal, in-identity cards the deck lacks. Floor
// gain is the count of reviewed/seed roles still below their floor; strength is
// the same popularity + reference-inclusion evidence --cuts uses. Plan fit comes between floor gain and strength; unknown prices are listed separately.
export function buildBuySuggestions({
  deck,
  cards,
  tags = null,
  review = null,
  refs = null,
  commanderCards = null,
  theme = null,
  pool = null,
  limit = 5,
} = {}) {
  if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.commanders)) throw new Error('buy suggestions need a resolved deck');
  if (!Array.isArray(cards)) throw new Error('buy suggestions need the card facts array');
  if (!pool) throw new Error('buy suggestions need a resolved collection pool');
  if (!Number.isInteger(limit) || limit < 1) throw new Error('buys must be a positive integer');
  const validation = validateDeck(deck);
  const before = analyzeDeck(deck, { combos: null, spellbook: null, review, plan: null, tags });
  const reviewed = before.review?.complete === true;
  const roleBasis = reviewed ? 'reviewed' : 'seed';
  const roleFloors = {};
  for (const role of FLOOR_ROLES) {
    const floor = floorForRole(role, before);
    const count = before.role_counts[role].count;
    roleFloors[role] = {
      count,
      floor,
      below: count != null && count < floor,
      gap: count == null ? null : Math.max(0, floor - count),
      source: before.role_counts[role].source,
    };
  }
  const strengthContext = strengthContextFor(deck, refs, commanderCards);
  const base = {
    schema_version: 1,
    scope: 'ranked_buy_candidates',
    writes: false,
    valid: validation.failed === 0,
    role_basis: roleBasis,
    role_floors: roleFloors,
    buys: [],
    unknown_price: [],
    unknown_price_count: 0,
    unknown_price_omitted: 0,
    total_candidates: 0,
    omitted: 0,
    limits: [
      'Buys are unowned cards only; a card already in the deck or in the collection is never listed.',
      'Floor-role gain ranks first, then plan fit and strength; value per dollar (strength / known market price) breaks a strength tie, and price then breaks any remaining tie.',
      'Value per dollar is a labelled fallback, not a new objective: theme and strength still rank first, and an unknown price or strength makes it unknown, never a claim.',
      'The curve line is a hypothetical one-copy add before any cut; the nonland average MV uses the same formula analyze prints.',
      'Strength is popularity plus reference-deck inclusion from the same context --cuts uses; it is a proxy, not proof.',
      'A card with no known price is listed separately as unknown price and is never ranked or counted as $0.',
      'A theme match comes from the deck plan\'s playbooks: a current store entry decides, and a flagged card with no entry counts by its seed rule (a type playbook counts a changeling as that type).',
      'Role counts use a signed, complete review when one exists; otherwise seed counts are provisional and cannot certify a floor.',
      'No file is written and no card is added automatically.',
    ],
  };
  if (!base.valid) {
    const failures = validation.checks.filter((check) => check.status === 'fail').map((check) => check.label);
    return { ...base, reason: `Deck fails validation before any buy (${failures.join('; ')}). Fix legality/count/identity first.` };
  }
  const existing = new Set([...deck.commanders, ...deck.main].map((entry) => normalizeName(entry.card.name)));
  const ranked = [];
  const unknown = [];
  for (const card of cards) {
    if (!card || existing.has(normalizeName(card.name)) || isSuppliedBasic(card)) continue;
    const eligibility = candidateEligibility(card, {
      deck,
      analysis: before,
      pool,
      excluded: new Set(),
      requireOwned: false,
    });
    if (!eligibility.ok) continue;
    const entry = buyEntry(card, { roleFloors, strengthContext, review, tags, theme, before });
    if (entry.price.market_price == null) {
      unknown.push(entry);
      continue;
    }
    ranked.push(entry);
  }
  ranked.sort(compareBuyCandidates);
  unknown.sort(compareBuyCandidates);
  const shown = ranked.slice(0, limit).map((entry, index) => ({
    rank: index + 1,
    name: entry.name,
    reason: buyReason(entry, roleFloors),
    roles: entry.roles,
    role_source: entry.role_source,
    floor_gain: entry.floor_gain,
    gain_roles: entry.gain_roles,
    floor_gaps: entry.gain_roles.map((role) => ({ role, count: roleFloors[role].count, floor: roleFloors[role].floor })),
    theme: entry.theme,
    strength: entry.strength,
    value_per_dollar: entry.value_per_dollar,
    curve: entry.curve,
    floor_risk: entry.curve.floor_risk,
    price: entry.price,
  }));
  const unknownCap = Math.min(UNKNOWN_PRICE_CAP, limit);
  const unknownShown = unknown.slice(0, unknownCap).map((entry) => ({
    name: entry.name,
    reason: buyReason(entry, roleFloors),
    roles: entry.roles,
    role_source: entry.role_source,
    floor_gain: entry.floor_gain,
    gain_roles: entry.gain_roles,
    floor_gaps: entry.gain_roles.map((role) => ({ role, count: roleFloors[role].count, floor: roleFloors[role].floor })),
    theme: entry.theme,
    strength: entry.strength,
    value_per_dollar: entry.value_per_dollar,
    curve: entry.curve,
    floor_risk: entry.curve.floor_risk,
    price: entry.price,
  }));
  const noValidReason = ranked.length
    ? null
    : unknown.length
      ? `No eligible upgrade with a known price; ${unknown.length} eligible card(s) have an unknown price and are listed separately, never ranked.`
      : 'No eligible upgrade: every unowned, legal, in-identity card is already owned or otherwise ineligible.';
  return {
    ...base,
    buys: shown,
    unknown_price: unknownShown,
    unknown_price_count: unknown.length,
    unknown_price_omitted: unknown.length - unknownShown.length,
    total_candidates: ranked.length + unknown.length,
    omitted: ranked.length - shown.length + unknown.length - unknownShown.length,
    no_valid_reason: noValidReason,
  };
}

// Main bounded pipeline. It never writes, applies, fetches combos by itself or
// claims optimality. One swap is analysed through the full deck each time.
export function buildSuggestions({
  deck,
  cards,
  tags = null,
  review = null,
  theme = null,
  combos = null,
  spellbook = null,
  forgeLists = null,
  cedhEntries = null,
  cedhSignal = null,
  pool = null,
  owned = null,
  budget = null,
  targetBracket = null,
  noGos = [],
  keep = [],
  fun = [],
  socialPolicy = null,
  socialPreferences = null,
  poolMode = null,
  candidates = null,
  limit = DEFAULT_LIMIT,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  maxCuts = DEFAULT_MAX_CUTS,
  speedMemo = null,
  speed = true,
} = {}) {
  if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.commanders)) throw new Error('suggestions need a resolved deck');
  if (!Array.isArray(cards)) throw new Error('suggestions need the card facts array');
  const requestedLimit = Number.isInteger(limit) ? limit : DEFAULT_LIMIT;
  if (requestedLimit < 1 || requestedLimit > MAX_LIMIT) throw new Error(`limit must be between 1 and ${MAX_LIMIT}`);
  if (budget != null && (!Number.isFinite(budget) || budget < 0)) throw new Error('budget must be a non-negative number');
  if (targetBracket != null && (!Number.isInteger(targetBracket) || targetBracket < 1 || targetBracket > 5)) throw new Error('target bracket must be 1-5');
  const noGoList = normalizeNoGos(noGos);
  const policy = normalizeSocialPolicy(socialPolicy);
  const legacyNotes = normalizeLegacySocialPreferences(socialPreferences);
  const resolvedPoolMode = pool != null ? 'csv' : (poolMode ?? 'not-requested');
  if (!['csv', 'any', 'not-requested'].includes(resolvedPoolMode)) throw new Error('pool mode must be "csv", "any" or "not-requested"');
  if (pool == null && resolvedPoolMode === 'csv') throw new Error('pool mode "csv" needs a resolved collection pool');
  if (pool != null && poolMode != null && poolMode !== 'csv') throw new Error('a resolved collection pool needs pool mode "csv"');
  const exclusions = new Set(policy.excludedCards.map((name) => normalizeName(name)));
  const conflicts = socialExclusionConflicts(policy, [...keep, ...deck.commanders.map((entry) => entry.card.name)]);
  if (conflicts.length) {
    const error = new Error(`explicitly excluded card(s) are also protected/fixed: ${conflicts.join(', ')}`);
    error.code = 'social-exclusion-conflict';
    throw error;
  }
  const keepSet = new Set(keep.map((name) => normalizeName(name)));
  const funSet = new Set(fun.map((name) => normalizeName(name)));
  const context = {
    deck,
    cards,
    tags,
    review,
    theme,
    keep: keepSet,
    fun: funSet,
    pool,
    owned,
    socialPolicy: policy,
    socialExcluded: exclusions,
    maxCandidates,
    maxCuts,
    targetBracket,
    hookCorpusNames: [],
    landSupport: landSupport([...deck.commanders, ...deck.main], {
      unknownCards: (deck.unknown ?? []).reduce((total, entry) => total + (entry.quantity ?? 1), 0),
      commanders: deck.commanders.length,
    }),
  };
  try {
    context.hookCorpusNames = loadReviewedEffects().cards.map((row) => row.name);
  } catch {
    context.hookCorpusNames = [];
  }
  const analysisContext = {
    combos,
    review,
    plan: theme,
    tags,
    spellbook,
    forgeLists,
    cedhEntries,
    cedhSignal,
    speedMemo,
    speed,
  };
  // Spellbook's bracket estimate is bound to the exact baseline list, so it is
  // never passed to a changed deck. The CLI may fetch exact evidence for the
  // final proposals after this pure pipeline returns.
  const afterAnalysisContext = { ...analysisContext, combos: null, spellbook: null };
  const before = analyzeDeck(deck, analysisContext);
  const beforeValidation = validateDeck(deck);
  const beforePool = poolEvidenceFor(deck, pool);
  const beforePoolShortfalls = beforePool.shortfalls;
  const combosKnown = combos != null;
  context.combosKnown = combosKnown;
  context.comboBasis = combosKnown ? 'baseline-derived' : 'unknown';
  const diagnosis = {
    commanders: before.commanders,
    color_identity: before.colorIdentity,
    total: before.total,
    unknown_cards: before.unknownCards,
    precon: before.precon,
    role_counts: Object.fromEntries(ROLE_FLOOR_KEYS.map((role) => {
      const metric = before.precon.metrics.find((entry) => entry.key === role);
      return [role, { count: before.roles[role].count, seed: metric?.seed ?? null }];
    })),
    review: before.review ? { complete: before.review.complete, signed: before.review.signed, missing: before.review.missing.length, extra: before.review.extra.length } : null,
    plan: before.plan ? { theme: before.plan.theme, state: before.plan.state, ratio: before.plan.ratio, ratio_status: before.plan.ratio_status, wincons_status: before.plan.wincons_status, playbooks: before.plan.playbooks } : null,
    combos: { known: combosKnown, included: before.combos?.included?.length ?? 0, two_card: before.combos?.twoCardCombos?.length ?? 0 },
    bracket: { estimate: before.bracket?.estimate ?? null },
    price: before.price,
    mana_checks: before.manaSources?.checks?.length ?? 0,
  };
  const base = {
    schema_version: 1,
    scope: 'bounded_one_for_one_heuristics',
    writes: false,
    valid: beforeValidation.failed === 0,
    objective_order: [...OBJECTIVE_ORDER],
    tolerances: { ...OBJECTIVE_TOLERANCES },
    options: {
      limit: requestedLimit, budget, target_bracket: targetBracket, no_gos: noGoList,
      keep: [...keepSet], fun: [...funSet], explicit_candidates: candidates ? candidates.length : 0,
      max_candidates: maxCandidates, max_cuts: maxCuts, pool_mode: resolvedPoolMode,
      social_policy: policy.state, social_preferences: legacyNotes.length,
    },
    diagnosis,
    validation: beforeValidation,
    targets: [],
    target: null,
    proposals: [],
    joint: { state: 'not-checked', note: 'Offers are alternatives; no combination was analysed together.' },
    contributions: [],
    rejected: [],
    rejected_count: 0,
    rejected_by_reason: {},
    omitted: {
      candidates_over_cap: 0,
      cuts_over_cap: 0,
      theme_candidates_skipped: 0,
      evaluated_candidate_cards: 0,
      evaluated_pairs: 0,
      evaluated_targets: 0,
      unevaluated_targets: 0,
      notes: [],
    },
    coverage: {
      roles: before.review?.complete ? 'reviewed' : review ? 'incomplete' : 'unreviewed',
      combos: combosKnown ? 'known' : 'unknown',
      game_changers: { known: before.gameChangerCount ?? 0, unknown: before.unknownGameChangerCount ?? 0 },
      effects: { state: 'unknown', reviewed_cards: 0, edges: 0, note: 'not built unless a candidate is evaluated' },
      prices: priceSummary([], { owned }),
      pool: {
        mode: resolvedPoolMode,
        requested: resolvedPoolMode === 'csv',
        before_shortfalls: beforePoolShortfalls,
        before_unmatched: beforePool.unmatched,
        note: 'not-requested and any both use the available card universe; only csv adds collection copy checks',
      },
      bracket: targetBracket == null ? 'not-requested' : 'pending',
    },
    social_policy: socialPolicyReport(policy, { legacyNotes, evidence: assessSocialPolicy(before, policy, { combosKnown }) }),
    limits: [
      'Bounded one-for-one search, not an exhaustive deck builder or a proof of the best card.',
      'All eligible adds in the evaluated candidate universe are scored before --limit; auto candidates beyond the cap and later floor targets are not evaluated.',
      'Actual fun and actual strength are unknown unless the request supplies them; with a target, strength is a net role/efficiency proxy (add minus cut); with no target, it is the net play rate (popularity), and an unknown rate stays unknown.',
      'Fun, social policy and theme rank before strength, and strength before consistency; a theme-plan producer, payoff, enabler or wincon is not cut without a same-bucket replacement.',
      'Structured social policy is ranking evidence only; it never rejects a card or deck. Only explicit excludedCards are hard, and only for candidate adds and fixed/keep conflicts.',
      'The effects corpus covers four hooks and only reviewed cards; a missing edge is unknown, not proof of no interaction.',
      'Changed-deck combo facts are filtered from the exact baseline included/almostIncluded lists; the baseline bracket estimate is never reused for a changed deck. --combos can check at most five final proposals exactly.',
      'Combo, Game Changer and tag coverage can be unknown; unknown never passes a hard constraint.',
      'Prices are Scryfall/MTGJSON estimates, not store prices; owned copies already in the deck are used first and unknown is never treated as zero.',
      'No file is written and no swap is applied automatically.',
    ],
  };
  if (!base.valid) {
    const failures = beforeValidation.checks.filter((check) => check.status === 'fail').map((check) => check.label);
    return {
      ...base,
      reason: `Deck fails validation before any suggestion (${failures.join('; ')}). Fix legality/count/identity first.`,
      coverage: { ...base.coverage, bracket: targetBracket == null ? 'not-requested' : 'not-reached' },
    };
  }
  context.deckHook = hookEvidence(deck, deck.main.map((entry) => entry.card));
  context.mechanicNames = new Set();
  if (!theme) {
    for (const concept of commanderMechanicTerms(deck.commanders.map((entry) => entry.card))) {
      let perCards = mechanicNamesCache.get(cards);
      if (!perCards) {
        perCards = new Map();
        mechanicNamesCache.set(cards, perCards);
      }
      let names = perCards.get(concept);
      if (!names) {
        names = conceptSeedMatchNames(suggestThemePlan(cards, { theme: concept, guessed: true }));
        perCards.set(concept, names);
      }
      for (const name of names) context.mechanicNames.add(name);
    }
  }
  const rejectionKeys = new Set();
  // An explicit candidate gets one verdict: the first check that failed in
  // evaluation order. A later proposal for a different cut/target wins over an
  // earlier cut's failure, so a candidate is never both proposed and rejected.
  const explicitVerdicts = candidates?.length
    ? new Map(candidates.map((name) => [normalizeName(name), { rejection: null, order: null }]))
    : null;
  let explicitRejectionOrder = 0;
  const recordRejection = (rejection) => {
    const explicitVerdict = explicitVerdicts?.get(normalizeName(rejection.name));
    if (explicitVerdict) {
      if (explicitVerdict.rejection) return;
      explicitVerdict.rejection = { ...rejection };
      explicitVerdict.order = explicitRejectionOrder;
      explicitRejectionOrder += 1;
      return;
    }
    // Count an automatic candidate-level reason once, not once per cut tried.
    const key = `${normalizeName(rejection.name)}|${rejection.code}`;
    if (rejectionKeys.has(key)) return;
    rejectionKeys.add(key);
    base.rejected.push(rejection);
    base.rejected_count += 1;
    base.rejected_by_reason[rejection.code] = (base.rejected_by_reason[rejection.code] ?? 0) + 1;
  };

  const targets = selectSuggestionTargets(before);
  base.targets = targets.map((target) => ({ ...target, context: undefined }));
  const explicit = candidates?.length
    ? explicitCandidateCards(cards, candidates, deck, { ...context, before })
    : null;
  if (explicit?.rejected?.length) {
    for (const rejection of explicit.rejected) recordRejection(rejection);
  }
  // #934: explicitly named cards are scored even when they miss the weakest
  // floor. Each off-target card gets the least-loss neutral cut and a
  // contribution record; an illegal card keeps its own eligibility reason and
  // a card with no contribution keeps the target-mismatch reason.
  const contributed = new Map();
  if (explicit?.cards?.length && targets.length) {
    const weakest = targets[0];
    const weakestContext = { ...context, before, target: weakest };
    const offTargetCards = explicit.cards.filter((card) => !targetMatches(card, weakest, weakestContext));
    if (offTargetCards.length) {
      // The hypothetical cut must stay neutral to the weakest floor, so the
      // contribution is the named card's own effect, not an accidental fix.
      const neutralAll = cutCandidates(deck, null, weakestContext);
      const neutralCuts = {
        ...neutralAll,
        used: neutralAll.used.filter((cut) => {
          if (['replace-tapped', 'add-land', 'cut-land'].includes(weakest.direction)) return !isLand(cut.entry.card);
          if (weakest.direction === 'role') return !roleMatches(cut.entry.card, weakest.role, weakestContext);
          if (weakest.direction === 'lower-curve') return isLand(cut.entry.card) || typeof cut.entry.card.cmc !== 'number';
          return true;
        }),
      };
      const contributionHook = hookEvidence(deck, [...offTargetCards, ...neutralCuts.used.map((cut) => cut.entry.card)]);
      for (const add of offTargetCards) {
        let settled = false;
        for (const cut of neutralCuts.used) {
          if (normalizeName(add.name) === normalizeName(cut.entry.card.name)) continue;
          if (themeRegression(add, cut, weakestContext)) continue;
          let applied;
          try {
            applied = applySwaps(deck, [{ out: cut.entry.card.name, in: add.name }], cards);
          } catch (error) {
            recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'swap-failed', reason: error.message });
            settled = true;
            break;
          }
          const after = analyzeDeck(applied.deck, { ...afterAnalysisContext, combos: comboAfterChange(combos, deck, add, cut) });
          const afterValidation = validateDeck(applied.deck);
          if (afterValidation.failed > 0) {
            const reason = afterValidation.checks.filter((check) => check.status === 'fail').map((check) => check.label).join('; ');
            recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'validation', reason });
            settled = true;
            break;
          }
          const targetAfter = targetResult(weakest, before, after, { beforeDeck: deck, afterDeck: applied.deck, review: before.review?.signed ? review : null, tags });
          const contribution = explicitContribution({ add, cut, after, before, target: weakest, targetAfter, context: weakestContext, hook: contributionHook });
          if (!contribution.relevant) {
            recordRejection({ name: add.name, code: 'target-mismatch', reason: 'does not address the weakest floor' });
            settled = true;
            break;
          }
          base.contributions.push(contribution);
          contributed.set(normalizeName(add.name), contribution);
          settled = true;
          break;
        }
        if (!settled) recordRejection({ name: add.name, code: 'target-mismatch', reason: 'does not address the weakest floor' });
      }
    }
  }
  const targetQueue = targets.length ? targets : [null];
  let chosenTarget = null;
  let proposals = [];
  let lastNoValid = null;
  let targetsEvaluated = 0;
  for (const target of targetQueue) {
    targetsEvaluated += 1;
    chosenTarget = target;
    const targetContext = { ...context, before, target };
    let targetLandBlocking = null;
    let candidateSet;
    if (explicit) {
      const named = explicit.cards.filter((card) => target == null || targetMatches(card, target, targetContext));
      // #935: a tapped-land floor still needs land-for-land substitutions even
      // when the request also names cards. Named cards stay in the set; eligible
      // untapped lands are added inside the same bounded candidate cap.
      let extra = [];
      let omitted = 0;
      // A named land list is evaluated as the user asked; the automatic
      // land-for-land set is added only when every named card is a nonland.
      if (target?.direction === 'replace-tapped' && !explicit.cards.some((card) => isLand(card))) {
        const auto = collectAutoCandidates(cards, target, targetContext);
        const namedKeys = new Set(named.map((card) => normalizeName(card.name)));
        const room = Math.max(0, maxCandidates - named.length);
        const outside = auto.cards.filter((card) => !namedKeys.has(normalizeName(card.name)));
        extra = outside.slice(0, room);
        omitted = auto.omitted + Math.max(0, outside.length - extra.length);
      }
      candidateSet = { cards: [...named, ...extra], omitted, rejected: [] };
      for (const card of explicit.cards) {
        if (!named.includes(card) && !contributed.has(normalizeName(card.name))) {
          recordRejection({ name: card.name, code: 'target-mismatch', reason: 'does not address the weakest floor' });
        }
      }
    } else if (target) {
      candidateSet = collectAutoCandidates(cards, target, targetContext);
    } else {
      candidateSet = collectThemeCandidates(cards, targetContext);
      base.omitted.theme_candidates_skipped += candidateSet.omitted;
    }
    base.omitted.candidates_over_cap += candidateSet.omitted;
    for (const rejection of candidateSet.rejected ?? []) {
      recordRejection(rejection);
    }
    if (!candidateSet.cards.length) {
      lastNoValid = target
        ? target.direction === 'replace-tapped'
          ? `No eligible untapped land-for-land replacement was found for ${target.label}; ${candidateSet.omitted ?? 0} untapped land candidate(s) omitted beyond the cap.`
          : `No bounded candidate card addresses ${target.label}; omitted ${candidateSet.omitted ?? 0} beyond the cap.`
        : explicit
          ? 'All measured floors pass, and no bounded theme/hook/commander candidate was available.'
          : 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.';
      continue;
    }
    const cuts = cutCandidates(deck, target, targetContext);
    base.omitted.cuts_over_cap += Math.max(0, cuts.all.length - cuts.used.length);
    if (!cuts.all.length) {
      lastNoValid = target
        ? `No legal cut remains for ${target.label}.`
        : explicit
          ? 'No legal cut card remains for a theme/consistency proposal.'
          : 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.';
      continue;
    }
    const hook = hookEvidence(deck, [...candidateSet.cards, ...cuts.used.map((cut) => cut.entry.card)]);
    targetContext.hook = hook;
    base.coverage.effects = { state: hook.state, reviewed_cards: hook.reviewed_cards, edges: hook.edges, signed: hook.signed, reviewer: hook.reviewer, date: hook.date, note: hook.error ?? null, limits: hook.limits };
    // Evaluate every eligible add in this bounded universe before ranking and
    // applying --limit. The first valid cut per add is its least-loss cut.
    const targetProposals = [];
    for (const add of candidateSet.cards) {
      base.omitted.evaluated_candidate_cards += 1;
      const benefitRequired = target == null && !explicit;
      const addRate = benefitRequired ? playRateOf(add) : null;
      const addFits = benefitRequired ? fitsCommander(add, targetContext) : false;
      for (const cut of cuts.used) {
        base.omitted.evaluated_pairs += 1;
        if (normalizeName(add.name) === normalizeName(cut.entry.card.name)) continue;
        const regression = themeRegression(add, cut, targetContext);
        if (regression) {
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: regression.code, reason: regression.reason });
          continue;
        }
        if (benefitRequired) {
          const cutRate = cut.play_rate;
          const supported = addRate != null && cutRate != null && addFits && (
            (!cut.commander_fit && addRate >= cutRate - PLAY_RATE_MARGIN)
            || (cut.commander_fit && addRate > cutRate + PLAY_RATE_MARGIN));
          if (!supported) {
            const reason = addRate == null || cutRate == null
              ? `play rate unknown for ${addRate == null ? add.name : cut.entry.card.name}; no supported benefit`
              : `add play rate ${addRate.toFixed(4)} vs cut ${cutRate.toFixed(4)} and commander fit do not show a supported benefit`;
            recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'no-supported-benefit', reason });
            continue;
          }
        }
        let applied;
        try {
          applied = applySwaps(deck, [{ out: cut.entry.card.name, in: add.name }], cards);
        } catch (error) {
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'swap-failed', reason: error.message });
          continue;
        }
        const afterCombos = comboAfterChange(combos, deck, add, cut);
        const after = analyzeDeck(applied.deck, { ...afterAnalysisContext, combos: afterCombos });
        const afterValidation = validateDeck(applied.deck);
        if (afterValidation.failed > 0) {
          const reason = afterValidation.checks.filter((check) => check.status === 'fail').map((check) => check.label).join('; ');
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'validation', reason });
          continue;
        }
        const landPackage = target && ['replace-tapped', 'add-land', 'cut-land'].includes(target.direction)
          ? landPackageCheck(before, after, target.direction)
          : null;
        if (landPackage?.missed_improvement.length) {
          const reason = landPackageRejectionReason(landPackage);
          targetLandBlocking = reason;
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'land-package-no-improvement', reason });
          continue;
        }
        const targetAfter = targetResult(target, before, after, { beforeDeck: deck, afterDeck: applied.deck, review: before.review?.signed ? review : null, tags });
        if (!targetAfter.improved) {
          const reason = targetAfter.known ? 'does not improve the weakest target' : 'cannot verify the weakest target after the change';
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'target-no-improvement', reason });
          continue;
        }
        const floors = floorPreservation(before, after);
        if (floors.status === 'fail') {
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'floor-regression', reason: floors.regressions.map((entry) => entry.label).join('; ') });
          continue;
        }
        const bracket = bracketCheck(after, targetBracket);
        if (bracket.status === 'fail') {
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'bracket', reason: bracket.reason });
          continue;
        }
        const noGosResult = noGoCheck(after, noGoList, afterCombos != null);
        if (noGosResult.status === 'fail') {
          recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'no-go', reason: noGosResult.reason });
          continue;
        }
        const afterPool = poolEvidenceFor(applied.deck, pool);
        let poolResult = { status: 'not-requested', before_shortfalls: beforePoolShortfalls, after_shortfalls: afterPool.shortfalls };
        if (pool) {
          const increased = poolRegression(beforePoolShortfalls, afterPool.shortfalls);
          if (increased.length) {
            recordRejection({
              name: add.name,
              cut: cut.entry.card.name,
              code: 'pool-shortfall',
              reason: `would increase the per-card shortage for ${increased.map((entry) => entry.name).join(', ')}`,
            });
            continue;
          }
          const unknownReasons = [];
          if (afterPool.shortfalls.length) unknownReasons.push(`baseline pool shortfalls remain: ${afterPool.shortfalls.map((entry) => entry.name).join(', ')}`);
          if (beforePool.unmatched || afterPool.unmatched) unknownReasons.push(`${beforePool.unmatched + afterPool.unmatched} unresolved pool name(s)`);
          poolResult = {
            status: unknownReasons.length ? 'unknown' : 'pass',
            reason: unknownReasons.length ? unknownReasons.join('; ') : null,
            before_shortfalls: beforePoolShortfalls,
            after_shortfalls: afterPool.shortfalls,
            unmatched: beforePool.unmatched,
          };
        }
        const proposalContext = {
          ...targetContext,
          cutHook: hookEvidence(deck, [cut.entry.card]),
          combosKnown: afterCombos != null,
          comboBasis: afterCombos ? 'baseline-derived' : 'unknown',
        };
        const price = priceProvenance(add, proposalContext);
        if (budget != null) {
          if (price.incremental_price == null) {
            recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'budget-price-unknown', reason: 'unknown price cannot pass a budget' });
            continue;
          }
          if (price.incremental_price > budget) {
            recordRejection({ name: add.name, cut: cut.entry.card.name, code: 'over-budget', reason: `$${price.incremental_price.toFixed(2)} exceeds $${budget.toFixed(2)}` });
            continue;
          }
        }
        const proposalHook = hookEvidence(applied.deck, [add]);
        const social = assessSocialPolicy(after, policy, { combosKnown: afterCombos != null });
        const proposal = proposalFor({ target, targetAfter, add, cut, after, afterValidation, beforeValidation, floors, price, context: proposalContext, hook: proposalHook, bracket, noGos: noGosResult, pool: poolResult, social });
        proposal.key = `${normalizeName(add.name)}>${normalizeName(cut.entry.card.name)}`;
        Object.defineProperty(proposal, '_internal', {
          value: {
            target, targetAfter, add, cut, afterDeck: applied.deck, floors, price,
            context: proposalContext, hook: proposalHook, targetBracket, noGos: noGoList, pool: poolResult,
            beforeValidation, afterValidation, analysisContext: afterAnalysisContext,
          },
          enumerable: false,
        });
        targetProposals.push(proposal);
        break;
      }
    }
    if (targetProposals.length) {
      proposals = targetProposals;
      break;
    }
    lastNoValid = target
      ? targetLandBlocking ?? `No legal one-for-one pair improved ${target.label} while preserving checked floors and requested constraints.`
      : explicit
        ? 'No bounded theme/consistency pair passed the checked constraints.'
        : 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.';
  }
  base.omitted.evaluated_targets = targetsEvaluated;
  base.omitted.unevaluated_targets = Math.max(0, targetQueue.length - targetsEvaluated);
  const proposedCandidateNames = new Set(proposals.map((proposal) => normalizeName(proposal.add.name)));
  // A contribution that also became a floor proposal is not repeated; the
  // proposal carries the stronger claim.
  base.contributions = base.contributions.filter((contribution) => !proposedCandidateNames.has(normalizeName(contribution.name)));
  proposals = proposals.sort(compareProposals);
  proposals = proposals.slice(0, requestedLimit).map((proposal, index) => {
    const ranked = { ...proposal, rank: index + 1 };
    if (proposal._internal) Object.defineProperty(ranked, '_internal', { value: proposal._internal, enumerable: false });
    return ranked;
  });
  for (const proposal of proposals) {
    proposal.alternative_to = proposals
      .filter((other) => other.rank !== proposal.rank && normalizeName(other.cut.name) === normalizeName(proposal.cut.name))
      .map((other) => other.rank);
  }
  if (explicitVerdicts) {
    const firstFailures = [...explicitVerdicts.entries()]
      .filter(([name, verdict]) => verdict.rejection && !proposedCandidateNames.has(name))
      .sort((left, right) => left[1].order - right[1].order);
    for (const [, verdict] of firstFailures) {
      base.rejected.push(verdict.rejection);
      base.rejected_count += 1;
      base.rejected_by_reason[verdict.rejection.code] = (base.rejected_by_reason[verdict.rejection.code] ?? 0) + 1;
    }
  }
  const target = chosenTarget;
  return {
    ...base,
    target: target ? { ...target, context: undefined } : null,
    proposals,
    no_valid_reason: proposals.length ? null : lastNoValid ?? 'No valid bounded proposal was found.',
    coverage: {
      ...base.coverage,
      roles: before.review?.complete ? 'reviewed' : review ? 'incomplete' : 'unreviewed',
      combos: combosKnown ? 'known-baseline; changed decks use exact-list derivation' : 'unknown',
      prices: priceSummary(proposals.map((proposal) => (cards.find((card) => normalizeName(card.name) === normalizeName(proposal.add.name)) ?? {})).filter(Boolean), { owned: owned ?? pool, deck }),
      bracket: targetBracket == null ? 'not-requested' : (proposals.length ? 'unknown-after-change; fresh check not run' : 'not-reached'),
      bounds: {
        candidate_cap: maxCandidates,
        cut_cap: maxCuts,
        evaluated_targets: base.omitted.evaluated_targets,
        unevaluated_targets: base.omitted.unevaluated_targets,
        evaluated_candidate_cards: base.omitted.evaluated_candidate_cards,
        evaluated_pairs: base.omitted.evaluated_pairs,
        candidates_over_cap: base.omitted.candidates_over_cap,
        cuts_over_cap: base.omitted.cuts_over_cap,
        note: 'Every eligible add in the evaluated universe is scored before --limit; candidates beyond the cap, cuts beyond the cut cap and later floor targets are not evaluated.',
      },
      ranking: {
        order: ['colour access regression', ...OBJECTIVE_ORDER],
        tolerances: { ...OBJECTIVE_TOLERANCES },
        strength: 'with a target: net role/efficiency proxy (add minus cut); with no target: net play rate (popularity); actual strength unknown',
        consistency: 'analyzed mana/curve proxy; short checks and null probabilities counted; no simulation',
      },
    },
    rejected: base.rejected.slice(0, 12),
    rejected_count: base.rejected_count,
    rejected_by_reason: base.rejected_by_reason,
  };
}

// The caller fetches exact evidence for one final changed deck; this stays pure.
// `combos` and `spellbook` must be bound to that exact deck, never the baseline.
export function refreshProposalEvidence(proposal, { combos = null, spellbook = null, speed } = {}) {
  const internal = proposal?._internal;
  if (!internal) throw new Error('proposal has no internal evidence to refresh');
  const analysisContext = { ...internal.analysisContext, combos, spellbook };
  if (speed !== undefined) analysisContext.speed = speed;
  const after = analyzeDeck(internal.afterDeck, analysisContext);
  const bracket = bracketCheck(after, internal.targetBracket);
  const noGos = noGoCheck(after, internal.noGos, combos != null);
  const context = { ...internal.context, combosKnown: combos != null, comboBasis: combos != null ? 'fresh' : 'unknown' };
  const next = proposalFor({
    target: internal.target,
    targetAfter: internal.targetAfter,
    add: internal.add,
    cut: internal.cut,
    after,
    afterValidation: internal.afterValidation,
    beforeValidation: internal.beforeValidation,
    floors: internal.floors,
    price: internal.price,
    context,
    hook: internal.hook,
    bracket,
    noGos,
    pool: internal.pool,
    social: assessSocialPolicy(after, internal.context.socialPolicy, { combosKnown: combos != null }),
  });
  next.key = proposal.key;
  if (combos != null || spellbook != null) {
    next.combo_verification = {
      combos: combos != null ? 'exact-deck-check' : 'unknown',
      spellbook: spellbook != null ? 'exact-deck-check' : 'unknown',
    };
  }
  Object.defineProperty(next, '_internal', { value: { ...internal, context, analysisContext }, enumerable: false });
  return next;
}
