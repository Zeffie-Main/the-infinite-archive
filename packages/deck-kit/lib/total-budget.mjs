import { analyzeDeck, FLOOR_ROLES, ROLE_LABELS, LOW_CURVE, roleFloorFor } from './analysis.mjs';
import { budgetPrice } from './prices.mjs';
import {
  bracketCheck,
  buildSuggestions,
  compareObjectiveScores,
  consistencyScore,
  floorPreservation,
  noGoCheck,
  normalizeNoGos,
} from './suggestions.mjs';
import {
  assessSocialPolicy,
  normalizeLegacySocialPreferences,
  normalizeSocialPolicy,
  socialExclusionConflicts,
  socialPolicyReport,
} from './social-policy.mjs';
import { applySwaps } from './swaps.mjs';
import { isSuppliedBasic, normalizeName } from './util.mjs';
import { validateDeck, validatePool } from './validate.mjs';

// The search is deliberately small. These are the documented bounds: every state
// is a whole resolved deck, every child is one more validated swap, and no result
// claims a global optimum or that a plan outside these bounds does not exist.
export const DEFAULT_MAX_STATES = 10;
export const DEFAULT_MAX_SWAPS = 3;
export const DEFAULT_MAX_CANDIDATES_PER_STATE = 3;
export const DEFAULT_MAX_FORCED_CUTS = 4;
export const DEFAULT_MAX_CUTS = 8;
export const DEFAULT_MAX_CANDIDATE_UNIVERSE = 160;
export const DEFAULT_MAX_OWNED_CANDIDATES = 12;
// The exact final-list combo check costs one network call per plan, so only the
// first few ranked feasible plans are tried when an earlier one is rejected.
export const EXACT_FINAL_COMBO_CAP = 5;
export const TOTAL_BUDGET_LIMITS = Object.freeze({
  max_states: DEFAULT_MAX_STATES,
  max_swaps: DEFAULT_MAX_SWAPS,
  max_candidates_per_state: DEFAULT_MAX_CANDIDATES_PER_STATE,
  max_forced_cuts: DEFAULT_MAX_FORCED_CUTS,
  max_cuts: DEFAULT_MAX_CUTS,
  max_candidate_universe: DEFAULT_MAX_CANDIDATE_UNIVERSE,
  max_owned_candidates: DEFAULT_MAX_OWNED_CANDIDATES,
});

const ROLE_KEYS = [...FLOOR_ROLES];
const DEFAULT_LIMITS = [
  'Bounded deterministic whole-deck search, not an exhaustive deck builder or a proof of the best plan.',
  'The total budget is the final list\'s acquisition cost: every retained or added nonbasic copy counts, owned copies are free up to the owned count, and basic lands are supplied. A separate explicit incremental mode charges only new unowned copies added by upgrades. Resale, tax and shipping are excluded.',
  'Unknown prices are null and never treated as zero. A budget is never verified while a paid copy has no usable price.',
  'One loaded price-evidence snapshot/hash is pinned for the whole run; freshness and coverage are reported, and no network read is made.',
  'Every state is revalidated and reanalysed against the original passing floors, keep/fun/theme preferences, pool, bracket and requested no-gos.',
  'Combos and the bracket are not exact for an accumulated final list unless a final-list exact check was supplied; known baseline violations still reject, and a pass based only on baseline combo filtering stays unknown.',
  'The candidate, state and swap caps are stated in coverage.bounds. A truncated search never claims the cap is impossible, and a complete bounded search is still not a global proof.',
];

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function quantityByName(deck) {
  const map = new Map();
  for (const entry of [...(deck?.commanders ?? []), ...(deck?.main ?? [])]) {
    const name = normalizeName(entry.card?.name);
    if (!name) continue;
    map.set(name, (map.get(name) ?? 0) + (entry.quantity ?? 1));
  }
  return map;
}

function collectionQuantity(collection, card) {
  if (!collection) return 0;
  if (collection.available instanceof Map) {
    return collection.available.get(card.oracle_id ?? normalizeName(card.name))
      ?? collection.available.get(normalizeName(card.name))
      ?? 0;
  }
  if (Array.isArray(collection.matched)) {
    const found = collection.matched.find((entry) => entry.card?.oracle_id
      ? entry.card.oracle_id === card.oracle_id
      : normalizeName(entry.card?.name ?? entry.name) === normalizeName(card.name));
    return found?.quantity ?? 0;
  }
  if (collection instanceof Map) return collection.get(card.oracle_id ?? normalizeName(card.name)) ?? 0;
  if (typeof collection === 'object') return collection[card.oracle_id] ?? collection[normalizeName(card.name)] ?? 0;
  return 0;
}

// One pin for every branch: all card facts came from one loaded price cache, so
// no search step can silently mix snapshots. A mixed cache is an input error,
// not something the budget arithmetic may paper over.
export function priceSnapshotPin(cards, now = Date.now()) {
  const pins = new Map();
  let withEvidence = 0;
  let knownPrices = 0;
  let unknownPrices = 0;
  let staleCards = 0;
  let source = null;
  let cacheState = null;
  let scope = null;
  const freshnesses = new Set();
  for (const card of cards ?? []) {
    const evidence = card?.price_evidence;
    if (!evidence) continue;
    withEvidence += 1;
    // Count usable budget prices, including the documented legacy-USD fallback
    // when a lower cache has no captured minimum.
    if (budgetPrice(card) != null) knownPrices += 1;
    else unknownPrices += 1;
    if (evidence.freshness === 'stale') staleCards += 1;
    if (evidence.freshness) freshnesses.add(evidence.freshness);
    source ??= evidence.source ?? null;
    cacheState ??= evidence.cache_state ?? null;
    scope ??= evidence.scope ?? null;
    if (evidence.snapshot || evidence.sha256) {
      const key = `${evidence.snapshot ?? ''}|${evidence.sha256 ?? ''}`;
      if (!pins.has(key)) pins.set(key, { snapshot: evidence.snapshot ?? null, sha256: evidence.sha256 ?? null });
    }
  }
  if (pins.size > 1) {
    throw new Error(`total budget needs one pinned price snapshot; card evidence has ${pins.size} different snapshot/hash pairs`);
  }
  const pin = [...pins.values()][0] ?? { snapshot: null, sha256: null };
  const freshness = staleCards > 0
    ? 'stale'
    : (withEvidence !== cards.length || !pin.snapshot || !pin.sha256 || freshnesses.has('unknown') ? 'unknown' : 'current');
  return {
    source: source ?? 'Scryfall daily USD paper estimates',
    snapshot: pin.snapshot,
    sha256: pin.sha256,
    pin_id: pin.sha256 ?? pin.snapshot ?? null,
    freshness,
    coverage: 'incomplete',
    cache_state: cacheState ?? 'missing',
    scope: scope ?? 'price evidence not captured',
    cards_with_evidence: withEvidence,
    known_price_cards: knownPrices,
    unknown_price_cards: unknownPrices,
    stale_cards: staleCards,
    mixed_snapshots: false,
    note: 'Pinned once for the whole search from the loaded card facts; stale or missing freshness stays visible and never becomes a zero price.',
    checked_at: new Date(now).toISOString(),
  };
}

