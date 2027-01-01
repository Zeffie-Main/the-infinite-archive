import { bracketCaps, gameChangerStatus, isPermanentFastMana } from './bracket-policy.mjs';
import { commanderMechanicTerms } from './commander-mechanics.mjs';
import { abilityConcepts, abilityMatchNames, ABILITY_GROUP_IDS } from './commander-abilities.mjs';
import { deadManaReason, manaColors, dependableColors, fetchColors, manaSourceLedger } from './mana-sources.mjs';
import { createNameIndex, resolveName, unknownNameMessage } from './data.mjs';
// Phase 7 / #35: build a complete Commander deck from one structured request.
// The search is deliberately small and deterministic: theme packages, role fill,
// mana base, then a bounded validated swap climb. It is not an optimality proof.
import { analyzeDeck, classifyLand, classifyLandEntry, classifyRamp, FLOOR_ROLES, landSupport, PRECON, ROLE_PATTERNS, manaPips, roleFloorFor } from './analysis.mjs';
import { tappedProbability, hypergeometricAtLeast } from './odds.mjs';
import { budgetPrice } from './prices.mjs';
import { referenceDecksFor, manaLimitFor } from './commander-cards.mjs';
import { countInclusion, generalInclusion, matchRefDecks, referenceCoverage } from './refs.mjs';
import { stripReminderText } from './search.mjs';
import {
  bracketCheck,
  compareObjectiveScores,
  OBJECTIVE_ORDER,
  OBJECTIVE_TOLERANCES,
  consistencyScore,
  floorPreservation,
  noGoCheck,
  normalizeNoGos,
} from './suggestions.mjs';
import {
  assessSocialPolicy,
  hasSocialRankingPreference,
  normalizeLegacySocialPreferences,
  normalizeSocialPolicy,
  socialExclusionConflicts,
  socialPolicyReport,
} from './social-policy.mjs';
import { strengthParts } from './strength.mjs';
import { deckListText } from './swaps.mjs';
import { combosByCard } from './forge-lists.mjs';
import { conceptSeedMatchNames, conceptText, creatureSubtypes, creatureTypes, requestedConceptMatchNames, resolveTribeType, suggestThemePlan, typeForms, typeMatcher } from './theme-plan.mjs';
import { CARD_KINDS } from './card-kinds.mjs';
import { CREATURE_TYPE_VOCABULARY } from './creature-types.mjs';
import { OLD_LIST_KEYS, deckThemeDocument, themeContext } from './theme-playbooks.mjs';
import { acquisitionSpend } from './total-budget.mjs';
import { isBasicLand, isLand, isSpellLand, isSuppliedBasic, normalizeName, singletonLimit } from './util.mjs';
import { allocateOwned } from './pool.mjs';
import { validateDeck, validatePool, requestLimitFailure, activeRequestLimits, parseNameLimit } from './validate.mjs';
export const SCHEMA_VERSION = 1;
export const DEFAULT_VARIANTS = 3;
export const DEFAULT_MIN_DIVERSITY = 10;
export const DEFAULT_MAX_EVALUATIONS = 900;
export const DEFAULT_MAX_CANDIDATE_CHECKS = 100000;
export const DEFAULT_MAX_SWAPS = 8;
export const DEFAULT_MAX_ADD_CANDIDATES = 40;
// #2292: a card that rewards a named concept theme ranks one full bonus above one that only feeds it.
const PAYOFF_THEME_BONUS = 1;
const PAYOFF_THEME_CAP = 7;
const PAYOFF_THEME_FLOOR = 4;
export const DEFAULT_MAX_CUT_CANDIDATES = 20;
// Cap nonbasics at 6/13/20/26/26 for one/two/three/four/five colours; preserve basics for consistent mana.
export const DEFAULT_MAX_NONBASIC_LANDS = 26;
// Half an even share per open slot (#1871): early picks can't use the money the rest of the deck needs.
const BUDGET_PACE = 0.5;
// #1872: role picks compare strength in 0.05-wide bands so small noise does not decide a pick.
const STRENGTH_BAND = 0.05;
// #1872/#1908: a role pick or guessed-theme fill gives an on-theme card a 0.1 strength bonus.
const ROLE_THEME_BONUS = 0.1;
// #1959: share of main-deck nonland cards at mana value 0-1, 2, 3, 4, 5 and 6+ across 30 official precons.
// It lives here, not in PRECON: analysis.mjs is part of the hash that dates saved speed simulations.
export const PRECON_NONLAND_CURVE = Object.freeze([0.0929, 0.2464, 0.2301, 0.1743, 0.1191, 0.1372]);
// Expensive green and colourless lists need more ramp to stay castable (#2265).
const HIGH_CURVE_RAMP = 16;
// Those same lists need 38 lands to stay castable (#2265).
const HIGH_CURVE_LANDS = 38;
// #1956, #1981: a guessed commander-text mechanic card gets two 0.05 strength bands in fill and swaps.
const MECHANIC_BONUS = 0.1;
// #1956: real decks average about 25-33% fitting cards for graveyard, counters, tokens and sacrifice commanders.
const MECHANIC_SHARE = 0.3;
// #2113: real decks average 26 to 31 legendary or Equipment cards; a 0.3 limit stopped built decks at about 17.
const WIDE_ABILITY_SHARE = 0.45;
const WIDE_ABILITIES = new Set(['legendary', 'equipment']);
// #1956: real decks average 64-82% fitting cards for these concepts, so they have no share limit.
// #2082: they name a card type, and with the small bonus decks held about 13 cards of it too few.
const CARD_TYPE_CONCEPTS = new Set(['artifacts', 'enchantments', 'spells', 'creature spells']);
const CARD_TYPE_BONUS = 0.3;
// #2325: requested themes that name a card type may take the share the commander's own decks give that type.
const CARD_TYPE_THEMES = new Set(['artifacts', 'enchantments', 'spells', 'equipment', 'vehicles', 'auras']);
export const BUILD_STAGES = Object.freeze(['seed', 'theme', 'roles', 'theme-balance', 'mana', 'fill', 'improve', 'validate']);
export const REQUEST_KEYS = Object.freeze([
  'intent', 'format', 'commanders', 'pool', 'budget', 'themes', 'complexity',
  'keep', 'fun', 'bracket', 'noGos', 'socialPolicy', 'socialPreferences',
  'diversity', 'seed',
]);
export const CLI_REQUEST_KEYS = Object.freeze(['deck', 'roles', 'playbooks', 'plan']);

const NON_DECK_TYPE = /\b(?:Token|Emblem|Stickers?|Attraction|Contraption|Phenomenon|Plane|Scheme|Vanguard|Conspiracy|Dungeon)\b/i;
const TOP_KEYS = new Set([...REQUEST_KEYS, 'variants']);
const COMPLEXITY_KEYS = new Set([
  'minLands', 'maxLands', 'maxNonlandAverageMv', 'maxTappedLands',
  'maxTappedProbability', 'maxGameChangers', 'name', 'minManaValue', 'maxManaValue',
  'manaValues', 'printedBefore', 'printedAfter', 'excludeTypes', 'onlyTypes', 'rarities', 'roleCounts', 'typeCounts',
]);
const REQUEST_RARITIES = new Set(['common', 'uncommon', 'rare', 'mythic', 'special', 'bonus']);
// #2345: per-job role amounts a request can ask for; tutors are capped only from above.
const ROLE_COUNT_JOBS = Object.freeze(['ramp', 'draw', 'removal', 'wipes', 'tutors']);
const COUNTED_TYPES = {
  creatures: ['creature'], artifacts: ['artifact'], enchantments: ['enchantment'],
  instants: ['instant'], sorceries: ['sorcery'], spells: ['instant', 'sorcery'], planeswalkers: ['planeswalker'],
};
const COUNTED_TYPE_KEYS = new Set([...Object.keys(COUNTED_TYPES), ...Object.keys(CARD_KINDS), ...CREATURE_TYPE_VOCABULARY]);
const BUDGET_KEYS = new Set(['maxPerCard', 'maxTotal']);
const THEME_KEYS = new Set(['plan', 'preferred', 'avoid']);
const POOL_KEYS = new Set(['kind', 'path']);
const DIVERSITY_KEYS = new Set(['minimumNonlandDifferences']);
// The supplied basics, one per colour plus Wastes (#208). Snow-Covered basics are
// not here: they are priced and must be owned or bought like any other card.
const BASIC_FOR_COLOR = Object.freeze({ W: 'Plains', U: 'Island', B: 'Swamp', R: 'Mountain', G: 'Forest', C: 'Wastes' });
const COLOR_NAME = Object.freeze({ W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green', C: 'colourless' });
const WUBRG = 'WUBRG';
const ROLES = Object.freeze(['ramp', 'draw', 'removal', 'wipes']);
// #1907: a land costing at most this counts as cheap when score ties.
const CHEAP_LAND_PRICE = 1;
const MAX_NONBASICS_BY_COLORS = [0, 6, 13, 20, 26, 26];
// #2405: close to the 17.9 and 22.0 nonbasics in real two- and three-colour bracket 3 decks.
const MAX_NONBASICS_WITHOUT_LIMIT = [0, 6, 17, 22, 26, 26];
// #2397: at most this share of the budget is kept back for nonbasic lands while the spells are picked.
const LAND_BUDGET_SHARE = 0.15;
// #1907: with a total budget, a nonbasic may cost at most this many even shares per open nonland slot.
const LAND_PRICE_SHARES = 2;

// Three genuinely different starting biases. The final comparator is always the
// same ordered objective list; only the initial package order, role order, card
// score and deterministic tie-break differ. Diversity is still measured, not assumed.
const PROFILES = Object.freeze([
  {
    id: 'A', name: 'theme-forward',
    bucketOrder: ['producers', 'payoffs', 'enablers', 'wincons'],
    roleOrder: ['ramp', 'draw', 'removal', 'wipes'],
    themeWeight: 2.6, roleWeight: 1.2, consistencyWeight: 0.4, tieSalt: 'theme',
  },
  {
    id: 'B', name: 'roles-first',
    bucketOrder: ['payoffs', 'producers', 'enablers', 'wincons'],
    roleOrder: ['draw', 'removal', 'ramp', 'wipes'],
    themeWeight: 1.6, roleWeight: 2.4, consistencyWeight: 0.8, tieSalt: 'roles',
  },
  {
    id: 'C', name: 'curve-and-answers',
    bucketOrder: ['enablers', 'wincons', 'producers', 'payoffs'],
    roleOrder: ['removal', 'wipes', 'ramp', 'draw'],
    themeWeight: 1.4, roleWeight: 1.7, consistencyWeight: 1.8, tieSalt: 'curve',
  },
]);

function requestError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// #370: wall-clock phase timing for diagnostics only. It never feeds a builder
// decision, and callers can pass the same timer through build and evidence passes
// so a failed build can still report the phases it reached.
export function createBuildTimer() {
  const totals = new Map();
  const order = [];
  const add = (phase, ms) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
    if (!totals.has(phase)) order.push(phase);
    totals.set(phase, (totals.get(phase) ?? 0) + ms);
  };
  const timer = {
    add,
    time(phase, fn) {
      const start = performance.now();
      try {
        return fn();
      } finally {
        add(phase, performance.now() - start);
      }
    },
    async timeAsync(phase, fn) {
      const start = performance.now();
      try {
        return await fn();
      } finally {
        add(phase, performance.now() - start);
      }
    },
    // Self time: exclude a nested phase already measured by its own boundary.
    timeExcluding(phase, excluded, fn) {
      const before = totals.get(excluded) ?? 0;
      const start = performance.now();
      try {
        return fn();
      } finally {
        add(phase, Math.max(0, performance.now() - start - ((totals.get(excluded) ?? 0) - before)));
      }
    },
    totalFor(phase) {
      return totals.get(phase) ?? 0;
    },
    snapshot() {
      return order.map((phase) => ({ phase, ms: Math.round(totals.get(phase)) }));
    },
  };
  return timer;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function assertPlainObject(value, name, allowed) {
  if (!isPlainObject(value)) throw requestError('invalid-request', `${name} must be a JSON object`);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw requestError('invalid-request', `${name} has unknown field(s): ${unknown.join(', ')}`);
}

function finiteNumber(value, name, { min = 0, max = null, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw requestError('invalid-request', `${name} must be a finite number`);
  if (integer && !Number.isInteger(value)) throw requestError('invalid-request', `${name} must be an integer`);
  if (value < min) throw requestError('invalid-request', `${name} must be ${min} or more`);
  if (max != null && value > max) throw requestError('invalid-request', `${name} must be ${max} or less`);
  return value;
}

function stringList(value, name) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw requestError('invalid-request', `${name} must be a list of non-empty card or keyword strings`);
  }
  return value.map((entry) => entry.trim());
}

function numberList(value, name) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0)) {
    throw requestError('invalid-request', `${name} must be a list of finite numbers >= 0`);
  }
  return [...new Set(value)];
}

function wordList(value, name, { allowed = null } = {}) {
  const words = [...new Set(stringList(value, name).map((entry) => entry.toLowerCase()))];
  if (allowed) {
    const bad = words.filter((entry) => !allowed.has(entry));
    if (bad.length) throw requestError('invalid-request', `${name} has unsupported value(s): ${bad.join(', ')}`);
  }
  return words;
}