// Whole-deck acquisition spend. A copy is free only while finite owned copies
// remain; every other copy that is not a supplied basic is a purchase, including
// cards retained from the starting list. Supplied basics are free. Removed cards
// are never credited.
export function acquisitionSpend(deck, { owned = null } = {}) {
  if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.commanders)) throw new Error('total budget needs a resolved deck');
  const usage = new Map();
  const basics = new Map();
  for (const entry of [...deck.commanders, ...deck.main]) {
    const quantity = entry.quantity ?? 1;
    if (isSuppliedBasic(entry.card)) {
      basics.set(entry.card.name, (basics.get(entry.card.name) ?? 0) + quantity);
      continue;
    }
    const key = entry.card.oracle_id ?? normalizeName(entry.card.name);
    const existing = usage.get(key);
    if (existing) existing.quantity += quantity;
    else usage.set(key, { card: entry.card, quantity, name: entry.card.name });
  }
  const rows = [];
  const unknown = [];
  let knownSubtotal = 0;
  let freeCopies = 0;
  let paidCopies = 0;
  for (const { card, quantity, name } of [...usage.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const ownedCopies = Math.max(0, collectionQuantity(owned, card));
    const free = Math.min(quantity, ownedCopies);
    const paid = quantity - free;
    const market = budgetPrice(card);
    const known = paid === 0 || market != null;
    const cost = paid > 0 && market != null ? roundMoney(market * paid) : 0;
    if (known) knownSubtotal += cost;
    freeCopies += free;
    paidCopies += paid;
    const state = paid === 0
      ? (free > 0 ? 'owned' : 'basic-supply')
      : (market == null ? 'unknown' : free > 0 ? 'partly-owned' : 'unowned');
    const row = {
      name,
      quantity,
      owned_copies: ownedCopies,
      free_copies: free,
      paid_copies: paid,
      unit_price: market,
      cost: known ? cost : null,
      state,
      source: card.price_evidence?.source ?? 'Scryfall daily USD paper estimates',
      snapshot: card.price_evidence?.snapshot ?? null,
      sha256: card.price_evidence?.sha256 ?? null,
    };
    rows.push(row);
    if (!known) {
      unknown.push({ name, paid_copies: paid, reason: 'no usable minimum price; unknown is never treated as zero' });
    }
  }
  const total = unknown.length ? null : roundMoney(knownSubtotal);
  return {
    currency: 'USD',
    known: unknown.length === 0,
    total,
    known_subtotal: roundMoney(knownSubtotal),
    unknown,
    unknown_paid_copies: unknown.reduce((sum, entry) => sum + entry.paid_copies, 0),
    paid_copies: paidCopies,
    free_copies: freeCopies,
    nonbasic_copies: paidCopies + freeCopies,
    basics_supplied: [...basics.entries()].map(([name, quantity]) => ({ name, quantity })).sort((a, b) => a.name.localeCompare(b.name)),
    cards: rows,
    note: 'Cumulative acquisition of the final list. Owned copies are allocated once, retained unowned copies count, supplied basics are free, and no resale/tax/shipping is credited or charged.',
  };
}

function deckSignature(deck) {
  const rows = [
    ...(deck.commanders ?? []).map((entry) => `C:${normalizeName(entry.card.name)}:${entry.quantity ?? 1}`),
    ...(deck.main ?? []).map((entry) => `M:${normalizeName(entry.card.name)}:${entry.quantity ?? 1}`),
  ].sort();
  return rows.join('|');
}

function deckNameSet(deck) {
  return new Set([...(deck.commanders ?? []), ...(deck.main ?? [])].map((entry) => normalizeName(entry.card.name)));
}

// Filter the exact baseline combo lists by the exact final card names. This is
// exact for combos already known at baseline; it is not a claim about new combos.
export function knownCombosForDeck(baseline, deck) {
  if (!baseline || !Array.isArray(baseline.included) || !Array.isArray(baseline.almostIncluded)) return null;
  const names = deckNameSet(deck);
  const seen = new Set();
  const included = [];
  for (const combo of [...baseline.included, ...baseline.almostIncluded]) {
    if (!Array.isArray(combo.cards) || !combo.cards.length) continue;
    if (!combo.cards.every((name) => names.has(normalizeName(name)))) continue;
    const key = combo.id ?? [...combo.cards].map(normalizeName).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    included.push({ ...combo, count: combo.count ?? combo.cards.length });
  }
  return { identity: baseline.identity ?? null, included, almostIncluded: [] };
}

// #1023: the deck's theme cards per bucket, by the plan's playbooks (a current entry's roles, else the seed rules).
function themeCounts(theme, deck) {
  const buckets = Object.fromEntries(['producers', 'payoffs', 'enablers', 'wincons'].map((bucket) => [bucket, { retained: 0, names: [] }]));
  const seen = new Set();
  for (const { card } of [...deck.commanders, ...deck.main]) {
    const bucket = theme.bucketOf(card);
    const key = normalizeName(card.name);
    if (!bucket || seen.has(key)) continue;
    seen.add(key);
    buckets[bucket].retained += 1;
    buckets[bucket].names.push(card.name);
  }
  return { buckets, total: seen.size };
}

function themeCheck(beforeDeck, afterDeck, theme) {
  if (!theme) return { status: 'not-requested', buckets: {}, regressions: [] };
  const before = themeCounts(theme, beforeDeck);
  const after = themeCounts(theme, afterDeck);
  const regressions = [];
  for (const bucket of Object.keys(before.buckets)) {
    if (after.buckets[bucket].retained < before.buckets[bucket].retained) {
      regressions.push({
        bucket,
        before: before.buckets[bucket].retained,
        after: after.buckets[bucket].retained,
        missing: before.buckets[bucket].names.filter((name) => !after.buckets[bucket].names.includes(name)),
      });
    }
  }
  return {
    status: regressions.length ? 'fail' : 'pass',
    buckets: after.buckets,
    before: before.buckets,
    regressions,
    reason: regressions.length ? `would remove theme-plan cards without same-count replacement: ${regressions.map((entry) => entry.bucket).join(', ')}` : null,
  };
}

function preserveCheck(beforeDeck, afterDeck, names, label) {
  const requested = [...new Set((names ?? []).map(normalizeName).filter(Boolean))];
  const before = quantityByName(beforeDeck);
  const after = quantityByName(afterDeck);
  const missing = requested.filter((name) => (before.get(name) ?? 0) > 0 && (after.get(name) ?? 0) < (before.get(name) ?? 0));
  return {
    status: missing.length ? 'fail' : 'pass',
    requested: requested.length,
    retained: requested.filter((name) => (after.get(name) ?? 0) > 0),
    missing,
    reason: missing.length ? `would remove protected ${label}: ${missing.join(', ')}` : null,
  };
}

function poolCheck(beforeDeck, afterDeck, pool, baselinePool = null) {
  if (!pool) return { status: 'not-requested', requested: false };
  const before = baselinePool ?? validatePool([beforeDeck], pool);
  const after = validatePool([afterDeck], pool);
  const beforeByCard = new Map(before.shortfalls.map((entry) => [normalizeName(entry.name), entry.short]));
  const regressions = after.shortfalls.filter((entry) => entry.short > (beforeByCard.get(normalizeName(entry.name)) ?? 0));
  const unknowns = [];
  if (after.shortfalls.length) unknowns.push(`pool shortfalls remain: ${after.shortfalls.map((entry) => `${entry.name} short ${entry.short}`).join(', ')}`);
  if (after.poolUnmatched?.length) unknowns.push(`${after.poolUnmatched.length} unresolved pool name(s)`);
  if (after.unknownCards) unknowns.push(`${after.unknownCards} unresolved deck card(s)`);
  return {
    status: regressions.length ? 'fail' : unknowns.length ? 'unknown' : 'pass',
    requested: true,
    regressions,
    shortfalls: after.shortfalls,
    unmatched: after.poolUnmatched?.length ?? 0,
    basics_to_supply: after.basicsToSupply,
    reason: regressions.length
      ? `would increase the per-card shortage for ${regressions.map((entry) => entry.name).join(', ')}`
      : unknowns.length ? unknowns.join('; ') : null,
  };
}

// Accept only a normalized find-my-combos reply as exact evidence. Missing or
// malformed data stays unknown; it never becomes a clean final-list pass.
function exactComboEvidence(comboResult) {
  if (!comboResult || typeof comboResult !== 'object' || !Array.isArray(comboResult.included)) return null;
  return {
    identity: typeof comboResult.identity === 'string' ? comboResult.identity : null,
    included: comboResult.included,
    almostIncluded: Array.isArray(comboResult.almostIncluded) ? comboResult.almostIncluded : [],
  };
}

function downgradeBracket(bracket, targetBracket, { exactFinalCombos = false } = {}) {
  if (targetBracket == null) return bracket;
  if (!exactFinalCombos && bracket.status === 'pass') {
    return {
      ...bracket,
      status: 'unknown',
      reason: 'baseline-filtered combo evidence only; the exact final accumulated list has not had an exact combo/bracket check',
    };
  }
  return bracket;
}

function downgradeNoGos(result, { exactFinalCombos = false } = {}) {
  if (!result?.checks?.length || exactFinalCombos) return result;
  let changed = false;
  const checks = result.checks.map((check) => {
    if (check.no_go === 'two-card-combos' && check.status === 'pass') {
      changed = true;
      return { ...check, status: 'unknown', detail: 'baseline-filtered combo evidence only; exact final accumulated list not checked' };
    }
    return check;
  });
  if (!changed) return result;
  const fail = checks.filter((check) => check.status === 'fail');
  const unknown = checks.filter((check) => check.status === 'unknown');
  return {
    ...result,
    checks,
    status: fail.length ? 'fail' : unknown.length ? 'unknown' : 'pass',
    reason: fail.length ? fail.map((check) => check.label).join('; ') : unknown.length ? unknown.map((check) => check.label).join('; ') : null,
  };
}

function constraintsStatus(parts) {
  const statuses = Object.values(parts).map((part) => part?.status).filter(Boolean);
  if (statuses.includes('fail')) return 'fail';
  if (statuses.includes('unknown')) return 'unknown';
  if (statuses.includes('pass')) return 'pass';
  return 'not-requested';
}

function statePreferences(stateDeck, baselineDeck, analysis, funSet, theme, socialPolicy, combosKnown) {
  const counts = quantityByName(stateDeck);
  const funPresent = [...funSet].filter((name) => (counts.get(name) ?? 0) > 0).length;
  const fun = funSet.size
    ? { known: true, value: funPresent, source: 'explicit fun list; preserved by the budget search' }
    : { known: false, value: null, source: 'not supplied' };
  // Share of the starting deck's theme cards the state still holds.
  const planned = theme ? themeCounts(theme, baselineDeck).total : 0;
  const themeScore = planned
    ? {
        known: true,
        value: Math.min(1, themeCounts(theme, stateDeck).total / planned),
        source: 'theme-plan members retained',
      }
    : { known: false, value: null, source: 'no theme plan' };
  const roleCoverage = ROLE_KEYS.reduce((sum, role) => {
    const metric = analysis?.precon?.metrics?.find((entry) => entry.key === role);
    const floor = role === 'ramp' && analysis.precon.lowCurve ? LOW_CURVE.ramp : roleFloorFor(role, analysis?.colorIdentity);
    return sum + (floor === 0 ? 1 : Math.min(analysis?.roles?.[role]?.count ?? 0, floor) / floor);
  }, 0) / ROLE_KEYS.length;
  const average = analysis?.nonlandAverageMv;
  const curve = typeof average === 'number' ? clamp(1 - average / 8, 0, 1) : 0;
  const strength = {
    known: true,
    value: Math.round((roleCoverage * 0.7 + curve * 0.3) * 10000) / 10000,
    proxy: true,
    components: { role_coverage: roleCoverage, curve_efficiency: curve },
    note: 'Role-coverage and curve proxy only; actual card strength and win rate are unknown.',
  };
  const consistency = consistencyScore(analysis);
  const social = assessSocialPolicy(analysis, socialPolicy, { combosKnown });
  // All-unknown social evidence must not change the plan at all; only a known
  // score joins the objective record and can ever break a tie.
  return social.known ? { fun, social, theme: themeScore, strength, consistency } : { fun, theme: themeScore, strength, consistency };
}

function qualityChanges(before, after) {
  const roleCounts = ROLE_KEYS.map((role) => ({
    role,
    label: ROLE_LABELS[role] ?? role,
    before: before.roles?.[role]?.count ?? null,
    after: after.roles?.[role]?.count ?? null,
    delta: (after.roles?.[role]?.count ?? 0) - (before.roles?.[role]?.count ?? 0),
  }));
  const beforeMetrics = new Map((before.precon?.metrics ?? []).map((entry) => [entry.key, entry]));
  const afterMetrics = new Map((after.precon?.metrics ?? []).map((entry) => [entry.key, entry]));
  const metrics = [];
  for (const key of beforeMetrics.keys()) {
    const from = beforeMetrics.get(key);
    const to = afterMetrics.get(key);
    if (!to) continue;
    if (from.value !== to.value || from.status !== to.status) {
      metrics.push({ key, label: from.label, before: from.value, after: to.value, before_status: from.status, after_status: to.status });
    }
  }
  const short = (analysis) => (analysis.manaSources?.checks ?? []).filter((check) => check.short === true).length;
  return {
    role_counts: roleCounts,
    metrics,
    nonland_average_mv: { before: before.nonlandAverageMv ?? null, after: after.nonlandAverageMv ?? null },
    tapped_probability: { before: before.tapped?.probability ?? null, after: after.tapped?.probability ?? null },
    mana_short_checks: { before: short(before), after: short(after) },
  };
}