// Bare years keep search's meaning: before YYYY is before Jan 1, after YYYY is
// after Dec 31. A full date must be a real calendar date.
function requestDate(value, name, { after = false } = {}) {
  if (typeof value !== 'string') throw requestError('invalid-request', `${name} must be YYYY or YYYY-MM-DD`);
  const text = value.trim();
  if (/^\d{4}$/.test(text)) return after ? `${text}-12-31` : `${text}-01-01`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = new Date(`${text}T00:00:00.000Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text) return text;
  }
  throw requestError('invalid-request', `${name} must be YYYY or YYYY-MM-DD`);
}

// #1023: a plan names theme playbooks (lib/theme-playbooks.json). The sidecar's role_overrides, exceptions and
// signature ride along for the role review. The old per-deck card lists are refused, never read.
const PLAN_KEYS = new Set(['playbooks', 'role_overrides', 'exceptions', 'reviewer', 'date']);

function normalizePlan(plan) {
  if (plan == null) return null;
  if (!isPlainObject(plan)) throw requestError('invalid-plan', 'theme plan must be an object');
  const lists = OLD_LIST_KEYS.filter((key) => key in plan);
  if (lists.length) throw requestError('invalid-plan', `theme plan card lists (${lists.join(', ')}) are no longer read: name the theme's "playbooks" instead, for example {"playbooks": ["tokens"]} (node kit.mjs playbook list shows them)`);
  const unknown = Object.keys(plan).filter((key) => !PLAN_KEYS.has(key));
  if (unknown.length) throw requestError('invalid-plan', `theme plan has unknown field(s): ${unknown.join(', ')}`);
  return { ...plan, playbooks: [...new Set(stringList(plan.playbooks, 'theme plan playbooks'))] };
}

// The resolved theme (named playbooks plus the store) a build and its evidence pass share; null when the plan names none.
export function planTheme(plan, cards, storeFile) {
  const normalized = normalizePlan(plan ?? null);
  return normalized ? themeContext(normalized, cards, storeFile) : null;
}

export function normalizeBuildRequest(input) {
  assertPlainObject(input, 'request', TOP_KEYS);
  const intent = input.intent ?? 'build';
  if (intent !== 'build' && intent !== 'fill') throw requestError('invalid-request', 'intent must be "build" or "fill"');
  if (input.format != null && input.format !== 'commander') throw requestError('invalid-request', 'only the commander format is supported');
  const commanders = stringList(input.commanders, 'commanders');
  if (new Set(commanders.map(normalizeName)).size !== commanders.length) throw requestError('invalid-request', 'commanders must be unique');
  if (commanders.length > 2) throw requestError('invalid-request', 'at most two commanders are supported');

  // not-requested is the default and is deliberately distinct from an explicit
  // any-card choice, although both use the available card universe.
  let pool = { kind: 'not-requested', path: null };
  if (input.pool != null) {
    assertPlainObject(input.pool, 'pool', POOL_KEYS);
    if (!['any', 'csv', 'csv-plus-buys', 'not-requested'].includes(input.pool.kind)) throw requestError('invalid-request', 'pool.kind must be "any", "csv", "csv-plus-buys" or "not-requested"');
    if (['csv', 'csv-plus-buys'].includes(input.pool.kind) && (typeof input.pool.path !== 'string' || !input.pool.path.trim())) {
      throw requestError('invalid-request', 'pool.kind "csv" needs a non-empty pool.path');
    }
    if (!['csv', 'csv-plus-buys'].includes(input.pool.kind) && input.pool.path != null) throw requestError('invalid-request', 'pool.path is only valid with pool.kind "csv"');
    pool = { kind: input.pool.kind, path: ['csv', 'csv-plus-buys'].includes(input.pool.kind) ? input.pool.path.trim() : null };
  }

  let budget = { maxPerCard: null, maxTotal: null };
  if (input.budget != null) {
    assertPlainObject(input.budget, 'budget', BUDGET_KEYS);
    budget = {
      maxPerCard: input.budget.maxPerCard == null ? null : finiteNumber(input.budget.maxPerCard, 'budget.maxPerCard'),
      maxTotal: input.budget.maxTotal == null ? null : finiteNumber(input.budget.maxTotal, 'budget.maxTotal'),
    };
  }

  if (pool.kind === 'csv-plus-buys' && budget.maxPerCard == null && budget.maxTotal == null) throw requestError('invalid-request', 'csv-plus-buys needs a purchase budget');

  const themes = { plan: null, preferred: [], avoid: [] };
  if (input.themes != null) {
    assertPlainObject(input.themes, 'themes', THEME_KEYS);
    themes.plan = normalizePlan(input.themes.plan);
    themes.preferred = stringList(input.themes.preferred, 'themes.preferred').map((entry) => entry.toLowerCase());
    themes.avoid = stringList(input.themes.avoid, 'themes.avoid').map((entry) => entry.toLowerCase());
  }

  const complexity = {};
  if (input.complexity != null) {
    assertPlainObject(input.complexity, 'complexity', COMPLEXITY_KEYS);
    if (input.complexity.minLands != null) complexity.minLands = finiteNumber(input.complexity.minLands, 'complexity.minLands', { min: 0, max: 100, integer: true });
    if (input.complexity.maxLands != null) complexity.maxLands = finiteNumber(input.complexity.maxLands, 'complexity.maxLands', { min: 0, max: 100, integer: true });
    if (input.complexity.maxNonlandAverageMv != null) complexity.maxNonlandAverageMv = finiteNumber(input.complexity.maxNonlandAverageMv, 'complexity.maxNonlandAverageMv');
    if (input.complexity.maxTappedLands != null) complexity.maxTappedLands = finiteNumber(input.complexity.maxTappedLands, 'complexity.maxTappedLands', { min: 0, integer: true });
    if (input.complexity.maxTappedProbability != null) complexity.maxTappedProbability = finiteNumber(input.complexity.maxTappedProbability, 'complexity.maxTappedProbability', { max: 1 });
    if (input.complexity.maxGameChangers != null) complexity.maxGameChangers = finiteNumber(input.complexity.maxGameChangers, 'complexity.maxGameChangers', { integer: true });
    if (input.complexity.name != null) {
      try {
        parseNameLimit(input.complexity.name);
      } catch (error) {
        throw requestError('invalid-request', `complexity.name: ${error.message}`);
      }
      complexity.name = input.complexity.name.trim();
    }
    if (input.complexity.minManaValue != null) complexity.minManaValue = finiteNumber(input.complexity.minManaValue, 'complexity.minManaValue');
    if (input.complexity.maxManaValue != null) complexity.maxManaValue = finiteNumber(input.complexity.maxManaValue, 'complexity.maxManaValue');
    if (complexity.minManaValue != null && complexity.maxManaValue != null && complexity.minManaValue > complexity.maxManaValue) {
      throw requestError('invalid-request', 'complexity.minManaValue cannot exceed complexity.maxManaValue');
    }
    if (input.complexity.manaValues != null) complexity.manaValues = numberList(input.complexity.manaValues, 'complexity.manaValues');
    if (input.complexity.printedBefore != null) complexity.printedBefore = requestDate(input.complexity.printedBefore, 'complexity.printedBefore');
    if (input.complexity.printedAfter != null) complexity.printedAfter = requestDate(input.complexity.printedAfter, 'complexity.printedAfter', { after: true });
    if (input.complexity.excludeTypes != null) complexity.excludeTypes = wordList(input.complexity.excludeTypes, 'complexity.excludeTypes');
    if (input.complexity.onlyTypes != null) complexity.onlyTypes = wordList(input.complexity.onlyTypes, 'complexity.onlyTypes');
    if (input.complexity.rarities != null) complexity.rarities = wordList(input.complexity.rarities, 'complexity.rarities', { allowed: REQUEST_RARITIES });
    for (const field of ['roleCounts', ...(input.complexity.typeCounts != null ? ['typeCounts'] : [])]) {
      const counts = input.complexity[field];
      if (counts == null) continue;
      assertPlainObject(counts, `complexity.${field}`, field === 'roleCounts' ? new Set(ROLE_COUNT_JOBS) : COUNTED_TYPE_KEYS);
      complexity[field] = {};
      for (const [key, raw] of Object.entries(counts)) {
        const name = `complexity.${field}.${key}`;
        assertPlainObject(raw, name, new Set(key === 'tutors' ? ['max'] : ['min', 'max']));
        const amount = {};
        if (raw.min != null) amount.min = finiteNumber(raw.min, `${name}.min`, { min: 0, integer: true });
        if (raw.max != null) amount.max = finiteNumber(raw.max, `${name}.max`, { min: 0, integer: true });
        if (amount.min == null && amount.max == null) throw requestError('invalid-request', `${name} needs min or max`);
        if (amount.min != null && amount.max != null && amount.min > amount.max) {
          throw requestError('invalid-request', `${name}.min cannot exceed ${name}.max`);
        }
        complexity[field][key] = amount;
        if (field === 'typeCounts') checkTypeAmountFilters(key, amount, complexity);
      }
    }
    const overlap = (complexity.onlyTypes ?? []).filter((type) => (complexity.excludeTypes ?? []).includes(type));
    if (overlap.length) throw requestError('invalid-request', `complexity cannot both only and exclude type(s): ${overlap.join(', ')}`);
    if (complexity.printedBefore != null && complexity.printedAfter != null && complexity.printedBefore <= complexity.printedAfter) {
      throw requestError('invalid-request', 'complexity.printedBefore must be after complexity.printedAfter');
    }
    if (complexity.minLands != null && complexity.maxLands != null && complexity.minLands > complexity.maxLands) {
      throw requestError('invalid-request', 'complexity.minLands cannot exceed complexity.maxLands');
    }
  }

  const diversity = { minimumNonlandDifferences: DEFAULT_MIN_DIVERSITY };
  if (input.diversity != null) {
    assertPlainObject(input.diversity, 'diversity', DIVERSITY_KEYS);
    if (input.diversity.minimumNonlandDifferences != null) {
      diversity.minimumNonlandDifferences = finiteNumber(input.diversity.minimumNonlandDifferences, 'diversity.minimumNonlandDifferences', { min: 0, max: 99, integer: true });
    }
  }

  const bracket = input.bracket == null ? null : finiteNumber(input.bracket, 'bracket', { min: 1, max: 5, integer: true });
  const noGos = input.noGos == null ? [] : normalizeNoGos(Array.isArray(input.noGos) ? input.noGos : [input.noGos]);
  let socialPolicy = null;
  let socialPreferences = [];
  try {
    socialPolicy = normalizeSocialPolicy(input.socialPolicy);
    socialPreferences = normalizeLegacySocialPreferences(input.socialPreferences);
  } catch (error) {
    throw requestError(error.code ?? 'invalid-social-policy', error.message);
  }
  if (input.seed != null && typeof input.seed !== 'string' && !(typeof input.seed === 'number' && Number.isFinite(input.seed))) {
    throw requestError('invalid-request', 'seed must be a string or finite number');
  }
  const seed = input.seed ?? null;
  const variants = input.variants === undefined
    ? undefined
    : finiteNumber(input.variants, 'variants', { min: 1, max: DEFAULT_VARIANTS, integer: true });
  return {
    intent,
    format: 'commander',
    commanders,
    pool,
    budget,
    themes,
    complexity,
    keep: stringList(input.keep, 'keep'),
    fun: stringList(input.fun, 'fun'),
    bracket,
    noGos,
    socialPolicy,
    socialPreferences,
    diversity,
    seed,
    ...(variants === undefined ? {} : { variants }),
  };
}

function collectionEntry(collection, card) {
  if (!collection || !Array.isArray(collection.matched)) return null;
  const key = card?.oracle_id ?? normalizeName(card?.name);
  return collection.matched.find((entry) => (entry.card.oracle_id ?? normalizeName(entry.card.name)) === key) ?? null;
}

function collectionQuantity(collection, card) {
  return collectionEntry(collection, card)?.quantity ?? 0;
}

// #277: --reserve removes owned copies from the draftable pool before drafting.
// It is a quantity, not a ban: one reserved copy of two still leaves one usable.
// Unknown names and reservations larger than the collection are reported as
// short, never silently dropped and never treated as owned.
function emptyReservation() {
  return {
    status: 'not-requested',
    requested: 0,
    removed: 0,
    short: 0,
    cards: [],
    note: 'No reserved cards were supplied.',
  };
}

function reservePoolCopies(pool, reserved, index) {
  const matched = pool.matched.map((entry) => ({
    ...entry,
    lots: (entry.lots ?? []).map((lot) => ({ ...lot })),
  }));
  const byKey = new Map(matched.map((entry) => [entry.card.oracle_id ?? normalizeName(entry.card.name), entry]));
  // #524: an entry reservation emptied still resolves the name, but it holds no
  // draftable copies, so coverage reports it separately instead of as resolved.
  const fullyReserved = new Set();
  const rows = new Map();
  const rowFor = (key, name) => {
    let row = rows.get(key);
    if (!row) {
      row = { name, requested: 0, removed: 0, short: 0, status: 'ok' };
      rows.set(key, row);
    }
    return row;
  };
  for (const request of reserved) {
    const quantity = request.quantity ?? 1;
    const resolved = resolveName(index, request.name);
    if (resolved.unknown) {
      const row = rowFor(`unknown:${normalizeName(request.name)}`, request.name);
      row.requested += quantity;
      row.short += quantity;
      row.status = 'unknown-card';
      continue;
    }
    if (resolved.ambiguous) {
      const row = rowFor(`ambiguous:${normalizeName(request.name)}`, request.name);
      row.requested += quantity;
      row.short += quantity;
      row.status = 'ambiguous-card';
      row.matches = resolved.ambiguous;
      continue;
    }
    const key = resolved.card.oracle_id ?? normalizeName(resolved.card.name);
    const row = rowFor(key, resolved.card.name);
    row.requested += quantity;
    const ownedEntry = byKey.get(key);
    const { owned, toSupply } = allocateOwned(quantity, ownedEntry?.quantity ?? 0);
    row.removed += owned;
    row.short += toSupply;
    if (toSupply > 0) row.status = 'short';
    if (!ownedEntry || owned === 0) continue;
    ownedEntry.quantity -= owned;
    if (ownedEntry.quantity === 0) fullyReserved.add(key);
    // Take the copies from the finite lots in the same order allocation uses, so
    // a later per-printing export sees the reduced stock.
    let remaining = owned;
    for (const lot of ownedEntry.lots) {
      const available = lot.quantity ?? 0;
      const take = Math.min(remaining, available);
      if (take > 0) {
        lot.quantity = available - take;
        remaining -= take;
      }
      if (remaining <= 0) break;
    }
  }
  const cards = [...rows.values()];
  const requested = cards.reduce((sum, row) => sum + row.requested, 0);
  const removed = cards.reduce((sum, row) => sum + row.removed, 0);
  const short = cards.reduce((sum, row) => sum + row.short, 0);
  const status = cards.some((row) => ['unknown-card', 'ambiguous-card'].includes(row.status)) ? 'unknown'
    : short > 0 ? 'short' : removed > 0 ? 'ok' : 'not-requested';
  return {
    pool: {
      ...pool,
      matched,
      basics: matched.filter((entry) => isBasicLand(entry.card)),
      matchedQuantity: matched.reduce((sum, entry) => sum + entry.quantity, 0),
    },
    report: {
      status,
      requested,
      removed,
      short,
      cards,
      note: 'Reserved copies are removed from the draftable pool by quantity; the cards are not banned.',
    },
    reservedOut: fullyReserved.size,
  };
}

function textOf(card) {
  return `${card?.name ?? ''} ${card?.type_line ?? ''} ${card?.oracle_text ?? ''}`.toLowerCase();
}

function seedRoles(card, context) {
  const known = context.seedRoleCache?.get(card);
  if (known) return known;
  const roles = [];
  for (const role of FLOOR_ROLES) {
    if (role === 'ramp') {
      if (classifyRamp(card, { tags: context.tags }).isRamp) roles.push(role);
    } else if (ROLE_PATTERNS[role](card)) roles.push(role);
  }
  context.seedRoleCache?.set(card, roles);
  return roles;
}

function cardRoles(card, context) {
  const reviewed = context.reviewByName.get(normalizeName(card.name));
  if (reviewed) return { roles: Array.isArray(reviewed) ? [...new Set(reviewed)] : [], source: 'reviewed' };
  return { roles: seedRoles(card, context), source: 'seed' };
}

// #1973: the final check counts text patterns until every card is reviewed, then reviewed roles, so a floor counts only cards that both agree on.
function agreedRoles(card, context) {
  const seed = seedRoles(card, context);
  if (!context.reviewByName.has(normalizeName(card.name))) return seed;
  const reviewed = context.reviewByName.get(normalizeName(card.name));
  const reviewedRoles = new Set(Array.isArray(reviewed) ? reviewed : []);
  return seed.filter((role) => reviewedRoles.has(role));
}

function hashText(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function selectedNames(state) {
  return new Set(state.entries.map((entry) => normalizeName(entry.card.name)));
}

function nonlandEntries(entries) {
  return entries.filter((entry) => !isLand(entry.card));
}

function landEntries(entries) {
  return entries.filter((entry) => isLand(entry.card));
}

function roleCounts(entries, context, rolesOf = (card, cardContext) => cardRoles(card, cardContext).roles) {
  const counts = Object.fromEntries(ROLES.map((role) => [role, 0]));
  for (const entry of entries) {
    if (isLand(entry.card)) continue;
    for (const role of rolesOf(entry.card, context)) {
      if (counts[role] != null) counts[role] += entry.quantity ?? 1;
    }
  }
  return counts;
}

// #2345: count a requested job the way analyzeDeck counts the final list:
// reviewed roles when the review covers every nonland card in the deck, else seed
// roles (ramp includes the tag union); tutors always follow analyzeDeck's pattern.
function reviewCompleteFor(entries, context) {
  const review = context.review;
  if (!review || typeof review !== 'object' || Array.isArray(review) || typeof review.cards !== 'object' || review.cards == null) return false;
  if (!String(review.reviewer ?? '').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(String(review.date ?? ''))) return false;
  const pending = context.reviewPending ?? (context.reviewPending = new Set((review.needs_review ?? []).map(normalizeName)));
  for (const entry of entries) {
    const key = normalizeName(entry.card.name);
    const reviewed = context.reviewByName.get(key);
    if (!reviewed || pending.has(key)) {
      if (!isLand(entry.card) || pending.has(key)) return false;
      continue;
    }
    if (!Array.isArray(reviewed) || reviewed.some((role) => !FLOOR_ROLES.includes(role))) return false;
  }
  return true;
}

function requestedRoleCounts(entries, context) {
  const counts = Object.fromEntries([...ROLES, 'tutors'].map((role) => [role, 0]));
  const complete = reviewCompleteFor(entries, context);
  for (const entry of entries) {
    const quantity = entry.quantity ?? 1;
    if (complete) {
      const reviewed = context.reviewByName.get(normalizeName(entry.card.name));
      if (Array.isArray(reviewed)) {
        for (const role of new Set(reviewed)) {
          if (counts[role] != null && role !== 'tutors') counts[role] += quantity;
        }
      }
    } else {
      for (const role of new Set(seedRoles(entry.card, context))) {
        if (counts[role] != null) counts[role] += quantity;
      }
    }
    if (ROLE_PATTERNS.tutors(entry.card)) counts.tutors += quantity;
  }
  return counts;
}

function roleSurplusLimit(role, context) {
  const limit = roleFloor(role, context) + ROLE_SURPLUS;
  const max = context.complexity.roleCounts?.[role]?.max;
  return max == null ? limit : Math.min(limit, max);
}

function amountNoun(role, count) {
  const nouns = {
    ramp: ['ramp card', 'ramp cards'],
    draw: ['card draw spell', 'card draw spells'],
    removal: ['removal spell', 'removal spells'],
    wipes: ['board wipe', 'board wipes'],
    tutors: ['tutor', 'tutors'],
    creatures: ['creature', 'creatures'],
    artifacts: ['artifact', 'artifacts'],
    enchantments: ['enchantment', 'enchantments'],
    instants: ['instant', 'instants'],
    sorceries: ['sorcery', 'sorceries'],
    spells: ['instant or sorcery', 'instants and sorceries'],
    planeswalkers: ['planeswalker', 'planeswalkers'],
    counterspells: ['counterspell', 'counterspells'],
    'mana-rocks': ['mana rock', 'mana rocks'],
    'sac-outlets': ['sac outlet', 'sac outlets'],
  }[role];
  if (nouns) return count === 1 ? nouns[0] : nouns[1];
  return count === 1 ? role : [...typeForms(role)].at(-1);
}

function requestedAmountMessage(role, { min, max }, actual) {
  if (min != null && max == null) return `You asked for at least ${min} ${amountNoun(role, min)}. This deck has ${actual}.`;
  if (max != null && min == null) return `You asked for at most ${max} ${amountNoun(role, max)}. This deck has ${actual}.`;
  if (min === max) return `You asked for exactly ${min} ${amountNoun(role, min)}. This deck has ${actual}.`;
  return `You asked for between ${min} and ${max} ${amountNoun(role, max)}. This deck has ${actual}.`;
}

function requestedAmountTarget({ min, max }) {
  if (min != null && max != null) return min === max ? String(min) : `${min} to ${max}`;
  return min != null ? `≥ ${min}` : `≤ ${max}`;
}

const TYPE_KIND_FILTERS = { 'mana-rocks': ['artifact'] };

function checkTypeAmountFilters(type, { min, max }, { onlyTypes, excludeTypes }) {
  const isKind = Object.hasOwn(CARD_KINDS, type);
  const names = isKind ? TYPE_KIND_FILTERS[type] : COUNTED_TYPES[type] ?? (CREATURE_TYPE_VOCABULARY.has(type) ? ['creature'] : null);
  if (!names) {
    if (isKind) return;
    throw requestError('invalid-request', `unknown counted type ${type}`);
  }
  const isSpell = (name) => name === 'instant' || name === 'sorcery';
  const incompatible = (allowed, wanted) => {
    // Permanent types may coexist (for example, artifact creatures).
    if (allowed === 'kindred') return false;
    if (isSpell(allowed)) return allowed !== wanted;
    return isSpell(wanted) && ['artifact', 'battle', 'creature', 'enchantment', 'land', 'planeswalker'].includes(allowed);
  };
  if (min > 0 && names.every((name) => excludeTypes?.includes(name)
    || (onlyTypes?.length && onlyTypes.every((allowed) => incompatible(allowed, name))))) {
    throw requestError('invalid-request', `You asked for at least ${min} ${amountNoun(type, min)}, but your card type filters leave them out.`);
  }
  if (max === 0 && onlyTypes?.length && onlyTypes.every((name) => names.includes(name))) {
    throw requestError('invalid-request', `You asked for only ${amountNoun(type, 2)} and at most 0 ${amountNoun(type, 0)}.`);
  }
}

const countedCardTypes = new WeakMap();
const countedCardKinds = new WeakMap();

function cardKinds(card) {
  let kinds = countedCardKinds.get(card);
  if (!kinds) {
    kinds = Object.keys(CARD_KINDS).filter((kind) => CARD_KINDS[kind](card));
    countedCardKinds.set(card, kinds);
  }
  return kinds;
}

function countedTypes(card, requests = null) {
  let types = countedCardTypes.get(card);
  if (!types) {
    const front = card.faces?.[0]?.type_line ?? card.type_line?.split('//', 1)[0] ?? '';
    const words = front.split(/[—–]/, 1)[0].toLowerCase().trim().split(/\s+/);
    types = words.includes('land') || words.includes('token') ? [] : Object.keys(COUNTED_TYPES)
      .filter((type) => COUNTED_TYPES[type].some((name) => words.includes(name)));
    countedCardTypes.set(card, types);
  }
  if (!requests) return types;
  const requestedKinds = Object.keys(requests).filter((type) => Object.hasOwn(CARD_KINDS, type));
  const matchedKinds = requestedKinds.length ? cardKinds(card).filter((kind) => requestedKinds.includes(kind)) : [];
  const creatureTypes = Object.keys(requests).filter((type) => !COUNTED_TYPES[type] && !Object.hasOwn(CARD_KINDS, type) && CREATURE_TYPE_VOCABULARY.has(type));
  const printed = creatureTypes.filter((type) => hasPrintedType(card, type));
  const extras = [...matchedKinds, ...printed];
  return extras.length ? [...types, ...extras] : types;
}

function countRequestedTypes(entries, requests = null) {
  const counts = {};
  for (const { card, quantity } of entries) {
    for (const type of countedTypes(card, requests)) counts[type] = (counts[type] ?? 0) + (quantity ?? 1);
  }
  return counts;
}

function typeDeficit(requests, counts, added = []) {
  const missing = (type) => Math.max(0, (requests[type]?.min ?? 0) - (counts[type] ?? 0) - Number(added.includes(type)));
  // An instant or sorcery also fills one slot in the combined spell minimum.
  let total = Math.max(missing('spells'), missing('instants') + missing('sorceries'), missing('counterspells'));
  let missingCreatureTypes = 0;
  for (const type of Object.keys(requests)) {
    if (!COUNTED_TYPES[type] && !Object.hasOwn(CARD_KINDS, type) && CREATURE_TYPE_VOCABULARY.has(type)) missingCreatureTypes += missing(type);
  }
  total += Math.max(missing('creatures'), missing('sac-outlets'), missingCreatureTypes);
  total += Math.max(missing('artifacts'), missing('mana-rocks'));
  for (const type of ['enchantments', 'planeswalkers']) total += missing(type);
  return total;
}

function reservedTypeSlots(state, context, nonlands) {
  const requests = context.complexity.typeCounts;
  if (!requests) return null;
  const counts = countRequestedTypes(state.entries, requests);
  const deficit = typeDeficit(requests, counts);
  const openAfter = context.nonlandTarget - nonlands - 1;
  return deficit <= openAfter ? null : { counts, deficit, openAfter };
}

function needsReservedType(card, context, reservation) {
  if (!reservation) return false;
  const requests = context.complexity.typeCounts;
  const after = typeDeficit(requests, reservation.counts, countedTypes(card, requests));
  return after > reservation.openAfter && after >= reservation.deficit;
}

function preservesTypeAmounts(before, after, context) {
  const requests = context.complexity.typeCounts;
  if (!requests) return true;
  const from = countRequestedTypes(before.entries, requests);
  const to = countRequestedTypes(after.entries, requests);
  return typeDeficit(requests, to) <= typeDeficit(requests, from)
    && Object.entries(requests).every(([type, { max }]) => (to[type] ?? 0) <= Math.max(max ?? Infinity, from[type] ?? 0));
}

function requestedMaxRefusal(card, context, state) {
  const typeAmounts = context.complexity.typeCounts;
  if (typeAmounts) {
    const capped = countedTypes(card, typeAmounts).filter((type) => typeAmounts[type]?.max != null);
    if (capped.length) {
      const counts = countRequestedTypes(state.entries, typeAmounts);
      const type = capped.find((key) => (counts[key] ?? 0) >= typeAmounts[key].max);
      if (type) return { ok: false, code: 'requested-amount', reason: `requested maximum of ${typeAmounts[type].max} ${amountNoun(type, typeAmounts[type].max)} reached` };
    }
  }
  const roleAmounts = context.complexity.roleCounts;
  if (!roleAmounts) return null;
  const jobs = Object.entries(roleAmounts).filter(([, req]) => req.max != null);
  if (!jobs.length) return null;
  const beforeEntries = [...context.commanderEntries, ...state.entries];
  const before = requestedRoleCounts(beforeEntries, context);
  const after = requestedRoleCounts([...beforeEntries, { card, quantity: 1 }], context);
  for (const [role, req] of jobs) {
    if (after[role] > req.max && after[role] > before[role]) {
      return { ok: false, code: 'requested-amount', reason: `requested maximum of ${req.max} ${role} reached` };
    }
  }
  return null;
}

// #1023: card name -> theme bucket over the candidate cards, from the named playbooks (a current entry's roles, else the seed rules).
function playbookBucketMap(theme, candidates) {
  const map = new Map();
  if (!theme) return map;
  for (const card of candidates) {
    const bucket = theme.bucketOf(card);
    if (bucket) map.set(normalizeName(card.name), bucket);
  }
  return map;
}

// #371: a creature type named only as a token's subtype is producer evidence,
// not a type-matters payoff. Mask those subtype words before reading commander
// text, so "create a 1/1 Goblin creature token" adds no Goblin theme.
// #598: "Warrior tokens you control get/have ..." is a payoff, so keep it.
// #1938: "land", "legendary" and "snow" also describe token subtypes, not payoffs.
const TOKEN_SUBTYPE = /\b([A-Z][a-z]+(?:-[A-Z][a-z]+)?(?:\s+[A-Z][a-z]+(?:-[A-Z][a-z]+)?)*)\s+(?:(?:artifact|enchantment|creature|land|legendary|snow)\s+)*tokens?\b(?!\s+you control\s+(?:get|have)\b)/g;
// #598: a copy of a typed creature names that creature's subtype, not a payoff.
const TOKEN_COPY = /\bcopy of (?:[a-z][a-z-]* )*([A-Z][a-z]+(?:-[A-Z][a-z]+)?(?:\s+[A-Z][a-z]+(?:-[A-Z][a-z]+)?)*)/g;
// #1938: "More Than Meets the Eye" and its mana cost name a keyword, not an Eye theme.
const MORE_THAN_MEETS_EYE = /\bMore Than Meets the Eye(?:[ \t]+(?:\{[^{}\n]*\})+)?/g;
// #1938: "Partner with <name>" names the partner card up to its bracket or line end.
const PARTNER_WITH = /\bPartner with [^\n(]*/g;
// #1938: a card name after "named" is not a theme; stop at a non-joining lowercase word or punctuation.
const NAMED_NAME = /\bnamed[ \t]+[A-Z][A-Za-z'’-]*(?:(?:[ \t]*,[ \t]*|[ \t]+)(?:(?:of|the|to|from|and)[ \t]+)?[A-Z][A-Za-z'’-]*)*/g;
// #1938: mana and tap symbols in braces (such as {Q}, {T}, {2/W}) are not creature types.
const SYMBOL_IN_BRACES = /\{[^{}\n]*\}/g;
// #1920: "Doctor's companion" and its reminder name the Doctor subtype, not the commander's theme.
const DOCTORS_COMPANION_LINE = /^Doctor['’]s companion\b[^\n]*/gm;
// #1920: an ability name before an em dash on a line ("Bad Wolf — ...") names no creature type.
const ABILITY_NAME = /^[^\s—]+(?:[ \t]+[^\s—]+){0,4}[ \t]*—[ \t]+/gm;
// #1920: amass gives the Army a type and its reminder repeats it; mask both.
const AMASS_TYPE = /\b[Aa]mass(?:es)?\s+[A-Z][A-Za-z'-]*(?:\s+(?:\d+|X|x))?/g;
const REMINDER_TEXT = /\([^)\n]*\)/g;
// #1920: a type the text gives with a size ("is a 4/4 Elemental creature") describes a token or animation.
const GIVEN_TYPE = /\b(?:is|are|become|becomes|it['’]s|they['’]re)[ \t]+(?:(?:a|an)[ \t]+)?(?:[0-9]+|[Xx*])\/(?:[0-9]+|[Xx*])[ \t]+(?:[A-Za-z0-9'-]+[ \t]+){0,6}creatures?\b/gi;
// #2084: "becomes a Demon", "isn't a Demon" and "is a Demon in addition to its other types" turn into a type, not a tribe.
const TURNED_TYPE = /\b(?:becomes?[ \t]+(?:(?:a|an)[ \t]+)?[A-Z][A-Za-z'’-]*(?:[ \t]+[A-Z][A-Za-z'’-]*)*(?:[ \t]+in addition to (?:its|their) other types?)?|(?:isn['’]t|aren['’]t)[ \t]+(?:(?:a|an)[ \t]+)?[A-Z][A-Za-z'’-]*(?:[ \t]+[A-Z][A-Za-z'’-]*)*(?:[ \t]+in addition to (?:its|their) other types?)?|(?:is|are)[ \t]+(?:(?:a|an)[ \t]+)?[A-Z][A-Za-z'’-]*(?:[ \t]+[A-Z][A-Za-z'’-]*)*[ \t]+in addition to (?:its|their) other types?)/g;
// #2084: sacrificing one of a type the same text creates as creature tokens spends the commander's own token.
// "Sacrifice two Saprolings" or "X Squirrels" wants more of them than it makes, so that stays a guess.
const SACRIFICE_TYPE = /\b[Ss]acrifice\b[ \t]+(?:another|one|a|an)[ \t]+([A-Z][A-Za-z'’-]*(?:[ \t]+[A-Z][A-Za-z'’-]*)*)/g;
// #2084: creature token subtypes the same text creates, so its sacrifice costs can be masked.
const CREATURE_TOKEN_TYPE = /\b([A-Z][A-Za-z'’-]*(?:[ \t]+[A-Z][A-Za-z'’-]*)*)[ \t]+(?:(?:artifact|enchantment|land|legendary|snow)[ \t]+)*creature[ \t]+tokens?\b/g;

function withoutTokenSubtypes(text) {
  const tokenTypes = new Set();
  for (const match of text.matchAll(CREATURE_TOKEN_TYPE)) {
    for (const value of [match[1], ...match[1].split(/[ \t]+/)]) tokenTypes.add(value);
  }
  const masked = text
    .replace(MORE_THAN_MEETS_EYE, ' ')
    .replace(PARTNER_WITH, ' ')
    .replace(NAMED_NAME, ' ')
    .replace(SYMBOL_IN_BRACES, ' ')
    .replace(DOCTORS_COMPANION_LINE, ' ')
    .replace(ABILITY_NAME, ' ')
    .split('\n')
    .map((line) => {
      const start = line.search(/\b[Aa]mass(?:es)?\s+[A-Z]/);
      if (start === -1) return line;
      return `${line.slice(0, start)}${line.slice(start).replace(AMASS_TYPE, ' ').replace(REMINDER_TEXT, ' ')}`;
    })
    .join('\n')
    .replace(GIVEN_TYPE, ' ')
    .replace(TURNED_TYPE, ' ')
    .replace(SACRIFICE_TYPE, (match, type) => (tokenTypes.has(type) ? ' ' : match));
  return masked.replace(TOKEN_COPY, ' ').replace(TOKEN_SUBTYPE, ' ');
}

// #443: a commander's own name in its rules text refers to the card, not to a
// tribe. Replace it with "this card" before scanning, then keep #371's token
// masking; genuine type-matters wording still seeds a term.
function commanderTribeTerms(cards, commanders, includeAutomatic = false) {
  const terms = [];
  const types = [...creatureTypes(cards).values()];
  const typeIndex = [{ type_line: `Creature — ${types.join(' ')}` }];
  for (const commander of commanders) {
    // Missing oracle text is unknown: it cannot name a tribe.
    if (typeof commander.oracle_text !== 'string' || !commander.oracle_text) continue;
    // #1920: creature types are capitalised in Oracle text, so ordinary lowercase words are not guesses.
    for (const word of withoutTokenSubtypes(conceptText(commander)).match(/[A-Za-z]+(?:-[A-Za-z]+)*/g) ?? []) {
      if (!/^[A-Z]/.test(word)) continue;
      // #1920: the type is "Time Lord"; neither word alone is a type guess.
      try {
        const type = resolveTribeType(typeIndex, word);
        if (type === 'Time' || type === 'Lord') continue;
        terms.push(type);
      } catch { /* Not a known creature type. */ }
    }
  }
  if (includeAutomatic && commanders.some(commanderRewardsDefenders) && !terms.some((term) => normalizeName(term) === 'defender')) terms.push('Defender');
  if (includeAutomatic && commanders.some(commanderRewardsAuraCast) && !terms.some((term) => normalizeName(term) === 'aura, equipment, or vehicle')) terms.push('Aura, Equipment, or Vehicle');
  if (includeAutomatic && commanders.some(commanderSearchesAuraOnCast) && !terms.some((term) => normalizeName(term) === 'aura')) terms.push('Aura');
  return terms;
}

export { commanderMechanicTerms };

function frontFaceFacts(card) {
  const faces = Array.isArray(card?.faces) ? card.faces.filter(Boolean) : [];
  if (faces.length) return { type_line: faces[0].type_line ?? '', oracle_text: faces[0].oracle_text ?? '', mana_cost: faces[0].mana_cost ?? '' };
  const typeLine = String(card?.type_line ?? '');
  const oracleText = String(card?.oracle_text ?? '');
  const manaCost = String(card?.mana_cost ?? '');
  return {
    type_line: typeLine.includes('//') ? typeLine.split(/\s*\/\/\s*/)[0] : typeLine,
    oracle_text: oracleText.includes('\n//\n') ? oracleText.split('\n//\n')[0] : oracleText,
    mana_cost: manaCost.includes('//') ? manaCost.split(/\s*\/\/\s*/)[0] : manaCost,
  };
}

function hasPrintedDefender(front) {
  return String(front.oracle_text ?? '').split(/\n+/).some((line) => {
    const trimmed = stripReminderText(line);
    return Boolean(trimmed) && /^(?:[A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){0,3}\s*,\s*)*defender(?:\s*,\s*[A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*){0,3})*$/i.test(trimmed);
  });
}

function defenderCardNames(cards) {
  const names = new Set();
  for (const card of cards) {
    const front = frontFaceFacts(card);
    if (!/\bCreature\b/i.test(front.type_line) || !hasPrintedDefender(front)) continue;
    names.add(normalizeName(card.name));
  }
  return names;
}