function evaluateState({ deck, swaps, depth, ctx, exactFinalCombos = false, exactCombos = null }) {
  const spend = acquisitionSpend(deck, { owned: ctx.owned });
  const exact = exactFinalCombos === true ? exactComboEvidence(exactCombos) : null;
  const knownCombos = exact ?? knownCombosForDeck(ctx.combos, deck);
  const analysis = analyzeDeck(deck, { ...ctx.analysisContext, combos: knownCombos, spellbook: null });
  const validation = validateDeck(deck);
  const floors = floorPreservation(ctx.baselineAnalysis, analysis);
  const keep = preserveCheck(ctx.baselineDeck, deck, ctx.keep, 'keep');
  const fun = preserveCheck(ctx.baselineDeck, deck, ctx.fun, 'fun');
  const theme = themeCheck(ctx.baselineDeck, deck, ctx.theme);
  const pool = poolCheck(ctx.baselineDeck, deck, ctx.pool, ctx.baselinePool);
  const bracket = downgradeBracket(bracketCheck(analysis, ctx.targetBracket), ctx.targetBracket, { exactFinalCombos: exact != null });
  const noGos = downgradeNoGos(noGoCheck(analysis, ctx.noGos, knownCombos != null), { exactFinalCombos: exact != null });
  const excludedPresent = [...new Set([...deck.commanders, ...deck.main]
    .map((entry) => entry.card.name)
    .filter((name) => ctx.socialExcluded.has(normalizeName(name))))];
  const socialExcluded = {
    status: ctx.socialExcluded.size ? (excludedPresent.length ? 'fail' : 'pass') : 'not-requested',
    excluded_cards: excludedPresent,
    reason: excludedPresent.length ? `explicitly excluded card(s) remain in the final list: ${excludedPresent.join(', ')}` : null,
  };
  const constraints = {
    validation: {
      before_failed: ctx.baselineValidation.failed,
      before_unknown: ctx.baselineValidation.unknown,
      after_failed: validation.failed,
      after_unknown: validation.unknown,
    },
    keep,
    fun,
    theme,
    pool,
    bracket,
    no_gos: noGos,
    ...(ctx.socialExcluded.size ? { social_excluded: socialExcluded } : {}),
    combos: {
      basis: exact ? 'exact-final-check-supplied' : knownCombos ? 'baseline-filtered-exact-names' : 'unknown',
      exact_final: exact != null,
      known_baseline_included: exact ? null : knownCombos?.included?.length ?? null,
      known_two_card: exact
        ? analysis.combos?.twoCardCombos?.length ?? 0
        : knownCombos?.included?.filter((combo) => (combo.count ?? combo.cards?.length ?? 0) === 2).length ?? null,
      new_combos_unknown: exact == null,
    },
    commander_fixed: true,
    price_known: spend.known,
  };
  const hardFailReasons = [];
  if (validation.failed > 0) hardFailReasons.push(`final deck fails validation: ${validation.checks.filter((check) => check.status === 'fail').map((check) => check.label).join('; ')}`);
  if (floors.status === 'fail') hardFailReasons.push(`original passing floor regressed: ${floors.regressions.map((entry) => entry.label).join('; ')}`);
  if (keep.status === 'fail') hardFailReasons.push(keep.reason);
  if (fun.status === 'fail') hardFailReasons.push(fun.reason);
  if (theme.status === 'fail') hardFailReasons.push(theme.reason);
  if (pool.status === 'fail') hardFailReasons.push(pool.reason);
  if (bracket.status === 'fail') hardFailReasons.push(`bracket ${ctx.targetBracket} violation: ${bracket.reason}`);
  if (noGos.status === 'fail') hardFailReasons.push(`requested no-go violation: ${noGos.reason}`);
  if (socialExcluded.status === 'fail') hardFailReasons.push(socialExcluded.reason);
  const provisional = [];
  if (!spend.known) provisional.push(`${spend.unknown_paid_copies} paid copy/copies have an unknown price; the total is unknown, never zero`);
  if (floors.status === 'unknown') provisional.push(`could not re-verify ${floors.unverified.map((entry) => entry.label).join(', ')}`);
  if (validation.unknown > 0) provisional.push(`${validation.unknown} final validation check(s) unknown`);
  if (bracket.status === 'unknown') provisional.push(`bracket ${ctx.targetBracket ?? 'not-requested'} not fully checked: ${bracket.reason ?? 'unknown rules'}`);
  if (noGos.status === 'unknown') provisional.push(`table no-go not fully checked: ${noGos.reason ?? 'unknown'}`);
  if (pool.status === 'unknown') provisional.push(pool.reason);
  if (ctx.pricePin.freshness !== 'current') provisional.push(`price evidence freshness is ${ctx.pricePin.freshness}; snapshot ${ctx.pricePin.snapshot ?? 'unknown'}`);
  if (exact == null) provisional.push('combos for the exact final accumulated list are unknown; only known baseline combos were filtered by exact final names');
  const openCoverage = [...new Set(provisional)];
  const preferences = statePreferences(deck, ctx.baselineDeck, analysis, ctx.funSet, ctx.theme, ctx.socialPolicyNormalized, knownCombos != null);
  const added = ctx.incremental ? paidDelta(ctx.baselineSpend, spend).added : [];
  const incrementalKnown = added.every((entry) => entry.unit_price != null);
  const incrementalTotal = incrementalKnown ? roundMoney(added.reduce((sum, entry) => sum + entry.paid_copies_added * entry.unit_price, 0)) : null;
  const feasible = hardFailReasons.length === 0 && (ctx.incremental
    ? incrementalKnown && incrementalTotal <= ctx.totalBudget
    : spend.known && spend.total <= ctx.totalBudget);
  const constraintParts = {
    validation: { status: validation.failed ? 'fail' : validation.unknown ? 'unknown' : 'pass' },
    keep,
    fun,
    theme,
    pool,
    bracket,
    no_gos: noGos,
  };
  if (ctx.socialExcluded.size) constraintParts.social_excluded = socialExcluded;
  return {
    deck,
    swaps,
    depth,
    spend,
    incremental_spend: ctx.incremental ? { known: incrementalKnown, total: incrementalTotal, added } : null,
    analysis,
    validation,
    floors,
    keep,
    fun,
    theme,
    pool,
    bracket,
    noGos,
    constraints,
    constraints_status: constraintsStatus(constraintParts),
    preferences,
    hard_fail_reasons: hardFailReasons,
    hard_fail: hardFailReasons.length > 0,
    feasible,
    provisional_reasons: provisional,
    open_coverage: openCoverage,
    full_constraint_status: openCoverage.length ? 'partial' : 'verified',
    budget_status: !(ctx.incremental ? incrementalKnown : spend.known) ? 'unknown' : ctx.pricePin.freshness === 'current' ? 'verified' : 'provisional',
    signature: deckSignature(deck),
  };
}