function frontSubtypeWords(card) {
  const typeLine = String(frontFaceFacts(card).type_line ?? '');
  if (/\bLand\b/i.test(typeLine)) return [];
  return (typeLine.split(/[—–]/)[1] ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

// #1779: one automatic seed per trigger; each matches the union of its qualifying fronts.
function castSubtypeCardNames(cards) {
  const names = new Set();
  for (const card of cards) {
    const subtypes = frontSubtypeWords(card);
    if (subtypes.includes('aura') || subtypes.includes('equipment') || subtypes.includes('vehicle')) names.add(normalizeName(card.name));
  }
  return names;
}

function auraAttachableForTutor(card) {
  if (!frontSubtypeWords(card).includes('aura')) return false;
  const lines = String(frontFaceFacts(card).oracle_text ?? '').split(/\n+/)
    .map((line) => stripReminderText(line))
    .filter(Boolean);
  if (!lines.some((line) => /^enchant (?:creature|creature you control|permanent)\.?$/i.test(line))) return false;
  const text = lines.join(' ').toLowerCase();
  if (/\b(?:can't|can’t|cannot) (?:attack|block)\b/.test(text)) return false;
  if (/\b(?:doesn't|doesn’t|does not) untap\b/.test(text)) return false;
  if (/\bloses?\b/.test(text)) return false;
  if (/\bhas no abilities\b/.test(text)) return false;
  if (/\babilities can(?:'|’)t be activated\b/.test(text)) return false;
  if (/\b(?:defender|goaded|attacks? each combat if able)\b/.test(text)) return false;
  // Avoid locking out the next Aura or making the existing ones fall off.
  if (/\b(?:shroud|protection from (?:auras|enchantments|everything|all colors))\b/.test(text)) return false;
  if (/\botherwise\b/.test(text)) return false;
  if (/\bsacrifices? (?:it|enchanted (?:creature|permanent))\b/.test(text)) return false;
  if (/\bexile enchanted (?:creature|permanent)\b/.test(text)) return false;
  if (/\bgets? -(?:\d+|x)\/|\bgets? \+(?:\d+|x)\/-/.test(text)) return false;
  if (/\bprevent all (?:combat )?damage that would be dealt[^.]*\bby enchanted (?:creature|permanent)\b/.test(text)) return false;
  if (/\benchanted (?:creature|permanent) gets \+(?:\d+|x)\/\+(?:\d+|x)\b/.test(text)) return true;
  if (/\benchanted (?:creature|permanent) has (?:flying|first strike|double strike|deathtouch|vigilance|trample|lifelink|reach|haste|hexproof|indestructible|ward\b|protection from|menace|fear|intimidate|shadow|skulk|exalted|banding|annihilator|wither|infect|persist|undying)\b/.test(text)) return true;
  if (/\benchanted creature can(?:'|’)t be blocked\b/.test(text)) return true;
  if (/\bprevent all (?:combat )?damage that would be dealt to enchanted (?:creature|permanent)\b/.test(text)) return true;
  return false;
}

function auraTutorCardNames(cards) {
  const names = new Set();
  for (const card of cards) {
    if (auraAttachableForTutor(card)) names.add(normalizeName(card.name));
  }
  return names;
}

// #1779: positive Oracle triggers only; no card-name lookup or loose Aura mentions.
function commanderRewardsAuraCast(commander) {
  return frontFaceFacts(commander).oracle_text.split('\n').some((line) =>
    /^when(?:ever)? you cast an aura, equipment, or vehicle spell, (?:you may )?draw a card\.?$/i.test(stripReminderText(line)));
}

function commanderSearchesAuraOnCast(commander) {
  const text = frontFaceFacts(commander).oracle_text;
  const name = String(commander?.name ?? '').trim();
  if (!text || !name) return false;
  const names = [name, name.split(',')[0].trim(), 'this creature'].filter(Boolean)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const self = [...new Set(names)].join('|');
  const trigger = new RegExp(`^when(?:ever)? an aura you control enters(?: the battlefield)?, if you cast it, (?:you may )?search your library for an aura card with mana value less than or equal to that aura and with a different name than each aura you control, put that card onto the battlefield attached to (?:${self}), then shuffle\\.?$`, 'i');
  return text.split('\n').some((line) => trigger.test(stripReminderText(line)));
}

// #1739: positive trigger for your own creatures with defender that immediately draws you a card, ignoring reminder text.
function commanderRewardsDefenders(commander) {
  const text = stripReminderText(frontFaceFacts(commander).oracle_text).toLowerCase();
  if (!text) return false;
  const creature = '(?:another |a |an |one or more )?creatures?';
  const enters = 'enters?(?: the battlefield)?';
  const entersOwn = `${enters}(?: under your control)?`;
  const draw = ',\\s*(?:you may )?draw a card\\b';
  return [
    new RegExp(`\\bwhen(?:ever)? ${creature} you control with defender(?: you control)? ${entersOwn}${draw}`, 'i'),
    new RegExp(`\\bwhen(?:ever)? ${creature} with defender you control ${entersOwn}${draw}`, 'i'),
    new RegExp(`\\bwhen(?:ever)? ${creature} with defender ${enters} under your control${draw}`, 'i'),
  ].some((pattern) => pattern.test(text));
}

// A single-type deck does not count cards that only gain the type through Changeling
// or "every creature type" as theme matches; 389 of 400 real decks play two or fewer such cards (#2205).
function everyCreatureTypeText(card) {
  return [card?.oracle_text, ...(card?.faces ?? []).map((face) => face?.oracle_text)].filter((text) => typeof text === 'string').join('\n');
}

function hasEveryCreatureType(card) {
  const keyword = [card, ...(card?.faces ?? [])].some((face) => (face?.keywords ?? []).some((value) => String(value).toLowerCase() === 'changeling'));
  if (keyword) return true;
  return /\bchangeling\b|every creature type/i.test(stripReminderText(everyCreatureTypeText(card)));
}

function hasPrintedType(card, type) {
  const wanted = type.toLowerCase();
  const lines = [card?.type_line, ...(card?.faces ?? []).map((face) => face?.type_line)];
  return lines.some((line) => creatureSubtypes({ type_line: line }).some((subtype) => subtype.toLowerCase() === wanted));
}

function everyTypeOnlyMatch(card, term, pattern) {
  return Boolean(card) && !hasPrintedType(card, term) && hasEveryCreatureType(card)
    && !pattern.test(stripReminderText(everyCreatureTypeText(card)));
}

function themeSeeds(cards, preferred, plan, inferredTerms, commanders, index) {
  const terms = [...preferred, ...(!plan ? inferredTerms : [])];
  const seeds = new Map();
  for (const term of new Set(terms.map((value) => value.toLowerCase()))) {
    if (!plan && preferred.length === 0 && term === 'defender' && inferredTerms.some((value) => normalizeName(value) === 'defender')) {
      if (seeds.has('defender')) continue;
      seeds.set('defender', { term: 'Defender', requested: false, automatic: true, matches: defenderCardNames(cards) });
      continue;
    }
    if (!plan && preferred.length === 0 && term === 'aura' && inferredTerms.some((value) => normalizeName(value) === 'aura')) {
      if (seeds.has('aura')) continue;
      seeds.set('aura', { term: 'Aura', requested: false, automatic: true, matches: auraTutorCardNames(cards) });
      continue;
    }
    if (!plan && preferred.length === 0 && term === 'aura, equipment, or vehicle' && inferredTerms.some((value) => normalizeName(value) === 'aura, equipment, or vehicle')) {
      if (seeds.has(term)) continue;
      seeds.set(term, { term: 'Aura, Equipment, or Vehicle', requested: false, automatic: true, matches: castSubtypeCardNames(cards) });
      continue;
    }
    const report = suggestThemePlan(cards, { theme: term });
    const key = report.theme.toLowerCase();
    if (seeds.has(key)) continue;
    const requested = preferred.some((value) => normalizeName(value) === normalizeName(term));
    const useConcept = requested && report.concept != null;
    const matches = useConcept
      ? requestedConceptMatchNames(report)
      : Object.values(report.buckets).flat().filter((entry) => entry.theme_match).map((entry) => normalizeName(entry.name));
    const seed = { term: report.theme, creatureType: report.theme_kind === 'type', requested, concept: report.concept, matches: new Set(matches) };
    if (useConcept) {
      seed.payoffs = new Set(Object.values(report.buckets).flat()
        .filter((entry) => entry.roles.includes('payoff'))
        .map((entry) => normalizeName(entry.name)));
    }
    seeds.set(key, seed);
  }
  const typeSeeds = [...seeds.values()].filter((seed) => seed.creatureType);
  if (typeSeeds.length === 1 && !commanders.some(hasEveryCreatureType)) {
    const { term, matches } = typeSeeds[0];
    const pattern = typeMatcher(term);
    for (const name of matches) {
      if (everyTypeOnlyMatch(index.get(name)?.[0], term, pattern)) matches.delete(name);
    }
  } else if (typeSeeds.length >= 2 && !commanders.some(hasEveryCreatureType)) {
    // #2207: a Changeling-only match counts once across type seeds, with requested types first.
    const everyTypeOnly = new Map();
    for (const seed of typeSeeds) {
      const pattern = typeMatcher(seed.term);
      for (const name of seed.matches) {
        if (!everyTypeOnlyMatch(index.get(name)?.[0], seed.term, pattern)) continue;
        const owners = everyTypeOnly.get(name) ?? [];
        owners.push(seed);
        everyTypeOnly.set(name, owners);
      }
    }
    for (const [name, owners] of everyTypeOnly) {
      if (owners.length < 2) continue;
      const keep = owners.find((seed) => seed.requested) ?? owners[0];
      for (const seed of owners) if (seed !== keep) seed.matches.delete(name);
    }
  }
  return [...seeds.values()];
}

// Share of the nonland cards in the commander's reference decks that match one of these themes.
function playedShare(inclusion, seeds, index) {
  let matched = 0;
  let total = 0;
  for (const [name, count] of inclusion) {
    const card = index.get(name)?.[0];
    if (!card || isLand(card)) continue;
    total += count;
    if (seeds.some((seed) => seed.matches.has(name))) matched += count;
  }
  return total ? matched / total : 0;
}

function themeMatchCount(card, context) {
  return themeMatchCountByName(normalizeName(card.name), context);
}

function themeMatchCountByName(name, context) {
  const matches = context.themeSeeds.filter((seed) => seed.matches.has(name));
  // #2280: a theme the request names outranks what the commander's text only hints at.
  if (context.themeSeeds.some((seed) => seed.requested)) {
    return matches.filter((seed) => seed.requested).length + (matches.some((seed) => !seed.requested) ? 0.5 : 0);
  }
  return matches.filter((seed) => !seed.automatic).length + (matches.some((seed) => seed.automatic) ? 1 : 0);
}

function payoffThemeBonus(name, context) {
  return context.themeSeeds.reduce((sum, seed) => sum + (seed.requested && seed.payoffs?.has(name) ? PAYOFF_THEME_BONUS : 0), 0);
}

// #370: card roles, theme matches, strength and the seeded tie-break depend only
// on the fixed card facts and request, never on the changing curve or prior
// takes. Cache that invariant part per card and profile so the many candidate
// sorts do not re-run the same role regexes and name normalization.
function candidateBase(card, context, profile) {
  let byProfile = context.candidateCache?.get(profile.id);
  if (!byProfile) {
    byProfile = new Map();
    context.candidateCache?.set(profile.id, byProfile);
  }
  const cached = byProfile.get(card);
  if (cached) return cached;
  const name = normalizeName(card.name);
  const roles = cardRoles(card, context).roles;
  const bucket = context.bucketByCard.get(name);
  const theme = (bucket ? 1 : 0) + (themeMatchCountByName(name, context) + payoffThemeBonus(name, context)) * (context.plan ? 0.5 : 1);
  const fun = context.funNames.has(name) ? 1 : 0;
  const cmc = typeof card.cmc === 'number' ? card.cmc : null;
  const { popularity, inclusion, strength } = strengthParts(card, context);
  const tie = hashText(`${profile.tieSalt}:${context.seed}:${name}`) / 0xffffffff;
  const base = { name, roles, bucket, theme, fun, cmc, strength, popularity, inclusion, tie };
  byProfile.set(card, base);
  return base;
}

// #443: only a theme the request supplied is evidence. A no-plan build (or an
// empty plan) reports unknown terms and a null count even while automatic
// terms still guide construction.
function themeMatchReport(deck, context) {
  const terms = context.themeRequested ? context.themeSeeds.map((seed) => seed.term) : [];
  const count = terms.length
    ? deck.main.reduce((sum, entry) => sum + (themeMatchCount(entry.card, context) ? entry.quantity ?? 1 : 0), 0)
    : null;
  const hasRequested = context.themeSeeds.some((seed) => seed.requested);
  return {
    terms,
    count,
    preferredCap: hasRequested
      ? { cap: preferredThemeCap(context, context.nonlandTarget), count: preferredThemeCount(deck.main, context) }
      : { cap: null, count: 0 },
  };
}

// #1959: maps a finite mana value to the precon curve bucket (0-1, 2, 3, 4, 5, 6+).
function curveBucket(cmc) {
  if (!Number.isFinite(cmc)) return null;
  const mv = Math.floor(cmc);
  return mv <= 1 ? 0 : mv >= 6 ? 5 : mv - 1;
}

function candidateScore(card, context, profile, { role = null } = {}) {
  const base = candidateBase(card, context, profile);
  const { roles } = base;
  const { bucket, theme, fun, cmc, strength, popularity, inclusion } = base;
  const roleValue = role != null ? (roles.includes(role) ? 1 : 0.15) : roles.length ? 1 : 0;
  const curveSlot = curveBucket(cmc);
  const target = curveSlot == null ? 0 : PRECON_NONLAND_CURVE[curveSlot] * (context.nonlandTarget ?? 0);
  const curve = target > 0 ? 1 - (context.curveBucketCounts?.[curveSlot] ?? 0) / target : 0;
  // Later variants prefer cards the earlier takes did not use, so diversity comes
  // from the bounded card pool rather than a post-hoc relabel of similar lists.
  const priorPenalty = context.priorNames.has(base.name) && !context.protectedNames.has(base.name) ? 2.5 : 0;
  const score = profile.themeWeight * theme
    + profile.roleWeight * roleValue
    + profile.consistencyWeight * curve
    + fun * 2.5
    + base.tie * 0.001
    - priorPenalty;
  return { score, bucket, roles, fun: fun === 1, cmc, curve, theme, role: roleValue, strength, popularity, inclusion, tie: base.tie };
}

function unknownCardCount(state) {
  return (state.unknown ?? []).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
}

// #471: the builder judges an enters-tapped condition against the cards it has chosen, as analyze does.
function landSupportFor(entries, context, unknownCards = 0, { basicsToCome = false } = {}) {
  const all = [...context.commanderEntries, ...entries];
  if (basicsToCome && context.identity.size <= 3) {
    const lands = entries.filter((entry) => isLand(entry.card)).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
    const missing = (context.landTarget ?? 0) - lands;
    if (missing > 0) {
      // The nonbasic limit leaves room for basics; with four or five colours there are too few to rely on.
      for (const colour of context.identity) {
        const basic = preferredLandCard(context, colour);
        if (basic) all.push({ card: basic, quantity: Math.ceil(missing / context.identity.size) });
      }
    }
  }
  // A normal Commander table has four players, so "two or more opponents" is met.
  return landSupport(all, { unknownCards, commanders: context.commanderEntries.length, players: 4 });
}

function fetchLineIsFree(line) {
  const colon = line.indexOf(':');
  if (colon === -1) return true;
  return !/\{(?!T\})[^}]+\}/i.test(line.slice(0, colon));
}

// #1907: reliable colours a land provides for land choice only (not the shared ledger).
export function landColors(card, context) {
  const lines = String(card.oracle_text ?? '').split('\n');
  const kept = lines.filter((line) => !/search your library for\b/i.test(line) || fetchLineIsFree(line));
  const fetched = fetchColors({ ...card, oracle_text: kept.join('\n') }, context.identity);
  return new Set([...dependableColors(card), ...fetched]);
}

function landUtilityLine(card) {
  return String(card.oracle_text ?? '').split('\n').some((line) => line.trim() && !/\badd\b/i.test(line) && !/enters.*tapped/i.test(line));
}

// #2405: not for one-colour decks, which would get popular fetch lands that fix nothing.
function landPriceIsFree(context) {
  return context.identity?.size > 1 && context.totalBudget == null && context.perCard == null && !context.strictOwnedPool;
}

function landEntersUntapped(card, support) {
  const landFace = card.faces?.find((face) => /\bLand\b/i.test(face.type_line ?? ''));
  const text = String((landFace ? landFace.oracle_text : card.oracle_text) ?? '');
  // Lair lands cost a land drop; fast lands are tapped for most of a Commander game.
  if (/sacrifice it unless you return/i.test(text)) return false;
  if (/unless you control \w+ or fewer other lands/i.test(text)) return false;
  const entry = classifyLandEntry(card, support);
  return entry.tapped === 'none' || (entry.tapped === 'conditional' && entry.support === 'supported');
}

function nonbasicBeatsBasic(card, context, demanded, support) {
  if (context.slotReserve > 0 && acquisitionCost(card, context) > Math.max(CHEAP_LAND_PRICE, LAND_PRICE_SHARES * context.slotReserve / BUDGET_PACE)) return false;
  const useful = [...landColors(card, context)].filter((color) => demanded.has(color)).length;
  if (demanded.size > 1) return useful >= 2;
  if (demanded.size !== 1) return false;
  const untapped = landEntersUntapped(card, support);
  return useful >= 1 && untapped && landUtilityLine(card);
}

function landScore(card, context, demandedColors, support = null) {
  const produced = landColors(card, context);
  const useful = [...produced].filter((color) => demandedColors.has(color)).length;
  const untapped = landEntersUntapped(card, support) ? 1 : 0;
  return useful * 10000 + untapped * 100;
}

// #1907: one tie-break order for the mana-base fill and later land swaps.
export function compareLandEntries(left, right, context) {
  if (left.score !== right.score) return right.score - left.score;
  const leftPrice = acquisitionCost(left.card, context);
  const rightPrice = acquisitionCost(right.card, context);
  if (context.allowBuys) {
    const owned = Number(rightPrice === 0) - Number(leftPrice === 0);
    if (owned) return owned;
  }
  const cheapUpTo = landPriceIsFree(context) ? Number.MAX_VALUE : CHEAP_LAND_PRICE;
  const leftCheap = leftPrice <= cheapUpTo;
  const rightCheap = rightPrice <= cheapUpTo;
  if (leftCheap !== rightCheap) return Number(rightCheap) - Number(leftCheap);
  if (leftCheap) {
    const leftPopularity = strengthParts(left.card, context).popularity;
    const rightPopularity = strengthParts(right.card, context).popularity;
    if (leftPopularity !== rightPopularity) {
      if (leftPopularity == null) return 1;
      if (rightPopularity == null) return -1;
      return rightPopularity - leftPopularity;
    }
  }
  if (leftPrice !== rightPrice) {
    if (!Number.isFinite(leftPrice)) return 1;
    if (!Number.isFinite(rightPrice)) return -1;
    return leftPrice - rightPrice;
  }
  return left.card.name.localeCompare(right.card.name);
}

function tapTextKnown(card) {
  const face = card.faces?.find((value) => /\bLand\b/i.test(value.type_line ?? ''));
  const text = face ? face.oracle_text : card.oracle_text;
  return typeof text === 'string' && text.trim().length > 0;
}

function eligibleBase(card, context, { commander = false } = {}) {
  if (!card) return { ok: false, code: 'unknown-card', reason: 'card not found' };
  if (typeof card.type_line !== 'string' || !card.type_line.trim()) return { ok: false, code: 'type-unknown', reason: 'type line is unknown' };
  if (NON_DECK_TYPE.test(card.type_line)) return { ok: false, code: 'non-deck-card', reason: `type "${card.type_line}" is not a deck card` };
  if (!Array.isArray(card.color_identity)) return { ok: false, code: 'identity-unknown', reason: 'color identity is unknown' };
  const outside = card.color_identity.filter((color) => !context.identity.has(color));
  if (outside.length) return { ok: false, code: 'color-identity', reason: `outside commander identity (${outside.join('')})` };
  if (!commander && context.commanderNames.has(normalizeName(card.name))) return { ok: false, code: 'commander-card', reason: 'the commander is fixed in the command zone' };
  if (card.legalities?.commander !== 'legal') {
    return { ok: false, code: card.legalities?.commander === 'banned' ? 'banned' : 'legality', reason: `Commander legality is ${card.legalities?.commander ?? 'unknown'}` };
  }
  const excludedCard = context.excludeCards.get(normalizeName(card.name));
  if (excludedCard) return { ok: false, code: 'excluded-card', reason: excludedCard };
  const text = textOf(card);
  for (const keyword of context.avoid) {
    if (text.includes(keyword)) return { ok: false, code: 'theme-avoid', reason: `matches avoided theme "${keyword}"` };
  }
  const limitFailure = requestLimitFailure(card, context.complexity, { commander });
  if (limitFailure) return { ok: false, ...limitFailure };
  if (!isLand(card) && (typeof card.cmc !== 'number' || !Number.isFinite(card.cmc))) {
    return { ok: false, code: 'mana-value-unknown', reason: 'nonland mana value is unknown' };
  }
  if (gameChangerCap(context).total !== Infinity && gameChangerStatus(card) == null) {
    return { ok: false, code: 'game-changer-unknown', reason: 'Game Changer status is unknown under a hard cap' };
  }
  if (isLand(card) && (context.complexity.maxTappedLands != null || context.complexity.maxTappedProbability != null) && !tapTextKnown(card)) {
    return { ok: false, code: 'tapped-unknown', reason: 'land entry/tap status is unknown under a hard tapped-land cap' };
  }
  return { ok: true };
}

function completionReserve(entries, context) {
  const used = new Map();
  for (const entry of nonlandEntries(entries)) {
    const key = normalizeName(entry.card.name);
    used.set(key, (used.get(key) ?? 0) + entry.quantity);
  }
  const needed = Math.max(0, context.nonlandTarget - [...used.values()].reduce((a, b) => a + b, 0));
  if (!needed) return 0;
  if (!context.reserveCosts) {
    const costs = [];
    for (const card of context.nonlandUniverse) {
      const key = normalizeName(card.name);
      const limit = Math.min(100, copyLimit(card, context));
      const owned = acquisitionSpend({ commanders: [], main: [{ card, quantity: limit }] }, { owned: context.owned }).cards[0]?.owned_copies ?? 0;
      for (let copy = 1; copy <= limit; copy += 1) {
        const cost = copy <= owned ? 0 : budgetPrice(card);
        if (cost == null || (context.perCard != null && cost > context.perCard)) continue;
        costs.push(context.complexity.typeCounts ? { key, copy, cost, card } : { key, copy, cost });
      }
    }
    context.reserveCosts = costs.sort((a, b) => a.cost - b.cost);
  }
  if (context.typedReserve) return typedCompletionReserve(entries, context, used, needed);
  let count = 0, total = 0;
  for (const item of context.reserveCosts) {
    if (item.copy <= (used.get(item.key) ?? 0)) continue;
    total += item.cost;
    if (++count === needed) return total;
  }
  return Infinity;
}

function typedCompletionReserve(entries, context, used, needed) {
  const requests = context.complexity.typeCounts;
  const counts = countRequestedTypes(entries, requests);
  let deficit = typeDeficit(requests, counts);
  let total = 0;
  const canReserve = (item) => item.copy > (used.get(item.key) ?? 0)
    && countedTypes(item.card, requests).every((type) => (counts[type] ?? 0) < (requests[type]?.max ?? Infinity));
  const reserve = (item) => {
    used.set(item.key, item.copy);
    for (const type of countedTypes(item.card, requests)) counts[type] = (counts[type] ?? 0) + 1;
    total += item.cost;
    needed -= 1;
  };
  // Choose specific spell and creature types before their shared minimum.
  context.reserveTypeCosts ??= [
    ...Object.keys(requests).filter((type) => !COUNTED_TYPES[type] && !Object.hasOwn(CARD_KINDS, type) && requests[type]?.min > 0),
    'counterspells', 'sac-outlets', 'creatures', 'mana-rocks', 'artifacts', 'enchantments', 'planeswalkers', 'instants', 'sorceries', 'spells',
  ]
    .filter((type) => requests[type]?.min > 0)
    .map((type) => [type, context.reserveCosts.filter(({ card }) => countedTypes(card, requests).includes(type))]);
  for (const [type, costs] of context.reserveTypeCosts) {
    for (const item of costs) {
      if ((counts[type] ?? 0) >= requests[type].min || !needed) break;
      if (!canReserve(item)) continue;
      const next = typeDeficit(requests, counts, countedTypes(item.card, requests));
      if (next < deficit) {
        reserve(item);
        deficit = next;
      }
    }
  }
  if (deficit) return Infinity;
  if (!needed) return total;
  for (const item of context.reserveCosts) {
    if (canReserve(item)) reserve(item);
    if (!needed) return total;
  }
  return Infinity;
}

function noteBudgetRejection(card, context, code) {
  if (!context.budgetRejected) context.budgetRejected = new Map();
  context.budgetRejected.set(normalizeName(card.name), code);
  (context.budgetNames ??= new Map()).set(normalizeName(card.name), card.name);
}

function budgetEvidence(context, built) {
  const { evaluation } = built;
  const requested = context.perCard != null || context.totalBudget != null;
  const rejected = [...(built.budgetRejected?.values() ?? [])];
  const roleStop = built.roleStops?.length ? `; role selection stopped: ${built.roleStops.join('; ')}` : '';
  const example = [...(built.budgetRejected?.entries() ?? [])].find(([, code]) => code === 'per-card-budget' || code === 'total-budget');
  const excluded = rejected.filter((code) => code === 'per-card-budget' || code === 'total-budget').length;
  const unknownExcluded = rejected.filter((code) => code === 'price-unknown').length;
  const unknownPurchases = evaluation.spend.unknown_paid_copies ?? 0;
  if (!requested) {
    return { exercised: null, reason: 'no purchase budget was requested', excluded_candidates: 0 };
  }
  if (unknownPurchases > 0 || unknownExcluded > 0) {
    return {
      exercised: null,
      reason: unknownPurchases > 0
        ? `${unknownPurchases} paid copy/copies have no usable price; the purchase budget test is unknown`
        : `${unknownExcluded} candidate(s) had no usable purchase price; the purchase budget test is unknown`,
      excluded_candidates: excluded,
    };
  }
  if (excluded > 0) {
    return {
      exercised: true,
      reason: `the purchase budget excluded ${excluded} candidate${excluded === 1 ? '' : 's'} (for example, ${built.budgetNames?.get(example[0]) ?? example[0]} did not fit the budget)${roleStop}`,
      excluded_candidates: excluded,
    };
  }
  if (built.budgetConstrained) {
    return { exercised: true, reason: 'the total cap constrained purchases to cheaper candidates', excluded_candidates: 0 };
  }
  if (evaluation.spend.paid_copies === 0) {
    return { exercised: false, reason: `nothing needed buying${roleStop}`, excluded_candidates: 0 };
  }
  return { exercised: false, reason: `paid purchases stayed under the cap${roleStop}`, excluded_candidates: 0 };
}

function unpricedRequiredCards(spend, context) {
  const unknown = spend.cards.filter((row) => row.paid_copies > 0 && row.unit_price == null);
  const isRequired = (name) => context.commanderNames.has(normalizeName(name)) || context.keepNames.has(normalizeName(name));
  return unknown.length && unknown.every((row) => isRequired(row.name)) ? unknown : null;
}

function budgetAllows(card, context, entries) {
  if (context.perCard == null && context.totalBudget == null) return { ok: true };
  const deck = buildDeck({ entries: [...entries, { card, quantity: 1 }] }, context.commanders, context);
  const spend = acquisitionSpend(deck, { owned: context.owned });
  const row = spend.cards.find((value) => normalizeName(value.name) === normalizeName(card.name));
  if (context.perCard != null && row?.paid_copies > 0 && (row.unit_price == null || row.unit_price > context.perCard)) {
    return { ok: false, code: row.unit_price == null ? 'price-unknown' : 'per-card-budget', reason: 'paid copy exceeds the per-card cap or has no usable price' };
  }
  if (context.totalBudget != null) {
    let spent = spend.total;
    if (!spend.known) {
      if (row?.paid_copies > 0 && row.unit_price == null) return { ok: false, code: 'price-unknown', reason: 'whole-list spend has an unknown paid price' };
      if (!unpricedRequiredCards(spend, context)) return { ok: false, code: 'price-unknown', reason: 'whole-list spend has an unknown paid price' };
      spent = spend.known_subtotal;
    }
    const after = [...entries, { card, quantity: 1 }];
    const open = Math.max(0, context.nonlandTarget - nonlandEntries(after).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0));
    // #2397: a cheap land or a relaxed pick must leave enough to finish the deck; paid spells also leave the land money.
    const paid = row?.paid_copies > 0;
    let reserve = 0;
    if (context.economical) reserve = completionReserve(after, context);
    else if (paid && context.landReserve != null && (context.paceRelaxed || (isLand(card) && row.unit_price <= CHEAP_LAND_PRICE))) {
      reserve = completionReserve(after, context);
      if (reserve === Infinity) reserve = 0; // this pool cannot finish the deck at any price
    } else if (paid && !context.paceRelaxed) reserve = (context.slotReserve ?? 0) * open;
    if (paid && !isLand(card)) reserve += context.landReserve ?? 0;
    if (Math.round((spent + reserve) * 100) / 100 > context.totalBudget) return { ok: false, code: 'total-budget', reason: 'whole-list acquisition would exceed the total cap' };
  }
  return { ok: true };
}

export function ruleAllows(card, context) {
  if (!context.ruleCache.has(card)) {
    let result = { ok: true };
    if (context.bracket != null || context.noGos.length) {
      const analysis = context.timer.time('analysis', () => analyzeDeck({ commanders: [], main: [{ card, quantity: 1 }], unknown: [] }, { tags: context.tags, forgeLists: context.forgeLists, speed: false }));
      const bracket = bracketCheck(analysis, context.bracket);
      const noGos = noGoCheck(analysis, context.noGos, false);
      result = bracket.status === 'fail'
        ? { ok: false, code: 'bracket', reason: bracket.reason }
        : noGos.status === 'fail' ? { ok: false, code: 'no-go', reason: noGos.reason } : { ok: true };
      // #1901: brackets 1-3 allow at most one extra-turn card, using the same evidence as the bracket check.
      const extraEvidence = context.bracket != null && context.bracket <= 3
        ? analysis.bracket.brackets[0].rules.find(({ id }) => id === 'extra_turns')?.evidence
        : null;
      const extraTurn = extraEvidence != null
        && Math.max(extraEvidence.tagged ?? extraEvidence.seeds ?? 0, extraEvidence.forge ?? 0, extraEvidence.spellbook ?? 0) > 0;
      if (extraTurn) result.extraTurn = true;
    }
    const payoff = payoffNeed(card);
    if (payoff) result.payoff = payoff;
    context.ruleCache.set(card, result);
  }
  return context.ruleCache.get(card);
}

// A card that completes a Forge two-card combo breaks the requested bracket (#1721)
// or the two-card-combos no-go at any bracket or none (#1852).
function completesCombo(card, entries, context) {
  if (!context.forgeLists?.combos?.length) return null;
  if (!context.noGos.includes('two-card-combos') && (context.bracket == null || context.bracket >= 4)) return null;
  const names = (value) => [value.name, ...(value.faces ?? []).map((face) => face.name)].map(normalizeName);
  const own = new Set(names(card));
  const combos = [...own].flatMap((name) => combosByCard(context.forgeLists.combos).get(name) ?? []);
  if (!combos.length) return null;
  const deck = new Set([...context.commanderEntries, ...entries].flatMap((entry) => names(entry.card)));
  return combos.find((combo) => combo.cards.every((name) => own.has(normalizeName(name)) || deck.has(normalizeName(name)))) ?? null;
}

function acquisitionCost(card, context) {
  if (!card) return Infinity;
  if (context.costCache.has(card)) return context.costCache.get(card);
  const spend = acquisitionSpend({ commanders: [], main: [{ card, quantity: 1 }] }, { owned: context.owned });
  const cost = spend.known ? spend.total : Infinity;
  context.costCache.set(card, cost);
  return cost;
}

// a theme deck still needs ~10 ramp, ~10 draw, ~10 interaction and threats, so preferred-theme cards take at most 40% of nonland slots (#1702), or the share the commander's own lists give them (#2384)
const PREFERRED_THEME_SHARE = 0.4;
// #2157: real decks for a creature type hold about half of it.
const CREATURE_TYPE_THEME_SHARE = 0.5;
// #2207: affected multi-type decks keep at most seven main-deck every-type copies.
const EVERY_TYPE_MAIN_DECK_CAP = 7;
// #1893: fill and swaps stop adding a role's cards once it is this far over its floor.
const ROLE_SURPLUS = 2;
const SWEEPER_LIMIT = 3;
const BRACKET_FLOOR_GAME_CHANGERS = 4; // analysis.mjs rates 4+ Game Changers as bracket 4 (#1691)

const PAYOFF_SPELLS = /whenever you (?:cast|copy)(?: or (?:cast|copy))? an? instant (?:or|and) sorcery|\bmagecraft\b/i;
const PAYOFF_ENCHANTMENTS = /whenever you cast an enchantment spell|\bconstellation\b|for each enchantment you control|number of enchantments you control|whenever (?:this creature or )?an(?:other)? enchantment you control enters/i;

// #2106: skip reward cards without support; the four new limits are the lowest support seen in 599 real decks that run such a card (#2190).
const PAYOFF_SUPPORT = {
  // First: Unbound Flourishing also matches the spells wording, and the first match wins.
  'x costs': {
    limit: 31,
    label: 'cards with {X} in a cost',
    wording: /whenever you cast a (?:permanent )?spell with (?:a mana cost that contains )?\{X\}/i,
    supports: (card) => {
      const front = frontFaceFacts(card);
      return front.mana_cost.includes('{X}') || /\{X\}[^.\n]*:/.test(stripReminderText(front.oracle_text));
    },
  },
  spells: {
    limit: 23,
    label: 'instants and sorceries',
    wording: PAYOFF_SPELLS,
    supports: (card) => /\b(?:Instant|Sorcery)\b/.test(String(card.type_line ?? '')),
  },
  enchantments: {
    limit: 14,
    label: 'enchantments',
    wording: PAYOFF_ENCHANTMENTS,
    supports: (card) => /\bEnchantment\b/.test(String(card.type_line ?? '')),
  },
  equipment: {
    limit: 15,
    label: 'Equipment cards',
    wording: /equip cost of the first equip ability/i,
    supports: (card) => {
      const front = frontFaceFacts(card);
      return /\bEquipment\b/i.test(front.type_line) || /Equipment [^.\n]*token/i.test(stripReminderText(front.oracle_text));
    },
  },
  'legendary creatures': {
    limit: 24,
    label: 'legendary creatures',
    wording: /for each other legendary creature you control/i,
    supports: (card) => {
      const type = frontFaceFacts(card).type_line;
      return /\bLegendary\b/i.test(type) && /\bCreature\b/i.test(type);
    },
  },
  zombies: {
    limit: 17,
    label: 'Zombies',
    wording: /rather than pay the mana cost for Zombie/i,
    supports: (card) => {
      const front = frontFaceFacts(card);
      return (/\bZombie\b/i.test(front.type_line) && /\bCreature\b/i.test(front.type_line))
        || /\bchangeling\b|every creature type/i.test(stripReminderText(front.oracle_text));
    },
  },
  // #2419: the limits of these two are the lowest 5% among 452 real decks.
  'Equipment, Auras and Vehicles': {
    limit: 13,
    concept: 'equipment',
    label: 'Equipment, Auras and Vehicles',
    wording: /whenever you cast an Aura, Equipment|whenever an(?:other)? Equipment (?:you control )?enters|for each Aura and Equipment you control|number of (?:Auras and )?Equipment|any number of Equipment|\bEquipment spells you cast cost|Equipment you control have equip/i,
    supports: (card) => {
      const front = frontFaceFacts(card);
      return /\b(?:Equipment|Aura|Vehicle)\b/.test(front.type_line) || /create[^.\n]*Equipment[^.\n]*token/i.test(stripReminderText(front.oracle_text));
    },
  },
  'small creatures': {
    limit: 19,
    label: 'creatures with power 2 or less',
    wording: /creatures? (?:you control )?with (?:base )?power [123] or less (?:you control )?enters?/i,
    supports: (card) => {
      const front = frontFaceFacts(card);
      return (/\bCreature\b/.test(front.type_line) && Number(card.power ?? card.faces?.[0]?.power) <= 2)
        || /create[^.\n]*creature tokens?/i.test(stripReminderText(front.oracle_text));
    },
  },
};

export function payoffNeed(card) {
  if (!card || isLand(card)) return null;
  const text = stripReminderText(frontFaceFacts(card).oracle_text);
  for (const [need, { wording }] of Object.entries(PAYOFF_SUPPORT)) {
    if (wording.test(text)) return need;
  }
  return null;
}

function payoffExempt(card, context, need) {
  const name = normalizeName(card.name);
  return context.funNames.has(name) || context.keepNames.has(name)
    || (!context.writtenEntries.length && (context.inclusion?.get(name) ?? 0) > 0)
    || requestedThemeCard(context)(card)
    || context.payoffConcepts.has(PAYOFF_SUPPORT[need].concept ?? need);
}

function payoffSupport(card, entries, context, need) {
  return [...context.commanderEntries, ...entries].reduce((sum, entry) => (
    sum + (entry.card !== card && !isLand(entry.card) && PAYOFF_SUPPORT[need].supports(entry.card) ? entry.quantity ?? 1 : 0)
  ), 0);
}

function holdsUnsupportedReward(entries, context) {
  return entries.some(({ card, fixed }) => {
    const need = fixed ? null : payoffNeed(card);
    return need && !payoffExempt(card, context, need) && payoffSupport(card, entries, context, need) < PAYOFF_SUPPORT[need].limit;
  });
}

function gameChangerCap(context) {
  const caps = bracketCaps(context.bracket);
  return {
    total: Math.min(context.complexity.maxGameChangers ?? Infinity, caps.total),
    permanent: caps.permanent,
  };
}

function bracketGameChangerFloor(context) {
  return context.bracket != null && context.bracket >= 4
    && gameChangerCap(context).total >= BRACKET_FLOOR_GAME_CHANGERS
    ? BRACKET_FLOOR_GAME_CHANGERS : 0;
}

function gameChangers(entries, context) {
  return [...context.commanderEntries, ...entries]
    .filter((entry) => gameChangerStatus(entry.card) === true)
    .reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
}

// Selection seeds are explicit requested themes, else every automatic seed under one shared cap.
function selectionThemeSeeds(context) {
  const requested = context.themeSeeds.filter((seed) => seed.requested);
  if (requested.length) return requested;
  return context.themeSeeds.filter((seed) => seed.automatic === true);
}

function onPreferredTheme(context) {
  const selectionSeeds = selectionThemeSeeds(context);
  return (card) => selectionSeeds.some((seed) => seed.matches.has(normalizeName(card.name)));
}

function requestedThemeCard(context) {
  if (!context.themeRequested) return () => false;
  return onPreferredTheme(context);
}

function addsRoleSurplus(card, before, after, context) {
  if (requestedThemeCard(context)(card)) return false;
  const beforeCounts = roleCounts([...context.commanderEntries, ...before], context);
  const afterCounts = roleCounts([...context.commanderEntries, ...after], context);
  return ROLES.some((role) => afterCounts[role] > roleSurplusLimit(role, context) && afterCounts[role] > beforeCounts[role]);
}

// #2083: real decks hold about three board wipes; Scryfall's tag also counts wipes the kit's own role misses.
function addsSweeperSurplus(card, before, after, context) {
  if (!context.sweepers.has(card.oracle_id) || requestedThemeCard(context)(card)) return false;
  const count = (entries) => [...context.commanderEntries, ...entries]
    .reduce((sum, entry) => sum + (context.sweepers.has(entry.card.oracle_id) ? entry.quantity ?? 1 : 0), 0);
  const limit = Math.max(SWEEPER_LIMIT, context.complexity.roleCounts?.wipes?.min ?? 0);
  return count(after) > Math.max(limit, count(before));
}

function preferredThemeCap(context, nonlandTarget) {
  const seeds = selectionThemeSeeds(context);
  if (!seeds.length) return null;
  const base = Math.floor(context.preferredThemeShare * nonlandTarget);
  const typeCounts = context.complexity.typeCounts ?? {};
  const askedMinimum = seeds
    .filter((seed) => seed.requested && seed.creatureType)
    .reduce((largest, seed) => Math.max(largest, typeCounts[normalizeName(seed.term)]?.min ?? 0), 0);
  return askedMinimum > 0 ? Math.max(base, askedMinimum + 4) : base;
}

function preferredThemeCount(entries, context) {
  const onTheme = onPreferredTheme(context);
  return nonlandEntries(entries)
    .filter((entry) => onTheme(entry.card))
    .reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
}

function overPreferredThemeCap(entries, context) {
  const cap = preferredThemeCap(context, context.nonlandTarget);
  return cap != null && preferredThemeCount(entries, context) > cap;
}

function requestedPayoffSeeds(context) {
  return context.themeSeeds.filter((seed) => seed.requested && seed.payoffs?.size);
}

function payoffThemeCount(entries, seed) {
  return nonlandEntries(entries)
    .filter((entry) => seed.payoffs.has(normalizeName(entry.card.name)))
    .reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
}

function payoffThemeCap(seed, context) {
  return Math.max(PAYOFF_THEME_CAP, Math.floor((seed.payoffShare ?? 0) * context.nonlandTarget));
}

function reachesPayoffThemeCap(entries, card, context) {
  const name = normalizeName(card.name);
  return requestedPayoffSeeds(context).some((seed) => seed.payoffs.has(name)
    && payoffThemeCount(entries, seed) >= payoffThemeCap(seed, context));
}

function belowRequestedPayoffCap(card, entries, context) {
  const name = normalizeName(card.name);
  return requestedPayoffSeeds(context).some((seed) => seed.payoffs.has(name)
    && payoffThemeCount(entries, seed) < payoffThemeCap(seed, context));
}

function raisesPayoffThemeCap(entries, nextEntries, context) {
  return requestedPayoffSeeds(context).some((seed) => {
    const next = payoffThemeCount(nextEntries, seed);
    return next > payoffThemeCap(seed, context) && next > payoffThemeCount(entries, seed);
  });
}

function dropsPayoffThemeFloor(entries, nextEntries, context) {
  return requestedPayoffSeeds(context).some((seed) => {
    const next = payoffThemeCount(nextEntries, seed);
    return next < PAYOFF_THEME_FLOOR && next < payoffThemeCount(entries, seed);
  });
}

function swapRepairsPayoffFloor(current, evaluation) {
  const before = new Set(current.hard.failures.map((entry) => entry.code));
  const after = new Set(evaluation.hard.failures.map((entry) => entry.code));
  // Only legality, budget and bracket repairs may leave the reward limits.
  return [...before].some((code) => !after.has(code)
    && !/^(?:complexity-|count$|keep-missing$|pool(?:-|$)|no-go(?:-|$)|theme-|game-changer-|permanent-fast-mana-|candidate-bound$)/.test(code));
}

export function candidateComparator(context, profile, candidates, role = null) {
  // The curve changes between picks, so scores are only shared within one sort.
  const scores = new Map();
  const cap = context.complexity.maxNonlandAverageMv ?? context.manaLimit;
  const normalMaxPickMv = cap * (context.curveCount + 1) - context.curveSum;
  const fitsLimit = (card, limit) => Number.isFinite(card.cmc) && card.cmc <= limit;
  const requestedConceptTheme = context.themeSeeds.some((seed) => seed.requested && seed.payoffs?.size);
  const maxPickMv = requestedConceptTheme
    && !candidates.some((card) => fitsLimit(card, normalMaxPickMv))
    ? cap : normalMaxPickMv;
  const onTheme = onPreferredTheme(context);
  const fitsThemeCurve = (card) => fitsLimit(card, maxPickMv) && onTheme(card);
  const curveConstrained = role == null && selectionThemeSeeds(context).length > 0
    && candidates.some(fitsThemeCurve)
    && candidates.some((card) => card.cmc > maxPickMv && onTheme(card));
  const fitsCurve = (card) => fitsLimit(card, maxPickMv);
  // Near the nonland-average cap, prefer picks that keep the deck under it (#1717).
  const curveTight = candidates.some(fitsCurve) && candidates.some((card) => !fitsCurve(card));
  const floorGameChangers = bracketGameChangerFloor(context);
  const wantGameChangers = floorGameChangers > 0 && (context.gameChangerCount ?? 0) < floorGameChangers;
  const scoreFor = (card) => {
    let score = scores.get(card);
    if (!score) {
      score = { ...candidateScore(card, context, profile, { role }), cost: acquisitionCost(card, context), name: normalizeName(card.name) };
      scores.set(card, score);
    }
    return score;
  };
  const preferred = (card) => role === 'ramp'
    ? Number(/\bArtifact\b/i.test(card.type_line ?? '') && card.cmc <= 2)
    : role === 'removal' ? Number(/\bInstant\b|\bSorcery\b/i.test(card.type_line ?? '')) : 0;
  // Real decks nearly always play it, but theme and price order left it out of some of ours (#2351).
  const solRing = (card) => Number(role === 'ramp' && scoreFor(card).name === 'sol ring');
  // Requested and automatic (Defender, Aura) themes are capped, so only an uncapped tribe guess yields to strength (#1908).
  const guessedTheme = role == null && selectionThemeSeeds(context).length === 0;
  return (left, right) => {
    const solRingFirst = solRing(right) - solRing(left);
    if (solRingFirst) return solRingFirst;
    if (curveConstrained) {
      const leftFun = scoreFor(left).fun;
      const rightFun = scoreFor(right).fun;
      if (leftFun !== rightFun) return Number(rightFun) - Number(leftFun);
      if (!leftFun) {
        const leftFits = fitsThemeCurve(left);
        const rightFits = fitsThemeCurve(right);
        if (leftFits !== rightFits) return Number(rightFits) - Number(leftFits);
        if (leftFits && left.cmc !== right.cmc) return left.cmc - right.cmc;
      }
    }
    if (curveTight) {
      const leftFits = fitsCurve(left);
      const rightFits = fitsCurve(right);
      if (leftFits !== rightFits) return Number(rightFits) - Number(leftFits);
    }
    if (wantGameChangers && (gameChangerStatus(left) === true) !== (gameChangerStatus(right) === true)) return Number(gameChangerStatus(right) === true) - Number(gameChangerStatus(left) === true);
    if (role && profile.id === 'B') {
      const difference = preferred(right) - preferred(left);
      if (difference) return difference;
    }
    const a = scoreFor(left);
    const b = scoreFor(right);
    // #1899: when buying is allowed, an owned card goes before an unowned one of the same strength band.
    const ownedFirst = context.allowBuys ? Number(b.cost === 0) - Number(a.cost === 0) : 0;
    // Fit ranks first; price only breaks exact ties so a tight cap finishes cheapest-first.
    if (a.fun !== b.fun) return Number(b.fun) - Number(a.fun);
    const band = (value) => Math.round(value / STRENGTH_BAND);
    const mechanicBonus = (name) => (context.cardTypeNames?.has(name) ? CARD_TYPE_BONUS
      : context.mechanicNames.has(name) ? MECHANIC_BONUS : 0);
    const themeBand = (score) => band(score.strength + (score.theme > 0 ? ROLE_THEME_BONUS
      : guessedTheme && context.mechanicOpen ? mechanicBonus(score.name) : 0));
    if (role != null || guessedTheme) {
      const leftBand = themeBand(a);
      const rightBand = themeBand(b);
      if (leftBand !== rightBand) return rightBand - leftBand;
      if (role != null && ownedFirst) return ownedFirst;
    }
    if (a.theme !== b.theme) return b.theme - a.theme;
    if (band(a.strength) !== band(b.strength)) return band(b.strength) - band(a.strength);
    if (role == null && ownedFirst) return ownedFirst;
    const fit = (value) => Math.round((value.score - value.tie * 0.001) * 1e6);
    const leftFit = fit(a);
    const rightFit = fit(b);
    if (leftFit !== rightFit) return rightFit - leftFit;
    const leftCost = Number.isFinite(a.cost) ? a.cost : Infinity;
    const rightCost = Number.isFinite(b.cost) ? b.cost : Infinity;
    if (leftCost !== rightCost) return leftCost - rightCost;
    if (a.tie !== b.tie) return b.tie - a.tie;
    return left.name.localeCompare(right.name);
  };
}

function copyLimit(card, context) {
  if (context.strictOwnedPool && context.pool && isSuppliedBasic(card)) return collectionQuantity(context.pool, card);
  if (context.pool && !context.allowBuys) return Math.min(singletonLimit(card), collectionQuantity(context.pool, card));
  return singletonLimit(card);
}

function everyTypeMainDeckCopies(entries) {
  return entries.reduce((sum, entry) => sum + (hasEveryCreatureType(entry.card) ? (entry.quantity ?? 1) : 0), 0);
}

function everyTypeAtCap(context, entries) {
  return context.everyTypeCap != null && everyTypeMainDeckCopies(entries) >= context.everyTypeCap;
}

function availableForThemeCount(card, context) {
  if (!isSuppliedBasic(card) && context.pool && !context.allowBuys && collectionQuantity(context.pool, card) <= 0) return false;
  if (context.perCard == null && context.totalBudget == null) return true;
  const spend = acquisitionSpend({ commanders: [], main: [{ card, quantity: 1 }] }, { owned: context.owned });
  const row = spend.cards.find((value) => normalizeName(value.name) === normalizeName(card.name));
  if (context.perCard != null && row?.paid_copies > 0 && (row.unit_price == null || row.unit_price > context.perCard)) return false;
  if (context.totalBudget != null) {
    if (row?.paid_copies > 0 && row.unit_price == null) return false;
    if (spend.known && spend.total > context.totalBudget) return false;
  }
  return true;
}

function canAdd(card, context, state) {
  if (context.candidateChecks >= context.maxCandidateChecks) {
    context.candidateLimitHit = true;
    context.searchCandidateTruncated = true;
    return { ok: false, code: 'candidate-bound', reason: 'candidate search limit reached; remaining choices were not checked' };
  }
  context.candidateChecks += 1;
  context.totalCandidateChecks += 1;
  const entries = state.entries;
  const base = eligibleBase(card, context);
  if (!base.ok) return base;
  if (!context.includeUnreleased && card.unreleased === true) {
    return { ok: false, code: 'unreleased', reason: 'no printing has been released yet; pass --include-unreleased to keep it' };
  }
  if (!isSuppliedBasic(card) && context.pool && collectionQuantity(context.pool, card) <= 0 && !context.allowBuys) {
    return { ok: false, code: 'pool', reason: 'not in the supplied collection' };
  }
  const existing = entries.filter((entry) => normalizeName(entry.card.name) === normalizeName(card.name)).reduce((sum, entry) => sum + entry.quantity, 0);
  if ((!isSuppliedBasic(card) || (context.strictOwnedPool && context.pool)) && existing + 1 > copyLimit(card, context)) {
    return { ok: false, code: 'copy-limit', reason: 'no finite owned copy remains' };
  }
  const rules = ruleAllows(card, context);
  if (!rules.ok) return rules;
  const amountRefusal = requestedMaxRefusal(card, context, state);
  if (amountRefusal) return amountRefusal;
  if (context.bracket != null && context.bracket <= 3 && rules.extraTurn
    && [...context.commanderEntries, ...entries].some((entry) => ruleAllows(entry.card, context).extraTurn)) {
    return { ok: false, code: 'bracket', reason: 'a second extra-turn card is outside brackets 1-3' };
  }
  // #2106/#2190: real decks rarely run a reward without enough support for it.
  const need = rules.payoff;
  if (need && !payoffExempt(card, context, need)) {
    // #2419: the expected deck shows the support that is still to come.
    const count = Math.max(payoffSupport(card, entries, context, need), payoffSupport(card, context.expectedEntries, context, need));
    if (count < PAYOFF_SUPPORT[need].limit) {
      return { ok: false, code: 'payoff-support', reason: `rewards ${PAYOFF_SUPPORT[need].label}, and the deck holds only ${count}` };
    }
  }
  const combo = completesCombo(card, entries, context);
  if (combo) {
    const pair = `completes ${combo.category} two-card combo ${combo.cards.join(' + ')}`;
    return context.bracket == null || context.bracket >= 4
      ? { ok: false, code: 'no-go', reason: `${pair} the request ruled out` }
      : { ok: false, code: 'bracket', reason: pair };
  }
  const caps = gameChangerCap(context);
  if (caps.total !== Infinity && gameChangerStatus(card) == null) {
    return { ok: false, code: 'game-changer-unknown', reason: 'Game Changer status is unknown under a hard cap' };
  }
  const all = [...context.commanderEntries, ...entries, { card, quantity: 1 }];
  if (caps.total !== Infinity && all.filter((entry) => gameChangerStatus(entry.card) === true).reduce((sum, entry) => sum + entry.quantity, 0) > caps.total) {
    return { ok: false, code: 'game-changer-cap', reason: `aggregate Game Changer count exceeds ${caps.total}` };
  }
  if (caps.permanent !== Infinity && all.filter((entry) => isPermanentFastMana(entry.card)).reduce((sum, entry) => sum + entry.quantity, 0) > caps.permanent) {
    return { ok: false, code: 'permanent-fast-mana-cap', reason: `Permanent Fast Mana count exceeds ${caps.permanent}` };
  }
  if (isLand(card)) {
    const lands = [...entries, { card, quantity: 1 }].filter((entry) => isLand(entry.card));
    const support = landSupportFor([...entries, { card, quantity: 1 }], context, unknownCardCount(state), { basicsToCome: true });
    const tapped = lands.filter((entry) => ['always', 'fetch'].includes(classifyLand(entry.card, support))).reduce((sum, entry) => sum + entry.quantity, 0);
    const landTarget = context.landTarget ?? context.landMin;
    if (tapped > Math.min(PRECON.tappedAlwaysFetch, context.complexity.maxTappedLands ?? Infinity) || (tappedProbability(Math.max(landTarget, lands.reduce((sum, entry) => sum + entry.quantity, 0)), tapped) ?? 0) > Math.min(PRECON.tappedFirstThree, context.complexity.maxTappedProbability ?? 1)) return { ok: false, code: 'complexity-tapped', reason: 'tapped-land allowance exhausted' };
  }
  const budget = budgetAllows(card, context, entries);
  if (!budget.ok) {
    noteBudgetRejection(card, context, budget.code);
    return budget;
  }
  if (hasEveryCreatureType(card) && everyTypeAtCap(context, entries)) {
    return { ok: false, code: 'every-type-cap', reason: `main deck already has ${context.everyTypeCap} every-creature-type copies` };
  }
  return { ok: true };
}

function addCard(state, card, quantity = 1) {
  const existing = state.entries.find((entry) => !entry.fixed && normalizeName(entry.card.name) === normalizeName(card.name));
  if (existing) existing.quantity += quantity;
  else state.entries.push({ card, quantity });
}

function removeCard(state, card) {
  const name = normalizeName(card.name);
  const index = state.entries.findIndex((entry) => !entry.fixed && normalizeName(entry.card.name) === name);
  if (index === -1) return false;
  state.entries[index].quantity -= 1;
  if (state.entries[index].quantity <= 0) state.entries.splice(index, 1);
  return true;
}

function buildDeck(state, commanders, context) {
  return {
    commanders: (context?.commanderEntries ?? commanders.map((card) => ({ card, quantity: 1, section: 'commander' }))).map((entry) => ({ ...entry })),
    main: state.entries.map(({ fixed, ...entry }) => ({ ...entry })),
    excluded: (state.excluded ?? []).map((entry) => ({ ...entry })),
    excludedUnknown: (state.excludedUnknown ?? []).map((entry) => ({ ...entry })),
    unknown: (state.unknown ?? []).map((entry) => ({ ...entry })),
  };
}

function cardReference(card, quantity = 1) {
  return {
    name: card.name,
    quantity,
    type_line: card.type_line ?? null,
    mana_value: typeof card.cmc === 'number' ? card.cmc : null,
    price_usd: budgetPrice(card),
  };
}

function deckEntries(deck) {
  return [...deck.commanders, ...deck.main];
}

function totalCards(deck) {
  return [...deckEntries(deck), ...(deck.unknown ?? [])].reduce((total, entry) => total + (entry.quantity ?? 1), 0);
}

export function nonlandDifference(left, right) {
  const quantities = (deck) => {
    const counts = new Map();
    for (const entry of deck.main.filter((value) => !isLand(value.card))) {
      const name = normalizeName(entry.card.name);
      counts.set(name, (counts.get(name) ?? 0) + entry.quantity);
    }
    return counts;
  };
  const a = quantities(left);
  const b = quantities(right);
  let removed = 0;
  let added = 0;
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const difference = (a.get(name) ?? 0) - (b.get(name) ?? 0);
    removed += Math.max(0, difference);
    added += Math.max(0, -difference);
  }
  return Math.max(removed, added);
}

// #350: one offline freshness report per build run. The commander's first
// printing, the card-data snapshot and the reference data each keep their own
// date and source. A missing or unusable date stays null (unknown), never 0 and
// never "current"; missing reference data stays unknown, never an empty count.
function dateTime(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function knownDate(value) {
  return dateTime(value) == null ? null : value;
}

function ageDays(value, now) {
  const time = dateTime(value);
  const current = now instanceof Date ? now.getTime() : Number(now);
  if (time == null || !Number.isFinite(current)) return null;
  return Math.floor((current - time) / 86400000);
}

export function buildFreshness({ commanders = [], cardDataMeta = null, refs = null, now = Date.now() } = {}) {
  const commanderRows = commanders.map((card) => {
    const firstReleased = knownDate(card?.first_released);
    return {
      name: card?.name ?? null,
      first_released: firstReleased,
      age_days: ageDays(firstReleased, now),
      source: 'Scryfall card data first_released',
    };
  });
  const updatedAt = knownDate(cardDataMeta?.updated_at);
  const fetchedAt = knownDate(cardDataMeta?.fetched_at);
  const snapshot = updatedAt ?? fetchedAt;
  const dateField = updatedAt ? 'updated_at' : fetchedAt ? 'fetched_at' : null;
  const coverage = referenceCoverage(refs, commanders.map((card) => card?.name).filter(Boolean));
  const refsSnapshot = knownDate(coverage.fetched_at);
  return {
    commanders: commanderRows,
    card_data: {
      snapshot,
      date_field: dateField,
      age_days: ageDays(snapshot, now),
      source: 'data/meta.json',
    },
    references: {
      known: coverage.known,
      count: coverage.known ? coverage.count : null,
      sources: coverage.known ? coverage.sources : null,
      snapshot: refsSnapshot,
      age_days: ageDays(refsSnapshot, now),
      source: 'data/refs.json',
    },
  };
}

function themeScore(deck, context) {
  // #443: automatic terms may guide construction, but a request that named no
  // theme has no theme evidence to score. An empty plan is also no theme.
  if (!context.themeRequested) return { known: false, value: null };
  let value = 0;
  for (const entry of deck.main) {
    const bucket = context.bucketByCard.get(normalizeName(entry.card.name));
    if (bucket) value += 1;
    value += themeMatchCount(entry.card, context) * 0.25;
  }
  return { known: true, value, source: context.plan ? 'theme plan buckets + theme seeds' : 'theme seeds' };
}

function funScore(deck, context) {
  if (!context.funNames.size) return { known: false, value: null };
  let value = 0;
  for (const entry of deck.main) if (context.funNames.has(normalizeName(entry.card.name))) value += 1;
  return { known: true, value, source: 'explicit request fun cards' };
}

function strengthProxy(deck, context) {
  const entries = deck.main.filter((entry) => !isLand(entry.card));
  const total = entries.reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
  const value = total ? entries.reduce((sum, entry) => sum + strengthParts(entry.card, context).strength * (entry.quantity ?? 1), 0) / total : 0;
  const known = entries.some((entry) => {
    const parts = strengthParts(entry.card, context);
    return parts.popularity != null || parts.inclusion != null;
  });
  return { known: total > 0 && known, value: total > 0 && known ? value : null, proxy: true,
    note: 'Popularity and reference inclusion are proxies; actual strength is unknown.' };
}

function scoreDeck(deck, analysis, context) {
  return {
    fun: funScore(deck, context),
    social: assessSocialPolicy(analysis, context.socialPolicy, { combosKnown: false }),
    theme: themeScore(deck, context),
    strength: strengthProxy(deck, context),
    consistency: consistencyScore(analysis),
  };
}

function shortfall(code, message, extra = {}) {
  return { code, message, ...extra };
}

function evaluateDeck(deck, context) {
  return context.timer.time('analysis', () => evaluateDeckInner(deck, context));
}

// #2052: only the deck's own cards are looked up; preparing every reviewed name for each card took a quarter of a build.
function reviewForDeck(deck, context) {
  if (!context.review?.cards || typeof context.review.cards !== 'object') return context.review;
  const names = [...selectedNames({ entries: deckEntries(deck) })].filter((name) => context.reviewByName.has(name));
  return { ...context.review, cards: Object.fromEntries(names.map((name) => [name, context.reviewByName.get(name)])) };
}

// #2345: the final check judges land and role requests by the requested numbers.
function applyRequestedLimits(analysis, { minLands, maxLands, roleCounts } = {}) {
  const roleAmounts = roleCounts && typeof roleCounts === 'object' ? roleCounts : {};
  const landRequested = minLands != null || maxLands != null;
  const roleRequested = ROLES.some((role) => roleAmounts[role] != null);
  if (!landRequested && !roleRequested) return analysis;
  const { precon } = analysis;
  let changed = false;
  const metrics = precon.metrics.map((metric) => {
    if (metric.key === 'lands' && landRequested
      && analysis.lands >= (minLands ?? 0) && analysis.lands <= (maxLands ?? 100)) {
      changed = true;
      return { ...metric, pass: true, status: 'pass', note: 'requested' };
    }
    const request = ROLES.includes(metric.key) ? roleAmounts[metric.key] : null;
    if (!request || (request.min == null && request.max == null)) return metric;
    const actual = metric.value;
    const pass = (request.min == null || actual >= request.min) && (request.max == null || actual <= request.max);
    changed = true;
    return {
      ...metric,
      target: requestedAmountTarget(request),
      pass,
      status: pass ? 'pass' : 'fail',
      ...(pass ? { note: 'requested' } : {}),
    };
  });
  if (!changed) return analysis;
  const failing = metrics.filter((metric) => metric.status === 'fail').map((metric) => metric.label);
  const status = failing.length ? 'fail' : precon.unknown.length ? 'unknown' : precon.unreviewed.length ? 'unreviewed' : 'pass';
  return { ...analysis, precon: { ...precon, metrics, failing, status } };
}

function evaluateDeckInner(deck, context) {
  context.evaluations += 1;
  const validation = validateDeck(deck);
  const baseline = analyzeDeck(deck, {
    review: reviewForDeck(deck, context),
    plan: deckThemeDocument(context.theme, deck),
    tags: context.tags,
    forgeLists: context.forgeLists,
    combos: null,
    spellbook: null,
    cedhSignal: context.cedhSignal,
    speed: false, // #1019: final lists get the real speed in finalizeBuildEvidence
    manaLimit: context.manaLimit,
  });
  const analysis = applyRequestedLimits(baseline, context.complexity);
  const requestedLands = (context.complexity.minLands != null || context.complexity.maxLands != null)
    && analysis.lands >= (context.complexity.minLands ?? 0) && analysis.lands <= (context.complexity.maxLands ?? 100)
    && baseline.precon.failing.includes('lands');
  const total = totalCards(deck);
  const failures = [];
  const unknown = [];
  if (total !== 100) failures.push(shortfall('count', `the list has ${total} cards; Commander needs exactly 100 including the commander`, { needed: 100, actual: total }));
  if (validation.failed > 0) {
    const detail = validation.checks.filter((check) => check.status === 'fail').map((check) => check.label).join('; ');
    failures.push(shortfall('legality', `shared validation failed: ${detail}`));
  }
  if (validation.unknown > 0) {
    const detail = validation.checks.filter((check) => check.status === 'unknown').map((check) => check.label).join('; ');
    failures.push(shortfall('legality-unknown', `shared validation is unknown: ${detail}`));
  }
  const names = selectedNames({ entries: deckEntries(deck) });
  for (const keep of context.keepNames) {
    if (!names.has(keep)) failures.push(shortfall('keep-missing', `required keep card is missing: ${keep}`));
  }
  let pool = null;
  if (context.pool) {
    const poolDeck = context.allowBuys ? { ...deck, commanders: [], main: [] } : deck;
    pool = validatePool([poolDeck], context.pool);
    if (pool.check.status === 'fail') failures.push(shortfall('pool', pool.check.detail));
    else if (pool.check.status === 'unknown') unknown.push(shortfall('pool-unknown', pool.check.detail));
    if (context.strictOwnedPool && pool.basicsToSupply.length) {
      failures.push(shortfall('pool-basics', pool.basicsToSupply.map(({ name, quantity }) => `${name}: ${quantity} more owned copies needed`).join(', ')));
    }
  }
  const spend = acquisitionSpend(deck, { owned: context.owned });
  if (context.perCard != null) {
    for (const row of spend.cards) {
      if (row.paid_copies > 0 && (row.unit_price == null || row.unit_price > context.perCard)) {
        failures.push(shortfall(row.unit_price == null ? 'price-unknown' : 'per-card-budget', `${row.name}: paid ${row.paid_copies} copy/copies with ${row.unit_price == null ? 'unknown price' : `price $${row.unit_price.toFixed(2)}`} under the $${context.perCard.toFixed(2)} per-card cap`));
      }
    }
  }
  if (context.totalBudget != null) {
    if (!spend.known) {
      const unpricedRequired = unpricedRequiredCards(spend, context);
      if (!unpricedRequired) failures.push(shortfall('price-unknown', 'whole-list spend is unknown because a paid copy has no usable price; unknown never counts as zero', { unknown_paid_copies: spend.unknown_paid_copies }));
      else if (spend.known_subtotal > context.totalBudget) failures.push(shortfall('total-budget', `known whole-list spend $${spend.known_subtotal.toFixed(2)} exceeds $${context.totalBudget.toFixed(2)}`, { needed: context.totalBudget, actual: spend.known_subtotal }));
      else {
        const names = unpricedRequired.map((row) => row.name).join(', ');
        const label = unpricedRequired.every((row) => context.commanderNames.has(normalizeName(row.name))) ? 'commander' : 'required card';
        unknown.push(shortfall('price-unknown-required', `known spend $${spend.known_subtotal.toFixed(2)} of $${context.totalBudget.toFixed(2)}; ${label} price unknown: ${names}`, { known_spend: spend.known_subtotal, budget: context.totalBudget, unknown_cards: unpricedRequired.map((row) => row.name) }));
      }
    } else if (spend.total > context.totalBudget) failures.push(shortfall('total-budget', `known whole-list spend $${spend.total.toFixed(2)} exceeds $${context.totalBudget.toFixed(2)}`, { needed: context.totalBudget, actual: spend.total }));
  }
  for (const entry of deckEntries(deck)) {
    const allowed = eligibleBase(entry.card, context, { commander: deck.commanders.includes(entry) });
    if (!allowed.ok) failures.push(shortfall(allowed.code, `${entry.card.name}: ${allowed.reason}`));
  }
  if (!spend.known && context.totalBudget == null && context.perCard == null) unknown.push(shortfall('price-unknown', 'paid copies have unknown prices; acquisition spend is unknown'));
  const complexity = context.complexity;
  if (complexity.minLands != null && analysis.lands < complexity.minLands) failures.push(shortfall('complexity-lands', `${analysis.lands} lands is below the explicit minimum ${complexity.minLands}`, { needed: complexity.minLands, actual: analysis.lands }));
  if (complexity.maxLands != null && analysis.lands > complexity.maxLands) failures.push(shortfall('complexity-lands', `${analysis.lands} lands exceeds the explicit maximum ${complexity.maxLands}`, { needed: complexity.maxLands, actual: analysis.lands }));
  if (complexity.maxTappedLands != null) {
    const tapped = analysis.tapped.always + analysis.tapped.fetch;
    if (tapped > complexity.maxTappedLands) failures.push(shortfall('complexity-tapped', `${tapped} tapped/fetch lands exceeds the explicit maximum ${complexity.maxTappedLands}`, { needed: complexity.maxTappedLands, actual: tapped }));
  }
  if (complexity.maxTappedProbability != null) {
    if (analysis.tapped.probability == null) failures.push(shortfall('complexity-tapped-unknown', 'tapped-land probability is unknown under a hard cap'));
    else if (analysis.tapped.probability > complexity.maxTappedProbability) failures.push(shortfall('complexity-tapped', `tapped-land probability ${(analysis.tapped.probability * 100).toFixed(1)}% exceeds ${(complexity.maxTappedProbability * 100).toFixed(1)}%`));
  }
  if (complexity.maxNonlandAverageMv != null) {
    if (analysis.nonlandAverageMv == null || analysis.nonlandMvUnknown > 0) failures.push(shortfall('complexity-curve-unknown', 'nonland average mana value is unknown under a hard cap'));
    else if (analysis.nonlandAverageMv > complexity.maxNonlandAverageMv) failures.push(shortfall('complexity-curve', `nonland average MV ${analysis.nonlandAverageMv.toFixed(2)} exceeds cap ${complexity.maxNonlandAverageMv.toFixed(2)}`));
  }
  const caps = gameChangerCap(context);
  const { unknownGameChangerCount: unknownGameChangers, gameChangerCount: totalGameChangers, permanentFastManaCount: permanentFastMana } = analysis;
  if (caps.total !== Infinity && unknownGameChangers > 0) failures.push(shortfall('game-changer-unknown', `${unknownGameChangers} card(s) have unknown Game Changer status under a hard cap`));
  if (totalGameChangers > caps.total) failures.push(shortfall('game-changer-cap', `${totalGameChangers} Game Changer(s) exceeds ${caps.total}`));
  if (permanentFastMana > caps.permanent) failures.push(shortfall('permanent-fast-mana-cap', `${permanentFastMana} Permanent Fast Mana card(s) exceeds ${caps.permanent}`));
  const bracket = bracketCheck(analysis, context.bracket);
  if (bracket.status === 'fail') failures.push(shortfall('bracket', `requested bracket ${context.bracket} is broken: ${bracket.reason ?? 'flagged rule'}`));
  else if (bracket.status === 'unknown') unknown.push(shortfall('bracket-unknown', `requested bracket ${context.bracket} is unknown: ${bracket.reason ?? 'missing exact evidence'}`));
  const noGos = noGoCheck(analysis, context.noGos, false);
  if (noGos.status === 'fail') failures.push(shortfall('no-go', `requested no-go is broken: ${noGos.reason ?? 'flagged card'}`));
  else if (noGos.status === 'unknown') unknown.push(shortfall('no-go-unknown', `requested no-go is unknown: ${noGos.reason ?? 'missing exact evidence'}`));
  const plan = analysis.plan;
  if (!plan || !plan.theme || !plan.buckets.producers.count || !plan.buckets.payoffs.count) unknown.push(shortfall('theme-evidence-missing', 'a named theme with producers, payoffs and 2-4 wincons is needed to certify coherence'));
  // #1023: seed counts are not evidence. Only a signed plan whose flagged cards all have a playbook entry can fail the theme check.
  if (plan && plan.state !== 'reviewed') unknown.push(shortfall('theme-unreviewed', `theme counts are seed counts (${plan.signed ? `${plan.needs_review.length} flagged card(s) lack a current playbook entry` : 'the plan is unsigned'}); they cannot certify coherence`));
  if (plan?.state === 'reviewed') {
    if (plan.ratio_status === 'check') failures.push(shortfall('theme-ratio', `theme producers/payoffs ratio ${plan.ratio == null ? 'unknown' : plan.ratio.toFixed(2)} is outside 1.25-2.0`, { needed: 1.5, actual: plan.ratio }));
    if (plan.wincons_status === 'check') failures.push(shortfall('theme-wincons', `${plan.buckets.wincons.count} theme wincon(s); the reviewed plan expects 2-4`, { needed: '2-4', actual: plan.buckets.wincons.count }));
  }
  const priceFreshness = { current: 0, stale: 0, unknown: 0, unpinned: 0 };
  for (const entry of deckEntries(deck)) {
    if (isSuppliedBasic(entry.card)) continue;
    const freshness = entry.card.price_evidence?.freshness;
    if (freshness === 'current' || freshness === 'stale') priceFreshness[freshness] += entry.quantity ?? 1;
    else if (freshness == null && budgetPrice(entry.card) != null) priceFreshness.unpinned += entry.quantity ?? 1;
    else priceFreshness.unknown += entry.quantity ?? 1;
  }
  return {
    deck,
    validation,
    analysis,
    requestedLands,
    total,
    pool,
    spend,
    priceFreshness,
    hard: { ok: failures.length === 0, failures, unknown },
    bracket,
    noGos,
    score: scoreDeck(deck, analysis, context),
  };
}

function desiredLandTarget(request, partialLands, context) {
  const min = request.complexity.minLands ?? Math.min(context.landMin, request.complexity.maxLands ?? context.landMin);
  const max = request.complexity.maxLands ?? context.landMax;
  const base = clamp(context.landMin, min, Math.max(min, max));
  return Math.max(base, partialLands);
}

function roleFloor(role, context) {
  const today = role === 'ramp' ? context.rampMin : roleFloorFor(role, context.identity) ?? 0;
  const request = context.complexity.roleCounts?.[role];
  if (!request) return today;
  const floor = request.min ?? today;
  return request.max != null ? Math.min(floor, request.max) : floor;
}

function preferredLandCard(context, color) {
  const name = BASIC_FOR_COLOR[color];
  const card = resolveName(context.index, name).card;
  return card ?? null;
}

function updateCurve(state, context) {
  const entries = [...context.commanderEntries, ...state.entries].filter((entry) => (!isLand(entry.card) || isSpellLand(entry.card)) && Number.isFinite(entry.card.cmc));
  context.curveCount = entries.reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
  context.curveSum = entries.reduce((sum, entry) => sum + entry.card.cmc * (entry.quantity ?? 1), 0);
  const counts = [0, 0, 0, 0, 0, 0];
  for (const entry of state.entries) {
    if (isLand(entry.card)) continue;
    const bucket = curveBucket(entry.card.cmc);
    if (bucket != null) counts[bucket] += entry.quantity ?? 1;
  }
  context.curveBucketCounts = counts;
  context.gameChangerCount = gameChangers(state.entries, context);
  context.fillRoleCounts = roleCounts([...context.commanderEntries, ...state.entries], context);
}

function updateMechanicOpen(state, context) {
  if (!context.mechanicNames?.size) { context.mechanicOpen = false; return; }
  if (!context.mechanicLimited) { context.mechanicOpen = true; return; }
  let total = 0;
  let matched = 0;
  for (const entry of state.entries) {
    if (isLand(entry.card)) continue;
    const quantity = entry.quantity ?? 1;
    total += quantity;
    if (context.mechanicNames.has(normalizeName(entry.card.name))) matched += quantity;
  }
  context.mechanicOpen = total === 0 || matched / total < context.mechanicShare;
}

function roleCandidates(context, profile, role, remaining) {
  const candidates = [];
  for (const card of context.nonlandUniverse) {
    if (remaining.has(normalizeName(card.name)) && singletonLimit(card) === 1) continue;
    if (!agreedRoles(card, context).includes(role)) continue;
    candidates.push(card);
  }
  return candidates.sort(candidateComparator(context, profile, candidates, role));
}

function addRoles(state, context, profile, limits) {
  const stops = [];
  const onTheme = onPreferredTheme(context);
  const themeCap = preferredThemeCap(context, limits.nonlandTarget);
  const asked = (role) => context.askedFirst && context.complexity.roleCounts?.[role]?.min ? 1 : 0;
  for (const role of [...profile.roleOrder].sort((a, b) => asked(b) - asked(a))) {
    const target = roleFloor(role, context);
    context.paceRelaxed = false;
    let counts = roleCounts([...context.commanderEntries, ...state.entries], context, agreedRoles);
    const remaining = selectedNames(state);
    updateCurve(state, context);
    let candidates = roleCandidates(context, profile, role, remaining);
    let allowTheme = false;
    let allowPayoff = false;
    const nonlandCount = () => nonlandEntries(state.entries).reduce((sum, entry) => sum + entry.quantity, 0);
    while (counts[role] < target && nonlandCount() < limits.nonlandTarget) {
      const reservation = context.complexity.typeCounts ? reservedTypeSlots(state, context, nonlandCount()) : null;
      let added = false;
      let skippedTheme = false;
      let skippedPayoff = false;
      const rejected = new Set();
      for (const card of candidates) {
        if (needsReservedType(card, context, reservation)) continue;
        const cappedTheme = themeCap != null && preferredThemeCount(state.entries, context) >= themeCap && onTheme(card);
        const overTheme = !allowTheme && cappedTheme && !belowRequestedPayoffCap(card, state.entries, context);
        if (overTheme) {
          skippedTheme = true;
          continue;
        }
        if (!allowPayoff && reachesPayoffThemeCap(state.entries, card, context)) {
          skippedPayoff = true;
          continue;
        }
        const allowed = canAdd(card, context, state);
        if (context.candidateLimitHit) break;
        if (!allowed.ok) {
          // Payoff support can become satisfied by a later pick, so keep the card in this pass.
          if (allowed.code !== 'payoff-support') rejected.add(card);
          continue;
        }
        addCard(state, card);
        added = true;
        break;
      }
      // shortcut: a rejected card stays rejected for this pass (both loops only add cards); pacing can free budget room later, so recheck if much budget is left unspent
      if (rejected.size) candidates = candidates.filter((card) => !rejected.has(card));
      if (!added) {
        if (skippedTheme && !allowTheme) {
          allowTheme = true;
          continue;
        }
        if (skippedPayoff && !allowPayoff) {
          allowPayoff = true;
          continue;
        }
        if (context.slotReserve > 0 && !context.economical && !context.paceRelaxed && !context.candidateLimitHit) {
          context.paceRelaxed = true;
          candidates = roleCandidates(context, profile, role, selectedNames(state));
          continue;
        }
        break;
      }
      counts = roleCounts([...context.commanderEntries, ...state.entries], context, agreedRoles);
      updateCurve(state, context);
      const selected = selectedNames(state);
      candidates = candidates.filter((card) => singletonLimit(card) > 1 || !selected.has(normalizeName(card.name)));
      candidates.sort(candidateComparator(context, profile, candidates, role));
    }
    const reason = counts[role] >= target ? 'seed target met' : context.candidateLimitHit ? 'candidate search limit reached' : candidates.length === 0 ? 'no remaining role candidates' : state.entries.filter((entry) => !isLand(entry.card)).reduce((sum, entry) => sum + entry.quantity, 0) >= limits.nonlandTarget ? 'nonland slots full' : 'no remaining role candidate could be added';
    stops.push(`${role}: ${reason} (${counts[role]}/${target})`);
  }
  context.paceRelaxed = false;
  return stops;
}


function addFill(state, context, profile, limits) {
  context.paceRelaxed = false;
  updateCurve(state, context);
  const onTheme = onPreferredTheme(context);
  const isRequestedTheme = requestedThemeCard(context);
  const themeCap = preferredThemeCap(context, limits.nonlandTarget);
  const nonlandCount = () => nonlandEntries(state.entries).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
  const names = selectedNames(state);
  let candidates = context.nonlandUniverse
    .filter((card) => singletonLimit(card) > 1 || !names.has(normalizeName(card.name)));
  let allowTheme = false;
  let allowRole = false;
  let releaseTypeReserve = false;
  while (nonlandCount() < limits.nonlandTarget) {
    const reservation = !releaseTypeReserve && context.complexity.typeCounts
      ? reservedTypeSlots(state, context, nonlandCount()) : null;
    let added = false;
    let skippedTheme = false;
    let skippedRole = false;
    const rejected = new Set();
    updateMechanicOpen(state, context);
    for (const candidate of candidates.sort(candidateComparator(context, profile, candidates))) {
      if (needsReservedType(candidate, context, reservation)) continue;
      const cappedTheme = themeCap != null && preferredThemeCount(state.entries, context) >= themeCap && onTheme(candidate);
      const overTheme = !allowTheme && cappedTheme
        && !belowRequestedPayoffCap(candidate, state.entries, context);
      const overPayoff = !allowTheme && reachesPayoffThemeCap(state.entries, candidate, context);
      if (overTheme || overPayoff) {
        skippedTheme = true;
        continue;
      }
      if (!allowRole) {
        const roles = cardRoles(candidate, context).roles;
        const overSurplus = roles.some((role) => context.fillRoleCounts[role] >= roleSurplusLimit(role, context))
          || addsSweeperSurplus(candidate, state.entries, [...state.entries, { card: candidate }], context);
        if (overSurplus && !isRequestedTheme(candidate)) {
          skippedRole = true;
          continue;
        }
      }
      const allowed = canAdd(candidate, context, state);
      if (context.candidateLimitHit) break;
      if (!allowed.ok) {
        // Payoff support can become satisfied by a later pick, so keep the card in this pass.
        if (allowed.code !== 'payoff-support') rejected.add(candidate);
        continue;
      }
      addCard(state, candidate);
      if (context.preferred.length && singletonLimit(candidate) === 1) candidates = candidates.filter((card) => card !== candidate);
      added = true;
      break;
    }
    // shortcut: a rejected card stays rejected for this pass (both loops only add cards); pacing can free budget room later, so recheck if much budget is left unspent
    if (rejected.size) candidates = candidates.filter((card) => !rejected.has(card));
    if (!added) {
      if (skippedTheme && !allowTheme) {
        allowTheme = true;
        continue;
      }
      if (skippedRole && !allowRole) {
        allowRole = true;
        continue;
      }
      if (context.slotReserve > 0 && !context.economical && !context.paceRelaxed && !context.candidateLimitHit) {
        context.paceRelaxed = true;
        const selected = selectedNames(state);
        candidates = context.nonlandUniverse.filter((card) => singletonLimit(card) > 1 || !selected.has(normalizeName(card.name)));
        continue;
      }
      if (reservation && !context.candidateLimitHit) {
        // The remaining requested types cannot fill this slot from this pool.
        releaseTypeReserve = true;
        continue;
      }
      break;
    }
    releaseTypeReserve = false;
    updateCurve(state, context);
  }
  context.paceRelaxed = false;
}

function demandedColors(state, context) {
  const demand = new Set();
  for (const entry of state.entries) {
    if (isLand(entry.card)) continue;
    for (const color of WUBRG) {
      if ((entry.card.mana_cost ?? '').includes(`{${color}}`)) demand.add(color);
    }
  }
  for (const commander of context.commanders) {
    for (const color of WUBRG) if ((commander.mana_cost ?? '').includes(`{${color}}`)) demand.add(color);
  }
  if (!demand.size) for (const color of WUBRG) if (context.identity.has(color)) demand.add(color);
  if (!demand.size) demand.add('C');
  return demand;
}

function colorPipDemand(state, context) {
  const pips = Object.fromEntries([...WUBRG].map((color) => [color, 0]));
  for (const entry of [...state.entries, ...context.commanders.map((card) => ({ card, quantity: 1 }))]) {
    if (isLand(entry.card)) continue;
    for (const color of WUBRG) {
      const matches = (entry.card.mana_cost ?? '').match(new RegExp(`\\{${color}[^}]*\\}`, 'g')) ?? [];
      pips[color] += matches.length * (entry.quantity ?? 1);
    }
  }
  return pips;
}

export function landProduced(card) {
  const { colors, colorless } = manaColors(card);
  if (colorless) colors.add('C');
  return colors;
}

// A commander with 3+ pip colours gets half an even land share per colour before the shortfall chase.
const COMMANDER_COLOR_FLOOR_MIN_COLORS = 3;

function commanderPipColors(context) {
  const colors = new Set();
  for (const commander of context.commanders) {
    const pips = manaPips(commander.mana_cost);
    if (!pips) continue;
    for (const color of WUBRG) if (pips[color] > 0) colors.add(color);
  }
  return colors;
}

function commanderColorFloor(colors, landTarget) {
  return colors.size >= COMMANDER_COLOR_FLOOR_MIN_COLORS ? Math.ceil(landTarget / (2 * colors.size)) : 0;
}

function landSources(entries) {
  const sources = Object.fromEntries([...WUBRG].map((color) => [color, 0]));
  for (const entry of entries) {
    if (!isLand(entry.card)) continue;
    const made = isBasicLand(entry.card) ? landProduced(entry.card) : dependableColors(entry.card);
    for (const color of made) if (sources[color] != null) sources[color] += entry.quantity;
  }
  return sources;
}

const sourceShortfallCache = new WeakMap();
function sourceShortfalls(ledger) {
  if (sourceShortfallCache.has(ledger)) return sourceShortfallCache.get(ledger);
  const shortfalls = ledger.checks.filter((check) => check.short).map((check) => {
    let needed = check.sources;
    while (needed < ledger.library && hypergeometricAtLeast(ledger.library, needed, Math.min(ledger.library, 6 + check.turn), check.need) < ledger.target) needed += 1;
    return { ...check, missing: needed - check.sources };
  });
  sourceShortfallCache.set(ledger, shortfalls);
  return shortfalls;
}

// #556: a late land repair is no worse only when every colour's shortfall stays the
// same or falls. Compare each colour's checks separately; an unknown ledger can never
// count as no worse.
function sourceRegression(before, after) {
  if (!before || !after || before.status === 'unknown' || after.status === 'unknown') return { unknown: true, regressed: [] };
  const byKey = (ledger) => new Map(sourceShortfalls(ledger).map((check) => [`${check.color}:${check.need}`, check]));
  const was = byKey(before);
  const regressed = [];
  for (const [key, check] of byKey(after)) {
    const missing = was.get(key)?.missing ?? 0;
    if (check.missing > missing) regressed.push({ color: check.color, need: check.need, turn: check.turn, before: missing, after: check.missing });
  }
  return { unknown: false, regressed };
}

// #369: total sources missing across colours for a complete list, from the ledger alone (no whole-deck evaluation).
function missingSources(state, context) {
  return sourceShortfalls(sourceLedger(state, context)).reduce((sum, check) => sum + check.missing, 0);
}

function sourceLedger(state, context) {
  return manaSourceLedger([...state.entries, ...context.commanderEntries], { identity: [...context.identity], commanders: context.commanders, pipsOf: (card) => manaPips(card.mana_cost) });
}

// #2395: how far the deck is from every colour of every card on time. Squared, so one hopeless card outweighs many small gaps.
function lateColorCost(state, context) {
  return Object.values(sourceLedger(state, context).by_cast_turn).flatMap((byNeed) => Object.values(byNeed))
    .flatMap(({ cards }) => cards).reduce((sum, { probability }) => sum + (1 - probability) ** 2, 0);
}

// Move basics toward the short colours while the total shortfall falls. Costs no evaluations.
// What lands cannot meet is left for improveDeck, which then cuts the card that sets the target.
function rebalanceBasics(state, context) {
  // A partial deck's basics are the user's choice (and printings), so fill leaves them alone.
  if (context.identity.size < 2 || context.partialDeck) return;
  moveBasics(state, context, missingSources, commanderColorFloor(commanderPipColors(context), context.landTarget));
}

// After the last swap (#2395): the deck is final, so divide its basics for the cards that are really in it.
function settleBasics(state, context) {
  if (context.identity.size < 2 || context.partialDeck) return false;
  const colors = commanderPipColors(context).size;
  const start = missingSources(state, context);
  const cost = (next) => (missingSources(next, context) > start ? Infinity : lateColorCost(next, context));
  return moveBasics(state, context, cost, colors > 1 ? Math.ceil(context.landTarget / (2 * colors)) : 0);
}

// One basic at a time, always the move that lowers the cost most. `floor` keeps lands for the commander's own colours.
function moveBasics(state, context, cost, floor) {
  const commanderColors = commanderPipColors(context);
  let best = cost(state, context);
  let moved = false;
  while (best > 0) {
    const sources = landSources(state.entries);
    let move = null;
    for (const from of context.identity) {
      const out = state.entries.find((entry) => !entry.fixed && isBasicLand(entry.card) && landProduced(entry.card).has(from));
      if (out && commanderColors.has(from) && sources[from] - 1 < floor) continue;
      for (const to of context.identity) {
        const incoming = from === to || !out ? null : preferredLandCard(context, to);
        if (!incoming) continue;
        const next = cloneState(state);
        if (!removeCard(next, out.card)) continue;
        if (!canAdd(incoming, context, next).ok) continue;
        addCard(next, incoming);
        const total = cost(next, context);
        if (total < best - 1e-9 && (!move || total < move.total)) move = { next, total };
      }
    }
    if (!move) return moved;
    state.entries = move.next.entries;
    best = move.total;
    moved = true;
  }
  return moved;
}

function rankedNonbasics(state, context) {
  const demanded = demandedColors(state, context);
  const support = landSupportFor(state.entries, context, unknownCardCount(state), { basicsToCome: true });
  const names = selectedNames(state);
  return context.landUniverse
    .filter((card) => !isBasicLand(card))
    .filter((card) => [...landColors(card, context)].some((color) => demanded.has(color)))
    .filter((card) => !names.has(normalizeName(card.name)))
    .map((card) => ({ card, score: landScore(card, context, demanded, support) }))
    .filter(({ card }) => nonbasicBeatsBasic(card, context, demanded, support))
    .sort((left, right) => compareLandEntries(left, right, context));
}

function addManaBase(state, context, limits, demandState = state) {
  let currentLands = landEntries(state.entries).reduce((sum, entry) => sum + entry.quantity, 0);
  const commanderColors = commanderPipColors(context);
  const commanderFloor = commanderColorFloor(commanderColors, limits.landTarget);
  const nonbasicLands = () => state.entries.filter((entry) => isLand(entry.card) && !isBasicLand(entry.card)).reduce((sum, entry) => sum + entry.quantity, 0);
  const landCards = rankedNonbasics(state, context);
  for (const { card } of landCards) {
    if (currentLands >= limits.landTarget) break;
    if (nonbasicLands() >= limits.maxNonbasicLands) break;
    const allowed = canAdd(card, context, state);
    if (context.candidateLimitHit) break;
    if (!allowed.ok) continue;
    addCard(state, card);
    currentLands += 1;
  }
  while (currentLands < limits.landTarget) {
    const pips = colorPipDemand(demandState, context);
    // Pad unfilled slots with colourless lands so the ledger uses the final library size.
    const entries = [...state.entries.filter((entry) => isLand(entry.card)), ...demandState.entries.filter((entry) => !isLand(entry.card)), ...context.commanderEntries];
    const remaining = Math.max(0, 100 - entries.reduce((sum, entry) => sum + entry.quantity, 0));
    if (remaining) entries.push({ card: { name: 'Unfilled slot', type_line: 'Land' }, quantity: remaining });
    const ledger = context.identity.size > 1 ? manaSourceLedger(entries, { identity: [...context.identity], commanders: context.commanders, pipsOf: (card) => manaPips(card.mana_cost) }) : null;
    const deficits = ledger ? sourceShortfalls(ledger) : [];
    const sources = landSources(state.entries);
    let basic = null;
    let best = -1;
    for (const candidate of WUBRG) {
      if (!context.identity.has(candidate)) continue;
      const available = preferredLandCard(context, candidate);
      if (!available || !canAdd(available, context, state).ok) continue;
      const need = pips[candidate] - sources[candidate];
      const deficit = Math.max(0, ...deficits.filter((check) => check.color === candidate).map((check) => check.missing));
      const score = commanderColors.has(candidate) && sources[candidate] < commanderFloor
        ? 20000 + (commanderFloor - sources[candidate])
        : deficit ? 10000 + deficit : (deficits.length ? 0 : (need > 0 ? need : pips[candidate] * 0.01));
      if (score > best) {
        best = score;
        basic = available;
      }
    }
    if (!basic && !context.identity.size) basic = preferredLandCard(context, 'C');
    if (!basic || !canAdd(basic, context, state).ok) {
      break;
    }
    addCard(state, basic);
    currentLands += 1;
  }
  // #525: remember the support in the completed mana base, so later nonland
  // swaps can re-score only the lands whose support actually changed.
  state.landSupport = landSupportFor(state.entries, context, unknownCardCount(state));
}

function demandingNames(context, evaluation) {
  const sourceOnly = context.identity.size > 1 && evaluation && !evaluation.analysis.precon.failing.length && !evaluation.hard.failures.length;
  return new Set(sourceOnly ? sourceShortfalls(evaluation.analysis.manaSources).flatMap((check) => check.cards) : []);
}

function cutCandidates(state, context, profile, evaluation) {
  const protectedNames = context.protectedNames;
  const support = landSupportFor(state.entries, context, unknownCardCount(state));
  const curveFailed = evaluation?.hard.failures.some((entry) => entry.code === 'complexity-curve') || evaluation?.analysis.precon.failing.includes('nonland average MV');
  // #369: with only colour-source shortfalls left, lands cannot fix a cast-turn target
  // the mana base is already maxed for, so the cards that set that target are cut candidates too.
  const demanding = demandingNames(context, evaluation);
  const ranked = state.entries
    .filter((entry) => !protectedNames.has(normalizeName(entry.card.name)))
    .map((entry) => {
      const next = cloneState(state);
      removeCard(next, entry.card);
      const critical = !preservesRoleFloors(state, next, context);
      const score = candidateScore(entry.card, context, profile).score
        + (critical && !curveFailed ? 100 : 0)
        - (context.identity.size > 1 && !evaluation.analysis.precon.failing.length && !evaluation.hard.failures.length && sourceShortfalls(evaluation.analysis.manaSources).length && isLand(entry.card) ? 1000 : 0)
        - (['always', 'fetch'].includes(classifyLand(entry.card, support)) ? 100 : 0)
        - (entry.card.cmc ?? 0) * (curveFailed ? 10 : 0.01);
      return { entry, score };
    })
    .sort((left, right) => curveFailed
      ? (right.entry.card.cmc ?? -1) - (left.entry.card.cmc ?? -1) || left.score - right.score || left.entry.card.name.localeCompare(right.entry.card.name)
      : (left.score - right.score) || left.entry.card.name.localeCompare(right.entry.card.name));
  const top = ranked.slice(0, DEFAULT_MAX_CUT_CANDIDATES);
  return [...top, ...ranked.slice(DEFAULT_MAX_CUT_CANDIDATES).filter(({ entry }) => !isLand(entry.card) && demanding.has(entry.card.name))];
}

function addCandidates(state, context, profile, land, curveFailed = false) {
  const names = selectedNames(state);
  const source = land ? context.landUniverse : context.nonlandUniverse;
  const candidates = source.filter((card) => singletonLimit(card) > 1 || !names.has(normalizeName(card.name)));
  if (land) {
    const support = landSupportFor(state.entries, context, unknownCardCount(state));
    const wanted = demandedColors(state, context);
    return candidates
      .filter((card) => isBasicLand(card) || nonbasicBeatsBasic(card, context, wanted, support))
      .map((card) => ({ card, score: isBasicLand(card) ? 1000 : landScore(card, context, wanted, support) }))
      .sort((left, right) => compareLandEntries(left, right, context))
      .slice(0, DEFAULT_MAX_ADD_CANDIDATES);
  }
  updateMechanicOpen(state, context);
  const compare = candidateComparator(context, profile, candidates);
  const eligible = everyTypeAtCap(context, state.entries)
    ? candidates.filter((card) => !hasEveryCreatureType(card))
    : candidates;
  return eligible
    .sort(curveFailed ? (left, right) => (left.cmc ?? Infinity) - (right.cmc ?? Infinity) || compare(left, right) : compare)
    .slice(0, DEFAULT_MAX_ADD_CANDIDATES)
    .map((card) => ({ card }));
}

function cloneState(state) {
  return { ...state, entries: state.entries.map((entry) => ({ ...entry })), unknown: (state.unknown ?? []).map((entry) => ({ ...entry })) };
}

function preservesRoleFloors(before, after, context) {
  const beforeCounts = roleCounts([...context.commanderEntries, ...before.entries], context, agreedRoles);
  const afterCounts = roleCounts([...context.commanderEntries, ...after.entries], context, agreedRoles);
  return ROLES.every((role) => beforeCounts[role] < roleFloor(role, context) || afterCounts[role] >= roleFloor(role, context));
}

// Missing mana sources only break ties between repairs, so they count a thousandth each.
function sourceDistance(evaluation, context) {
  if (context.identity.size <= 1) return 0;
  return sourceShortfalls(evaluation.analysis.manaSources).reduce((sum, check) => sum + check.missing, 0) / 1000;
}

function repairDistance(evaluation, context) {
  const a = evaluation.analysis;
  let distance = evaluation.hard.failures.length * 100 + Math.abs(100 - evaluation.total) * 100;
  distance += Math.max(0, (context.complexity.minLands ?? (a.precon.lowCurve ? 36 : context.landMin)) - a.lands, a.lands - (context.complexity.maxLands ?? context.landMax));
  distance += Math.max(0, a.tapped.always + a.tapped.fetch - Math.min(PRECON.tappedAlwaysFetch, context.complexity.maxTappedLands ?? Infinity));
  distance += Math.max(0, (a.tapped.probability ?? 0) - Math.min(PRECON.tappedFirstThree, context.complexity.maxTappedProbability ?? 1)) * 100;
  distance += Math.max(0, (a.nonlandAverageMv ?? 0) - Math.min(context.manaLimit, context.complexity.maxNonlandAverageMv ?? Infinity)) * 100;
  const requestedRamp = context.complexity.roleCounts?.ramp != null;
  for (const metric of a.precon.metrics) {
    if (ROLES.includes(metric.key) && metric.status === 'fail') {
      distance += Math.max(0, (metric.key === 'ramp' && a.precon.lowCurve && !requestedRamp ? 9 : roleFloor(metric.key, context)) - metric.value);
    }
  }
  distance += sourceDistance(evaluation, context);
  if (context.totalBudget != null && evaluation.spend.known) distance += Math.max(0, evaluation.spend.total - context.totalBudget);
  return distance;
}

function improveDeck(state, context, profile, initialEvaluation) {
  let currentState = cloneState(state);
  let current = initialEvaluation;
  let swaps = 0;
  while (true) {
    const curveFailed = current.hard.failures.some((entry) => entry.code === 'complexity-curve');
    const limit = curveFailed ? context.curveSearchLimit : context.searchLimit;
    if (context.evaluations >= (limit ?? context.maxEvaluations) || (swaps >= context.maxSwaps && !curveFailed)) break;
    const repairing = repairDistance(current, context) > 0;
    // #2052: with only mana sources left to repair, a swap may not cost the deck its objective.
    const sourcesOnly = repairDistance(current, context) - sourceDistance(current, context) <= 1e-9;
    const cuts = cutCandidates(currentState, context, profile, current);
    // Failed stats must get a chance before the ordinary objective climb.
    const demanding = demandingNames(context, current);
    if (!cuts.length) break;
    if (repairing) {
      const planCut = (entry) => demanding.has(entry.card.name) && context.bucketByCard.has(normalizeName(entry.card.name)) ? 1 : 0;
      cuts.sort((a, b) => {
        // #369: the mana base is the cheaper repair, but a card that sets a short cast-turn target goes first.
        const byDemand = Number(demanding.has(b.entry.card.name)) - Number(demanding.has(a.entry.card.name));
        if (byDemand) return byDemand;
        // #586: an off-plan demanding card is the cheaper cut than a plan card.
        const byPlan = planCut(a.entry) - planCut(b.entry);
        if (byPlan) return byPlan;
        const landFirst = current.analysis.precon.failing.some((key) => key.includes('tapped')) || (context.identity.size > 1 && !current.analysis.precon.failing.length && !current.hard.failures.length && sourceShortfalls(current.analysis.manaSources).length > 0);
        return (Number(isLand(a.entry.card)) - Number(isLand(b.entry.card))) * (landFirst ? -1 : 1) || (b.entry.card.cmc ?? 0) - (a.entry.card.cmc ?? 0);
      });
    }
    const adds = [false, true].flatMap((land) => addCandidates(currentState, context, profile, land, curveFailed));
    if (repairing) {
      const missing = current.analysis.precon.metrics.filter((metric) => metric.status === 'fail' && ROLES.includes(metric.key)).map((metric) => metric.key);
      const colors = new Set(context.identity.size > 1 ? sourceShortfalls(current.analysis.manaSources).map((check) => check.color) : []);
      const priority = (card) => agreedRoles(card, context).filter((role) => missing.includes(role)).length * 1000 + Number(isBasicLand(card)) + (isLand(card) && [...landProduced(card)].some((color) => colors.has(color)) ? 200 : 0);
      adds.sort((a, b) => priority(b.card) - priority(a.card) || (a.card.cmc ?? 0) - (b.card.cmc ?? 0));
    }
    let best = null;
    search: for (const cut of cuts) {
      for (const add of adds) {
        if (context.evaluations >= (limit ?? context.maxEvaluations)) break;
        // Cross land/nonland swaps are useful only to fix the land count.
        if (isLand(cut.entry.card) !== isLand(add.card) && !current.analysis.precon.failing.includes('lands') && !current.hard.failures.some((entry) => entry.code === 'complexity-lands')) continue;
        const next = cloneState(currentState);
        removeCard(next, cut.entry.card);
        if (!canAdd(add.card, context, next).ok) {
          if (context.candidateLimitHit) break;
          continue;
        }
        addCard(next, add.card);
        if (!preservesTypeAmounts(currentState, next, context)) continue;
        if (overPreferredThemeCap(next.entries, context) && preferredThemeCount(next.entries, context) > preferredThemeCount(currentState.entries, context)) continue;
        if (addsRoleSurplus(add.card, currentState.entries, next.entries, context)) continue;
        if (!repairing && addsSweeperSurplus(add.card, currentState.entries, next.entries, context)) continue;
        const floorGameChangers = bracketGameChangerFloor(context);
        if (floorGameChangers > 0 && gameChangers(currentState.entries, context) >= floorGameChangers && gameChangers(next.entries, context) < floorGameChangers) continue;
        if (!preservesRoleFloors(currentState, next, context)) continue;
        const evaluation = evaluateDeck(buildDeck(next, context.commanders, context), context);
        if (sourcesOnly && compareObjectiveScores(evaluation.score, current.score) > 0) continue;
        if (evaluation.hard.failures.some((entry) => !current.hard.failures.some((before) => before.code === entry.code))) continue;
        if (floorPreservation(current.analysis, evaluation.analysis).status === 'fail') continue;
        const distance = repairDistance(evaluation, context);
        const before = repairDistance(current, context);
        if (distance > before || (distance === before && (repairing || compareObjectiveScores(evaluation.score, current.score) >= 0))) continue;
        if ((raisesPayoffThemeCap(currentState.entries, next.entries, context) || dropsPayoffThemeFloor(currentState.entries, next.entries, context))
          && !swapRepairsPayoffFloor(current, evaluation)) continue;
        if (!best || distance < repairDistance(best.evaluation, context) || (distance === repairDistance(best.evaluation, context) && compareObjectiveScores(evaluation.score, best.evaluation.score) < 0)) best = { state: next, evaluation };
        if (repairing && best) break search;
      }
    }
    if (!best) break;
    currentState = best.state;
    current = best.evaluation;
    swaps += 1;
  }
  return { state: currentState, evaluation: current, swaps };
}

function diversifyDeck(state, prior, context, profile, minimum, initialEvaluation) {
  let currentState = cloneState(state);
  let current = initialEvaluation;
  let adjustments = 0;
  while (context.evaluations < (context.searchLimit ?? context.maxEvaluations) && prior.length) {
    const differences = prior.map((other) => nonlandDifference(buildDeck(currentState, context.commanders, context), buildDeck(other.state, context.commanders, context)));
    if (differences.every((value) => value >= minimum)) break;
    const worst = differences.reduce((index, value, at) => (value < differences[index] ? at : index), 0);
    const target = prior[worst].state;
    const targetNames = selectedNames(target);
    const shared = currentState.entries
      .filter((entry) => !isLand(entry.card))
      .filter((entry) => targetNames.has(normalizeName(entry.card.name)))
      .filter((entry) => !context.protectedNames.has(normalizeName(entry.card.name)) && !context.bucketByCard.has(normalizeName(entry.card.name)))
      .sort((left, right) => left.card.name.localeCompare(right.card.name));
    const adds = addCandidates(currentState, context, profile, false)
      .filter((candidate) => !targetNames.has(normalizeName(candidate.card.name)));
    let moved = false;
    for (const cut of shared) {
      for (const add of adds) {
        if (context.evaluations >= (context.searchLimit ?? context.maxEvaluations)) break;
        const next = cloneState(currentState);
        removeCard(next, cut.card);
        if (!canAdd(add.card, context, next).ok) {
          if (context.candidateLimitHit) break;
          continue;
        }
        addCard(next, add.card);
        if (!preservesTypeAmounts(currentState, next, context)) continue;
        if (overPreferredThemeCap(next.entries, context) && preferredThemeCount(next.entries, context) > preferredThemeCount(currentState.entries, context)) continue;
        if (addsRoleSurplus(add.card, currentState.entries, next.entries, context)) continue;
        if (addsSweeperSurplus(add.card, currentState.entries, next.entries, context)) continue;
        const floorGameChangers = bracketGameChangerFloor(context);
        if (floorGameChangers > 0 && gameChangers(currentState.entries, context) >= floorGameChangers && gameChangers(next.entries, context) < floorGameChangers) continue;
        if (!preservesRoleFloors(currentState, next, context)) continue;
        const evaluation = evaluateDeck(buildDeck(next, context.commanders, context), context);
        if (!evaluation.hard.ok) continue;
        if (evaluation.analysis.precon.status === 'fail') continue;
        if (current.analysis.precon.status === 'pass' && floorPreservation(current.analysis, evaluation.analysis).status === 'fail') continue;
        if ((raisesPayoffThemeCap(currentState.entries, next.entries, context) || dropsPayoffThemeFloor(currentState.entries, next.entries, context))
          && !swapRepairsPayoffFloor(current, evaluation)) continue;
        if (compareObjectiveScores(evaluation.score, current.score) > 0) continue;
        const after = prior.map((other) => nonlandDifference(buildDeck(next, context.commanders, context), buildDeck(other.state, context.commanders, context)));
        if (after[worst] <= differences[worst]) continue;
        currentState = next;
        current = evaluation;
        adjustments += 1;
        moved = true;
        break;
      }
      if (moved) break;
    }
    if (!moved) break;
  }
  return { state: currentState, evaluation: current, adjustments };
}

// #525: a later nonland swap can remove the last support for a conditional land.
// Re-score those lands against the final list and let the mana-base step refill the
// slot; unknown support is left for analyze to report, never credited as untapped.
function recheckConditionalLands(state, context, limits, evaluation) {
  if (!state.landSupport || evaluation.total !== 100) return { state, evaluation, swaps: 0 };
  const support = landSupportFor(state.entries, context, unknownCardCount(state));
  const changed = landEntries(state.entries).filter((entry) =>
    !entry.fixed && !context.protectedNames.has(normalizeName(entry.card.name))
    && ['always', 'fetch'].includes(classifyLand(entry.card, support))
    && classifyLand(entry.card, state.landSupport) !== classifyLand(entry.card, support));
  if (!changed.length) return { state, evaluation, swaps: 0 };
  const next = cloneState(state);
  for (const entry of changed) removeCard(next, entry.card);
  // Refill through the mana-base step, but never with a land this recheck just
  // found tapped; otherwise it would simply pick the same land again.
  const changedNames = new Set(changed.map(({ card }) => normalizeName(card.name)));
  const landUniverse = context.landUniverse;
  context.landUniverse = landUniverse.filter((card) => !changedNames.has(normalizeName(card.name)));
  try {
    addManaBase(next, context, limits, next);
  } finally {
    context.landUniverse = landUniverse;
  }
  if (!preservesTypeAmounts(state, next, context)) return { state, evaluation, swaps: 0 };
  const after = evaluateDeck(buildDeck(next, context.commanders, context), context);
  const beforeTapped = evaluation.analysis.tapped.always + evaluation.analysis.tapped.fetch;
  const afterTapped = after.analysis.tapped.always + after.analysis.tapped.fetch;
  const beforeUnknown = evaluation.analysis.tapped.unknownSupport.length;
  const afterUnknown = after.analysis.tapped.unknownSupport.length;
  // A replacement that is still tapped, or that turns known support into unknown,
  // is not a repair; keep the original list and let analyze report it.
  if (afterTapped >= beforeTapped || afterUnknown > beforeUnknown) return { state, evaluation, swaps: 0 };
  // #556: sources come before the tapped count. A repair that leaves any colour
  // shorter than the original list is refused, and the colour is named.
  const regression = sourceRegression(evaluation.analysis.manaSources, after.analysis.manaSources);
  if (regression.unknown) {
    return {
      state, evaluation, swaps: 0,
      notes: [shortfall('mana-sources-repair-refused', 'Kept the original land: colour sources are unknown, so the late land repair is not kept')],
    };
  }
  if (regression.regressed.length) {
    const notes = regression.regressed.map(({ color, need, turn, before, after: worse }) => shortfall(
      'mana-sources-repair-refused',
      `Kept the original land: swapping it would leave ${COLOR_NAME[color] ?? color} short by turn ${turn} (was ${before} source(s) short, now ${worse})`,
      { color, need, turn, before, after: worse },
    ));
    return { state, evaluation, swaps: 0, notes };
  }
  return { state: next, evaluation: after, swaps: changed.length };
}

function planReport(analysis, context) {
  if (!analysis.plan) return null;
  const plan = analysis.plan;
  return {
    theme: plan.theme,
    state: plan.state,
    playbooks: plan.playbooks,
    buckets: plan.buckets,
    ratio: plan.ratio,
    ratio_status: plan.ratio_status,
    wincons_status: plan.wincons_status,
    needs_review: plan.needs_review,
  };
}

// A colour source shortfall is a warning, not a floor failure. It never
// changes the status; only a real floor or hard check can make a list
// incomplete.
function sourceWarnings(ledger) {
  return sourceShortfalls(ledger).map((check) => shortfall(
    'mana-sources',
    `${check.color} is short ${check.missing} source(s) for ${check.need} pip(s) by turn ${check.turn}`,
    { color: check.color, missing: check.missing, turn: check.turn },
  ));
}

function variantStatus(evaluation, context) {
  const shortfalls = [...evaluation.hard.failures];
  const open = [...evaluation.hard.unknown];
  const warnings = sourceWarnings(evaluation.analysis.manaSources);
  const selected = new Set(deckEntries(evaluation.deck).map(({ card }) => normalizeName(card.name)));
  const support = landSupportFor(evaluation.deck.main, context);
  for (const warning of warnings) {
    const candidates = context.cards.filter((card) => {
      // Cheapest test first: this runs over every card in the database.
      if (!isLand(card) && !(/\bArtifact\b/i.test(card.type_line) && !/\bCreature\b/i.test(card.type_line) && typeof card.mana_cost === 'string' && card.mana_cost.trim() !== '' && card.cmc <= warning.turn - 1)) return false;
      if (selected.has(normalizeName(card.name)) || !eligibleBase(card, context).ok || card.unreleased === true) return false;
      // #1742: only unconditional direct tap mana lines on the front face count,
      // never extra costs, limits, restrictions, conditions or quoted/granted text.
      const ownManaText = frontFaceFacts(card).oracle_text.split('\n')
        .map((line) => stripReminderText(line))
        .filter((line) => /^\s*\{T\}\s*:\s*Add\b/i.test(line)
          && !/\b(?:if|unless|for each|as long as|while|during|only|activate|once (?:each|per) turn|could produce|can(?:'|’)t be spent|when(?:ever)?)\b/i.test(line))
        .join('\n');
      const colors = landProduced({ ...card, oracle_text: ownManaText, produced_mana: [] });
      if (!colors.has(warning.color)) return false;
      return !isLand(card) || ([...colors].filter((color) => WUBRG.includes(color)).length >= 2 && classifyLand(card, support) === 'none');
    });
    if (context.pool && candidates.some((card) => collectionQuantity(context.pool, card) > 0)) continue;
    const seen = new Set();
    const buys = candidates.filter((card) => !context.pool || collectionQuantity(context.pool, card) === 0)
      .sort((a, b) => (budgetPrice(a) ?? Infinity) - (budgetPrice(b) ?? Infinity) || a.name.localeCompare(b.name))
      .filter((card) => {
        const name = normalizeName(card.name);
        if (seen.has(name)) return false;
        seen.add(name);
        return true;
      }).slice(0, warning.missing);
    if (buys.length) {
      const names = buys.map((card) => {
        const price = budgetPrice(card);
        return `${card.name} (${price == null ? 'price unknown' : `$${price.toFixed(2)}`})`;
      }).join(', ');
      const remainder = warning.missing - buys.length;
      warning.message += `; possible buys (${buys.length} of ${warning.missing} short): ${names}, each replacing a card that does not provide ${warning.color}${remainder ? `; still short ${remainder}` : ''}`;
    } else warning.message += `; possible buys (0 of ${warning.missing} short): none; still short ${warning.missing}`;
  }
  // After the colour-source buy hints, which apply only to mana warnings.
  if (evaluation.requestedLands) {
    const actual = evaluation.analysis.lands;
    warnings.push(shortfall('requested-lands', `the deck has ${actual} lands as requested; most decks run ${context.landMin === context.landMax ? context.landMin : `${context.landMin}–${context.landMax}`}`, { actual }));
  }
  const requestedRoleAmounts = context.complexity.roleCounts ?? {};
  const roleMetrics = new Map(evaluation.analysis.precon.metrics.map((metric) => [metric.key, metric]));
  for (const role of ROLE_COUNT_JOBS) {
    const request = requestedRoleAmounts[role];
    if (!request) continue;
    const actual = role === 'tutors'
      ? evaluation.analysis.roles.tutors?.count ?? 0
      : roleMetrics.get(role)?.value ?? 0;
    const met = (request.min == null || actual >= request.min) && (request.max == null || actual <= request.max);
    if (!met) {
      warnings.push(shortfall('requested-amount', requestedAmountMessage(role, request, actual), {
        role,
        actual,
        ...(request.min != null ? { min: request.min } : {}),
        ...(request.max != null ? { max: request.max } : {}),
        needed: request.min != null && actual < request.min ? request.min : request.max,
      }));
      if (request.max != null && actual > request.max) {
        const entries = [...evaluation.deck.commanders, ...evaluation.deck.main];
        const complete = reviewCompleteFor(entries, context);
        for (const entry of entries) {
          const name = normalizeName(entry.card.name);
          if (!context.commanderNames.has(name) && !context.keepNames.has(name)) continue;
          const hasRole = role === 'tutors'
            ? ROLE_PATTERNS.tutors(entry.card)
            : complete ? (context.reviewByName.get(name) ?? []).includes(role) : seedRoles(entry.card, context).includes(role);
          if (!hasRole) continue;
          shortfalls.push(shortfall('requested-amount-stays', `${entry.card.name}: stays in the deck, but the deck has ${actual} ${role} against the requested maximum ${request.max}`, {
            name: entry.card.name,
            role,
            actual,
            max: request.max,
          }));
        }
      }
    } else if (ROLES.includes(role)) {
      const usual = role === 'ramp' ? context.rampMin : roleFloorFor(role, context.identity);
      if (actual < usual) {
        warnings.push(shortfall('requested-amount-below', `the deck has ${actual} ${amountNoun(role, actual)} as requested; most decks run ${usual} or more`, {
          role,
          actual,
          needed: usual,
        }));
      }
    }
  }
  const typeAmounts = context.complexity.typeCounts;
  if (typeAmounts) {
    const counts = countRequestedTypes(evaluation.deck.main, typeAmounts);
    for (const [type, amount] of Object.entries(typeAmounts)) {
      const actual = counts[type] ?? 0;
      if (actual < (amount.min ?? 0) || actual > (amount.max ?? Infinity)) {
        warnings.push(shortfall('requested-type-amount', requestedAmountMessage(type, amount, actual), { type, actual, ...amount }));
      }
    }
  }
  const requestedThemes = context.themeSeeds.filter((entry) => entry.requested);
  const cap = preferredThemeCap(context, context.nonlandTarget);
  for (const seed of requestedThemes) {
    if (seed.creatureType && seed.printedCount == null) {
      seed.printedCount = context.nonlandUniverse.filter((card) =>
        hasPrintedType(card, seed.term) && availableForThemeCount(card, context) && ruleAllows(card, context).ok
      ).length;
    }
    const { term: type, printedCount: count } = seed;
    if (!seed.creatureType && !seed.concept) {
      warnings.push(shortfall('theme-no-rules', `The kit has no rules for the theme "${seed.term}" yet. It only looked for cards that use that word.`, { theme: seed.term }));
    }
    if (!(count === 0 && cap > 0) && !evaluation.deck.main.some(({ card }) => seed.matches.has(normalizeName(card.name)))) {
      warnings.push(shortfall('theme-no-matches', `requested theme ${seed.term} has no matching cards in this take`, seed.creatureType ? { type } : {}));
    }
    if (count == null || cap == null || count >= cap) continue;
    const message = count === 0
      ? `no ${type} cards fit this deck, so it is filled with other good cards`
      : count === 1
        ? `only 1 ${type} card fits this deck, so most of it is other good cards`
        : `only ${count} ${type} cards fit this deck, so the rest is other good cards`;
    warnings.push(shortfall('theme-few-cards', message, { actual: count, type }));
  }
  const missingMana = deckEntries(evaluation.deck).filter(({ card }) => !isLand(card) && !(card.faces ?? []).some((face) => face.mana_cost) && (card.mana_cost == null || (card.mana_cost && typeof card.cmc !== 'number'))).map(({ card }) => card.name);
  if (evaluation.analysis.manaSources.status === 'unknown' || missingMana.length) open.push(shortfall('mana-sources-unknown', `colour sources are unknown because card data is missing${missingMana.length ? `: ${missingMana.join(', ')}` : ''}`));
  if (evaluation.analysis.precon.status === 'fail') {
    for (const metric of evaluation.analysis.precon.metrics.filter((entry) => entry.status === 'fail')) {
      shortfalls.push(shortfall('floor', `${metric.label} ${metric.value ?? 'unknown'} misses ${metric.target}`));
    }
    // Name a limit when the candidate universe cannot even supply the failed
    // role's floor; the plain floor line above still gives the exact shortfall.
    if (context.activeLimits?.length) {
      for (const metric of evaluation.analysis.precon.metrics.filter((entry) => entry.status === 'fail' && ROLES.includes(entry.key))) {
        const available = context.nonlandUniverse.filter((card) => cardRoles(card, context).roles.includes(metric.key)).length;
        const requestedRamp = context.complexity.roleCounts?.ramp != null;
        const required = metric.key === 'ramp' && evaluation.analysis.precon.lowCurve && !requestedRamp ? 9 : roleFloor(metric.key, context);
        if (available < required) {
          shortfalls.push(shortfall(
            'request-limit-floor',
            `request limits (${context.activeLimits.join(', ')}) leave ${available} ${metric.label} candidate(s) for the ${required} floor`,
            { role: metric.key, needed: required, actual: available, limits: context.activeLimits },
          ));
        }
      }
    }
  }
  if (evaluation.analysis.precon.status === 'unreviewed') open.push(shortfall('role-floors-unreviewed', 'role floors are unreviewed; seed regex counts are not evidence of success'));
  if (evaluation.analysis.precon.status === 'unknown') open.push(shortfall('floors-unknown', `some floors are unknown: ${evaluation.analysis.precon.unknown.join(', ') || 'missing data'}`));
  if (context.review && evaluation.analysis.review && !evaluation.analysis.review.complete) {
    open.push(shortfall('review-incomplete', `role review is incomplete (${evaluation.analysis.review.missing.length} unreviewed nonland card(s))`));
  }
  if (context.pool && context.nonlandTarget != null) {
    const available = context.nonlandUniverse.reduce((sum, card) => sum + Math.min(context.nonlandTarget, copyLimit(card, context)), 0);
    const fixedAllowance = context.keepNames.size + (context.partialDeck?.main ?? []).reduce((sum, entry) => sum + (entry.quantity ?? 1), 0);
    if (available + fixedAllowance < context.nonlandTarget) shortfalls.push(shortfall('pool-candidates', `the pool after reservations and fixed cards supplies at most ${available + fixedAllowance} eligible nonland copy/copies for ${context.nonlandTarget} slots`, { needed: context.nonlandTarget, actual: available + fixedAllowance }));
  }
  // A hard request limit that leaves too few nonland candidates is reported
  // explicitly; the builder never pads the list with cards the limit excludes.
  if (context.activeLimits?.length && context.nonlandTarget != null && context.nonlandUniverse.length < context.nonlandTarget) {
    shortfalls.push(shortfall(
      'request-limit-candidates',
      `request limits (${context.activeLimits.join(', ')}) leave ${context.nonlandUniverse.length} eligible nonland card(s) for ${context.nonlandTarget} nonland slots`,
      { needed: context.nonlandTarget, actual: context.nonlandUniverse.length, limits: context.activeLimits },
    ));
  }
  const finalSources = landSources(deckEntries(evaluation.deck));
  for (const color of commanderPipColors(context)) {
    if (finalSources[color] === 0) {
      shortfalls.push(shortfall('commander-color-sources', `commander colour ${color} (${COLOR_NAME[color] ?? color}) has no land source`, { color }));
    }
  }
  const floorGameChangers = bracketGameChangerFloor(context);
  if (floorGameChangers > 0) {
    const count = gameChangers(evaluation.deck.main, context);
    if (count < floorGameChangers) {
      open.push(shortfall('bracket-floor', `bracket floor not reached: ${count} Game Changer(s) of ${floorGameChangers} for requested bracket ${context.bracket}`, { needed: floorGameChangers, actual: count }));
    }
  }
  const status = shortfalls.length ? 'incomplete' : open.length ? 'provisional' : 'complete';
  return { status, shortfalls, open, warnings };
}

// A bracket claim is only meaningful for a complete final list. An incomplete
// list never reports a pass; an already-unknown bracket says why it is unknown.
function bracketForStatus(bracket, status) {
  if (status !== 'incomplete') return bracket;
  if (bracket.status === 'pass') {
    return { ...bracket, status: 'unknown', reason: 'the final list is incomplete, so its bracket state is unknown' };
  }
  if (bracket.status === 'unknown') {
    return { ...bracket, reason: `the final list is incomplete; ${bracket.reason ?? 'bracket evidence is missing'}` };
  }
  return bracket;
}

function outputEntry({ card, fixed, ...entry }) {
  return { ...entry, ...cardReference(card, entry.quantity ?? 1) };
}

function deckOutput(deck) {
  return {
    commanders: deck.commanders.map(outputEntry),
    main: deck.main.map(outputEntry),
    unknown: deck.unknown.map((entry) => ({ ...entry })),
    excluded: deck.excluded,
    excludedUnknown: deck.excludedUnknown,
  };
}

function buildVariant(profile, base, context) {
  context.candidateChecks = 0;
  context.candidateLimitHit = false;
  context.budgetRejected = new Map();
  context.budgetNames = new Map();
  const state = cloneState(base.state);
  const omitted = [];
  const mainSlots = 100 - context.commanderEntries.reduce((sum, entry) => sum + entry.quantity, 0) - (state.unknown ?? []).reduce((sum, entry) => sum + entry.quantity, 0);
  const fixedLands = landEntries(state.entries).reduce((sum, entry) => sum + entry.quantity, 0);
  const fixedNonlands = nonlandEntries(state.entries).reduce((sum, entry) => sum + entry.quantity, 0);
  const landTarget = Math.max(fixedLands, Math.min(base.landTarget, mainSlots - fixedNonlands));
  const limits = {
    landTarget,
    nonlandTarget: mainSlots - landTarget,
    maxNonbasicLands: Math.min(landTarget, DEFAULT_MAX_NONBASIC_LANDS, (landPriceIsFree(context) ? MAX_NONBASICS_WITHOUT_LIMIT : MAX_NONBASICS_BY_COLORS)[context.identity.size] ?? 0),
  };
  context.landTarget = landTarget;
  context.nonlandTarget = limits.nonlandTarget;
  context.paceRelaxed = false;
  context.slotReserve = 0;
  context.typedReserve = false;
  context.landReserve = null; // null: this try keeps no land money
  if (context.totalBudget != null) {
    const startSpend = acquisitionSpend(buildDeck(state, context.commanders, context), { owned: context.owned });
    const spent = startSpend.known ? startSpend.total : startSpend.known_subtotal;
    context.slotReserve = BUDGET_PACE * Math.max(0, context.totalBudget - spent) / Math.max(1, limits.nonlandTarget - fixedNonlands);
    const typeAmounts = context.complexity.typeCounts;
    if (context.economical && typeAmounts && typeDeficit(typeAmounts, countRequestedTypes(state.entries, typeAmounts)) > 0) {
      context.typedReserve = true;
      const reserve = completionReserve(state.entries, context);
      context.typedReserve = Number.isFinite(reserve) && Math.round((spent + reserve) * 100) / 100 <= context.totalBudget;
    }
    // The cheapest and the asked-first tries, and a budget that cannot finish the deck, need all the money for spells.
    if (!context.economical && !context.askedFirst && spent + completionReserve(state.entries, context) <= context.totalBudget) {
      const cost = rankedNonbasics(state, context).slice(0, limits.maxNonbasicLands).reduce((sum, { card }) => sum + Math.min(CHEAP_LAND_PRICE, acquisitionCost(card, context)), 0);
      context.landReserve = Math.min(cost, LAND_BUDGET_SHARE * context.totalBudget);
    }
  }
  let roleStops;
  context.timer.timeExcluding('draft', 'analysis', () => {
    if (profile.id === 'B') roleStops = addRoles(state, context, profile, limits);
    if (profile.id !== 'B') roleStops = addRoles(state, context, profile, limits);
    const demandState = cloneState(state);
    if (context.identity.size > 1) addFill(demandState, context, profile, limits);
    if (context.landReserve) context.landReserve = 0;
    addManaBase(state, context, limits, context.identity.size > 1 ? demandState : state);
    addFill(state, context, profile, limits);
    if (state.entries.reduce((sum, entry) => sum + entry.quantity, 0) + context.commanderEntries.reduce((sum, entry) => sum + entry.quantity, 0) === 100) rebalanceBasics(state, context);
  });
  let evaluation = evaluateDeck(buildDeck(state, context.commanders, context), context);
  let improved = { state, evaluation, swaps: 0 };
  if (evaluation.total === 100) {
    improved = context.timer.timeExcluding('repair', 'analysis', () => improveDeck(state, context, profile, evaluation));
    evaluation = improved.evaluation;
    if (settleBasics(improved.state, context)) evaluation = evaluateDeck(buildDeck(improved.state, context.commanders, context), context);
  }
  return {
    profile,
    state: improved.state,
    evaluation,
    swaps: improved.swaps,
    omitted,
    limits,
    // Kept per build: buildDecks may run a second, cheaper build and keep either one.
    budgetRejected: context.budgetRejected,
    budgetNames: context.budgetNames,
    roleStops,
    candidateLimitHit: context.candidateLimitHit,
  };
}

function initialPartials(partialDeck, context) {
  if (!partialDeck) return { entries: [], partialLands: 0, unknown: [], invalid: [] };
  const unknown = [];
  const invalid = [];
  const entries = [];
  for (const entry of partialDeck.unknown ?? []) unknown.push({ ...entry, code: 'unknown-card' });
  for (const entry of partialDeck.main) {
    const base = eligibleBase(entry.card, context);
    if (!base.ok) invalid.push({ name: entry.card.name, quantity: entry.quantity, code: base.code, reason: base.reason });
    // The partial list is the user's fixed input: never silently drop one of its cards.
    entries.push({ ...entry, fixed: true, quantity: entry.quantity ?? 1 });
  }
  return {
    entries,
    partialLands: entries.filter((entry) => isLand(entry.card)).reduce((sum, entry) => sum + entry.quantity, 0),
    unknown,
    invalid,
  };
}

function partialOwned(entries) {
  const copies = new Map();
  for (const entry of entries.filter((value) => !isSuppliedBasic(value.card))) {
    const key = entry.card.oracle_id ?? normalizeName(entry.card.name);
    const existing = copies.get(key);
    if (existing) existing.quantity += entry.quantity ?? 1;
    else copies.set(key, { card: entry.card, name: entry.card.name, quantity: entry.quantity ?? 1, lots: [] });
  }
  const matched = [...copies.values()].sort((left, right) => left.name.localeCompare(right.name));
  return {
    matched,
    basics: [],
    unmatched: [],
    tokens: [],
    totalInput: matched.reduce((sum, entry) => sum + entry.quantity, 0),
    tiers: { printing: 0, name: 0, unresolved: 0 },
    matchedQuantity: matched.reduce((sum, entry) => sum + entry.quantity, 0),
  };
}

// #351: name each refused commander once with the reason the existing
// validation checks give, instead of joining bare names from several checks.
function detailNamesCard(detail, name) {
  const text = String(detail ?? '');
  const at = text.indexOf(name);
  if (at === -1) return false;
  const before = at === 0 ? '' : text[at - 1];
  const after = text[at + name.length] ?? '';
  return (!before || /[\s(,]/.test(before)) && (!after || /[\s(,)]/.test(after));
}

function commanderRejectionMessage(checks, commanders) {
  const namedCheck = (card, id, status) => checks.some(
    (check) => check.id === id && check.status === status && detailNamesCard(check.detail, card.name),
  );
  const messages = [];
  let unknownLegalityReported = false;
  for (const card of commanders) {
    const legality = card.legalities?.commander;
    if (legality !== 'legal' && legality !== 'banned' && legality !== 'not_legal') {
      messages.push(`${card.name} has unknown Commander legality`);
      unknownLegalityReported = true;
    } else if (namedCheck(card, 'banned', 'fail') || legality === 'banned') {
      const profileBan = checks.some(
        (check) => check.id === 'banned' && check.status === 'fail' && detailNamesCard(check.detail, card.name) && /\(profile ban\)/i.test(check.detail),
      );
      messages.push(`${card.name} is banned in Commander${profileBan ? ' (profile ban)' : ''}`);
    } else if (legality === 'not_legal' || namedCheck(card, 'legality', 'fail')) {
      messages.push(`${card.name} is not legal in Commander`);
    } else if (namedCheck(card, 'commander', 'fail')) {
      const background = checks.some(
        (check) => check.id === 'commander' && check.status === 'fail' && detailNamesCard(check.detail, card.name) && /background without Choose a Background/i.test(check.detail),
      );
      messages.push(background
        ? `${card.name} is a Background without a Choose a Background commander`
        : `${card.name} cannot be a commander: it is not a legendary creature, a legendary Vehicle or Spacecraft with power and toughness, or a card that says it can be your commander`);
    } else if (namedCheck(card, 'commander', 'unknown') || !card.type_line || card.oracle_text == null) {
      messages.push(`${card.name} has unknown card type or card text, so commander eligibility is unknown`);
    }
  }
  // Count and partner errors are about the pair, not one named card.
  for (const check of checks) {
    if (!check.detail || commanders.some((card) => detailNamesCard(check.detail, card.name))) continue;
    if (unknownLegalityReported && /legality unknown/i.test(check.detail)) continue;
    messages.push(check.id === 'partner' ? `partner pairing: ${check.detail}` : check.detail);
  }
  return messages.length ? messages.join('; ') : checks.map((check) => check.detail ?? check.label).join('; ');
}

function contextFor(request, options) {
  const cards = options.cards;
  if (!Array.isArray(cards) || !cards.length) throw requestError('missing-cards', 'build needs card facts from loadCards');
  const index = createNameIndex(cards);
  const partial = options.partialDeck ?? null;
  const commanderNames = request.commanders.length
    ? request.commanders
    : (partial?.commanders ?? []).map((entry) => entry.card.name);
  if (!commanderNames.length) throw requestError('missing-commander', 'build needs at least one commander, in the request or the partial deck');
  if (partial?.commanders?.length && request.commanders.length) {
    const fixed = partial.commanders.map((entry) => normalizeName(entry.card.name)).sort();
    if (JSON.stringify(fixed) !== JSON.stringify(request.commanders.map(normalizeName).sort())) throw requestError('commander-mismatch', 'request commanders must match the fixed partial commanders');
  }
  const commanders = partial?.commanders?.length ? partial.commanders.map((entry) => entry.card) : commanderNames.map((name) => {
    const result = resolveName(index, name);
    if (result.unknown) throw requestError('unknown-card', unknownNameMessage(name));
    if (result.ambiguous) throw requestError('ambiguous-card', `Ambiguous name "${name}": ${result.ambiguous.join(', ')}`);
    return result.card;
  });
  const commanderEntries = partial?.commanders?.length ? partial.commanders.map((entry) => ({ ...entry })) : commanders.map((card) => ({ card, quantity: 1, section: 'commander' }));
  const identity = new Set(commanders.flatMap((card) => card.color_identity ?? []));
  if (commanders.some((card) => !Array.isArray(card.color_identity))) throw requestError('identity-unknown', 'commander color identity is unknown');
  const commanderDeck = {
    commanders: commanders.map((card) => ({ card, quantity: 1, section: 'commander' })),
    main: [], excluded: [], excludedUnknown: [], unknown: [],
  };
  const commanderValidation = validateDeck(commanderDeck);
  const blocking = commanderValidation.checks.filter((check) => ['commander', 'partner', 'banned', 'legality'].includes(check.id) && check.status !== 'pass');
  if (blocking.length) throw requestError('invalid-commander', commanderRejectionMessage(blocking, commanders));

  // Both CSV modes use the supplied collection for ownership.
  const pool = ['csv', 'csv-plus-buys'].includes(request.pool.kind) ? (options.pool ?? null) : null;
  if (['csv', 'csv-plus-buys'].includes(request.pool.kind) && !pool) throw requestError('missing-pool', 'pool.kind is "csv" but no resolved collection was supplied');
  const strictOwnedPool = options.strictOwnedPool === true && request.pool.kind === 'csv';
  if (pool && !pool.matched.length && request.pool.kind === 'csv' && !strictOwnedPool) throw requestError('empty-pool', 'the supplied collection resolved no cards');
  const reserved = Array.isArray(options.reserved) ? options.reserved : [];
  if (reserved.length && !['csv', 'csv-plus-buys'].includes(request.pool.kind)) {
    throw requestError('reserve-needs-pool', 'reserved cards need a CSV pool; any-card builds have no owned copies to reserve');
  }
  const reservation = reserved.length ? reservePoolCopies(pool, reserved, index) : null;
  const draftPool = reservation ? reservation.pool : pool;
  const review = options.review ?? null;
  if (review != null && (!isPlainObject(review) || !isPlainObject(review.cards))) throw requestError('invalid-review', 'review must be an object with a cards map');
  const plan = request.themes.plan ?? normalizePlan(options.plan ?? null);
  // #1023: the plan's playbooks (lib/theme-playbooks.json, or options.playbooks) are the theme; the caller may pass the resolved one.
  const theme = options.theme !== undefined ? options.theme : plan ? themeContext(plan, cards, options.playbooks) : null;
  // A plan that names no playbook, or a request with no preferred theme, supplies no
  // theme evidence; automatic terms are never reported as a match.
  const themeRequested = Boolean(theme) || request.themes.preferred.length > 0;
  // A fill list is the user's own starting deck: its cards are already owned, so
  // a supplied collection stays authoritative and otherwise only new cards are charged.
  const owned = options.owned ?? draftPool ?? (partial
    ? partialOwned([...partial.commanders, ...partial.main])
    : null);
  const reviewByName = new Map(Object.entries(review?.cards ?? {}).map(([name, roles]) => [normalizeName(name), roles]));
  const tags = options.tags ?? null;
  const cedhSignal = options.cedhSignal ?? null;
  const speedMemo = options.speedMemo ?? null;

  const fixedNames = [
    ...request.keep,
    ...commanders.map((card) => card.name),
    ...(partial?.main ?? []).map((entry) => entry.card.name),
  ];
  const conflicts = socialExclusionConflicts(request.socialPolicy, fixedNames);
  if (conflicts.length) {
    throw requestError('social-exclusion-conflict', `explicitly excluded card(s) are also fixed or protected: ${conflicts.join(', ')}`);
  }
  const excludeCards = new Map();
  for (const name of request.socialPolicy.excludedCards) {
    excludeCards.set(normalizeName(name), 'excluded by the explicit social policy');
  }
  const realDecks = matchRefDecks(options.refs?.decks ?? [], commanders.map((card) => card.name));
  const { decks: refDecks, written } = referenceDecksFor(realDecks, options.commanderCards, commanders);
  const highLimit = manaLimitFor(options.commanderCards, commanders);
  const manaLimit = highLimit ?? PRECON.nonlandAverageMv;
  const rampMin = highLimit ? HIGH_CURVE_RAMP : PRECON.ramp;
  const landMin = highLimit ? HIGH_CURVE_LANDS : PRECON.lands.min;
  const landMax = highLimit ? HIGH_CURVE_LANDS : PRECON.lands.max;
  const inclusion = new Map(countInclusion(refDecks).map((row) => [normalizeName(row.name), row.count]));
  const generalShare = refDecks.length === 0
    ? generalInclusion(options.refs?.decks ?? [], cards, (name) => resolveName(index, name).card ?? null, commanders)
    : null;
  const inferredTerms = commanderTribeTerms(cards, commanders, !plan && request.themes.preferred.length === 0);
  const seeds = themeSeeds(cards, request.themes.preferred, plan, inferredTerms, commanders, index);
  const everyTypeCap = seeds.filter((seed) => seed.creatureType).length >= 2 && !commanders.some(hasEveryCreatureType)
    ? EVERY_TYPE_MAIN_DECK_CAP : null;
  const requestedSeeds = seeds.filter((seed) => seed.requested);
  const creatureTypeTheme = requestedSeeds.length > 0 && requestedSeeds.every((seed) => seed.creatureType);
  const cardTypeSeeds = requestedSeeds.filter((seed) => CARD_TYPE_THEMES.has(seed.concept));
  for (const seed of cardTypeSeeds) seed.payoffShare = playedShare(inclusion, [{ matches: seed.payoffs }], index);
  const preferredThemeShare = creatureTypeTheme ? CREATURE_TYPE_THEME_SHARE
    : Math.max(PREFERRED_THEME_SHARE, playedShare(inclusion, requestedSeeds.filter((seed) => !seed.creatureType), index));
  // #1956: guessed mechanic concepts stay separate from theme seeds so theme
  // scores, caps and role picks do not change; they only steer fill and swaps.
  // A commander with reference decks needs no guess: their inclusion already shows its mechanics.
  const mechanicEligible = !plan && request.themes.preferred.length === 0 && refDecks.length === 0
    && !seeds.some((seed) => seed.requested || seed.automatic === true);
  let mechanicConcepts = mechanicEligible ? commanderMechanicTerms(commanders) : [];
  if (mechanicEligible && mechanicConcepts.length === 0) {
    mechanicConcepts = abilityConcepts(commanders);
  }
  const mechanicNames = new Set();
  const cardTypeNames = new Set();
  for (const concept of mechanicConcepts) {
    if (ABILITY_GROUP_IDS.has(concept)) {
      for (const name of abilityMatchNames(cards, concept)) mechanicNames.add(name);
      continue;
    }
    const report = suggestThemePlan(cards, { theme: concept, guessed: true });
    for (const name of conceptSeedMatchNames(report)) {
      mechanicNames.add(name);
      if (CARD_TYPE_CONCEPTS.has(concept)) cardTypeNames.add(name);
    }
  }
  const mechanicLimited = mechanicConcepts.length > 0
    && !mechanicConcepts.some((concept) => CARD_TYPE_CONCEPTS.has(concept));
  // #613: inferred terms steer ranking, so report the ones that entered the
  // seeds but were not already asked for. They are never theme evidence.
  const inferredKeys = new Set(inferredTerms.map(normalizeName));
  const preferredKeys = new Set(request.themes.preferred.map(normalizeName));
  const hintTerms = !plan
    ? [
      ...seeds.filter((seed) => inferredKeys.has(normalizeName(seed.term)) && !preferredKeys.has(normalizeName(seed.term))).map((seed) => seed.term),
      ...mechanicConcepts.filter((term) => !preferredKeys.has(normalizeName(term)) && !inferredKeys.has(normalizeName(term))),
    ]
    : [];
  const themeHints = hintTerms.length ? { source: 'commander-text', terms: hintTerms } : null;
  const context = {
    refCount: refDecks.length, realRefCount: realDecks.length, writtenEntries: (written[1]?.cards ?? []).map((entry) => ({ card: resolveName(index, entry.name)?.card })).filter((entry) => entry.card),
    inclusion, generalInclusion: generalShare, curveSum: 0, curveCount: 0, curveBucketCounts: [0, 0, 0, 0, 0, 0],
    cards, index, commanders, commanderEntries, identity, partialDeck: partial, ruleCache: new Map(), costCache: new Map(), seedRoleCache: new Map(),
    candidateCache: options.disableCandidateCache ? null : new Map(),
    pool: draftPool, strictOwnedPool, allowBuys: request.pool.kind === 'csv-plus-buys', owned, review, reviewByName, plan, theme, tags, forgeLists: options.forgeLists, cedhSignal, speedMemo,
    reserved: reservation?.report ?? emptyReservation(),
    reservedOut: reservation?.reservedOut ?? 0,
    preferred: request.themes.preferred,
    preferredThemeShare,
    themeRequested,
    themeSeeds: seeds,
    everyTypeCap,
    sweepers: request.themes.preferred.some((term) => /\b(?:control|wipes?|sweep)/i.test(term)) ? new Set() : tags?.tags?.get('sweeper') ?? new Set(),
    mechanicNames,
    cardTypeNames,
    mechanicLimited,
    mechanicShare: mechanicConcepts.some((concept) => WIDE_ABILITIES.has(concept)) ? WIDE_ABILITY_SHARE : MECHANIC_SHARE,
    mechanicOpen: mechanicNames.size > 0,
    themeHints,
    payoffConcepts: new Set(commanderMechanicTerms(commanders)),
    avoid: request.themes.avoid,
    complexity: request.complexity,
    manaLimit,
    rampMin,
    landMin,
    landMax,
    bracket: request.bracket,
    noGos: request.noGos,
    socialPolicy: request.socialPolicy,
    perCard: request.budget.maxPerCard,
    totalBudget: request.budget.maxTotal,
    keepNames: new Set([...(request.keep ?? []), ...((partial?.main ?? []).map((entry) => entry.card.name))].map(normalizeName)),
    funNames: new Set(request.fun.map(normalizeName)),
    seed: request.seed ?? 'default',
    excludeCards,
    commanderNames: new Set(commanders.map((card) => normalizeName(card.name))),
    bucketByCard: new Map(),
    priorNames: new Set(),
    includeUnreleased: options.includeUnreleased === true,
    evaluations: 0,
    candidateChecks: 0, totalCandidateChecks: 0, candidateLimitHit: false, searchCandidateTruncated: false,
    maxCandidateChecks: options.maxCandidateChecks ?? DEFAULT_MAX_CANDIDATE_CHECKS,
    maxEvaluations: options.maxEvaluations ?? DEFAULT_MAX_EVALUATIONS,
    maxSwaps: options.maxSwaps ?? DEFAULT_MAX_SWAPS,
  };
  // Count every card the active request limits exclude, including cards that
  // would fail another candidate filter too. Missing data is counted here,
  // never treated as a pass.
  context.activeLimits = activeRequestLimits(context.complexity);
  context.requestLimitExcluded = {};
  for (const card of cards) {
    // The command zone is exempt from every request limit.
    const failure = requestLimitFailure(card, context.complexity, { commander: context.commanderNames.has(normalizeName(card.name)) });
    if (!failure) continue;
    context.requestLimitExcluded[failure.code] = (context.requestLimitExcluded[failure.code] ?? 0) + 1;
  }
  // Candidate filter only: a fixed keep or partial-deck card is still the user's
  // choice, but the builder never adds a card whose printings are all unreleased
  // or whose mana cannot work in this deck (#2105).
  const themeText = [...request.themes.preferred, ...(plan?.playbooks ?? [])].join(' ').toLowerCase();
  const eligible = cards.filter((card) => eligibleBase(card, context).ok);
  const released = context.includeUnreleased ? eligible : eligible.filter((card) => card.unreleased !== true);
  context.unreleasedExcluded = eligible.length - released.length;
  const candidates = released.filter((card) => deadManaReason(card, { identity, commanders, theme: themeText }) == null);
  context.nonlandUniverse = candidates.filter((card) => !isLand(card));
  context.landUniverse = candidates.filter((card) => isLand(card));
  context.bucketByCard = playbookBucketMap(theme, candidates);
  context.protectedNames = new Set([
    ...context.keepNames,
    ...context.commanderNames,
  ]);
  return context;
}

function buildBase(request, context) {
  const partial = initialPartials(context.partialDeck, context);
  const landTarget = desiredLandTarget(request, partial.partialLands, context);
  const state = { entries: partial.entries, unknown: partial.unknown, excluded: context.partialDeck?.excluded ?? [], excludedUnknown: context.partialDeck?.excludedUnknown ?? [] };
  for (const name of request.keep) {
    if (context.commanderNames.has(normalizeName(name)) || selectedNames(state).has(normalizeName(name)) || state.unknown.some((entry) => normalizeName(entry.name) === normalizeName(name))) continue;
    const result = resolveName(context.index, name);
    if (result.ambiguous) throw requestError('ambiguous-card', `Ambiguous name "${name}": ${result.ambiguous.join(', ')}`);
    if (result.unknown) state.unknown.push({ name, quantity: 1, code: 'unknown-card', reason: unknownNameMessage(name) });
    else state.entries.push({ card: result.card, quantity: 1, fixed: true });
  }
  return {
    state,
    landTarget,
    partialUnknown: partial.unknown,
    partialInvalid: partial.invalid,
    partialKeeps: context.keepNames.size,
  };
}

export function buildDecks(input, options = {}) {
  const timer = options.timer ?? createBuildTimer();
  const request = timer.time('request', () => normalizeBuildRequest(input));
  if (request.intent === 'fill' && !options.partialDeck) throw requestError('missing-deck', 'intent "fill" needs a partial deck');
  if (request.intent === 'build' && options.partialDeck) throw requestError('invalid-request', 'a partial deck needs intent "fill"');
  const { context, base } = timer.time('context', () => {
    const built = contextFor(request, options);
    built.timer = timer;
    return { context: built, base: buildBase(request, built) };
  });
  const prior = [];
  const variants = [];
  const variantCount = request.variants ?? DEFAULT_VARIANTS;
  // Keep the historical budget for each profile so requesting fewer takes gives the same prefix.
  for (let index = 0; index < variantCount; index += 1) {
    const profile = PROFILES[index];
    context.priorNames = new Set(prior.flatMap((entry) => [...selectedNames(entry.state)]));
    // Later takes hold back half their share to differ from the earlier ones; the first take has nothing to differ from (#2052).
    context.searchLimit = Math.floor(context.maxEvaluations * (index === 0 ? 1 : index + 0.5) / DEFAULT_VARIANTS);
    context.curveSearchLimit = Math.floor(context.maxEvaluations * (index + 1) / DEFAULT_VARIANTS);
    context.economical = false;
    context.askedFirst = false;
    context.expectedEntries = context.writtenEntries;
    let built = buildVariant(profile, base, context);
    // #2419: the deck can end with less support than its written list promised; build once more with that deck as the measure.
    if (context.writtenEntries.length && holdsUnsupportedReward(built.state.entries, context)) {
      context.expectedEntries = built.state.entries;
      const again = buildVariant(profile, base, context);
      if (repairDistance(again.evaluation, context) - repairDistance(built.evaluation, context) < 0.05) built = again; // a sliver of mana odds, no missed minimum
      else context.expectedEntries = context.writtenEntries;
    }
    const typeAmounts = context.complexity.typeCounts;
    const deficit = typeAmounts && context.totalBudget != null ? typeDeficit(typeAmounts, countRequestedTypes(built.state.entries, typeAmounts)) : 0;
    const typeRetry = deficit > 0 && [...built.budgetRejected.values()].includes('total-budget');
    const budgetRetry = context.totalBudget != null && (built.evaluation.total < 100 || built.omitted.some((entry) => ['total-budget', 'price-unknown'].includes(entry.code)));
    const missesAskedJob = () => built.evaluation.analysis.precon.metrics.some(({ key, value }) => value < context.complexity.roleCounts?.[key]?.min);
    if (budgetRetry || typeRetry || (context.totalBudget != null && missesAskedJob())) {
      const pressed = !built.evaluation.spend.known || built.evaluation.spend.total > context.totalBudget
        || built.omitted.some((entry) => ['total-budget', 'price-unknown'].includes(entry.code));
      context.economical = true;
      const cheaper = buildVariant(profile, base, context);
      const improvesTypes = typeRetry && cheaper.evaluation.total === 100 && cheaper.evaluation.hard.ok
        && typeDeficit(typeAmounts, countRequestedTypes(cheaper.state.entries, typeAmounts)) < deficit
        && preservesRoleFloors(built.state, cheaper.state, context);
      const beforeDistance = repairDistance(built.evaluation, context);
      const cheaperDistance = repairDistance(cheaper.evaluation, context);
      const improvesEconomy = budgetRetry && (cheaperDistance < beforeDistance
        || (cheaperDistance === beforeDistance && compareObjectiveScores(cheaper.evaluation.score, built.evaluation.score) < 0));
      // The cap constrained purchases only when the cheaper build is the one kept.
      if (improvesTypes || improvesEconomy) built = { ...cheaper, budgetConstrained: pressed || improvesTypes };
      // A small budget can be spent before a requested job's turn: try that job first and keep the deck that misses less.
      if (missesAskedJob()) {
        context.economical = false;
        context.askedFirst = true;
        const askedFirst = buildVariant(profile, base, context);
        context.askedFirst = false;
        if (repairDistance(askedFirst.evaluation, context) < repairDistance(built.evaluation, context)
          && preservesRoleFloors(built.state, askedFirst.state, context)
          && preservesTypeAmounts(built.state, askedFirst.state, context)) built = { ...askedFirst, budgetConstrained: pressed };
        else context.economical = true;
      }
    }
    context.searchLimit = Math.floor(context.maxEvaluations * (index + 1) / DEFAULT_VARIANTS);
    let adjustments = 0;
    context.timer.timeExcluding('repair', 'analysis', () => {
      if (index > 0 && built.evaluation.total === 100 && built.evaluation.hard.ok) {
        const diversified = diversifyDeck(built.state, prior, context, profile, request.diversity.minimumNonlandDifferences, built.evaluation);
        adjustments = diversified.adjustments;
        if (adjustments) built = { ...built, state: diversified.state, evaluation: diversified.evaluation };
      }
      const rechecked = recheckConditionalLands(built.state, context, built.limits, built.evaluation);
      if (rechecked.swaps) built = { ...built, state: rechecked.state, evaluation: rechecked.evaluation };
      if (rechecked.notes?.length) built = { ...built, repairNotes: [...(built.repairNotes ?? []), ...rechecked.notes] };
    });
    context.timer.time('finalize', () => {
      updateCurve(built.state, context);
      const finalized = variantStatus(built.evaluation, context);
      if (built.candidateLimitHit || context.candidateLimitHit) {
        finalized.open.push(shortfall('candidate-bound', `candidate search stopped at ${context.maxCandidateChecks} checks; remaining choices are unknown`));
        if (finalized.status === 'complete') finalized.status = 'provisional';
      }
      const bracket = bracketForStatus(built.evaluation.bracket, finalized.status);
      const budget = budgetEvidence(context, built);
      prior.push({ state: built.state });
      const deck = built.evaluation.deck;
      // Lands earn no strength credit, so only nonland cards count as unknown popularity.
      const unknownPopularity = deckEntries(deck).filter((entry) => !isLand(entry.card)).reduce((sum, entry) => sum + (!(Number.isFinite(entry.card.edhrec_rank) && entry.card.edhrec_rank > 0) ? entry.quantity ?? 1 : 0), 0);
      variants.push({
        id: profile.id,
        profile: profile.name,
        status: finalized.status,
        deck,
        deck_text: deckListText(deck),
        deck_cards: deckOutput(deck),
        land_reasons: deck.main.filter((entry) => isLand(entry.card) && !isBasicLand(entry.card)).map(({ card }) => {
          const colors = [...new Set([...landProduced(card), ...fetchColors(card, context.identity)])].filter((color) => context.identity.has(color));
          return { name: card.name, reason: colors.length ? `Makes or fetches ${colors.join(', ')} for this deck.` : 'Colour contribution unknown or unavailable; retained for its other role.' };
        }),
        total: built.evaluation.total,
        validation: built.evaluation.validation,
        floors: {
          status: built.evaluation.analysis.precon.status,
          failing: built.evaluation.analysis.precon.failing,
          unknown: built.evaluation.analysis.precon.unknown,
          unreviewed: built.evaluation.analysis.precon.unreviewed,
          metrics: built.evaluation.analysis.precon.metrics,
          reviewed: Boolean(built.evaluation.analysis.review?.complete),
          source: built.evaluation.analysis.precon.source,
        },
        theme: planReport(built.evaluation.analysis, context),
        theme_matches: themeMatchReport(deck, context),
        preferences: built.evaluation.score,
        bracket: { requested: request.bracket, status: bracket.status, reason: bracket.reason ?? null,
          evidence: bracket.evidence ?? null, conflict: bracket.conflict ?? null },
        no_gos: { requested: request.noGos, status: built.evaluation.noGos.status, checks: built.evaluation.noGos.checks ?? [] },
        budget: {
          per_card: request.budget.maxPerCard,
          total: request.budget.maxTotal,
          spend: built.evaluation.spend,
          price_freshness: built.evaluation.priceFreshness,
          exercised: budget.exercised,
          reason: budget.reason,
          excluded_candidates: budget.excluded_candidates,
        },
        scoring: {
          unknown_popularity: unknownPopularity,
          reference_decks: context.realRefCount,
          written_list: context.writtenEntries.length > 0,
          added: deck.main.filter((entry) => !context.keepNames.has(normalizeName(entry.card.name))).map((entry) => ({ name: entry.card.name, ...candidateScore(entry.card, context, profile) })),
        },
        search: { swaps: built.swaps, adjustments },
        shortfalls: finalized.shortfalls,
        warnings: finalized.warnings,
        repair_notes: built.repairNotes ?? [],
        open: finalized.open,
        omitted: built.omitted,
      });
    });
  }
  const min = request.diversity.minimumNonlandDifferences;
  const pairs = [];
  for (let a = 0; a < variants.length; a += 1) {
    for (let b = a + 1; b < variants.length; b += 1) {
      pairs.push({
        variants: `${variants[a].id}/${variants[b].id}`,
        nonland_differences: nonlandDifference(variants[a].deck, variants[b].deck),
        meets_minimum: nonlandDifference(variants[a].deck, variants[b].deck) >= min,
      });
    }
  }
  const diversity = {
    minimum_nonland_differences: min,
    differences: pairs,
    status: pairs.every((pair) => pair.meets_minimum) ? 'ok' : 'insufficient',
    note: pairs.every((pair) => pair.meets_minimum)
      ? 'Every pair differs by at least the requested number of nonland slots.'
      : 'At least one pair is closer than the requested diversity threshold; the decks are returned but are not claimed to be diverse alternatives.',
  };
  // No ranking preference keeps the historical A/B/C order. A ranking policy
  // ranks the returned variants and never removes one; equal preferences keep A/B/C.
  if (hasSocialRankingPreference(request.socialPolicy)) {
    variants.sort((a, b) => compareObjectiveScores(a.preferences, b.preferences) || a.id.localeCompare(b.id));
  }
  const statuses = variants.map((variant) => variant.status);
  const status = statuses.includes('incomplete') ? 'incomplete' : statuses.includes('provisional') || diversity.status !== 'ok' ? 'provisional' : 'complete';
  const totalEvaluations = context.evaluations;
  return {
    schema_version: SCHEMA_VERSION,
    scope: 'deck-builder',
    intent: request.intent,
    manaLimit: context.manaLimit,
    status,
    timings: timer.snapshot(),
    request,
    social_policy: socialPolicyReport(request.socialPolicy, { legacyNotes: request.socialPreferences }),
    reserved: context.reserved,
    variants,
    theme_hints: context.themeHints,
    diversity,
    search: {
      stages: [...BUILD_STAGES],
      evaluations: totalEvaluations,
      candidate_checks: context.totalCandidateChecks,
      bounds: {
        max_evaluations: context.maxEvaluations + variantCount * 2,
        max_search_evaluations: context.maxEvaluations,
        max_candidate_checks_per_build: context.maxCandidateChecks,
        max_swaps_per_variant: context.maxSwaps,
        curve_repair_may_exceed_swap_limit: true,
        max_add_candidates: DEFAULT_MAX_ADD_CANDIDATES,
        max_cut_candidates: DEFAULT_MAX_CUT_CANDIDATES,
        variants: variantCount,
        minimum_nonland_differences: min,
      },
      complete: totalEvaluations < context.maxEvaluations && !context.searchCandidateTruncated,
      no_global_claim: true,
      truncated: totalEvaluations >= context.maxEvaluations || context.searchCandidateTruncated,
    },
    coverage: {
      cards_considered: context.cards.length,
      eligible_nonlands: context.nonlandUniverse.length,
      eligible_lands: context.landUniverse.length,
      unreleased_excluded: context.unreleasedExcluded,
      pool: ['csv', 'csv-plus-buys'].includes(request.pool.kind)
        ? {
          kind: request.pool.kind,
          resolved: context.pool.matched.length - context.reservedOut,
          reserved_out: context.reservedOut,
          unmatched: context.pool.unmatched.length,
        }
        : { kind: request.pool.kind, note: 'uses the available card universe' },
      review: context.review ? (context.review.cards ? 'supplied' : 'invalid') : 'absent',
      combos: 'unknown',
      plan: context.plan ? (context.theme ? 'supplied' : 'empty') : 'absent',
      bracket: request.bracket == null ? 'not-requested' : 'requested; exact final combo evidence unknown',
      no_gos: request.noGos.length ? request.noGos : 'not-requested',
      social_policy: request.socialPolicy.state === 'neutral' ? 'neutral' : 'ranking-only; explicit excludedCards are hard',
      request_limits: context.activeLimits.length
        ? { active: context.activeLimits, excluded: context.requestLimitExcluded, exempt: context.commanders.map((card) => card.name) }
        : { active: [], excluded: {}, exempt: context.commanders.map((card) => card.name) },
    },
    omitted: {
      plan_cards: variants.flatMap((variant) => variant.omitted),
      partial_cards: [...base.partialUnknown, ...base.partialInvalid],
      alternatives: 'Only the bounded theme/role/mana passes and swap climb were evaluated; other legal packages were not.',
    },
    writes: false,
    limits: [
      'Bounded deterministic staged search; it is not an optimality or impossibility proof.',
      'Three fixed starting biases are used; returned decks are diverse only when the measured nonland difference meets the request.',
      'Theme matches are unreviewed seeds; only a signed plan whose flagged cards all have a playbook entry can certify theme coherence, and review/tag data is never signed. Playbooks steer card ranking; they do not force cards into the deck.',
      'Structured social policy ranks variants and swaps only; only explicit excludedCards are hard, and they fail clearly when fixed/kept.',
      'Popularity and reference inclusion are strength proxies; actual fun and strength are unknown.',
      'Combos and exact bracket evidence are unknown for the final changed list unless supplied by a separate exact check; unknown never passes.',
      'Prices are daily estimates; a paid copy with an unknown price never counts as zero under a budget.',
      'Request limits (name, mana values, printed dates, types, rarities) exempt commanders and supplied basics; mana-value, type and rarity limits also exempt every land; printed-date and name limits cover nonbasic lands. The coverage report names the exempt commander(s).',
      'A rarity limit matches any printing: a card passes when any printing has one of the allowed rarities. Missing mana value, release date or rarity never passes a limit.',
      'No files are written and no deck is applied automatically.',
    ],
  };
}

// Refresh only the final decks; construction remains synchronous and offline.
export function finalizeBuildEvidence(result, evidence, { review = null, theme = null, tags = null, forgeLists = null, cedhSignal = null, speedMemo = null } = {}) {
  const variants = result.variants.map((variant, index) => {
    const facts = evidence[index] ?? {};
    const known = facts.combos != null && facts.spellbook != null && !facts.comboLookupFailed;
    const analysis = applyRequestedLimits(
      analyzeDeck(variant.deck, { review, plan: deckThemeDocument(theme, variant.deck), tags, forgeLists, cedhSignal, speedMemo, manaLimit: result.manaLimit, ...facts }),
      result.request.complexity,
    );
    const bracket = bracketCheck(analysis, result.request.bracket);
    const noGos = noGoCheck(analysis, result.request.noGos, known);
    const shortfalls = variant.shortfalls.filter((entry) => !['bracket', 'no-go'].includes(entry.code));
    const open = variant.open.filter((entry) => !['bracket-unknown', 'bracket-evidence-conflict', 'no-go-unknown', 'combo-unknown'].includes(entry.code));
    const warnings = variant.warnings;
    if (bracket.conflict) open.push(shortfall('bracket-evidence-conflict', bracket.conflict.message));
    // #285: attach a combo only to the category its own facts support. Every
    // combo used to be appended to every bracket and no-go failure.
    const comboLabel = (combo) => (combo?.cards?.length ? combo.cards.join(' + ') : combo?.id ?? null);
    const spellbookCombos = (facts.spellbook?.combos ?? []).filter((combo) => combo.relevant || combo.borderlineRelevant);
    const findMyCombos = analysis.combos?.twoCardCombos ?? [];
    const forgeCombos = analysis.bracket.forge_lists?.combos ?? [];
    const featureHas = (combo, pattern) => (combo?.features ?? []).some((feature) => pattern.test(feature));
    const uniqueNames = (...groups) => [...new Set(groups.flat().filter(Boolean))];
    const twoCardNames = uniqueNames(findMyCombos.map(comboLabel), spellbookCombos.map(comboLabel), forgeCombos.map(comboLabel));
    const massLandNames = uniqueNames(
      spellbookCombos.filter((combo) => combo.massLandDenial === true).map(comboLabel),
      findMyCombos.filter((combo) => featureHas(combo, /mass land denial/i)).map(comboLabel),
    );
    const extraTurnNames = uniqueNames(
      spellbookCombos.filter((combo) => combo.extraTurn === true).map(comboLabel),
      findMyCombos.filter((combo) => featureHas(combo, /extra turn/i)).map(comboLabel),
    );
    const warpNames = uniqueNames(spellbookCombos
      .filter((combo) => combo.lock === true || combo.skipTurns === true || combo.controlAllOpponents === true
        || combo.controlSomeOpponents === true || combo.massLandDenial === true || combo.extraTurn === true)
      .map(comboLabel));
    const namesByRule = {
      mass_land_denial: massLandNames,
      extra_turns: extraTurnNames,
      two_card_combos: twoCardNames,
      combo_warp: warpNames,
    };
    const namesByNoGo = {
      'mass-land-denial': massLandNames,
      'extra-turns': extraTurnNames,
      'two-card-combos': twoCardNames,
    };
    const withNames = (label, names) => `${label}${names.length ? `: ${names.join('; ')}` : ''}`;
    if (bracket.status === 'fail') {
      const detail = bracket.rules.length
        ? bracket.rules.map((rule) => withNames(rule.label, namesByRule[rule.id] ?? [])).join('; ')
        : withNames(bracket.reason ?? 'flagged rule', twoCardNames);
      shortfalls.push(shortfall('bracket', `requested bracket ${result.request.bracket} is broken: ${detail}`));
    } else if (bracket.status === 'unknown') open.push(shortfall('bracket-unknown', `requested bracket ${result.request.bracket} is unknown: ${bracket.reason}`));
    if (noGos.status === 'fail') {
      const detail = noGos.checks
        .filter((check) => check.status === 'fail')
        .map((check) => withNames(check.label, namesByNoGo[check.no_go] ?? []))
        .join('; ');
      shortfalls.push(shortfall('no-go', `requested no-go is broken: ${detail || noGos.reason}`));
    } else if (noGos.status === 'unknown') open.push(shortfall('no-go-unknown', `requested no-go is unknown: ${noGos.reason}`));
    if (!known) open.push(shortfall('combo-unknown', facts.skipped ? 'combo check skipped (--no-combos); combos unknown' : 'combo lookup failed; combos unknown'));
    const status = shortfalls.length ? 'incomplete' : open.length ? 'provisional' : 'complete';
    const bracketView = bracketForStatus(bracket, status);
    return { ...variant, bracket: { requested: result.request.bracket, status: bracketView.status, reason: bracketView.reason ?? null,
        evidence: bracketView.evidence ?? null, conflict: bracketView.conflict ?? null },
      no_gos: { requested: result.request.noGos, status: noGos.status, checks: noGos.checks ?? [] },
      preferences: { ...variant.preferences, social: assessSocialPolicy(analysis, result.request.socialPolicy, { combosKnown: known }) },
      combo_check: known ? 'checked' : facts.skipped ? 'skipped (--no-combos)' : 'unknown', shortfalls, warnings, open,
      status };
  });
  const floorPassed = (variant) => variant.floors.status === 'pass' ? 1 : 0;
  const statusRank = (variant) => variant.status === 'complete' ? 0 : variant.status === 'incomplete' ? 2 : 1;
  const numberText = (value) => {
    if (value == null || !Number.isFinite(Number(value))) return 'unknown';
    const rounded = Math.round(Number(value) * 100) / 100;
    return String(Object.is(rounded, -0) ? 0 : rounded);
  };
  const toleranceText = (tolerance) => tolerance === 2 ? '2 pp' : tolerance > 0 ? `${Math.round(tolerance * 100)}%` : null;
  const objectivesText = (a, b) => OBJECTIVE_ORDER.map((key) => {
    const left = a.preferences?.[key];
    const right = b.preferences?.[key];
    const leftKnown = left?.known === true && Number.isFinite(Number(left.value));
    const rightKnown = right?.known === true && Number.isFinite(Number(right.value));
    const tolerance = OBJECTIVE_TOLERANCES[key] ?? 0;
    const tied = leftKnown && rightKnown && Math.abs(Number(left.value) - Number(right.value)) <= tolerance;
    const within = tied && toleranceText(tolerance) ? ` (within ${toleranceText(tolerance)})` : '';
    return `${key} ${leftKnown ? numberText(left.value) : 'unknown'} vs ${rightKnown ? numberText(right.value) : 'unknown'}${within}`;
  }).join(', ');
  const spendText = (variant) => {
    const spend = variant.budget?.spend;
    if (!spend) return 'unknown';
    if (spend.known === true && Number.isFinite(Number(spend.total))) return `$${Number(spend.total).toFixed(2)}`;
    const subtotal = Number.isFinite(Number(spend.known_subtotal)) ? `$${Number(spend.known_subtotal).toFixed(2)}` : 'unknown';
    const copies = spend.unknown_paid_copies == null ? '' : `; ${spend.unknown_paid_copies} paid copy/copies without a price`;
    return `unknown (known subtotal ${subtotal}${copies})`;
  };
  const cardsText = (a, b) => {
    const index = (variant) => {
      const map = new Map();
      for (const entry of variant.deck?.main ?? []) {
        const name = entry.card?.name ?? entry.name;
        if (name) map.set(normalizeName(name), { name, quantity: entry.quantity ?? 1 });
      }
      return map;
    };
    const left = index(a);
    const right = index(b);
    const onlyLeft = [];
    const onlyRight = [];
    const quantities = [];
    for (const [key, entry] of left) {
      const other = right.get(key);
      if (!other) onlyLeft.push(entry.name);
      else if (other.quantity !== entry.quantity) quantities.push(`${entry.name} ${entry.quantity} vs ${other.quantity}`);
    }
    for (const [key, entry] of right) if (!left.has(key)) onlyRight.push(entry.name);
    const parts = [];
    if (onlyLeft.length) parts.push(`only in ${a.id}: ${onlyLeft.join(', ')}`);
    if (onlyRight.length) parts.push(`only in ${b.id}: ${onlyRight.join(', ')}`);
    if (quantities.length) parts.push(`quantity differs: ${quantities.join(', ')}`);
    return parts.length ? parts.join('; ') : 'no card differences';
  };
  const reason = (a, b) => {
    if (!b) return 'Only take.';
    const values = `Objectives: ${objectivesText(a, b)}.`;
    if (statusRank(a) !== statusRank(b)) return `The ${a.status} take ranks ahead of the ${b.status} take. ${values}`;
    if (floorPassed(a) !== floorPassed(b)) return `${floorPassed(a) ? 'Passes' : 'Misses'} the precon floors; the next take ${floorPassed(a) ? 'does not' : 'passes'}. ${values}`;
    for (const key of OBJECTIVE_ORDER) {
      const comparison = compareObjectiveScores({ [key]: a.preferences?.[key] }, { [key]: b.preferences?.[key] });
      if (comparison === 0) continue;
      if (comparison < 0) return `Leads on ${key} after higher objectives tie. ${values}`;
      break;
    }
    return `Tied on measured objectives; original take order breaks the tie. ${values} Spend: ${spendText(a)} vs ${spendText(b)}. Cards: ${cardsText(a, b)}.`;
  };
  variants.sort((a, b) => statusRank(a) - statusRank(b) || floorPassed(b) - floorPassed(a) || compareObjectiveScores(a.preferences, b.preferences) || a.id.localeCompare(b.id));
  const ranked = variants.map((variant, index) => ({ ...variant, rank: index + 1, rank_reason: `${index === 0 ? reason(variant, variants[1]) : `Behind ${variants[index - 1].id}: ${reason(variants[index - 1], variant)}`} Theme terms: ${variant.theme_matches.terms.join(', ') || 'unknown'}; matched cards: ${variant.theme_matches.count ?? 'unknown'}; unreviewed seeds.` }));
  const statuses = ranked.map((variant) => variant.status);
  return { ...result, variants: ranked, status: statuses.includes('incomplete') ? 'incomplete' : statuses.includes('provisional') || result.diversity.status !== 'ok' ? 'provisional' : 'complete',
    coverage: { ...result.coverage, combos: ranked.every((variant) => variant.combo_check === 'checked') ? 'checked' : 'unknown', bracket: result.request.bracket == null ? 'not-requested' : 'requested; final evidence assessed' } };
}