function autoOwnedCandidates({ owned, deck, max }) {
  if (!owned || !Array.isArray(owned.matched) || max <= 0) return [];
  const inDeck = deckNameSet(deck);
  const seen = new Set();
  return owned.matched
    .filter((entry) => entry.card && entry.quantity > 0 && !isSuppliedBasic(entry.card) && !inDeck.has(normalizeName(entry.card.name)))
    .filter((entry) => {
      const key = entry.card.oracle_id ?? normalizeName(entry.card.name);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((left, right) => {
      const leftPrice = budgetPrice(left.card);
      const rightPrice = budgetPrice(right.card);
      if (leftPrice == null && rightPrice != null) return 1;
      if (leftPrice != null && rightPrice == null) return -1;
      return (leftPrice ?? 0) - (rightPrice ?? 0) || left.card.name.localeCompare(right.card.name);
    })
    .slice(0, max)
    .map((entry) => entry.card.name);
}

function paidCutTargets(state, ctx, max) {
  const commanderNames = new Set(state.deck.commanders.map((entry) => normalizeName(entry.card.name)));
  const protectedNames = new Set([...ctx.keep, ...ctx.fun]);
  return state.spend.cards
    .filter((entry) => entry.paid_copies > 0 && !commanderNames.has(normalizeName(entry.name)) && !protectedNames.has(normalizeName(entry.name)))
    .sort((left, right) => {
      const leftCost = left.unit_price == null ? Number.POSITIVE_INFINITY : left.unit_price * left.paid_copies;
      const rightCost = right.unit_price == null ? Number.POSITIVE_INFINITY : right.unit_price * right.paid_copies;
      return rightCost - leftCost || left.name.localeCompare(right.name);
    })
    .slice(0, max)
    .map((entry) => entry.name);
}

function forcedKeep(state, baseKeep, target) {
  const targetName = normalizeName(target);
  const keep = [...baseKeep];
  for (const entry of state.deck.main) {
    if (normalizeName(entry.card.name) === targetName) continue;
    keep.push(entry.card.name);
  }
  return [...new Set(keep)];
}

function proposalRuns(state, ctx, options, explicitCandidates) {
  const baseKeep = [...ctx.keep, ...ctx.fun];
  const runs = [{ label: 'default', keep: baseKeep }];
  const targets = paidCutTargets(state, ctx, options.maxForcedCuts);
  for (const target of targets) runs.push({ label: `force-cut:${target}`, keep: forcedKeep(state, baseKeep, target) });
  return { runs, targets };
}

function runSuggestions(state, run, ctx, options, explicitCandidates) {
  return buildSuggestions({
    deck: state.deck,
    cards: ctx.cards,
    tags: ctx.tags,
    review: ctx.review,
    theme: ctx.theme,
    combos: ctx.combos,
    spellbook: ctx.spellbook,
    forgeLists: ctx.forgeLists,
    cedhEntries: ctx.cedhEntries,
    cedhSignal: ctx.cedhSignal,
    pool: ctx.pool,
    owned: ctx.owned,
    budget: options.budget,
    targetBracket: ctx.targetBracket,
    noGos: ctx.noGos,
    keep: run.keep,
    fun: ctx.fun,
    socialPolicy: ctx.socialPolicy,
    socialPreferences: ctx.socialPreferences,
    candidates: explicitCandidates.length ? explicitCandidates : null,
    limit: options.maxCandidatesPerState,
    maxCandidates: options.maxCandidateUniverse,
    maxCuts: options.maxCuts,
    speedMemo: ctx.speedMemo,
  });
}

function improvedSpend(parent, child) {
  if (parent.spend.known && child.spend.known) return child.spend.total < parent.spend.total - 1e-9;
  if (!parent.spend.known && child.spend.known) return true;
  if (!parent.spend.known && !child.spend.known) {
    if (child.spend.unknown_paid_copies !== parent.spend.unknown_paid_copies) {
      return child.spend.unknown_paid_copies < parent.spend.unknown_paid_copies;
    }
    return child.spend.known_subtotal < parent.spend.known_subtotal - 1e-9;
  }
  return false;
}

function spendPriority(state) {
  if (state.spend.known) return state.spend.total;
  return 1_000_000_000 + state.spend.unknown_paid_copies * 1_000_000 + state.spend.known_subtotal;
}

function compareQueue(left, right) {
  return spendPriority(left) - spendPriority(right)
    || left.depth - right.depth
    || left.signature.localeCompare(right.signature);
}

function planSwaps(state, ctx) {
  const details = [];
  let deck = ctx.baselineDeck;
  let spend = ctx.baselineSpend;
  for (const swap of state.swaps) {
    const applied = applySwaps(deck, [{ out: swap.out, in: swap.in, reason: swap.reason }], ctx.cards);
    const afterSpend = acquisitionSpend(applied.deck, { owned: ctx.owned });
    const beforeTotal = spend.known ? spend.total : null;
    const afterTotal = afterSpend.known ? afterSpend.total : null;
    details.push({
      out: swap.out,
      in: swap.in,
      reason: swap.reason ?? null,
      before_total: beforeTotal,
      after_total: afterTotal,
      before_known: spend.known,
      after_known: afterSpend.known,
      delta: beforeTotal != null && afterTotal != null ? roundMoney(afterTotal - beforeTotal) : null,
      before_unknown_paid_copies: spend.unknown_paid_copies,
      after_unknown_paid_copies: afterSpend.unknown_paid_copies,
    });
    deck = applied.deck;
    spend = afterSpend;
  }
  return details;
}

function paidDelta(beforeSpend, afterSpend) {
  const before = new Map(beforeSpend.cards.map((entry) => [normalizeName(entry.name), entry]));
  const after = new Map(afterSpend.cards.map((entry) => [normalizeName(entry.name), entry]));
  const removed = [];
  const added = [];
  for (const [name, entry] of before) {
    const next = after.get(name);
    const delta = entry.paid_copies - (next?.paid_copies ?? 0);
    if (delta > 0) removed.push({ name: entry.name, paid_copies_removed: delta });
  }
  for (const [name, entry] of after) {
    const previous = before.get(name);
    const delta = entry.paid_copies - (previous?.paid_copies ?? 0);
    if (delta > 0) added.push({ name: entry.name, paid_copies_added: delta, unit_price: entry.unit_price });
  }
  return { removed: removed.sort((a, b) => a.name.localeCompare(b.name)), added: added.sort((a, b) => a.name.localeCompare(b.name)) };
}

function makePlan(state, ctx, { status, exactFinalCombos = false }) {
  const swaps = planSwaps(state, ctx);
  const delta = paidDelta(ctx.baselineSpend, state.spend);
  const savings = ctx.baselineSpend.known && state.spend.known
    ? roundMoney(ctx.baselineSpend.total - state.spend.total)
    : null;
  const openCoverage = [...state.open_coverage];
  if (state.spend.known && ctx.pricePin.freshness !== 'current') openCoverage.push(`price snapshot freshness is ${ctx.pricePin.freshness}`);
  if (openCoverage.length && !openCoverage.some((entry) => /effects corpus/.test(entry))) {
    openCoverage.push('the partial #32 effects corpus was not used as a budget or constraint proof');
  }
  const plan = {
    status,
    basis: state.swaps.length ? 'bounded_cumulative_swaps' : 'original_list_already_fits',
    swaps,
    swap_count: state.swaps.length,
    final_spend: state.spend,
    incremental_spend: state.incremental_spend,
    savings,
    budget_status: state.budget_status,
    validation: state.constraints.validation,
    floors: state.floors,
    constraints: state.constraints,
    preferences: state.preferences,
    quality_changes: qualityChanges(ctx.baselineAnalysis, state.analysis),
    tradeoffs: {
      removed_paid: delta.removed,
      added_paid: delta.added,
      what_changed: state.swaps.length
        ? state.swaps.map((swap) => `${swap.out} → ${swap.in}`)
        : ['no change; the original list is already under the total cap'],
      note: 'Savings are the cumulative acquisition delta against the original list; removed cards are never credited with resale value.',
    },
    open_coverage: [...new Set(openCoverage)],
    provisional_reasons: state.provisional_reasons,
    full_constraint_status: openCoverage.length ? 'partial' : 'verified',
    exact_final_combos: exactFinalCombos,
  };
  // The exact final-list combo check needs the chosen deck and its search
  // context. Keep them non-enumerable so the public plan JSON is unchanged.
  Object.defineProperty(plan, '_internal', {
    value: { ctx, deck: state.deck, swaps: state.swaps, depth: state.depth },
    enumerable: false,
  });
  return plan;
}

function partialPlan(state, ctx) {
  const shortfall = state.spend.known ? roundMoney(state.spend.total - ctx.totalBudget) : null;
  const plan = makePlan(state, ctx, { status: 'unmet' });
  return {
    ...plan,
    status: 'unmet',
    shortfall,
    budget_status: state.spend.known ? 'over_cap' : 'unknown',
    note: state.spend.known
      ? `Best bounded candidate is $${state.spend.total.toFixed(2)}, $${shortfall.toFixed(2)} over the cap; it is not a solution.`
      : 'Best bounded candidate still has unknown paid prices; it is not a solution.',
  };
}

// Re-evaluate the chosen plan's exact final list with one supplied
// find-my-combos result. Pure: the caller does the network fetch, and a missing
// result leaves every combo/bracket/no-go unknown exactly as it was.
export function applyExactFinalCheck(plan, comboResult) {
  if (!plan?._internal) throw new Error('exact final combo check needs a plan from buildTotalBudgetPlan');
  if (exactComboEvidence(comboResult) == null) return plan;
  const { ctx, deck, swaps, depth } = plan._internal;
  const state = evaluateState({ deck, swaps, depth, ctx, exactFinalCombos: true, exactCombos: comboResult });
  const checked = makePlan(state, ctx, {
    status: state.hard_fail ? 'rejected' : plan.status === 'unmet' ? 'unmet' : state.provisional_reasons.length ? 'provisional' : 'checked',
    exactFinalCombos: true,
  });
  if (state.hard_fail) {
    return { ...checked, status: 'rejected', hard_fail_reasons: state.hard_fail_reasons };
  }
  if (plan.status === 'unmet') {
    return { ...checked, status: 'unmet', shortfall: plan.shortfall, note: plan.note };
  }
  return checked;
}

// The ranked feasible plans an exact final-list check may try, in the search's
// own order. Only the first EXACT_FINAL_COMBO_CAP are exposed so one --combos
// run can never spend more than the stated cap. Results without a solution
// expose no plans, so the caller makes zero combo calls.
export function exactFinalCheckPlans(result) {
  if (!Array.isArray(result?._exactFinalPlans)) return result?.plan ? [result.plan] : [];
  return result._exactFinalPlans.slice(0, EXACT_FINAL_COMBO_CAP);
}

export function buildTotalBudgetPlan({
  deck,
  cards,
  totalBudget,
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
  candidates = null,
  now = Date.now(),
  maxStates = DEFAULT_MAX_STATES,
  maxSwaps = DEFAULT_MAX_SWAPS,
  maxCandidatesPerState = DEFAULT_MAX_CANDIDATES_PER_STATE,
  maxForcedCuts = DEFAULT_MAX_FORCED_CUTS,
  maxCuts = DEFAULT_MAX_CUTS,
  maxCandidateUniverse = DEFAULT_MAX_CANDIDATE_UNIVERSE,
  maxOwnedCandidates = DEFAULT_MAX_OWNED_CANDIDATES,
  exactFinalCombos = false,
  // #937: the CLI's total budget always means final-list acquisition cost.
  // Callers may opt into the separate new-spend meaning explicitly.
  incremental = false,
} = {}) {
  if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.commanders)) throw new Error('total budget needs a resolved deck');
  if (!Array.isArray(cards)) throw new Error('total budget needs the card facts array');
  if (typeof incremental !== 'boolean') throw new Error('incremental must be a boolean');
  if (totalBudget == null || !Number.isFinite(totalBudget) || totalBudget < 0) throw new Error('total budget must be a finite non-negative number');
  if (budget != null && (!Number.isFinite(budget) || budget < 0)) throw new Error('budget must be a non-negative number');
  if (targetBracket != null && (!Number.isInteger(targetBracket) || targetBracket < 1 || targetBracket > 5)) throw new Error('target bracket must be 1-5');
  for (const [name, value] of Object.entries({ maxStates, maxSwaps, maxCandidatesPerState, maxForcedCuts, maxCuts, maxCandidateUniverse, maxOwnedCandidates })) {
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  }
  if (maxStates < 1 || maxSwaps < 1) throw new Error('maxStates and maxSwaps must be at least 1');
  if (maxCandidatesPerState < 1 || maxCandidatesPerState > 5) throw new Error('maxCandidatesPerState must be 1-5');
  if (exactFinalCombos) throw new Error('exact final combo evidence is unsupported for a search over multiple lists; check the chosen final list separately');
  const noGoList = normalizeNoGos(noGos);
  const policy = normalizeSocialPolicy(socialPolicy);
  const legacyNotes = normalizeLegacySocialPreferences(socialPreferences);
  const socialPolicyInput = {
    massLandDenial: policy.massLandDenial,
    chainedExtraTurns: policy.chainedExtraTurns,
    comboTolerance: policy.comboTolerance,
    saltFlags: { ...policy.saltFlags },
    excludedCards: [...policy.excludedCards],
  };
  const keepDisplay = (keep ?? []).filter(Boolean);
  const fixedNames = [...keepDisplay, ...(fun ?? []).filter(Boolean), ...deck.commanders.map((entry) => entry.card.name)];
  const exclusionConflicts = socialExclusionConflicts(policy, fixedNames);
  if (exclusionConflicts.length) {
    const error = new Error(`explicitly excluded card(s) are also protected/fixed: ${exclusionConflicts.join(', ')}`);
    error.code = 'social-exclusion-conflict';
    throw error;
  }
  const ownedSource = owned ?? pool;
  const pin = priceSnapshotPin(cards, now);
  const baselineSpend = acquisitionSpend(deck, { owned: ownedSource });
  const speedMemo = new Map(); // #507: one memo per search, so one card universe
  const analysisContext = { combos, review, plan: theme, tags, spellbook, forgeLists, cedhEntries, cedhSignal, speedMemo };
  const baselineAnalysis = analyzeDeck(deck, analysisContext);
  const baselineValidation = validateDeck(deck);
  const baselinePool = pool ? validatePool([deck], pool) : null;
  const keepList = [...new Set((keep ?? []).map(normalizeName).filter(Boolean))];
  const funList = [...new Set((fun ?? []).map(normalizeName).filter(Boolean))];
  const funDisplay = (fun ?? []).filter(Boolean);
  const ctx = {
    cards,
    owned: ownedSource,
    pool,
    tags,
    review,
    theme,
    combos,
    spellbook,
    forgeLists,
    cedhEntries,
    cedhSignal,
    speedMemo,
    analysisContext,
    targetBracket,
    noGos: noGoList,
    keep: keepList,
    fun: funList,
    funSet: new Set(funList),
    socialPolicy: socialPolicyInput,
    socialPreferences: legacyNotes,
    socialPolicyNormalized: policy,
    socialExcluded: new Set(policy.excludedCards.map(normalizeName)),
    pricePin: pin,
    totalBudget,
    incremental: incremental === true,
    baselineDeck: deck,
    baselineSpend,
    baselineAnalysis,
    baselineValidation,
    baselinePool,
  };
  const base = {
    schema_version: 1,
    scope: 'bounded_total_budget_multi_swap',
    writes: false,
    valid: baselineValidation.failed === 0,
    total_budget: totalBudget,
    budget_mode: ctx.incremental ? 'incremental' : 'acquisition',
    options: {
      total_budget: totalBudget,
      per_card_budget: budget,
      target_bracket: targetBracket,
      no_gos: noGoList,
      keep: keepDisplay,
      fun: funDisplay,
      social_policy: policy.state,
      social_preferences: legacyNotes.length,
      explicit_candidates: Array.isArray(candidates) ? candidates.length : 0,
      max_states: maxStates,
      max_swaps: maxSwaps,
      max_candidates_per_state: maxCandidatesPerState,
      max_forced_cuts: maxForcedCuts,
      max_cuts: maxCuts,
      max_candidate_universe: maxCandidateUniverse,
      max_owned_candidates: maxOwnedCandidates,
    },
    price_pin: pin,
    diagnosis: {
      commanders: baselineAnalysis.commanders,
      color_identity: baselineAnalysis.colorIdentity,
      total: baselineAnalysis.total,
      unknown_cards: baselineAnalysis.unknownCards,
      precon: baselineAnalysis.precon,
      combos: { known: combos != null, included: baselineAnalysis.combos?.included?.length ?? 0, exact_final: false },
      bracket: { estimate: baselineAnalysis.bracket?.estimate ?? null },
      price: baselineAnalysis.price,
    },
    baseline: {
      spend: baselineSpend,
      validation: baselineValidation,
      pool: baselinePool ? { status: baselinePool.check.status, shortfalls: baselinePool.shortfalls, unmatched: baselinePool.poolUnmatched?.length ?? 0 } : null,
    },
    social_policy: socialPolicyReport(policy, {
      legacyNotes,
      evidence: assessSocialPolicy(baselineAnalysis, policy, { combosKnown: combos != null }),
    }),
    plan: null,
    best_partial: null,
    search: null,
    coverage: {
      roles: review?.cards ? 'reviewed' : 'unreviewed',
      combos: exactFinalCombos ? 'exact-final-check-supplied' : 'unknown-for-accumulated-final-list',
      prices: { pin_id: pin.pin_id, freshness: pin.freshness, coverage: pin.coverage, cards_unknown: pin.unknown_price_cards },
      pool: pool ? 'requested' : 'not-requested',
      bracket: targetBracket == null ? 'not-requested' : 'unknown-for-accumulated-final-list',
      bounds: {
        ...TOTAL_BUDGET_LIMITS,
        max_states: maxStates,
        max_swaps: maxSwaps,
        max_candidates_per_state: maxCandidatesPerState,
        max_forced_cuts: maxForcedCuts,
        max_cuts: maxCuts,
        max_candidate_universe: maxCandidateUniverse,
        max_owned_candidates: maxOwnedCandidates,
      },
    },
    limits: DEFAULT_LIMITS,
    no_solution_reason: null,
    exit_code: 0,
  };
  if (!base.valid) {
    const failures = baselineValidation.checks.filter((check) => check.status === 'fail').map((check) => check.label);
    return {
      ...base,
      status: 'invalid',
      reason: `Deck fails validation before any budget search (${failures.join('; ')}). Fix legality/count/identity first.`,
      no_solution_reason: 'The starting deck is not valid, so no budget plan can be certified.',
    };
  }

  const baselineState = evaluateState({ deck, swaps: [], depth: 0, ctx, exactFinalCombos });

  const explicit = Array.isArray(candidates) && candidates.length
    ? [...candidates]
    : autoOwnedCandidates({ owned: ownedSource, deck, max: maxOwnedCandidates });
  const seen = new Set([baselineState.signature]);
  const queue = [baselineState];
  const visited = [baselineState];
  const solutions = [];
  // #937: in final-list acquisition mode an already-affordable starting list is
  // itself a valid answer; an under-cap baseline must not be reported as having
  // no solution just because no cheaper swap exists.
  if (!ctx.incremental && baselineState.feasible) solutions.push(baselineState);
  const rejections = [];
  const evaluated = {
    states: 0,
    proposals_generated: 0,
    proposals_evaluated: 0,
    swaps_applied: 0,
    forced_cut_runs: 0,
    candidate_cards: explicit.length,
    duplicate_states: 0,
    no_cost_progress: 0,
    hard_failures: 0,
  };
  let truncated = false;
  let truncatedReason = null;
  let depthBoundReached = false;
  let candidateUniverseTruncated = false;
  while (queue.length) {
    if (evaluated.states >= maxStates) {
      truncated = true;
      truncatedReason = `state cap ${maxStates} reached with ${queue.length} state(s) still queued`;
      break;
    }
    queue.sort(compareQueue);
    const state = queue.shift();
    evaluated.states += 1;
    if (state.depth >= maxSwaps) {
      if (!state.feasible) depthBoundReached = true;
      continue;
    }
    const { runs, targets } = proposalRuns(state, ctx, { maxForcedCuts }, explicit);
    const protectedNames = new Set([...ctx.keep, ...ctx.fun]);
    const commanderNames = new Set(state.deck.commanders.map((entry) => normalizeName(entry.card.name)));
    const cuttablePaid = state.spend.cards.filter((entry) => entry.paid_copies > 0
      && !protectedNames.has(normalizeName(entry.name))
      && !commanderNames.has(normalizeName(entry.name))).length;
    if (targets.length < cuttablePaid) candidateUniverseTruncated = true;
    const pairKeys = new Set();
    for (const run of runs) {
      if (run.label.startsWith('force-cut:')) evaluated.forced_cut_runs += 1;
      let result;
      try {
        result = runSuggestions(state, run, ctx, { maxCandidatesPerState, maxCuts, maxCandidateUniverse, budget }, explicit);
      } catch (error) {
        rejections.push({ state: state.signature, run: run.label, code: 'search-error', reason: error.message });
        continue;
      }
      if ((result.omitted?.candidates_over_cap ?? 0) > 0 || (result.omitted?.cuts_over_cap ?? 0) > 0) {
        candidateUniverseTruncated = true;
      }
      for (const proposal of result.proposals ?? []) {
        evaluated.proposals_generated += 1;
        if (!proposal?.cut?.name || !proposal?.add?.name) continue;
        const key = `${normalizeName(proposal.cut.name)}>${normalizeName(proposal.add.name)}`;
        if (pairKeys.has(key)) continue;
        pairKeys.add(key);
        const nextSwaps = [...state.swaps, { out: proposal.cut.name, in: proposal.add.name, reason: proposal.rationale ?? null }];
        let applied;
        try {
          applied = applySwaps(state.deck, [{ out: proposal.cut.name, in: proposal.add.name, reason: proposal.rationale }], cards);
        } catch (error) {
          rejections.push({ state: state.signature, out: proposal.cut.name, in: proposal.add.name, code: 'swap-failed', reason: error.message });
          continue;
        }
        const child = evaluateState({ deck: applied.deck, swaps: nextSwaps, depth: state.depth + 1, ctx, exactFinalCombos });
        evaluated.proposals_evaluated += 1;
        evaluated.swaps_applied += 1;
        if (child.hard_fail) {
          evaluated.hard_failures += 1;
          rejections.push({ state: state.signature, out: proposal.cut.name, in: proposal.add.name, code: 'constraint', reason: child.hard_fail_reasons.join('; ') });
          continue;
        }
        const improvement = proposal.target?.improved === true || (proposal.preferences?.strength?.known && proposal.preferences.strength.value > 0);
        if (ctx.incremental && (!improvement || !child.feasible)) {
          rejections.push({ state: state.signature, out: proposal.cut.name, in: proposal.add.name, code: 'not-affordable-improvement', reason: 'No known affordable improvement within the new-spend cap.' });
          continue;
        }
        if (!ctx.incremental && !improvedSpend(state, child)) {
          evaluated.no_cost_progress += 1;
          rejections.push({ state: state.signature, out: proposal.cut.name, in: proposal.add.name, code: 'no-cost-progress', reason: 'swap does not reduce the known total or the count of unknown-priced paid copies' });
          continue;
        }
        if (seen.has(child.signature)) {
          evaluated.duplicate_states += 1;
          rejections.push({ state: state.signature, out: proposal.cut.name, in: proposal.add.name, code: 'duplicate-state', reason: 'the resulting list was already evaluated' });
          continue;
        }
        seen.add(child.signature);
        visited.push(child);
        if (child.feasible) solutions.push(child);
        if (ctx.incremental && child.feasible) {
          if (child.depth < maxSwaps) queue.push(child);
        } else if (!child.feasible && child.depth < maxSwaps) queue.push(child);
        else if (!child.feasible) depthBoundReached = true;
      }
    }
  }

  const search = {
    status: solutions.length ? 'solution_found' : truncated ? 'truncated' : 'no_solution_within_bounds',
    complete: !truncated,
    truncated,
    truncated_reason: truncatedReason,
    depth_bound_reached: depthBoundReached,
    candidate_universe_truncated: candidateUniverseTruncated,
    evaluated,
    queue_remaining: queue.length,
    states_visited: visited.length,
    solutions: solutions.length,
    bounds: {
      ...TOTAL_BUDGET_LIMITS,
      max_states: maxStates,
      max_swaps: maxSwaps,
      max_candidates_per_state: maxCandidatesPerState,
      max_forced_cuts: maxForcedCuts,
      max_cuts: maxCuts,
      max_candidate_universe: maxCandidateUniverse,
      max_owned_candidates: maxOwnedCandidates,
      candidate_cards: explicit.length,
      note: 'Bound on whole-deck states and one-swap children. Candidate lists inside each state are themselves capped by #33, so even a complete state search is not an exhaustive global deck search.',
    },
    no_global_claim: 'No result from this bounded search is a proof of a global optimum or that no plan outside these bounds can meet the cap.',
  };
  if (solutions.length) {
    solutions.sort((left, right) => compareObjectiveScores(left.preferences, right.preferences)
      || left.swaps.length - right.swaps.length
      || left.spend.total - right.spend.total
      || left.signature.localeCompare(right.signature));
    const chosen = solutions[0];
    const plan = makePlan(chosen, ctx, { status: chosen.provisional_reasons.length ? 'provisional' : 'checked', exactFinalCombos });
    // Keep the ranked alternatives non-enumerable: the public JSON keeps its
    // shape, and the CLI can try the next plan without changing search order.
    const exactFinalPlans = solutions.slice(0, EXACT_FINAL_COMBO_CAP).map((state) => state === chosen ? plan : makePlan(state, ctx, {
      status: state.provisional_reasons.length ? 'provisional' : 'checked',
      exactFinalCombos,
    }));
    const result = {
      ...base,
      status: 'solution',
      plan,
      search,
      coverage: {
        ...base.coverage,
        search: search.status,
        bounds: search.bounds,
        solutions: solutions.length,
        evaluated_states: evaluated.states,
        evaluated_proposals: evaluated.proposals_evaluated,
      },
      no_solution_reason: null,
    };
    Object.defineProperty(result, '_exactFinalPlans', { value: exactFinalPlans, enumerable: false });
    return result;
  }
  const partials = visited.filter((state) => state.swaps.length > 0 && state.constraints.social_excluded?.status !== 'fail')
    .sort((left, right) => spendPriority(left) - spendPriority(right)
      || right.swaps.length - left.swaps.length
      || left.signature.localeCompare(right.signature));
  const partial = partials.length ? partialPlan(partials[0], ctx) : null;
  const reason = truncated
    ? `Search was truncated (${truncatedReason}); no plan was found in the evaluated states. This is not proof that no plan exists.`
    : ctx.incremental
      ? 'No eligible improvement with a known affordable new-spend total was found within the search bounds. This is not a global impossibility claim.'
      : baselineSpend.known
        ? `No cumulative swap set within the stated bounds reduced the known total from $${baselineSpend.total.toFixed(2)} to $${totalBudget.toFixed(2)} or less while preserving the original passing floors, keep/fun/theme, final legality, pool, bracket and requested no-gos. This is not a global impossibility claim.`
        : `The starting total is unknown (${baselineSpend.unknown_paid_copies} paid copy/copies lack a usable price) and no bounded plan removed every unknown-cost paid copy while meeting the cap. Unknown cost is never treated as zero.`;
  return {
    ...base,
    status: 'no_solution',
    plan: null,
    best_partial: partial,
    search,
    no_solution_reason: reason,
    coverage: {
      ...base.coverage,
      search: search.status,
      bounds: search.bounds,
      evaluated_states: evaluated.states,
      evaluated_proposals: evaluated.proposals_evaluated,
    },
    rejected_sample: rejections.slice(0, 12),
    rejected_by_reason: rejections.reduce((counts, entry) => {
      counts[entry.code] = (counts[entry.code] ?? 0) + 1;
      return counts;
    }, {}),
  };
}

