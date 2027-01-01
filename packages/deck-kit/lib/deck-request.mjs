import { createNameIndex, isOrdinaryCard, resolveName, unknownNameMessage } from './data.mjs';
// Phase 8 / #37: one strict DeckRequest plus a bounded, offline, deterministic
// interpreter for build/fill/suggest requests. The interpreter accounts for every
// meaningful span; any unclear remainder stops execution and comes back as a
// question. It never guesses a commander, budget, pool, bracket or intent.
import { normalizeBuildRequest } from './deck-builder.mjs';
import { normalizeSocialPolicy, socialExclusionConflicts } from './social-policy.mjs';
import { CREATURE_TYPE_VOCABULARY } from './creature-types.mjs';
import { guessedTextThemeConcept, textThemeConcept, typeForms } from './theme-plan.mjs';
import { normalizeName, formatPrice } from './util.mjs';
export { normalizeName };
import { commanderCardEligibility, validateDeck } from './validate.mjs';
import { PRECON } from './analysis.mjs';

export function isRequestCommander(card) {
  return commanderCardEligibility(card) === 'legal'
    && (card.legalities?.commander == null || card.legalities.commander === 'legal');
}

export function cardNames(card) {
  if (!card || typeof card.name !== 'string' || !card.name) return [];
  const names = [card.name];
  const front = card.name.split(' // ')[0];
  if (front && front !== card.name) names.push(front);
  const firstFace = Array.isArray(card.faces) ? card.faces[0]?.name : null;
  if (typeof firstFace === 'string' && firstFace && !names.includes(firstFace)) names.push(firstFace);
  return names;
}

export function commandersMayPair(cards, firstName, secondName) {
  const find = (name) => (Array.isArray(cards) ? cards : []).find(
    (entry) => entry && typeof entry.name === 'string' && normalizeName(entry.name) === normalizeName(name),
  );
  const first = find(firstName);
  const second = find(secondName);
  if (!first || !second) return false;
  const deck = {
    commanders: [{ card: first, quantity: 1 }, { card: second, quantity: 1 }],
    main: [],
    unknown: [],
  };
  const check = validateDeck(deck).checks.find((entry) => entry.id === 'partner');
  return check?.status === 'pass';
}

export const DECK_REQUEST_SCHEMA_VERSION = 1;
export const SUPPORTED_INTENTS = Object.freeze(['build', 'fill', 'suggest']);
// #302: bracket 1-2 expects 9+ / 8+ turn games, so a request to win by turn 6
// or earlier is a fast-win ask that conflicts with those brackets.
export const BRACKET_FAST_WIN_TURN = 6;
export const DECK_REQUEST_KEYS = Object.freeze([
  'schema_version', 'intent', 'format', 'commanders', 'deck', 'pool', 'owned',
  'budget', 'themes', 'complexity', 'keep', 'fun', 'bracket', 'noGos',
  'socialPolicy', 'socialPreferences', 'diversity', 'seed', 'roles', 'playbooks', 'plan',
  'suggest',
]);
const REQUEST_KEY_SET = new Set(DECK_REQUEST_KEYS);
const BUILD_CORE_KEYS = Object.freeze([
  'intent', 'format', 'commanders', 'pool', 'budget', 'themes', 'complexity',
  'keep', 'fun', 'bracket', 'noGos', 'socialPolicy', 'socialPreferences',
  'diversity', 'seed',
]);

function requestError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isUnspecified(value) {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.values(value).every(isUnspecified);
  return false;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameValue(left, right) {
  return stable(left) === stable(right);
}

function knownKeys(value, allowed, name) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw requestError('invalid-request', `${name} has unknown field(s): ${unknown.join(', ')}`);
}

function stringValue(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw requestError('invalid-request', `${name} must be a non-empty string`);
  return value.trim();
}

function pathOrObject(value, name) {
  if (value == null) return null;
  if (typeof value === 'string') return stringValue(value, name);
  if (isPlainObject(value)) return value;
  throw requestError('invalid-request', `${name} must be an object or a JSON file path`);
}

// #394: fun has one representation for "surprise me": an empty list. Explicit
// card or keyword strings keep their existing meaning. Free text is never
// silently dropped, because the builder only scores exact card names.
const FUN_FREE_TEXT_HINT = 'Fun takes exact card names, so free text is not scored. Say "surprise me" to leave fun open, or use a JSON request with "fun": ["Exact Card Name"].';

function normalizeFunInput(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw requestError('invalid-fun', `fun must be a list of exact card names; use an empty list [] (the documented "surprise me" form) to leave fun open. ${FUN_FREE_TEXT_HINT}`);
  }
  return value.map((entry) => entry.trim());
}

function normalizeSuggest(value) {
  if (value == null) return { limit: null, candidates: [] };
  if (!isPlainObject(value)) throw requestError('invalid-request', 'suggest must be a JSON object');
  knownKeys(value, ['limit', 'candidates'], 'suggest');
  let limit = null;
  if (value.limit != null) {
    if (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 5) {
      throw requestError('invalid-request', 'suggest.limit must be an integer 1-5');
    }
    limit = value.limit;
  }
  let candidates = [];
  if (value.candidates != null) {
    if (!Array.isArray(value.candidates) || value.candidates.some((name) => typeof name !== 'string' || !name.trim())) {
      throw requestError('invalid-request', 'suggest.candidates must be a list of non-empty card names');
    }
    candidates = [...new Map(value.candidates.map((name) => [normalizeName(name), name.trim()])).values()];
  }
  return { limit, candidates };
}

// Strict DeckRequest validation. Unknown fields fail; build/fill reuse the #35
// request normalizer so the interpreter cannot invent a different contract.
export function normalizeDeckRequest(input) {
  if (!isPlainObject(input)) throw requestError('invalid-request', 'request must be a JSON object');
  if (input.review != null) throw requestError('invalid-request', 'review is gone: roles come from lib/reviewed-roles.json; use "roles" (a role store file) for another store, or a plan role_overrides entry for one deck');
  knownKeys(input, DECK_REQUEST_KEYS, 'request');
  if (input.schema_version != null && input.schema_version !== DECK_REQUEST_SCHEMA_VERSION) {
    throw requestError('invalid-request', `schema_version must be ${DECK_REQUEST_SCHEMA_VERSION}`);
  }
  if (input.intent == null) throw requestError('missing-intent', 'request.intent is required (build, fill or suggest)');
  if (!SUPPORTED_INTENTS.includes(input.intent)) {
    throw requestError('invalid-request', `unsupported intent ${JSON.stringify(input.intent)}; use build, fill or suggest`);
  }
  const intent = input.intent;

  const planAlias = pathOrObject(input.plan, 'plan');
  const themesInput = input.themes == null ? null : input.themes;
  if (themesInput != null && !isPlainObject(themesInput)) throw requestError('invalid-request', 'themes must be a JSON object');
  const themePlan = themesInput?.plan;
  if (planAlias != null && themePlan != null && !sameValue(planAlias, themePlan)) {
    throw requestError('conflicting-request', 'plan and themes.plan disagree; supply the sidecar once');
  }
  const planRef = planAlias ?? themePlan ?? null;
  if (planRef != null) pathOrObject(planRef, 'themes.plan');

  const core = {};
  for (const key of BUILD_CORE_KEYS) {
    if (input[key] !== undefined) core[key] = input[key];
  }
  if (core.fun != null) core.fun = normalizeFunInput(core.fun);
  if (isPlainObject(core.socialPolicy)) {
    // Accept a previous normalized request back as context: state and
    // schema_version are derived output, not ranking fields.
    const { schema_version: ignoredVersion, state: ignoredState, ...policy } = core.socialPolicy;
    core.socialPolicy = policy;
  }
  if (core.pool != null && isPlainObject(core.pool) && ['csv', 'csv-plus-buys'].includes(core.pool.kind)
    && (typeof core.pool.path !== 'string' || !core.pool.path.trim())) {
    throw requestError('missing-pool-path', 'pool.kind "csv" needs a collection CSV path');
  }
  // build/fill validate the shared fields. A path sidecar is loaded by the CLI,
  // so temporarily remove it; an inline plan object still gets the engine's checks.
  if (intent === 'suggest') core.intent = 'build';
  if (core.themes != null) {
    core.themes = { ...core.themes };
    if (typeof planRef === 'string') delete core.themes.plan;
    else if (planRef != null) core.themes.plan = planRef;
  } else if (planRef != null && typeof planRef === 'object') {
    core.themes = { plan: planRef };
  }
  const validated = normalizeBuildRequest(core);
  validated.themes.plan = planRef;

  const deck = input.deck == null ? null : stringValue(input.deck, 'deck');
  const owned = input.owned == null ? null : stringValue(input.owned, 'owned');
  const roles = input.roles == null ? null : stringValue(input.roles, 'roles');
  const playbooks = input.playbooks == null ? null : stringValue(input.playbooks, 'playbooks');
  const suggest = normalizeSuggest(input.suggest);

  if (intent === 'build' && deck && deck !== 'open') throw requestError('conflicting-request', 'build does not use a deck file; use intent "fill" to extend a partial list');
  if (intent === 'fill' && !deck) throw requestError('missing-deck', 'fill needs a deck file');
  if (intent === 'suggest' && !deck) throw requestError('missing-deck', 'suggest needs a deck file');
  if (intent === 'build' && deck !== 'open' && validated.commanders.length === 0) {
    throw requestError('missing-commander', 'build needs at least one commander');
  }
  if (intent !== 'suggest' && input.owned != null) {
    throw requestError('unsupported-field', 'owned is only supported for suggest; the builder takes ownership from pool.kind "csv"');
  }
  if (intent !== 'suggest' && !isUnspecified(input.suggest)) {
    throw requestError('unsupported-field', 'suggest options are only valid with intent "suggest"');
  }
  if (intent === 'suggest') {
    if (validated.pool.kind === 'csv-plus-buys') throw requestError('unsupported-field', 'csv-plus-buys is only supported for build and fill');
    if (validated.themes.preferred.length || validated.themes.avoid.length) {
      throw requestError('unsupported-field', 'themes.preferred/themes.avoid are builder-only; name playbooks in a theme plan sidecar for suggest');
    }
    if (Object.keys(validated.complexity).length) {
      throw requestError('unsupported-field', 'complexity caps are builder-only; suggest keeps the existing deck totals');
    }
    if (input.diversity != null) {
      throw requestError('unsupported-field', 'diversity is builder-only; suggest proposals are one-for-one alternatives');
    }
    if (validated.seed != null) {
      throw requestError('unsupported-field', 'seed is builder-only; suggest is deterministic without a seed');
    }
    if (validated.budget.maxTotal != null && suggest.limit != null) {
      throw requestError('unsupported-combination', 'suggest.limit is only for the one-for-one suggestion path, not the total-budget planner');
    }
  }

  const conflicts = socialExclusionConflicts(validated.socialPolicy, validated.keep);
  if (conflicts.length) {
    throw requestError('social-exclusion-conflict', `card(s) cannot be both kept and excluded: ${conflicts.join(', ')}`);
  }

  return {
    schema_version: DECK_REQUEST_SCHEMA_VERSION,
    intent,
    format: 'commander',
    commanders: validated.commanders,
    deck,
    pool: validated.pool,
    owned,
    budget: validated.budget,
    themes: validated.themes,
    complexity: validated.complexity,
    keep: validated.keep,
    fun: validated.fun,
    bracket: validated.bracket,
    noGos: validated.noGos,
    socialPolicy: validated.socialPolicy,
    socialPreferences: validated.socialPreferences,
    // Do not turn the builder-only default into a constraint when context is reused.
    diversity: input.diversity == null ? null : validated.diversity,
    seed: validated.seed,
    roles,
    playbooks,
    suggest,
  };
}

// --- Text interpreter -------------------------------------------------------

const TOKEN_TRAILING = /[.,;:!?]+$/;
const WORD_NUMBERS = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 });
const TEEN_NUMBERS = Object.freeze({
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
});
const TENS_NUMBERS = Object.freeze({ twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 });
const UNIT_NUMBERS = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 });
const BENEFICIARY_WORDS = new Set([
  'son', 'daughter', 'kid', 'wife', 'husband', 'brother', 'sister', 'friend',
  'girlfriend', 'boyfriend', 'dad', 'mom', 'partner',
]);
const COUNT_WORD_NAMES = [
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred',
];
const MONEY_WORDS_PATTERN = new RegExp(
  `\\b(?:a|an|${COUNT_WORD_NAMES.join('|')})(?:[\\s-]+(?:${COUNT_WORD_NAMES.join('|')}))*\\s+(?:dollars?|usd|bucks)\\b`,
  'i',
);

function matchKey(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokenize(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '"') {
      let end = index + 1;
      let closed = false;
      while (end < text.length) {
        if (text[end] === '\\' && text[end + 1] === '"') { end += 2; continue; }
        if (text[end] === '"') { closed = true; break; }
        end += 1;
      }
      const raw = text.slice(index, closed ? end + 1 : text.length);
      const content = (closed ? text.slice(index + 1, end) : text.slice(index + 1)).replace(/\\"/g, '"');
      tokens.push({ type: 'quoted', content, raw, lower: null, start: index, end: closed ? end + 1 : text.length, closed });
      index = closed ? end + 1 : text.length;
      continue;
    }
    let end = index;
    while (end < text.length && !/\s/.test(text[end]) && text[end] !== '"') end += 1;
    const raw = text.slice(index, end);
    tokens.push({ type: 'word', content: raw, raw, lower: raw.toLowerCase().replace(TOKEN_TRAILING, ''), start: index, end, closed: true });
    index = end;
  }
  return tokens;
}

function createCardIndex(cards) {
  const byKey = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || typeof card.name !== 'string') continue;
    const key = matchKey(card.name);
    if (!key) continue;
    const list = byKey.get(key) ?? [];
    if (!list.includes(card.name)) list.push(card.name);
    byKey.set(key, list);
  }
  return [...byKey.entries()].map(([key, names]) => ({ key, names, words: key.split(' ') }));
}

const exactCardNameCache = new WeakMap();
function exactCardNameMap(cards) {
  if (!Array.isArray(cards)) return new Map();
  let map = exactCardNameCache.get(cards);
  if (!map) {
    map = new Map();
    for (const card of cards) {
      if (!card || typeof card.name !== 'string') continue;
      const key = normalizeName(card.name);
      if (key && !map.has(key)) map.set(key, card);
    }
    exactCardNameCache.set(cards, map);
  }
  return map;
}

function trimSpan(text, span) {
  let start = span.start;
  let end = span.end;
  while (start < end && /[\s,.;:!?]/.test(text[start])) start += 1;
  while (end > start && /[\s,.;:!?]/.test(text[end - 1])) end -= 1;
  if (start >= end) return null;
  return { start, end };
}

function mergeSpans(text, spans) {
  const ordered = spans.filter(Boolean).map((span) => trimSpan(text, span)).filter(Boolean)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const span of ordered) {
    const previous = merged[merged.length - 1];
    if (!previous) { merged.push({ ...span }); continue; }
    const gap = text.slice(previous.end, span.start);
    if (span.start <= previous.end || /^[\s,.;:!?]*$/.test(gap)) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

const NAME_STOP = new Set([
  'with', 'at', 'under', 'below', 'max', 'maximum', 'bracket', 'keep', 'keeps',
  'exclude', 'excludes', 'theme', 'themes', 'prefer', 'avoid', 'no-go', 'no-gos',
  'candidate', 'candidates', 'limit', 'seed', 'using', 'and', 'for', 'from', 'in',
  'on', 'please', 'power', 'commander', 'deck', 'without',
]);
const VALUE_STOP = new Set([
  ...NAME_STOP, 'total', 'per', 'each', 'a', 'an', 'card', 'cards', 'whole',
  'overall', 'budget', 'usd', 'dollars', 'dollar', 'is', 'are',
]);
// #944: the AGENTS.md intake default is "pick for me". These phrases say who
// chooses the commander; they never name one, so the parser asks for a selection.
const COMMANDER_CHOICE_PHRASES = Object.freeze([
  ['pick', 'for', 'me'], ['pick', 'me'], ['pick', 'a', 'commander'],
  ['pick', 'the', 'commander'], ['pick', 'my', 'commander'],
  ['pick', 'me', 'a', 'commander'], ['pick', 'me', 'the', 'commander'],
  ['pick', 'one', 'for', 'me'], ['choose', 'for', 'me'],
  ['choose', 'a', 'commander'], ['choose', 'my', 'commander'],
  ['you', 'pick'], ['you', 'choose'],
].sort((left, right) => right.length - left.length));
const FILLER_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'also', 'plus', 'please', 'kindly', 'me', 'my',
  'of', 'to', 'for', 'with', 'in', 'on', 'at', 'under', 'below', 'around',
  'using', 'from', 'as', 'is', 'are', 'be', 'this', 'that', 'these', 'those',
  'it', 'some', 'something', 'deck', 'decks', 'list', 'lists', 'commander', 'commanders',
  'card', 'cards',
]);
const POLITE_PHRASES = [
  ['could', 'you'], ['can', 'you'], ['would', 'you'], ['will', 'you'],
  ['i', 'would', 'like'], ["i'd", 'like'], ['i', 'want'], ['i', 'need'],
  ['give', 'me'],
];
const INTENT_ALIASES = new Map([
  ['build', 'build'], ['create', 'build'], ['construct', 'build'],
  ['fill', 'fill'], ['complete', 'fill'], ['finish', 'fill'],
  ['suggest', 'suggest'], ['suggestion', 'suggest'], ['suggestions', 'suggest'],
  ['improve', 'suggest'], ['improvement', 'suggest'], ['improvements', 'suggest'],
  ['upgrade', 'suggest'],
]);
const UNSUPPORTED_FORMATS = new Set([
  'modern', 'standard', 'pioneer', 'legacy', 'vintage', 'pauper', 'brawl',
  'oathbreaker', 'draft', 'sealed', 'limited',
]);
const POOL_ANY_PHRASES = [
  ['with', 'any', 'cards'], ['with', 'any', 'card'], ['any', 'cards'],
  ['any', 'card'], ['all', 'cards'], ['any-card', 'pool'], ['any', 'card', 'pool'],
];
const POOL_COLLECTION_PHRASES = [
  ['from', 'my', 'collection'], ['with', 'my', 'collection'], ['use', 'my', 'collection'],
  ['my', 'collection'], ['collection', 'only'], ['only', 'my', 'collection'],
  ['collection-only'], ['collection', 'mode'],
];
const BUDGET_PREFIX = new Set([
  'under', 'below', 'less', 'than', 'at', 'most', 'max', 'maximum', 'up', 'to',
  'budget', 'of', 'spend', 'cost', 'costs', 'costing', 'no', 'more', 'total', 'overall', 'whole',
  'deck', 'cumulative', 'per', 'per-card', 'card', 'each', 'a', 'an', 'for',
  'about', 'around', 'roughly',
]);
// #388: a small, documented casual phrase set. Bracket mappings are conventions
// the ask makes explicit; phrases that cannot name one measurable value ask
// instead of guessing. Each entry maps to `bracket` or `budget`.
const CASUAL_PHRASES = Object.freeze([
  { keys: ['precon'], consume: ['level', 'power', 'deck'], bracket: 2 },
  { keys: ['precon-level'], bracket: 2 },
  { keys: ['upgraded', 'precon'], consume: ['deck'], bracket: 3 },
  { keys: ['upgraded'], consume: ['deck'], bracket: 3 },
  { keys: ['optimized'], consume: ['deck'], bracket: 4 },
  { keys: ['cedh'], bracket: 5 },
  // Confirm ambiguous wording instead of treating every description as an explicit bracket.
  {
    keys: ['not', 'too', 'strong'],
    code: 'ambiguous-casual',
    message: '"Not too strong" is not one bracket. Should I use bracket 2 (Battlecruiser) or bracket 3 (Clash)?',
    options: ['bracket 2', 'bracket 3'],
  },
  {
    keys: ['not', 'too', 'powerful'],
    code: 'ambiguous-casual',
    message: '"Not too powerful" is not one bracket. Should I use bracket 2 (Battlecruiser) or bracket 3 (Clash)?',
    options: ['bracket 2', 'bracket 3'],
  },
  {
    keys: ['not', 'overpowered'],
    code: 'ambiguous-casual',
    message: '"Not overpowered" is not one bracket. Should I use bracket 2 (Battlecruiser) or bracket 3 (Clash)?',
    options: ['bracket 2', 'bracket 3'],
  },
  {
    keys: ['strong', 'but', 'fair'],
    code: 'ambiguous-casual',
    message: '"Strong but fair" is not one bracket. Should I use bracket 3 (Clash) or bracket 4 (High-Power)?',
    options: ['bracket 3', 'bracket 4'],
  },
  {
    keys: ['powerful', 'but', 'fair'],
    code: 'ambiguous-casual',
    message: '"Powerful but fair" is not one bracket. Should I use bracket 3 (Clash) or bracket 4 (High-Power)?',
    options: ['bracket 3', 'bracket 4'],
  },
  {
    keys: ['battlecruiser'],
    consume: ['deck'],
    code: 'ambiguous-casual',
    message: 'Do you mean bracket 2 (Battlecruiser) or a slower deck in bracket 3 (Clash)?',
    options: ['bracket 2', 'bracket 3'],
  },
  {
    keys: ['low', 'power'],
    code: 'ambiguous-casual',
    message: 'Low power is not one bracket. Should I use bracket 1 (Exhibition) or 2 (Battlecruiser)?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['tuned'],
    code: 'ambiguous-casual',
    message: 'Tuned is not one bracket. Should I use bracket 3 (Clash) or 4 (High-Power)?',
    options: ['bracket 3', 'bracket 4'],
  },
  {
    keys: ['high', 'power'],
    code: 'ambiguous-competitive',
    message: 'Do you mean bracket 4 (High-Power), bracket 3 (Clash) or bracket 5 (Unlimited)?',
    options: ['bracket 3', 'bracket 4', 'bracket 5'],
  },
  {
    keys: ['casual'],
    code: 'ambiguous-casual',
    message: 'Casual is not one bracket. Should I use bracket 1 (Exhibition), 2 (Battlecruiser) or 3 (Clash)?',
    options: ['bracket 1', 'bracket 2', 'bracket 3'],
  },
  {
    keys: ['for', 'a', 'beginner'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['for', 'beginners'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['for', 'a', 'new', 'player'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['beginner', 'friendly'],
    consume: ['deck'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['i', 'am', 'a', 'beginner'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['i', 'am', 'a', 'new', 'player'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  ...["'", '’'].flatMap((apostrophe) => [
    {
      keys: [`i${apostrophe}m`, 'a', 'beginner'],
      code: 'ambiguous-beginner',
      message: 'How strong should the deck be?',
      options: ['bracket 1', 'bracket 2'],
    },
    {
      keys: [`i${apostrophe}m`, 'a', 'new', 'player'],
      code: 'ambiguous-beginner',
      message: 'How strong should the deck be?',
      options: ['bracket 1', 'bracket 2'],
    },
    {
      keys: [`i${apostrophe}m`, 'new', 'to', 'magic'],
      code: 'ambiguous-beginner',
      message: 'How strong should the deck be?',
      options: ['bracket 1', 'bracket 2'],
    },
    {
      keys: [`i${apostrophe}m`, 'new', 'to', 'commander'],
      code: 'ambiguous-beginner',
      message: 'How strong should the deck be?',
      options: ['bracket 1', 'bracket 2'],
    },
    {
      keys: [`i${apostrophe}m`, 'new', 'to', 'this'],
      code: 'ambiguous-beginner',
      message: 'How strong should the deck be?',
      options: ['bracket 1', 'bracket 2'],
    },
  ]),
  { keys: ['i', 'am', 'new', 'to', 'magic'], code: 'ambiguous-beginner', message: 'How strong should the deck be?', options: ['bracket 1', 'bracket 2'] },
  { keys: ['i', 'am', 'new', 'to', 'commander'], code: 'ambiguous-beginner', message: 'How strong should the deck be?', options: ['bracket 1', 'bracket 2'] },
  { keys: ['i', 'am', 'new', 'to', 'this'], code: 'ambiguous-beginner', message: 'How strong should the deck be?', options: ['bracket 1', 'bracket 2'] },
  {
    keys: ['beginner-friendly'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['beginner'],
    consume: ['deck'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['starter'],
    consume: ['deck'],
    code: 'ambiguous-beginner',
    message: 'How strong should the deck be?',
    options: ['bracket 1', 'bracket 2'],
  },
  {
    keys: ['competitive'],
    code: 'ambiguous-competitive',
    message: 'Competitive is not one bracket. Should I use bracket 4 (High-Power) or bracket 5 (Unlimited)?',
    options: ['bracket 4', 'bracket 5'],
  },
  {
    keys: ['spicy'],
    code: 'ambiguous-spicy',
    message: '"Spicy" is not a measurable field. Should I target bracket 3, 4 or 5?',
    options: ['bracket 3', 'bracket 4', 'bracket 5'],
  },
  {
    keys: ['cheap'],
    field: 'budget',
    code: 'ambiguous-budget-phrase',
    message: 'Cheap needs a number and a scope. Say "under $5 per card" or "under $50 total".',
    options: ['per-card budget', 'total budget'],
  },
  {
    keys: ['budget'],
    field: 'budget',
    code: 'ambiguous-budget-phrase',
    message: 'Budget needs a number and a scope. Say "under $5 per card" or "under $50 total".',
    options: ['per-card budget', 'total budget'],
  },
]);
const PREFERENCE_LOOKING = /\b(?:fun|strong|stronger|weak|weaker|fast|faster|slow|slower|weird|jank|janky|vibe|flavou?r|pricey|expensive|spicy|casual|competitive|budget|cheap|optimized|tuned|precon|battlecruiser)\b/i;

function hasBudgetAmount(source) {
  return /\$\s*\d|\b\d[\d,.]*\s*(?:dollars?|usd|bucks)\b/i.test(source) || MONEY_WORDS_PATTERN.test(source);
}
const SOCIAL_TOPICS = [
  { keys: ['mass', 'land', 'denial'], field: 'massLandDenial', label: 'mass land denial' },
  { keys: ['mass', 'land', 'destruction'], field: 'massLandDenial', label: 'mass land denial' },
  { keys: ['land', 'denial'], field: 'massLandDenial', label: 'mass land denial' },
  { keys: ['extra', 'turns'], field: 'chainedExtraTurns', label: 'extra turns' },
  { keys: ['extra', 'turn'], field: 'chainedExtraTurns', label: 'extra turns' },
  { keys: ['two-card', 'combos'], field: 'comboTolerance', label: 'two-card combos' },
  { keys: ['two', 'card', 'combos'], field: 'comboTolerance', label: 'two-card combos' },
  { keys: ['combos'], field: 'comboTolerance', label: 'two-card combos' },
  { keys: ['combo'], field: 'comboTolerance', label: 'two-card combo' },
  { keys: ['free', 'interaction'], field: 'saltFlags.freeInteraction', label: 'free interaction' },
  { keys: ['stax'], field: 'saltFlags.stax', label: 'stax' },
];
const NO_GO_LABELS = [
  { keys: ['mass', 'land', 'denial'], value: 'mass-land-denial' },
  { keys: ['mass', 'land', 'destruction'], value: 'mass-land-denial' },
  { keys: ['land', 'denial'], value: 'mass-land-denial' },
  { keys: ['mld'], value: 'mass-land-denial' },
  { keys: ['extra', 'turns'], value: 'extra-turns' },
  { keys: ['extra', 'turn'], value: 'extra-turns' },
  { keys: ['two-card', 'combos'], value: 'two-card-combos' },
  { keys: ['two', 'card', 'combos'], value: 'two-card-combos' },
  { keys: ['combos'], value: 'two-card-combos' },
  { keys: ['game', 'changers'], value: 'game-changers' },
  { keys: ['game', 'changer'], value: 'game-changers' },
  { keys: ['tutors'], value: 'tutors' },
  { keys: ['tutor'], value: 'tutors' },
  { keys: ['stax'], value: 'stax' },
  // #946: the table no-go values P13 could not express. The wipe role count and
  // the reviewed theft table supply their evidence; absence stays unknown.
  { keys: ['board', 'wipes'], value: 'board-wipes' },
  { keys: ['board', 'wipe'], value: 'board-wipes' },
  { keys: ['boardwipes'], value: 'board-wipes' },
  { keys: ['boardwipe'], value: 'board-wipes' },
  { keys: ['wraths'], value: 'board-wipes' },
  { keys: ['wipes'], value: 'board-wipes' },
  { keys: ['wipe'], value: 'board-wipes' },
  { keys: ['theft'], value: 'theft' },
  { keys: ['control', 'magic'], value: 'theft' },
];
const TYPE_WORDS = new Map([
  ['creature', 'creature'], ['creatures', 'creature'],
  ['artifact', 'artifact'], ['artifacts', 'artifact'],
  ['enchantment', 'enchantment'], ['enchantments', 'enchantment'],
  ['instant', 'instant'], ['instants', 'instant'],
  ['sorcery', 'sorcery'], ['sorceries', 'sorcery'],
  ['planeswalker', 'planeswalker'], ['planeswalkers', 'planeswalker'],
  ['battle', 'battle'], ['battles', 'battle'],
  ['kindred', 'kindred'], ['tribal', 'kindred'],
  ['land', 'land'], ['lands', 'land'],
]);
const TYPE_THEME_TAILS = new Set(['deck', 'theme', 'themes', 'themed', 'matter', 'matters', 'token', 'tokens', 'tribal', 'synergy', 'only']);
const RARITY_WORDS = new Map([
  ['common', 'common'], ['commons', 'common'],
  ['uncommon', 'uncommon'], ['uncommons', 'uncommon'],
  ['rare', 'rare'], ['rares', 'rare'],
  ['mythic', 'mythic'], ['mythics', 'mythic'],
  ['special', 'special'], ['specials', 'special'],
  ['bonus', 'bonus'],
]);
const RARITIES = [...new Set(RARITY_WORDS.values())];
const LAND_COUNT_PREFIXES = [
  [['a', 'land', 'count', 'of'], 'exact'], [['land', 'count', 'of'], 'exact'],
  [['exactly'], 'exact'], [['about'], 'exact'], [['around'], 'exact'],
  [['at', 'least'], 'min'], [['minimum'], 'min'], [['min'], 'min'],
  [['at', 'most'], 'max'], [['no', 'more', 'than'], 'max'], [['up', 'to'], 'max'], [['maximum'], 'max'], [['max'], 'max'],
  [['more', 'than'], 'above'], [['fewer', 'than'], 'below'], [['less', 'than'], 'below'], [['under'], 'below'],
];
const JOB_AMOUNTS = [
  { job: 'ramp', aliases: ['ramp'], many: 18, few: 4, limit: 36 },
  { job: 'draw', aliases: ['card draw', 'draw spells', 'draw spell', 'card advantage', 'draw'], many: 17, few: 5, limit: 32 },
  { job: 'removal', aliases: ['spot removal', 'removal'], many: 12, few: 4, limit: 26 },
  { job: 'wipes', aliases: ['board wipes', 'board wipe', 'mass removal', 'wraths', 'sweepers', 'sweeper', 'boardwipes', 'boardwipe', 'wipes', 'wipe'], many: 4, few: 1, limit: 12 },
  { job: 'tutors', aliases: ['tutors', 'tutor'], few: 1, limit: 20 },
].flatMap(({ aliases, ...amount }) => aliases.map((alias) => ({
  ...amount, kind: 'job', field: 'roleCounts', words: alias.split(' '),
})));
const TYPE_AMOUNT_TABLE = [
  { type: 'creatures', words: [['creatures', 'creature']], many: 38, few: 15, limit: 55 },
  { type: 'artifacts', words: [['artifacts', 'artifact']], many: 23, few: 5, limit: 45 },
  { type: 'enchantments', words: [['enchantments', 'enchantment']], many: 13, few: 3, limit: 35 },
  { type: 'instants', words: [['instants', 'instant']], many: 18, few: 5, limit: 35 },
  { type: 'sorceries', words: [['sorceries', 'sorcery']], many: 12, few: 2, limit: 30 },
  {
    type: 'spells',
    words: [
      ['instants and sorceries', 'instant and sorcery'],
      ['sorceries and instants', 'sorcery and instant'],
      ['instants or sorceries', 'instant or sorcery'],
      ['instants/sorceries', 'instant/sorcery'],
      ['spells', 'spell'],
    ],
    many: 28, few: 10, limit: 45,
  },
  { type: 'planeswalkers', words: [['planeswalkers', 'planeswalker'], ['walkers', 'walker']], many: 5, few: 1, limit: 15 },
  { type: 'counterspells', words: [['counterspells', 'counterspell'], ['counter spells', 'counter spell']], many: 8, few: 2, limit: 25 },
  { type: 'mana-rocks', words: [['mana rocks', 'mana rock']], many: 10, few: 3, limit: 25 },
  { type: 'sac-outlets', words: [['sac outlets', 'sac outlet'], ['sacrifice outlets', 'sacrifice outlet']], many: 6, few: 1, limit: 20 },
];
const TYPE_AMOUNTS = TYPE_AMOUNT_TABLE.flatMap(({ type, words, many, few, limit }) =>
  words.flatMap(([plural, singular]) => [
    { kind: 'type', type, field: 'typeCounts', words: plural.split(' '), many, few, limit, singular: false },
    { kind: 'type', type, field: 'typeCounts', words: singular.split(' '), many, few, limit, singular: true },
  ]),
).sort((left, right) => right.words.length - left.words.length);
const ROLE_AMOUNTS = [...JOB_AMOUNTS, ...TYPE_AMOUNTS];
const RAMP_AMOUNT = JOB_AMOUNTS[0];
const COUNT_AFTER_NEXT_BLOCKED = new Set([
  'card', 'cards', 'land', 'lands', 'color', 'colors', 'colour', 'colours',
  'mana', 'power', 'toughness', 'cmc', 'copies', 'copy', 'each',
  'bucks', 'dollars', 'euro', 'euros', 'usd',
]);
const BARE_WITH_TYPE_THEMES = new Map([
  ['artifacts', 'artifacts'], ['enchantments', 'enchantments'], ['planeswalkers', 'planeswalkers'],
]);
const ROLE_AMOUNT_PREFIXES = LAND_COUNT_PREFIXES.filter(([words]) =>
  !words.includes('count') && !['about', 'around', 'under'].includes(words[0]));
const ROLE_QUANTIFIERS = [
  ['default', ['a few', 'some']],
  ['many', ['lots of', 'a lot of', 'plenty of', 'tons of', 'loads of', 'mostly', 'many', 'more', 'extra', 'heavy on']],
  ['few', ['not too many', 'not too much', 'not many', 'few', 'fewer', 'less']],
].flatMap(([mode, phrases]) => phrases.map((phrase) => [phrase.split(' '), mode]));
const PLAY_LEADS = [['i', 'want', 'to'], ["i'd", 'like', 'to'], ['i', 'would', 'like', 'to']];
const LOW_CURVE_PHRASES = ['low average mana value', 'low mana curve', 'low mana value', 'low to the ground', 'low curve', 'low cmc']
  .map((phrase) => phrase.split(' '));

function rawWords(tokens, from, to) {
  return tokens.slice(from, to).map((token) => token.type === 'quoted' ? `"${token.content}"` : token.raw).join(' ');
}

function cleanThemeValue(value) {
  const cleaned = value
    .replace(/^["']|["']$/g, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    .replace(/\s+theme$/i, '')
    .trim()
    .toLowerCase();
  if (textThemeConcept(cleaned) || guessedTextThemeConcept(cleaned) || CREATURE_TYPE_VOCABULARY.has(cleaned)) return cleaned;
  return cleaned.replace(/\s+cards?$/i, '');
}

const DECK_PHRASE_SUFFIXES = new Set(['tribal', 'kindred', 'themed', 'typal']);
const WUBRG_ORDER = 'WUBRG';
const COLOUR_BY_WORD = Object.freeze({
  white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G',
  colorless: '', colourless: '',
});
const COLOUR_NAMES = Object.freeze({ W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green' });
const GUILD_SHARD_IDENTITIES = Object.freeze({
  azorius: 'WU', dimir: 'UB', rakdos: 'BR', gruul: 'RG', selesnya: 'WG', orzhov: 'WB',
  izzet: 'UR', golgari: 'BG', boros: 'WR', simic: 'UG',
  bant: 'WUG', esper: 'WUB', grixis: 'UBR', jund: 'BRG', naya: 'WRG',
  abzan: 'WBG', jeskai: 'WUR', sultai: 'UBG', mardu: 'WBR', temur: 'URG',
});

export function isColourWord(word) {
  return Object.hasOwn(COLOUR_BY_WORD, word) || Object.hasOwn(GUILD_SHARD_IDENTITIES, word);
}

export function describeColours(identity) {
  const present = new Set(String(identity ?? '').toUpperCase().split(''));
  const colors = WUBRG_ORDER.split('').filter((color) => present.has(color));
  if (!colors.length) return 'colorless';
  const names = colors.map((color) => COLOUR_NAMES[color]);
  if (names.length === 1) return `mono-${names[0]}`;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 5) return 'five-color';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function colourConflictQuestion(commanders, colourIdentity, colourSpan, text, cards) {
  if (colourIdentity == null || !Array.isArray(commanders) || commanders.length === 0) return null;
  const wanted = WUBRG_ORDER.split('').filter((color) => String(colourIdentity).includes(color)).join('');
  const byName = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    if (card && typeof card.name === 'string') byName.set(normalizeName(card.name), card);
  }
  const present = new Set();
  for (const name of commanders) {
    const card = byName.get(normalizeName(name));
    if (!card || !Array.isArray(card.color_identity)) return null;
    for (const color of card.color_identity) if (WUBRG_ORDER.includes(color)) present.add(color);
  }
  const actual = WUBRG_ORDER.split('').filter((color) => present.has(color)).join('');
  if (actual === wanted) return null;
  const names = commanders.join(' and ');
  const verb = commanders.length === 1 ? 'is' : 'are';
  const span = colourSpan
    ? { start: colourSpan.start, end: colourSpan.end, text: colourSpan.text ?? text.slice(colourSpan.start, colourSpan.end) }
    : null;
  return {
    code: 'colour-conflict',
    message: `${names} ${verb} ${describeColours(actual)}, not ${describeColours(wanted)}. Which do you want?`,
    ...(span ? { span } : {}),
  };
}
const DECK_COMMANDER_BLOCKED = new Set([
  'budget', 'casual', 'precon', 'commander', 'modern', 'standard', 'upgraded',
  'fun', 'cheap', 'fast', 'strong', 'good', 'best', 'nice', 'nicest', 'greatest', 'new', 'simple', 'easy',
  'beginner', 'starter', 'aggro', 'aggressive', 'quick', 'goodstuff', 'chaos',
  'white', 'blue', 'black', 'red', 'green', 'colorless',
  'bracket', 'brackets', 'power', 'level',
]);

function singularTypeForms(normalized) {
  const space = normalized.lastIndexOf(' ');
  const prefix = space >= 0 ? normalized.slice(0, space + 1) : '';
  const last = space >= 0 ? normalized.slice(space + 1) : normalized;
  const forms = [];
  if (last.endsWith('ves')) forms.push(`${last.slice(0, -3)}f`, `${last.slice(0, -3)}fe`);
  if (last.endsWith('ies')) forms.push(`${last.slice(0, -3)}y`);
  if (last.endsWith('es')) forms.push(last.slice(0, -2), last.slice(0, -1));
  else if (last.endsWith('s')) forms.push(last.slice(0, -1));
  return [...new Set(forms.filter(Boolean).map((form) => prefix + form))].filter((form) => form !== normalized);
}

// Bare text theme words whose concepts were taken out after measurement keep
// their old literal wording; planeswalkers is now an alias of superfriends.
// Ability names that are also card names; in lower case after "with" they mean the ability.
const ABILITY_CARD_NAMES = new Set(['battle cry', 'join forces', 'level up', 'manifest dread', 'start your engines']);
const BARE_TEXT_THEME_WORDS = new Set(['treasure']);

function resolveThemeTerm(value) {
  const normalized = String(value ?? '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  if (!normalized) return null;
  if (normalized === 'superfriends' || normalized === 'walkers') return 'planeswalkers';
  for (const candidate of [normalized, ...singularTypeForms(normalized)]) {
    if (CREATURE_TYPE_VOCABULARY.has(candidate)) return candidate;
  }
  if (textThemeConcept(normalized)) return normalized;
  return null;
}

export function resolveDeckTextThemeTerm(value) {
  const normalized = String(value ?? '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  if (!normalized) return null;
  const known = resolveThemeTerm(normalized);
  if (known) return known;
  for (const candidate of [normalized, ...singularTypeForms(normalized)]) {
    if (guessedTextThemeConcept(candidate) || BARE_TEXT_THEME_WORDS.has(candidate)) return normalized;
  }
  return null;
}

function blockedDeckCommander(words) {
  for (const value of words) {
    const raw = String(value ?? '').trim().toLowerCase();
    const key = raw.replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key) return true;
    if (raw.startsWith('mono-') || key === 'mono' || key.startsWith('mono ')) return true;
    if (/^\d+$/.test(raw) || Object.hasOwn(WORD_NUMBERS, key)) return true;
    if (key.split(' ').some((part) => DECK_COMMANDER_BLOCKED.has(part))) return true;
  }
  return false;
}

function parseSingleDeckText(text, { cards = [], openDeck = false, multiDeck = false } = {}) {
  const source = String(text ?? '');
  const tokens = tokenize(source);
  const mixedCaseSentence = source !== source.toUpperCase();
  const cardIndex = createCardIndex(cards);
  const nameIndex = createNameIndex(cards);
  const sentenceHasIntentWord = tokens.some((token) => token.type === 'word' && (token.lower === 'make' || INTENT_ALIASES.has(token.lower)));
  const parsed = {
    intent: null,
    format: null,
    commanders: [],
    deck: null,
    pool: null,
    owned: null,
    budget: { maxPerCard: null, maxTotal: null },
    themes: { plan: null, preferred: [], avoid: [] },
    complexity: {},
    keep: [],
    fun: [],
    bracket: null,
    noGos: [],
    socialPolicy: {},
    socialPreferences: [],
    diversity: null,
    seed: null,
    roles: null,
    playbooks: null,
    suggest: { limit: null, candidates: [] },
  };
  const questions = [];
  const explicitUnparsed = [];
  const recognized = [];
  const fieldSpans = {};
  const amountEdits = new Map();
  const wipeRefusals = [];
  const typeLimitEdits = [];
  let pending = null;
  let praiseSeen = false;
  let colourWish = null;
  let fastWinTurn = null;
  let fastWinSpan = null;
  let commanderChoice = false;
  const allowedRarities = new Set();
  const excludedRarities = new Set();

  const key = (index) => tokens[index]?.type === 'word' ? tokens[index].lower : null;
  const quoted = (index) => tokens[index]?.type === 'quoted' ? tokens[index] : null;
  const sentenceHasBuildRequest = tokens.some((token, cursor) => {
    if (token.type !== 'word') return false;
    if (['build', 'create', 'construct'].includes(token.lower)) return true;
    if (token.lower !== 'make') return false;
    if (key(cursor + 1) === 'me') return true;
    if (!['a', 'an'].includes(key(cursor + 1))) return false;
    for (let offset = cursor + 2; offset <= cursor + 7; offset += 1) {
      if (key(offset) === 'deck') return true;
    }
    return false;
  });
  const sentenceIsSuggest = tokens.some((token) => token.type === 'word' && INTENT_ALIASES.get(token.lower) === 'suggest');
  const sentenceIsFill = tokens.some((token) => token.type === 'word' && INTENT_ALIASES.get(token.lower) === 'fill');
  const sentenceHasCommanderMarker = tokens.some((token, cursor) => {
    if (token.type !== 'word') return false;
    if (token.lower === 'commander' && key(cursor + 1) === 'deck') return false;
    if (token.lower === 'commander' && key(cursor - 1) === 'to' && key(cursor - 2) === 'new') return false;
    if (['commander', 'commanders', 'led', 'headed', 'built'].includes(token.lower)) return true;
    if (token.lower !== 'around') return false;
    if (matchMoney(cursor + 1)) return false;
    const nextKey = key(cursor + 1);
    return !(nextKey?.startsWith('$') || /^\d/.test(nextKey ?? '') || ['bracket', 'power', 'under', 'budget'].includes(nextKey));
  });
  const sentenceHasCollection = tokens.some((token, cursor) => (
    token.type === 'word' && token.lower === 'collection'
    || POOL_COLLECTION_PHRASES.some((phrase) => matchWords(cursor, phrase))
  ));
  // "+1/+1" and "white/blue" are wishes, not deck files.
  const SLASH_WORD = /^(?:[+-]\d+\/[+-]\d+|(?:white|blue|black|red|green|[wubrg])(?:\/(?:white|blue|black|red|green|[wubrg]))+)[.,;:!?]*$/i;
  const sentenceHasDeckPath = tokens.some((token, cursor) => (
    (token.type === 'quoted' && looksLikePath(token.content) && !/\s\/\/\s/.test(token.content))
    || (token.type === 'word' && looksLikePath(token.raw) && !SLASH_WORD.test(token.raw) && token.raw !== '//')
    || (token.type === 'word' && ['deck', 'decklist'].includes(token.lower)
      && ['file', 'list', 'path', 'at', 'from'].includes(key(cursor + 1))
      && !matchWords(cursor + 1, ['at', 'bracket'])
      && !(key(cursor + 1) === 'at' && ['precon', 'precon-level'].includes(key(cursor + 2)))
      && !(POOL_COLLECTION_PHRASES.some((phrase) => matchWords(cursor + 1, phrase))
        && !['this', 'my', 'open', 'that', 'these', 'those'].includes(key(cursor - 1))))
  ));
  const sentenceHasOpenDeck = openDeck && tokens.some((_, cursor) => (
    matchWords(cursor, ['this', 'deck']) || matchWords(cursor, ['my', 'deck'])
    || matchWords(cursor, ['the', 'open', 'deck'])
  ));
  const sentenceHasAnyPool = tokens.some((_, cursor) => POOL_ANY_PHRASES.some((phrase) => matchWords(cursor, phrase)));
  const spanFor = (from, to) => ({ start: tokens[from].start, end: tokens[Math.max(from, to - 1)].end });
  const textFor = (from, to) => source.slice(spanFor(from, to).start, spanFor(from, to).end);
  const addQuestion = (code, message, span = null, options = null, edits = null) => {
    const entry = { code, message };
    if (span) entry.span = { ...span, text: source.slice(span.start, span.end) };
    if (options?.length) entry.options = options;
    if (edits) entry.amountEdits = edits;
    questions.push(entry);
  };
  const conflict = (pathName, message, span = null) => {
    addQuestion('conflicting-request', message, span ?? fieldSpans[pathName] ?? null);
  };
  const record = (pathName, span) => { if (span) fieldSpans[pathName] = span; };
  const addRecognized = (from, to, kind) => {
    flushPending();
    const span = spanFor(from, to);
    recognized.push({ kind, ...span, text: source.slice(span.start, span.end) });
    return span;
  };
  const addUnknownToken = (token) => {
    if (!pending) pending = { start: token.start, end: token.end };
    else pending.end = token.end;
  };
  const flushPending = () => {
    if (pending) { explicitUnparsed.push(pending); pending = null; }
  };
  const markUnparsed = (span) => explicitUnparsed.push(span);

  const unclosedQuote = tokens.find((token) => token.type === 'quoted' && !token.closed);
  if (unclosedQuote) {
    const span = { start: unclosedQuote.start, end: unclosedQuote.end };
    addQuestion('unclosed-quote', 'A quoted card name or path is missing its closing quote.', span);
    markUnparsed(span);
  }

  function matchWords(index, words) {
    for (let offset = 0; offset < words.length; offset += 1) {
      if (key(index + offset) !== words[offset]) return false;
    }
    return true;
  }

  const LOOSE_PREFERENCES = new Set([
    'strong', 'stronger', 'powerful', 'cheap', 'casual', 'budget', 'fast', 'aggro', 'aggressive', 'quick',
    'beginner', 'beginner-friendly', 'battlecruiser', 'competitive', 'spicy', 'fun',
  ]);
  const LOOSE_PREFERENCE_PHRASES = [['for', 'a', 'beginner'], ['for', 'beginners'], ['for', 'a', 'new', 'player'], ['starter'], ['beginner', 'friendly']];

  function startsLoosePreference(index) {
    return LOOSE_PREFERENCES.has(key(index)) || LOOSE_PREFERENCE_PHRASES.some((phrase) => matchWords(index, phrase));
  }

  function skipPreferenceConjunction(index) {
    return ['but', 'and'].includes(key(index)) && startsLoosePreference(index + 1) ? index + 1 : index;
  }

  function matchPhraseAt(index) {
    let best = null;
    for (const entry of cardIndex) {
      if (index + entry.words.length > tokens.length) continue;
      const slice = tokens.slice(index, index + entry.words.length);
      if (slice.some((token) => token.type !== 'word')) continue;
      const candidate = matchKey(slice.map((token) => token.raw).join(' '));
      if (candidate !== entry.key) continue;
      if (!best || entry.words.length > best.entry.words.length) best = { entry, next: index + entry.words.length };
    }
    return best;
  }

  function resolveToken(token, tokenIndex) {
    const resolved = resolveName(nameIndex, token.content);
    if (resolved.card) return resolved.card.name;
    if (resolved.ambiguous?.length) {
      addQuestion('ambiguous-card', `The quoted name matches more than one cached card: ${resolved.ambiguous.join(' | ')}. Which one?`, spanFor(tokenIndex, tokenIndex + 1), resolved.ambiguous);
      return null;
    }
    addQuestion('unknown-card', unknownNameMessage(token.content), spanFor(tokenIndex, tokenIndex + 1), resolved.suggestions);
    return null;
  }

  function resolveUnquoted(index) {
    const match = matchPhraseAt(index);
    const exact = exactNameAt(index);
    if (exact && (!match || exact.next > match.next)) return { name: exact.candidates[0].name, next: exact.next };
    if (match) {
      const resolved = resolveName(nameIndex, match.entry.names[0]);
      if (resolved.card) return { name: resolved.card.name, next: match.next };
      if (resolved.ambiguous) addQuestion('ambiguous-card', `Ambiguous name "${match.entry.names[0]}": ${resolved.ambiguous.join(', ')}`, spanFor(index, match.next), resolved.ambiguous);
    }
    return null;
  }

  function capturePhrase(index, stop = NAME_STOP) {
    let end = index;
    while (end < tokens.length) {
      const token = tokens[end];
      if (end > index && token.type === 'word' && stop.has(token.lower)) break;
      if (end > index && token.type === 'word' && matchMoney(end)) break;
      if (end > index && token.type === 'quoted') break;
      end += 1;
    }
    const span = end === index
      ? { start: tokens[index]?.start ?? source.length, end: tokens[index]?.start ?? source.length }
      : spanFor(index, end);
    return { next: end, span, text: source.slice(span.start, span.end) };
  }

  function exactCardCandidates(value) {
    const normalized = normalizeName(value);
    const indexed = nameIndex.get(normalized) ?? [];
    if (indexed.some((card) => wholeOrFrontNameEquals(card, value))) return indexed;
    const exact = exactCardNameMap(cards).get(normalized);
    if (exact) return [exact];
    return indexed;
  }

  function commanderCandidatesFor(value) {
    const typed = matchKey(value);
    if (!typed) return [];
    const matches = new Map();
    for (const card of Array.isArray(cards) ? cards : []) {
      if (!card || typeof card.name !== 'string') continue;
      if (!isRequestCommander(card)) continue;
      const keys = [];
      const addKey = (name) => {
        const key = matchKey(name);
        if (!key) return;
        keys.push(key);
        if (key.startsWith('the ')) keys.push(key.slice(4));
      };
      addKey(card.name);
      for (const face of card.faces ?? []) if (face?.name) addKey(face.name);
      if (!keys.some((key) => key === typed || key.startsWith(`${typed} `))) continue;
      const identity = typeof card.oracle_id === 'string' && card.oracle_id ? card.oracle_id : normalizeName(card.name);
      if (!matches.has(identity)) matches.set(identity, card);
    }
    return [...matches.values()];
  }

  function ambiguousCommanderQuestion(candidates, text, span) {
    const names = candidates.map((card) => card.name);
    const shown = names.slice(0, 10);
    const more = names.length - shown.length;
    const message = `Ambiguous name "${text}": ${shown.join(', ')}${more ? ` (and ${more} more)` : ''}`;
    addQuestion('ambiguous-commander', message, span, names);
  }

  function resolveCommanderPhraseText(value) {
    const exact = exactCardCandidates(value);
    if (exact.length === 1) return { name: exact[0].name };
    if (exact.length > 1) return { candidates: exact };
    const candidates = commanderCandidatesFor(value);
    if (candidates.length === 1) return { name: candidates[0].name };
    if (candidates.length > 1) return { candidates };
    return null;
  }

  function phraseCommaParts(from, to) {
    const parts = [];
    let partStart = from;
    let hasWords = false;
    for (let cursor = from; cursor < to; cursor += 1) {
      const token = tokens[cursor];
      if (token.type === 'word' && /^[,;]+$/.test(token.raw)) {
        if (hasWords || cursor > partStart) parts.push({ start: partStart, end: cursor + 1 });
        partStart = cursor + 1;
        hasWords = false;
        continue;
      }
      hasWords = true;
      if (token.type === 'word' && /[,;]$/.test(token.raw)) {
        parts.push({ start: partStart, end: cursor + 1 });
        partStart = cursor + 1;
        hasWords = false;
      }
    }
    if (partStart < to) parts.push({ start: partStart, end: to });
    return parts;
  }

  function phraseText(from, to) {
    return tokens.slice(from, to)
      .map((token) => token.type === 'quoted' ? token.content : token.raw)
      .join(' ')
      .replace(/[.,;:!?]+$/g, '')
      .trim();
  }

  function setScalar(pathName, value, span) {
    const parts = pathName.split('.');
    let target = parsed;
    for (const part of parts.slice(0, -1)) {
      target[part] = target[part] ?? {};
      target = target[part];
    }
    const leaf = parts[parts.length - 1];
    if (target[leaf] != null && target[leaf] !== value) {
      conflict(pathName, `The request says both ${JSON.stringify(target[leaf])} and ${JSON.stringify(value)} for ${pathName}. Which should I use?`, span);
      return false;
    }
    target[leaf] = value;
    record(pathName, span);
    return true;
  }

  function setIntent(value, span) {
    if (parsed.intent != null && parsed.intent !== value) {
      conflict('intent', `I read both "${parsed.intent}" and "${value}". Should this build, fill, or suggest?`, span);
      return;
    }
    parsed.intent = value;
    record('intent', span);
  }

  function setPool(kind, poolPath, span) {
    if (parsed.pool && parsed.pool.kind !== kind) {
      conflict('pool', `The request says both an ${parsed.pool.kind} pool and a ${kind} pool. Which one should I use?`, span);
      return;
    }
    if (kind === 'csv' && parsed.pool?.path && poolPath && parsed.pool.path !== poolPath) {
      conflict('pool.path', `The request names two collection files: "${parsed.pool.path}" and "${poolPath}". Which one?`, span);
      return;
    }
    parsed.pool = { kind, path: poolPath ?? parsed.pool?.path ?? null };
    record('pool', span);
    if (poolPath) record('pool.path', span);
  }

  function setBudget(kind, value, span) {
    const field = kind === 'total' ? 'budget.maxTotal' : 'budget.maxPerCard';
    if (parsed.budget[kind === 'total' ? 'maxTotal' : 'maxPerCard'] != null
      && parsed.budget[kind === 'total' ? 'maxTotal' : 'maxPerCard'] !== value) {
      conflict(field, `The request gives two different ${kind === 'total' ? 'total' : 'per-card'} budgets. Which one?`, span);
      return;
    }
    parsed.budget[kind === 'total' ? 'maxTotal' : 'maxPerCard'] = value;
    record(field, span);
  }

  function setBracket(value, span) {
    if (parsed.bracket != null && parsed.bracket !== value) {
      conflict('bracket', `The request says both bracket ${parsed.bracket} and bracket ${value}. Which one?`, span);
      return;
    }
    parsed.bracket = value;
    record('bracket', span);
  }

  function addComplexityList(field, values, span) {
    const list = parsed.complexity[field] ?? [];
    for (const value of values) {
      if (!list.some((entry) => sameValue(entry, value))) list.push(value);
    }
    parsed.complexity[field] = list;
    record(`complexity.${field}`, span);
  }

  function addNoGo(value, span) {
    if (!parsed.noGos.includes(value)) parsed.noGos.push(value);
    if (value === 'board-wipes') {
      const text = source.slice(span.start, span.end);
      const lead = /^(?:with\s+)?/i.exec(text)[0];
      const end = text.replace(/(?:[\s,;]+(?:and|or))?[\s,;]+$|\s+\b(?:and|or)$/i, '').length;
      wipeRefusals.push({ start: span.start + lead.length, end: span.start + end, option: 'no board wipes' });
    }
    record('noGos', span);
  }

  function setSocial(field, value, span) {
    const pathName = field.startsWith('saltFlags.') ? `socialPolicy.${field}` : `socialPolicy.${field}`;
    const parts = pathName.split('.');
    let target = parsed;
    for (const part of parts.slice(0, -1)) {
      target[part] = target[part] ?? {};
      target = target[part];
    }
    const leaf = parts[parts.length - 1];
    if (target[leaf] != null && target[leaf] !== value) {
      conflict(pathName, `The request says both ${JSON.stringify(target[leaf])} and ${JSON.stringify(value)} for ${pathName}. Which should I use?`, span);
      return false;
    }
    target[leaf] = value;
    record(pathName, span);
    return true;
  }

  function matchTopic(index, topics) {
    for (const topic of topics) {
      if (matchWords(index, topic.keys)) return { ...topic, next: index + topic.keys.length };
    }
    return null;
  }

  function nameStart(index) {
    let cursor = index;
    while (['and', 'or'].includes(key(cursor)) || /^[,;]+$/.test(tokens[cursor]?.raw ?? '')) cursor += 1;
    return cursor;
  }

  // "Exclude" is also a card: inside a list it is that card only when it stands alone as an item.
  function startsExclusion(index) {
    if (tokens[index]?.type !== 'word' || !['exclude', 'excludes'].includes(key(index))) return false;
    const next = tokens[index + 1];
    if (!next || /[,;.]$/.test(tokens[index].raw) || /^[,;.]+$/.test(next.raw)) return false;
    if (next.type === 'quoted' || matchPhraseAt(index + 1)) return true;
    return !(['and', 'or'].includes(key(index + 1)) || NAME_STOP.has(next.lower));
  }

  function wordMoneyAt(index) {
    let cursor = index;
    let value = null;
    if (['a', 'an'].includes(key(cursor))) {
      if (key(cursor + 1) !== 'hundred') return null;
      value = 1;
      cursor += 1;
    } else {
      const token = tokens[cursor];
      if (!token || token.type !== 'word' || /^\d|^\$/.test(token.raw)) return null;
      const first = numberAmountAt(cursor);
      if (!first || first.value < 1) return null;
      value = first.value;
      cursor = first.next;
    }
    if (key(cursor) === 'hundred') {
      value *= 100;
      cursor += 1;
      if (key(cursor) === 'and') {
        const rest = numberAmountAt(cursor + 1);
        if (rest && rest.value < 100) {
          value += rest.value;
          cursor = rest.next;
        }
      } else {
        const rest = numberAmountAt(cursor);
        if (rest && rest.value < 100) {
          value += rest.value;
          cursor = rest.next;
        }
      }
    }
    if (!['dollars', 'dollar', 'usd', 'bucks'].includes(key(cursor))) return null;
    return { value, next: cursor + 1 };
  }

  function matchMoney(index) {
    const token = tokens[index];
    if (!token || token.type !== 'word') return null;
    let match = token.lower.match(/^\$((?:[0-9]+|[1-9][0-9]{0,2}(?:,[0-9]{3})+)(?:\.[0-9]+)?)$/);
    if (match) {
      const value = Number(match[1].replace(/,/g, ''));
      let next = index + 1;
      if (['usd', 'dollars', 'dollar', 'bucks'].includes(key(next))) next += 1;
      return { value, next };
    }
    match = token.lower.match(/^((?:[0-9]+|[1-9][0-9]{0,2}(?:,[0-9]{3})+)(?:\.[0-9]+)?)$/);
    if (match && ['dollars', 'dollar', 'usd', 'bucks'].includes(key(index + 1))) {
      return { value: Number(match[1].replace(/,/g, '')), next: index + 2 };
    }
    if (/^\$?[0-9][0-9,.]*$/.test(token.lower) && token.lower.includes(',')
      && (token.lower.startsWith('$') || ['dollars', 'dollar', 'usd', 'bucks'].includes(key(index + 1)))) {
      return { invalid: true, next: index + 1 };
    }
    return wordMoneyAt(index);
  }

  function matchBudgetQualifier(index) {
    if (matchWords(index, ['in', 'total'])) return { kind: 'total', next: index + 2 };
    if (['total', 'overall', 'cumulative'].includes(key(index))) return { kind: 'total', next: index + 1 };
    if (matchWords(index, ['whole', 'deck'])) return { kind: 'total', next: index + 2 };
    if (matchWords(index, ['for', 'the', 'whole', 'deck'])) return { kind: 'total', next: index + 4 };
    if (matchWords(index, ['for', 'the', 'deck'])) return { kind: 'total', next: index + 3 };
    if (matchWords(index, ['for', 'all', 'cards'])) return { kind: 'total', next: index + 3 };
    if (matchWords(index, ['per', 'card'])) return { kind: 'perCard', next: index + 2 };
    if (matchWords(index, ['per', 'nonland', 'card'])) return { kind: 'unsupported', next: index + 3 };
    if (matchWords(index, ['each', 'card'])) return { kind: 'perCard', next: index + 2 };
    if (matchWords(index, ['a', 'card'])) return { kind: 'perCard', next: index + 2 };
    if (matchWords(index, ['for', 'each', 'card'])) return { kind: 'perCard', next: index + 3 };
    if (['per-card', 'each'].includes(key(index))) return { kind: 'perCard', next: index + 1 };
    return null;
  }

  function matchPerCardBudget(index) {
    let cursor = index;
    if (key(cursor) === 'cards') {
      if (['under', 'below'].includes(key(cursor + 1))) cursor += 2;
      else if (matchWords(cursor + 1, ['at', 'most'])) cursor += 3;
      else return null;
    } else if (['no', 'nothing', 'without'].includes(key(cursor))) {
      const marker = key(cursor++);
      const noun = key(cursor) === 'single' ? cursor + 1 : cursor;
      const hasCard = ['card', 'cards'].includes(key(noun));
      if (hasCard) cursor = noun + 1;
      if (matchWords(cursor, ['that', 'cost']) || matchWords(cursor, ['that', 'costs'])) cursor += 2;
      else if (key(cursor) === 'costing') cursor += 1;
      if (['over', 'above'].includes(key(cursor))) cursor += 1;
      else if (matchWords(cursor, ['pricier', 'than'])) cursor += 2;
      else if (matchWords(cursor, ['more', 'than']) && (hasCard || marker === 'nothing')) cursor += 2;
      else return null;
    } else return null;
    const money = matchMoney(cursor);
    if (!money) return null;
    let end = money.next;
    const suffix = matchBudgetQualifier(end);
    if (suffix?.kind === 'unsupported') {
      const span = spanFor(index, suffix.next);
      addQuestion('unsupported-budget-scope', 'A nonland-only cap is not supported. Should the cap apply per card or to the whole deck?', span);
      markUnparsed(span);
      return { next: suffix.next, kind: 'budget-scope-unsupported' };
    }
    if (suffix?.kind === 'total') {
      const span = spanFor(index, suffix.next);
      addQuestion('conflicting-budget', 'The budget says both total and per card. Which one should I use?', span);
      markUnparsed(span);
      return { next: suffix.next, kind: 'budget-conflict' };
    }
    if (suffix) end = suffix.next;
    while (['budget', 'cap', 'limit'].includes(key(end))) end += 1;
    const span = spanFor(index, end);
    if (money.invalid) {
      addQuestion('invalid-budget-format', 'The budget amount has malformed comma grouping. Use digits without commas or group thousands as $1,000.', span);
      markUnparsed(span);
      return { next: end, kind: 'budget-invalid' };
    }
    setBudget('perCard', money.value, span);
    return { next: end, kind: 'budget' };
  }

  function matchBudget(index) {
    let cursor = index;
    let hint = null;
    const prefix = [];
    while (cursor < tokens.length && cursor < index + 7) {
      const word = key(cursor);
      if (!BUDGET_PREFIX.has(word)) break;
      if ((word === 'a' || word === 'an') && key(cursor + 1) === 'hundred') break;
      if (['total', 'overall', 'whole', 'cumulative'].includes(word)) hint = 'total';
      if (['per', 'per-card', 'each'].includes(word)) hint = 'perCard';
      prefix.push(word);
      cursor += 1;
    }
    const money = matchMoney(cursor);
    if (!money) return null;
    // After "total budget $30," a following "per card" starts the next cap; a bare "$30, total" still reads as one.
    const suffix = hint && tokens[money.next - 1].raw.endsWith(',') ? null : matchBudgetQualifier(money.next);
    let kind = suffix?.kind ?? hint;
    let end = suffix?.next ?? money.next;
    if (!suffix && (matchWords(end, ['or', 'less']) || matchWords(end, ['or', 'under']) || matchWords(end, ['or', 'so']))) {
      end += 2;
      const post = matchBudgetQualifier(end);
      if (post) { kind = post.kind; end = post.next; }
    } else if (!suffix && ['max', 'maximum', 'tops'].includes(key(end))) {
      end += 1;
      const post = matchBudgetQualifier(end);
      if (post) { kind = post.kind; end = post.next; }
    }
    if (!kind && !suffix && key(money.next) === 'cards' && !tokens[money.next - 1].raw.endsWith(',')) {
      kind = 'perCard';
      end = money.next + 1;
    }
    while (['budget', 'cap', 'limit'].includes(key(end))) end += 1;
    const span = spanFor(index, end);
    if (money.invalid) {
      addQuestion('invalid-budget-format', 'The budget amount has malformed comma grouping. Use digits without commas or group thousands as $1,000.', span);
      markUnparsed(span);
      return { next: end, kind: 'budget-invalid' };
    }
    if (suffix?.kind === 'unsupported' || kind === 'unsupported') {
      addQuestion('unsupported-budget-scope', 'A nonland-only cap is not supported. Should the cap apply per card or to the whole deck?', span);
      markUnparsed(span);
      return { next: end, kind: 'budget-scope-unsupported' };
    }
    if (!kind) {
      const prior = tokens[index - 1]?.type === 'word' ? tokens[index - 1].lower : null;
      const after = key(money.next);
      const group = recognized[recognized.length - 1];
      const groupTheme = group?.kind === 'keep'
        && fieldSpans['themes.preferred']?.start === group.start
        && fieldSpans['themes.preferred']?.end === group.end;
      const smallGroupPrice = Boolean(group) && money.value <= 10
        && /^[ ,]*$/.test(source.slice(group.end, span.start))
        && (group.kind === 'role-count' || group.kind === 'theme' || groupTheme);
      const asksScope = parsed.intent === 'suggest' || sentenceIsSuggest
        || parsed.deck === 'open' || sentenceHasOpenDeck
        || (openDeck && tokens.some((token) => token.type === 'word' && token.lower === 'this'))
        || parsed.pool?.kind === 'any' || sentenceHasAnyPool || sentenceHasCollection
        || prior === 'over' || after === 'of' || after === 'in' || smallGroupPrice;
      if (asksScope) {
        addQuestion('ambiguous-budget', `Is ${source.slice(tokens[cursor].start, tokens[money.next - 1].end)} a total deck budget or a per-card budget? Say "total" or "per card".`, span);
        markUnparsed(span);
        return { next: end, kind: 'budget-ambiguous' };
      }
      kind = 'total';
    }
    if (hint && suffix?.kind && hint !== suffix.kind) {
      addQuestion('conflicting-budget', 'The budget says both total and per card. Which one should I use?', span);
      markUnparsed(span);
      return { next: end, kind: 'budget-conflict' };
    }
    setBudget(kind, money.value, span);
    return { next: end, kind: 'budget' };
  }

  function matchNoBudget(index) {
    if (hasBudgetAmount(source)) return null;
    let length = 0;
    if (matchWords(index, ['no', 'budget', 'limit'])) length = 3;
    else if (matchWords(index, ['no', 'budget'])) length = 2;
    else if (matchWords(index, ['unlimited', 'budget'])) length = 2;
    else if (matchWords(index, ['without', 'a', 'budget'])) length = 3;
    if (!length) return null;
    return { next: index + length, kind: 'no-budget' };
  }

  function matchNoGoLabel(index) {
    for (const label of NO_GO_LABELS) {
      if (matchWords(index, label.keys)) return { value: label.value, next: index + label.keys.length };
    }
    return null;
  }

  function matchNoGo(index) {
    if (['no-tutor', 'no-tutors', 'tutorless'].includes(key(index))) {
      addNoGo('tutors', spanFor(index, index + 1));
      return { next: index + 1, kind: 'refused-no-go' };
    }
    if (key(index) === 'no-combo') {
      const span = spanFor(index, index + 1);
      addQuestion('unsupported-combo-scope', 'The request is broader than the supported two-card-combo check. Should it mean two-card combos?', span, ['two-card combos']);
      markUnparsed(span);
      return { next: index + 1, kind: 'no-go-scope-unsupported' };
    }
    let markerEnd = null;
    if (['no-go', 'no-gos', 'no-goes', 'no'].includes(key(index)) && ['go', 'gos', 'goes'].includes(key(index + 1))) markerEnd = index + 2;
    else if (['no-go', 'no-gos', 'no-goes'].includes(key(index))) markerEnd = index + 1;
    else if (key(index) === 'hard' && ['no-go', 'no-gos', 'no-goes'].includes(key(index + 1))) markerEnd = index + 2;
    if (markerEnd == null) return matchRefusedNoGo(index);
    let cursor = markerEnd;
    const values = [];
    while (cursor < tokens.length) {
      while (['and', 'or'].includes(key(cursor))) cursor += 1;
      if (matchWords(cursor, ['infinite', 'combos']) || matchWords(cursor, ['infinite', 'combo'])
        || ['combos', 'combo'].includes(key(cursor))) {
        const length = matchWords(cursor, ['infinite', 'combos']) || matchWords(cursor, ['infinite', 'combo']) ? 2 : 1;
        const span = spanFor(index, cursor + length);
        addQuestion('unsupported-combo-scope', 'The hard no-go is broader than the supported two-card-combo check. Should it mean two-card combos?', span, ['two-card combos']);
        markUnparsed(span);
        return { next: cursor + length, kind: 'no-go-scope-unsupported' };
      }
      const label = matchNoGoLabel(cursor);
      if (!label) break;
      values.push(label.value);
      cursor = label.next;
    }
    const span = spanFor(index, cursor);
    if (!values.length) {
      addQuestion('missing-no-go', 'What should be a hard no-go: mass land denial, extra turns, two-card combos, Game Changers, tutors, stax, board wipes, or theft?', span);
      markUnparsed(span);
      return { next: cursor, kind: 'no-go-missing' };
    }
    for (const value of values) addNoGo(value, span);
    return { next: cursor, kind: 'no-go' };
  }

  function matchRefusedNoGo(index) {
    if (pending) return null;
    let cursor = index;
    if (['but', 'with'].includes(key(cursor))) cursor += 1;
    if (key(cursor) === 'no') cursor += 1;
    else if (key(cursor) === 'without') cursor += key(cursor + 1) === 'any' ? 2 : 1;
    else {
      if (key(cursor) === 'i') cursor += 1;
      if (!matchWords(cursor, ["don't", 'want']) && !matchWords(cursor, ['don’t', 'want'])) return null;
      cursor += key(cursor + 2) === 'any' ? 3 : 2;
    }
    const values = [];
    while (cursor < tokens.length) {
      const broad = key(cursor) === 'infinite' ? cursor + 1 : cursor;
      const label = ['combos', 'combo'].includes(key(broad))
        ? { next: broad + 1, value: null }
        : matchNoGoLabel(cursor);
      if (!label) break;
      const end = label.next;
      const punctuation = /[,.;]$/.test(tokens[end - 1].raw) || /^[,.;]+$/.test(tokens[end]?.raw ?? '');
      if (end < tokens.length && !punctuation && !['and', 'or', 'but', 'please', 'cards', 'deck', 'around',
        'for', 'with', 'under', 'at', 'from', 'in', 'using', 'bracket'].includes(key(end))
        && !matchMoney(end) && !exactCommanderNameAt(end)) break;
      if (label.value == null) {
        const span = spanFor(values.length ? cursor : index, end);
        for (const value of values) addNoGo(value, spanFor(index, cursor));
        addQuestion('unsupported-combo-scope', 'The request is broader than the supported two-card-combo check. Should it mean two-card combos?', span, ['two-card combos']);
        return { next: end, kind: 'no-go-scope-unsupported' };
      }
      values.push(label.value);
      cursor = end;
      if (!tokens[end - 1].raw.endsWith(',') && !['and', 'or', ''].includes(key(end))) break;
      if (['and', 'or'].includes(key(cursor)) || /^,+$/.test(tokens[cursor]?.raw ?? '')) cursor += 1;
    }
    if (!values.length) return null;
    const span = spanFor(index, cursor);
    for (const value of values) addNoGo(value, span);
    return { next: cursor, kind: 'refused-no-go' };
  }

  // #2334: must-have cards use the keep list and its name loop for the new
  // plain-word forms. `keep` itself keeps its exact existing reading.
  function mustHaveRequestAllowed() {
    if (parsed.intent !== 'build') return false;
    const first = tokens[0];
    const firstLower = first?.type === 'word' ? first.lower?.replace(/[’]/g, "'") : null;
    if (firstLower && ["don't", 'dont', 'never'].includes(firstLower)) return false;
    if (matchWords(0, ['do', 'not'])) return false;
    if (sentenceIsSuggest || sentenceIsFill) return false;
    if (sentenceHasDeckPath || parsed.deck != null || sentenceHasOpenDeck) return false;
    return true;
  }

  function keepTriggerAt(index) {
    const word = key(index);
    if (['keep', 'keeps'].includes(word)) return { mode: 'keep', cursor: index + 1 };
    if (!mustHaveRequestAllowed()) return null;
    if (['include', 'includes', 'including'].includes(word)) {
      const previous = key(index - 1);
      if (previous && ["don't", 'dont', 'not', 'never'].includes(previous)) return null;
      return { mode: 'card', cursor: index + 1 };
    }
    if (word === 'must' && ['have', 'include'].includes(key(index + 1))) return { mode: 'card', cursor: index + 2 };
    if (['needs', 'need', 'wants'].includes(word) && !negatedBeforeToken(index)) return { mode: 'card', cursor: index + 1 };
    if (word === 'it' && ['needs', 'need', 'wants'].includes(key(index + 1)) && !negatedBeforeToken(index)) {
      return { mode: 'card', cursor: index + 2 };
    }
    if (word === 'that' && ['includes', 'has'].includes(key(index + 1))) return { mode: 'card', cursor: index + 2 };
    if (word === 'add' && index > 0) return { mode: 'card', cursor: index + 1 };
    if (word === 'with') return { mode: 'with', cursor: index + 1 };
    return null;
  }

  function mustHaveCardAt(index) {
    const token = tokens[index];
    if (!token) return null;
    const exact = exactNameAt(index, { allowQuoted: true });
    if (!exact) return null;
    const name = exact.candidates[0]?.name;
    if (!name) return null;
    if (token.type === 'quoted') {
      if (!token.closed) return null;
      return { name, next: exact.next };
    }
    const wordCount = exact.text.trim().split(/\s+/).filter(Boolean).length;
    if (exact.text === exact.text.toLowerCase()) {
      if (ABILITY_CARD_NAMES.has(exact.text.trim())) return null;
      // Tokens and joke cards have everyday names ("card draw", "big creatures").
      if (exact.candidates.every((card) => card.legalities?.commander === 'not_legal')) return null;
    }
    if (wordCount > 1) return { name, next: exact.next };
    if (wordCount !== 1) return null;
    if (!/^[A-Z]/.test(token.raw)) return null;
    if (resolveThemeTerm(exact.text)) return null;
    const exactCard = exact.candidates.find((card) => normalizeName(card.name) === normalizeName(exact.text));
    if (commanderCandidatesFor(token.raw).length > 0 && (!exactCard || isOrdinaryCard(exactCard))) return null;
    return { name, next: exact.next };
  }

  function mixedThemeBoundary(end) {
    if (end >= tokens.length) return true;
    const previous = tokens[end - 1];
    if (previous.type === 'word' && /[,;]$/.test(previous.raw)) return true;
    const next = tokens[end];
    if (/^[,;]+$/.test(next.raw)) return true;
    const lower = key(end);
    if (['and', 'or'].includes(lower)) return true;
    if (NAME_STOP.has(lower) || VALUE_STOP.has(lower)) return true;
    // The app adds `around "<Name>"` behind the sentence after a commander choice.
    if (['but', 'no', "don't", 'dont', 'not', 'never', 'around'].includes(lower)) return true;
    if (/^[$0-9]/.test(next.raw)) return true;
    return false;
  }

  function mustHaveThemeAt(index) {
    const token = tokens[index];
    if (!token || token.type !== 'word') return null;
    for (let length = Math.min(4, tokens.length - index); length >= 1; length -= 1) {
      const slice = tokens.slice(index, index + length);
      if (slice.some((entry) => entry.type !== 'word')) continue;
      if (slice.some((entry, offset) => offset > 0 && ['and', 'or'].includes(entry.lower))) continue;
      const end = index + length;
      if (!mixedThemeBoundary(end)) continue;
      const phrase = phraseText(index, end);
      const term = resolveThemeTerm(phrase)
        ?? (length === 1 ? BARE_WITH_TYPE_THEMES.get(phrase.toLowerCase()) ?? null : null);
      if (!term) continue;
      if (term === 'legendary' && /^commanders?[.,;!?]?$/i.test(tokens[end]?.raw ?? '')) continue;
      return { term, next: end };
    }
    return null;
  }

  function matchKeep(index) {
    const trigger = keepTriggerAt(index);
    if (!trigger) return null;
    const keepMode = trigger.mode === 'keep';
    const questionsBefore = questions.length;
    let cursor = trigger.cursor;
    if (keepMode && ['card', 'cards'].includes(key(cursor))) cursor += 1;
    const names = [];
    let lastSpan = spanFor(index, cursor);
    let matchedItems = 0;
    let matchedAny = false;
    while (cursor < tokens.length) {
      const nameIndex = nameStart(cursor);
      if (keepMode) {
        if (names.length && startsExclusion(nameIndex)) { cursor = nameIndex; break; }
        const quotedToken = quoted(nameIndex);
        if (quotedToken) {
          const name = resolveToken(quotedToken, nameIndex);
          if (name) names.push(name);
          else markUnparsed(spanFor(nameIndex, nameIndex + 1));
          lastSpan = spanFor(index, nameIndex + 1);
          cursor = nameIndex + 1;
          continue;
        }
        const match = resolveUnquoted(nameIndex);
        if (match) {
          names.push(match.name);
          lastSpan = spanFor(index, match.next);
          cursor = match.next;
          continue;
        }
        if (nameIndex === cursor) break;
        cursor = nameIndex;
        continue;
      }
      if (matchedItems && startsExclusion(nameIndex)) { cursor = nameIndex; break; }
      if (matchedItems) {
        const separated = nameIndex > cursor
          || (tokens[cursor - 1]?.type === 'word' && /[,;]$/.test(tokens[cursor - 1].raw));
        if (!separated) break;
      }
      if (trigger.mode === 'card') {
        const card = mustHaveCardAt(nameIndex);
        if (!card) break;
        names.push(card.name);
        matchedAny = true;
        matchedItems += 1;
        lastSpan = spanFor(index, card.next);
        cursor = card.next;
        continue;
      }
      const card = mustHaveCardAt(nameIndex);
      if (card) {
        const span = spanFor(index, card.next);
        if (asCommanderEnd(card.next)) break;
        if (isLegalCommanderCard(card.name)) {
          if (parsed.commanders.length === 0 && !sentenceHasCommanderMarker && !sentenceHasDeckPath && parsed.deck == null) {
            addCommander(card.name, span);
            matchedAny = true;
            matchedItems += 1;
            lastSpan = span;
            cursor = card.next;
            continue;
          }
          if (parsed.commanders.length > 0 && parsed.commanders.some((entry) => commandersMayPair(cards, entry, card.name))) {
            break;
          }
        }
        names.push(card.name);
        matchedAny = true;
        matchedItems += 1;
        lastSpan = span;
        cursor = card.next;
        continue;
      }
      const theme = mustHaveThemeAt(nameIndex);
      if (theme) {
        if (!parsed.themes.preferred.includes(theme.term)) parsed.themes.preferred.push(theme.term);
        record('themes.preferred', spanFor(index, theme.next));
        matchedAny = true;
        matchedItems += 1;
        lastSpan = spanFor(index, theme.next);
        cursor = theme.next;
        continue;
      }
      break;
    }
    if (matchedAny && cursor < tokens.length) {
      const separator = key(cursor) === 'and' || /^[,;]+$/.test(tokens[cursor]?.raw ?? '') ? cursor + 1
        : /[,;]$/.test(tokens[cursor - 1]?.raw ?? '') ? cursor : null;
      if (separator != null) {
        const roleAt = nameStart(separator);
        const roleResult = matchRoleCount(roleAt, { defaultMode: 'default' }) ?? matchCountAfterRole(roleAt);
        if (roleResult) cursor = roleResult.next;
      }
    }
    if (!names.length && !matchedAny) {
      if (!keepMode) return null;
      if (questions.length === questionsBefore) {
        const phrase = cursor >= tokens.length
          ? { span: spanFor(index, index + 1), next: cursor, text: source.slice(spanFor(index, index + 1).start, spanFor(index, index + 1).end) }
          : capturePhrase(cursor);
        addQuestion(cursor >= tokens.length ? 'missing-keep' : 'unknown-card', cursor >= tokens.length
          ? 'Which exact cached card should I keep?'
          : `I couldn't match ${JSON.stringify(phrase.text)} to an exact cached card. Quote the exact name to keep.`, phrase.span);
        markUnparsed(phrase.span);
        return { next: phrase.next, kind: 'keep-unknown' };
      }
      return { next: cursor, kind: 'keep-unknown' };
    }
    if (names.length) {
      for (const name of names) {
        if (!parsed.keep.some((entry) => normalizeName(entry) === normalizeName(name))) parsed.keep.push(name);
      }
      record('keep', lastSpan);
    }
    return { next: cursor, kind: 'keep' };
  }

  function matchExclude(index) {
    const questionsBefore = questions.length;
    let cursor = index;
    if (['exclude', 'excludes'].includes(key(cursor))) {
      cursor += 1;
      if (['card', 'cards'].includes(key(cursor))) cursor += 1;
    } else if (matchWords(cursor, ["don't", 'include']) || matchWords(cursor, ['do', 'not', 'include'])) {
      cursor += matchWords(cursor, ['do', 'not', 'include']) ? 3 : 2;
    } else if (matchWords(cursor, ['leave', 'out'])) {
      cursor += 2;
    } else if (key(cursor) === 'without') {
      const next = cursor + 1;
      if (!quoted(next) && !resolveUnquoted(next)) return null;
      cursor = next;
    } else {
      return null;
    }
    const names = [];
    let lastSpan = spanFor(index, cursor);
    while (cursor < tokens.length) {
      const nameIndex = nameStart(cursor);
      if (names.length && startsExclusion(nameIndex)) { cursor = nameIndex; break; }
      const quotedToken = quoted(nameIndex);
      if (quotedToken) {
        const name = resolveToken(quotedToken, nameIndex);
        if (name) names.push(name);
        else markUnparsed(spanFor(nameIndex, nameIndex + 1));
        lastSpan = spanFor(index, nameIndex + 1);
        cursor = nameIndex + 1;
        continue;
      }
      const match = resolveUnquoted(nameIndex);
      if (match) {
        names.push(match.name);
        lastSpan = spanFor(index, match.next);
        cursor = match.next;
        continue;
      }
      if (nameIndex === cursor) break;
      cursor = nameIndex;
    }
    if (!names.length) {
      if (questions.length === questionsBefore) {
        const phrase = cursor >= tokens.length
          ? { span: spanFor(index, index + 1), next: cursor, text: source.slice(spanFor(index, index + 1).start, spanFor(index, index + 1).end) }
          : capturePhrase(cursor, VALUE_STOP);
        addQuestion(cursor >= tokens.length ? 'missing-exclusion' : 'unknown-card', cursor >= tokens.length
          ? 'Which exact cached card should I exclude?'
          : `I couldn't match ${JSON.stringify(phrase.text)} to an exact cached card to exclude. Quote the exact name.`, phrase.span);
        markUnparsed(phrase.span);
        return { next: phrase.next, kind: 'exclude-unknown' };
      }
      return { next: cursor, kind: 'exclude-unknown' };
    }
    parsed.socialPolicy.excludedCards = parsed.socialPolicy.excludedCards ?? [];
    for (const name of names) {
      if (!parsed.socialPolicy.excludedCards.some((entry) => normalizeName(entry) === normalizeName(name))) {
        parsed.socialPolicy.excludedCards.push(name);
      }
    }
    record('socialPolicy.excludedCards', lastSpan);
    return { next: cursor, kind: 'exclude' };
  }

  function matchSocial(index) {
    const start = key(index);
    if (!['avoid', 'prefer', 'no', 'without'].includes(start) && !matchWords(index, ["don't", 'want'])) return null;
    let cursor = index + (matchWords(index, ["don't", 'want']) ? 2 : 1);
    const modifiers = [];
    if (['avoid', 'prefer'].includes(start)) {
      while (['too', 'much', 'any', 'more', 'fewer', 'less', 'no', 'a', 'lot', 'of'].includes(key(cursor))) {
        modifiers.push(key(cursor));
        cursor += 1;
      }
    } else {
      while (['more', 'any', 'too', 'much'].includes(key(cursor))) cursor += 1;
    }
    if (matchWords(cursor, ['infinite', 'combos']) || matchWords(cursor, ['infinite', 'combo'])) {
      const span = spanFor(index, cursor + 2);
      addQuestion('unsupported-combo-scope', 'The request says infinite combos, but this engine only checks detected two-card combos. Should the preference apply to two-card combos?', span, ['two-card combos']);
      markUnparsed(span);
      return { next: cursor + 2, kind: 'social-scope-unsupported' };
    }
    const topic = matchTopic(cursor, SOCIAL_TOPICS);
    if (!topic) return null;
    let end = topic.next;
    while (['cards', 'card', 'please'].includes(key(end))) end += 1;
    const span = spanFor(index, end);
    if (['no', 'without'].includes(start) || matchWords(index, ["don't", 'want'])) {
      addQuestion('ambiguous-hardness', `Is "${source.slice(span.start, span.end)}" a soft table preference or a hard no-go? Use "avoid ${topic.label}" for a soft preference, or "no-go: ${topic.label}" for a hard rule.`, span);
      markUnparsed(span);
      return { next: end, kind: 'social-ambiguous' };
    }
    const direction = modifiers.some((word) => ['fewer', 'less', 'no'].includes(word))
      ? (start === 'prefer' ? 'avoid' : 'prefer')
      : start;
    setSocial(topic.field, direction, span);
    return { next: end, kind: 'social' };
  }

  function addThemeValues(from, to, target, pathName, span) {
    const values = [];
    let words = [];
    const flush = () => {
      const value = cleanThemeValue(words.join(' '));
      if (value) values.push(value);
      words = [];
    };
    for (let index = from; index < to; index += 1) {
      const token = tokens[index];
      if (token.type === 'quoted') { words.push(token.content); continue; }
      if (['and', 'or'].includes(token.lower)) { flush(); continue; }
      words.push(token.raw.replace(/[,;]+$/g, ''));
      if (/[,;]$/.test(token.raw)) flush();
    }
    flush();
    if (!values.length) {
      addQuestion('missing-theme', 'What theme should the deck prefer? For example "with a tokens theme".', span);
      return false;
    }
    for (const value of values) {
      if (['any', 'anything', 'something'].includes(value)) {
        addQuestion('ambiguous-theme', `"${value}" is not a theme I can apply. Name a theme keyword, for example tokens, counters, or spells.`, span);
        markUnparsed(span);
        continue;
      }
      const term = value === 'superfriends' || value === 'walkers' ? 'planeswalkers' : value;
      if (!target.includes(term)) target.push(term);
    }
    record(pathName, span);
    return values.length > 0;
  }

  function addKnownThemeValues(from, to, span) {
    const whole = cleanThemeValue(phraseText(from, to));
    const wholeTerm = whole ? resolveThemeTerm(whole) : null;
    if (wholeTerm) {
      if (!parsed.themes.preferred.includes(wholeTerm)) parsed.themes.preferred.push(wholeTerm);
      record('themes.preferred', span);
      return [wholeTerm];
    }
    const values = [];
    let words = [];
    const flush = () => {
      const value = cleanThemeValue(words.join(' '));
      if (value) values.push(value);
      words = [];
    };
    for (let cursor = from; cursor < to; cursor += 1) {
      const token = tokens[cursor];
      if (token.type === 'quoted') { words.push(token.content); continue; }
      if (['and', 'or'].includes(token.lower)) { flush(); continue; }
      words.push(token.raw.replace(/[,;]+$/g, ''));
      if (/[,;]$/.test(token.raw)) flush();
    }
    flush();
    const resolved = [];
    for (const value of values) {
      const term = resolveThemeTerm(value);
      if (!term) return null;
      if (!resolved.includes(term)) resolved.push(term);
    }
    if (!resolved.length) return null;
    for (const term of resolved) {
      if (!parsed.themes.preferred.includes(term)) parsed.themes.preferred.push(term);
    }
    record('themes.preferred', span);
    return resolved;
  }

  const WEAK_THEME_BOUNDARIES = new Set([
    'a', 'an', 'the', 'and', 'or', 'of', 'to', 'on', 'in', 'at', 'for', 'from', 'with', 'without',
    'under', 'below', 'around', 'using', 'as', 'it', 'some', 'this', 'that', 'these', 'those', 'by',
  ]);

  function themeBoundaryOk(end) {
    if (end >= tokens.length) return true;
    const previous = tokens[end - 1];
    const nextToken = tokens[end];
    const previousPunct = previous.type === 'word' && /[.,;:!?]$/.test(previous.raw);
    const nextPunct = nextToken.type === 'word' && /^[,.;:!?]/.test(nextToken.raw);
    if (previousPunct || nextPunct) return true;
    const nextKey = key(end);
    if (!VALUE_STOP.has(nextKey)) return false;
    if (!WEAK_THEME_BOUNDARIES.has(nextKey)) return true;
    const after = tokens[end + 1];
    if (!after || after.type === 'quoted' || /^[$0-9]/.test(after.raw)) return true;
    if (after.type !== 'word') return false;
    if (matchKnownThemeAt(end + 1, 4, false)) return true;
    return ['theme', 'themes', 'bracket', 'budget', 'under', 'below', 'max', 'maximum', 'total', 'keep', 'exclude', 'prefer', 'avoid', 'no-go', 'no-gos', 'any', 'collection'].includes(after.lower);
  }

  function matchKnownThemeAt(start, maxWords, requireBoundary) {
    for (let length = Math.min(maxWords, tokens.length - start); length >= 1; length -= 1) {
      const end = start + length;
      const slice = tokens.slice(start, end);
      if (slice.some((token) => token.type !== 'word')) continue;
      const text = phraseText(start, end);
      const term = resolveThemeTerm(text);
      if (!term) continue;
      const playBoundary = requireBoundary === 'play'
        && (key(end) === 'but' || (key(end) === 'around' && exactCommanderNameAt(end + 1)));
      if (requireBoundary && !themeBoundaryOk(end) && !playBoundary) continue;
      return { value: term, next: end };
    }
    return null;
  }

  function matchThemeChain(start) {
    let cursor = start;
    const values = [];
    let lastEnd = start;
    while (cursor < tokens.length) {
      const found = matchKnownThemeAt(cursor, 4, true);
      if (!found) break;
      // Every commander is legendary, so "with a legendary commander" names no theme.
      if (found.value === 'legendary' && /^commanders?[.,;!?]?$/i.test(tokens[found.next]?.raw ?? '')) break;
      if (!values.includes(found.value)) values.push(found.value);
      lastEnd = found.next;
      cursor = found.next;
      if (key(cursor) !== 'and') break;
      let nextCursor = cursor + 1;
      while (['a', 'an', 'the'].includes(key(nextCursor))) nextCursor += 1;
      if (!matchKnownThemeAt(nextCursor, 4, true)) break;
      cursor = nextCursor;
    }
    return values.length ? { values, next: lastEnd } : null;
  }

  function matchThemeAndTail(after) {
    if (key(after) !== 'and') return null;
    let cursor = after + 1;
    while (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
    return matchThemeChain(cursor);
  }

  function addPreferredThemes(values) {
    for (const value of values) {
      if (!parsed.themes.preferred.includes(value)) parsed.themes.preferred.push(value);
    }
  }

  const COLOUR_REFUSALS = new Set([
    'no', 'not', "don't", 'dont', 'never', 'without', 'avoid', 'exclude', 'except',
    'beat', 'beats', 'beating', 'against', 'versus', 'vs', 'hate', 'hates', 'stop', 'stops',
  ]);
  const CARD_REFUSALS = new Set([
    ...COLOUR_REFUSALS, 'cut', 'cuts', 'cutting', 'suggest', 'suggests', 'swap', 'swaps',
  ]);

  function wordTokenEnd(token) {
    const punctuation = token.raw.match(/[.,;:!?]+$/)?.[0].length ?? 0;
    return token.end - punctuation;
  }

  function colourUnitAt(index) {
    const token = tokens[index];
    if (!token || token.type !== 'word') return null;
    const raw = token.raw.replace(/[.,;:!?]+$/g, '');
    const lower = raw.toLowerCase();
    if (lower === 'mono' && tokens[index + 1]?.type === 'word') {
      const next = tokens[index + 1].raw.replace(/[.,;:!?]+$/g, '').toLowerCase();
      if (Object.hasOwn(COLOUR_BY_WORD, next)) {
        return { kind: 'mono', colors: [COLOUR_BY_WORD[next]], next: index + 2, lastToken: index + 1 };
      }
    }
    const mono = /^mono-(white|blue|black|red|green|colorless|colourless)$/.exec(lower);
    if (mono) return { kind: 'mono', colors: [COLOUR_BY_WORD[mono[1]]], next: index + 1, lastToken: index };
    if (lower === 'wubrg' || /^(?:five|5)[-](?:color|colour)$/.test(lower)) {
      return { kind: 'full', next: index + 1, lastToken: index };
    }
    if (mixedCaseSentence && /^[WUBRG]{2,5}$/.test(raw) && new Set(raw).size === raw.length) {
      return { kind: 'plain', colors: [...raw], next: index + 1, lastToken: index };
    }
    if (['five', '5'].includes(lower) && tokens[index + 1]?.type === 'word') {
      const next = tokens[index + 1].raw.replace(/[.,;:!?]+$/g, '').toLowerCase();
      if (['color', 'colour'].includes(next)) {
        return { kind: 'full', next: index + 2, lastToken: index + 1 };
      }
    }
    if (Object.hasOwn(GUILD_SHARD_IDENTITIES, lower)) {
      return { kind: 'guild', identity: GUILD_SHARD_IDENTITIES[lower], next: index + 1, lastToken: index };
    }
    if (/[\/,\-]/.test(lower)) {
      const parts = lower.split(/[\/,\-]/);
      if (parts.length > 1 && parts.every((part) => Object.hasOwn(COLOUR_BY_WORD, part))) {
        return { kind: 'plain', colors: parts.map((part) => COLOUR_BY_WORD[part]), next: index + 1, lastToken: index };
      }
      return null;
    }
    if (Object.hasOwn(COLOUR_BY_WORD, lower)) {
      return { kind: 'plain', colors: [COLOUR_BY_WORD[lower]], next: index + 1, lastToken: index };
    }
    return null;
  }

  function matchColourPhraseAt(start) {
    const first = colourUnitAt(start);
    if (!first) return null;
    const units = [first];
    let lastToken = first.lastToken;
    let cursor = first.next;
    while (cursor < tokens.length) {
      let probe = cursor;
      while (probe < tokens.length && tokens[probe].type === 'word') {
        const raw = tokens[probe].raw.replace(/[.,;:!?]+$/g, '').toLowerCase();
        if (['and', '/', '-', ','].includes(raw)) probe += 1;
        else break;
      }
      const nextUnit = colourUnitAt(probe);
      if (!nextUnit) break;
      units.push(nextUnit);
      lastToken = nextUnit.lastToken;
      cursor = nextUnit.next;
    }
    let identity;
    if (units.length === 1) {
      const [unit] = units;
      if (unit.kind === 'mono') identity = unit.colors[0];
      else if (unit.kind === 'guild') identity = unit.identity;
      else if (unit.kind === 'full') identity = WUBRG_ORDER;
      else {
        const colors = unit.colors;
        if (colors.some((color) => color === '') && colors.some((color) => color !== '')) return null;
        identity = WUBRG_ORDER.split('').filter((color) => colors.includes(color)).join('');
      }
    } else {
      if (units.some((unit) => unit.kind !== 'plain')) return null;
      const colors = units.flatMap((unit) => unit.colors);
      if (colors.some((color) => color === '')) return null;
      identity = WUBRG_ORDER.split('').filter((color) => colors.includes(color)).join('');
    }
    return {
      identity,
      next: cursor,
      startToken: start,
      lastToken,
      span: { start: tokens[start].start, end: wordTokenEnd(tokens[lastToken]) },
    };
  }

  function colourRefused(colourStartIndex) {
    if (pending != null) return true;
    const previous = tokens[colourStartIndex - 1];
    if (previous?.type === 'word') {
      const previousLower = previous.lower?.replace(/[’]/g, "'");
      if (previousLower === 'or') return true;
      if (['and', '/', '-', ','].includes(previousLower)) {
        const before = tokens[colourStartIndex - 2];
        const beforeLower = before?.type === 'word' ? before.lower?.replace(/[’]/g, "'") : null;
        if (beforeLower && legacyIsColourToken(beforeLower)) return true;
      }
    }
    const colourStart = tokens[colourStartIndex]?.start ?? source.length;
    const boundary = Math.max(
      source.lastIndexOf(',', colourStart - 1),
      source.lastIndexOf('.', colourStart - 1),
      source.lastIndexOf(';', colourStart - 1),
    );
    for (let cursor = 0; cursor < tokens.length; cursor += 1) {
      const token = tokens[cursor];
      if (token.start <= boundary) continue;
      if (token.start >= colourStart) break;
      if (token.type !== 'word') continue;
      const lower = token.lower?.replace(/[’]/g, "'");
      if (COLOUR_REFUSALS.has(lower)) return true;
    }
    return false;
  }

  function cardRefusedAt(startIndex) {
    const start = tokens[startIndex]?.start ?? source.length;
    const boundary = Math.max(
      source.lastIndexOf(',', start - 1),
      source.lastIndexOf('.', start - 1),
      source.lastIndexOf(';', start - 1),
    );
    for (let cursor = 0; cursor < tokens.length; cursor += 1) {
      const token = tokens[cursor];
      if (token.start <= boundary) continue;
      if (token.start >= start) break;
      if (token.type !== 'word') continue;
      const noBudget = matchNoBudget(cursor);
      if (noBudget) { cursor = noBudget.next - 1; continue; }
      const lower = token.lower?.replace(/[’]/g, "'");
      if (CARD_REFUSALS.has(lower)) return true;
    }
    return false;
  }

  function acceptColourWish(info, span) {
    if (colourRefused(info.startToken)) return false;
    if (colourWish) return colourWish.identity === info.identity;
    colourWish = {
      identity: info.identity,
      span: { start: span.start, end: span.end, text: source.slice(span.start, span.end) },
    };
    return true;
  }

  function matchColourTheme(wordsStart, wordsEnd) {
    const info = matchColourPhraseAt(wordsStart);
    if (!info || info.next >= wordsEnd) return null;
    const term = resolveDeckTextThemeTerm(phraseText(info.next, wordsEnd));
    if (!term) return null;
    return {
      term,
      split: info.next - wordsStart,
      colourSpan: spanFor(wordsStart, info.next),
      phraseSpan: info.span,
      info,
    };
  }

  const LEGACY_COLOUR_WORDS = new Set(['white', 'blue', 'black', 'red', 'green', 'colorless']);
  const LEGACY_GUILD_SHARD_NAMES = new Set(Object.keys(GUILD_SHARD_IDENTITIES));

  function legacyIsColourToken(value) {
    if (LEGACY_COLOUR_WORDS.has(value) || LEGACY_GUILD_SHARD_NAMES.has(value) || value === 'mono') return true;
    if (/^mono-(?:white|blue|black|red|green|colorless)$/.test(value)) return true;
    if (/^[a-z]+(?:[/-][a-z]+)+$/.test(value)) {
      return value.split(/[/-]/).every((part) => LEGACY_COLOUR_WORDS.has(part));
    }
    return false;
  }

  function legacyIsColourUnit(words, from, to) {
    if (to - from === 1) return legacyIsColourToken(words[from]);
    if (to - from === 2) return words[from] === 'mono' && LEGACY_COLOUR_WORDS.has(words[from + 1]);
    return false;
  }

  function legacyIsColourPhrase(words, to) {
    let start = 0;
    for (let cursor = 0; cursor <= to; cursor += 1) {
      if (cursor === to || ['and', '/', '-'].includes(words[cursor])) {
        if (!legacyIsColourUnit(words, start, cursor)) return false;
        start = cursor + 1;
      }
    }
    return true;
  }

  function legacyMatchColourTheme(wordsStart, wordsEnd) {
    const words = [];
    for (let cursor = wordsStart; cursor < wordsEnd; cursor += 1) words.push(tokens[cursor].lower);
    for (let split = 1; split < words.length; split += 1) {
      if (!legacyIsColourPhrase(words, split)) continue;
      const term = resolveDeckTextThemeTerm(phraseText(wordsStart + split, wordsEnd));
      if (!term) continue;
      return { term, split, colourSpan: spanFor(wordsStart, wordsStart + split) };
    }
    return null;
  }

  function matchWithThemes(index) {
    let cursor = index + 1;
    while (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
    const chain = matchThemeChain(cursor);
    if (!chain) {
      const single = key(cursor);
      if (!single || !BARE_WITH_TYPE_THEMES.has(single)) return null;
      const end = cursor + 1;
      if (!mixedThemeBoundary(end)) return null;
      addPreferredThemes([BARE_WITH_TYPE_THEMES.get(single)]);
      record('themes.preferred', spanFor(index, end));
      return { next: end, kind: 'theme' };
    }
    addPreferredThemes(chain.values);
    record('themes.preferred', spanFor(index, chain.next));
    return { next: chain.next, kind: 'theme' };
  }

  function noVerbBuildStart(index) {
    if (index === 0) return ['a', 'an'].includes(key(0));
    const prefix = tokens.slice(0, index).map((token) => token.type === 'word' ? token.lower : null);
    if (prefix.some((value) => value == null)) return false;
    return [['i', 'want'], ['i', 'need'], ['i', 'would', 'like'], ["i'd", 'like'], ['give', 'me']]
      .some((lead) => lead.length === prefix.length && lead.every((word, at) => word === prefix[at]));
  }

  function playBuildAt(index) {
    if (key(index) !== 'play' || tokens.some((_, at) => at > index && (
      key(at) === 'against'
      || (['in', 'into'].includes(key(at)) && ['it', 'this', 'that', 'my', 'the', 'a', 'an'].includes(key(at + 1)))
      || (key(at) === 'and' && ['add', 'cut', 'remove', 'swap', 'replace'].includes(key(at + 1)))
    ))) return false;
    return PLAY_LEADS.some((lead) => lead.length === index
      && lead.every((word, at) => key(at)?.replace(/’/g, "'") === word));
  }

  function matchNoVerbBuildDeck(index) {
    // #2334 Rule B: "I want a deck ..." asks for a new deck. The lead words
    // are checked by noVerbBuildStart at the article token.
    if (index > 0 && ['a', 'an'].includes(key(index)) && noVerbBuildStart(index)) {
      let cursor = index + 1;
      if (key(cursor) === 'new') cursor += 1;
      if (key(cursor) !== 'deck') return null;
      const after = cursor + 1;
      const deckToken = tokens[cursor];
      const nextToken = tokens[after];
      const nextKey = key(after);
      const atEnd = after >= tokens.length;
      const comma = Boolean(deckToken?.raw?.match(/[,;]$/)
        || (nextToken?.type === 'word' && /^[,;]/.test(nextToken.raw)));
      const followed = nextKey === 'for' || nextKey === 'around' || nextKey === 'with'
        || nextKey === 'under' || nextKey === 'at' || nextKey === 'using'
        || (nextKey === 'led' && key(after + 1) === 'by')
        || matchWords(after, ['from', 'my', 'collection'])
        || (nextToken?.type === 'word' && /^\$/.test(nextToken.raw));
      if (!atEnd && !comma && !followed) return null;
      const span = spanFor(index, after);
      setIntent('build', span);
      return { next: after, kind: 'intent' };
    }
    // "Build a new deck" reaches the word new after the build verb.
    if (index > 0 && key(index) === 'new' && key(index + 1) === 'deck' && parsed.intent === 'build') {
      const span = spanFor(index, index + 2);
      setIntent('build', span);
      return { next: index + 2, kind: 'intent' };
    }
    return null;
  }

  function matchBareBuildFollower(index) {
    const nextKey = key(index);
    if (nextKey === 'with' || nextKey === 'using') return true;
    if (nextKey === 'bracket') return true;
    if (['no', 'without'].includes(nextKey) && matchNoGoLabel(index + 1)) return true;
    if (nextKey === 'at' && key(index + 1) === 'bracket') return true;
    if (matchWords(index, ['from', 'my', 'collection'])) return true;
    if (['under', 'below'].includes(nextKey)) return Boolean(matchMoney(index + 1));
    if (nextKey === 'for') return Boolean(matchMoney(index + 1));
    if (matchWords(index, ['at', 'most'])) return Boolean(matchMoney(index + 2));
    if (['about', 'around'].includes(nextKey)) return Boolean(matchMoney(index + 1));
    if (['a', 'an', 'the'].includes(nextKey)) {
      const theme = matchKnownThemeAt(index + 1, 4, false);
      if (theme && key(theme.next) === 'deck') return true;
    }
    return Boolean(matchMoney(index));
  }

  function matchBareBuildTheme(index) {
    const prefix = tokens.slice(0, index).map((token) => token.type === 'word' ? token.lower.replace(/[’]/g, "'") : null);
    if (prefix.some((value) => value == null)) return null;
    const verbs = ['build', 'create', 'construct'];
    let buildAt = -1;
    for (let at = 0; at < prefix.length; at += 1) {
      if (!verbs.includes(prefix[at])) continue;
      if (buildAt !== -1) return null;
      buildAt = at;
    }
    if (buildAt === -1) return null;
    for (let at = 0; at < prefix.length; at += 1) {
      if (at === buildAt) continue;
      if (at < buildAt && ['please', 'kindly', 'can', 'you', 'could', 'would', 'will', 'i'].includes(prefix[at])) continue;
      if (at > buildAt && prefix[at] === 'me') continue;
      return null;
    }
    const found = matchKnownThemeAt(index, 4, false);
    if (!found) return null;
    const lastToken = tokens[found.next - 1];
    const nextToken = tokens[found.next];
    const atEnd = found.next >= tokens.length;
    const beforeComma = Boolean(lastToken?.raw?.includes(',') || nextToken?.raw?.startsWith(','));
    if (!atEnd && !beforeComma && !matchBareBuildFollower(found.next)) return null;
    addPreferredThemes([found.value]);
    let next = found.next;
    if (nextToken?.type === 'word' && /^,+$/.test(nextToken.raw)) next += 1;
    record('themes.preferred', spanFor(index, found.next));
    return { next, kind: 'theme' };
  }

  function matchExactCommanderDeck(index) {
    if (index > 0 && ['my', 'this', 'that', 'these', 'those'].includes(key(index - 1))) return null;
    const wordsStart = ['a', 'an', 'the'].includes(key(index)) ? index + 1 : index;
    if (parsed.deck != null || parsed.commanders.length > 0 || sentenceHasCommanderMarker || sentenceHasDeckPath) return null;
    if (cardRefusedAt(wordsStart)) return null;
    const exact = exactCommanderNameAt(wordsStart);
    if (!exact) return null;
    let cursor = exact.next;
    let theme = null;
    if (!DECK_PHRASE_SUFFIXES.has(key(cursor)) && !['commander', 'edh', 'deck'].includes(key(cursor))) {
      const known = matchKnownThemeAt(cursor, 4, false);
      if (known) { theme = known; cursor = known.next; }
    }
    if (DECK_PHRASE_SUFFIXES.has(key(cursor))) cursor += 1;
    if (['commander', 'edh'].includes(key(cursor))) cursor += 1;
    if (key(cursor) !== 'deck') return null;
    const end = cursor + 1;
    const span = spanFor(index, end);
    addCommander(exact.name, span);
    if (theme) {
      addPreferredThemes([theme.value]);
      record('themes.preferred', span);
    }
    if (!sentenceHasIntentWord && (index === 0 || noVerbBuildStart(index))) setIntent('build', span);
    return { next: end, kind: 'commander' };
  }

  function matchThemeOrCommanderDeck(index) {
    if (index > 0 && ['my', 'this', 'that', 'these', 'those'].includes(key(index - 1))) return null;
    if (limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    const exactDeck = matchExactCommanderDeck(index);
    if (exactDeck) return exactDeck;
    const wordsStart = ['a', 'an', 'the'].includes(key(index)) ? index + 1 : index;
    let found = null;
    for (let length = 1; length <= 13; length += 1) {
      const afterWords = wordsStart + length;
      let cursor = afterWords;
      let suffix = false;
      let formatWord = null;
      if (DECK_PHRASE_SUFFIXES.has(key(cursor))) { suffix = true; cursor += 1; }
      if (key(cursor) === 'commander' || key(cursor) === 'edh') { formatWord = key(cursor); cursor += 1; }
      if (key(cursor) === 'deck') {
        found = { length, end: cursor + 1, suffix, formatWord };
        break;
      }
    }
    if (!found) return null;
    for (let cursor = wordsStart; cursor < wordsStart + found.length; cursor += 1) {
      if (tokens[cursor]?.type !== 'word') return null;
    }
    const leadingSuffix = ['tribal', 'typal', 'kindred'].includes(key(wordsStart)) && found.length >= 2;
    const phraseStart = leadingSuffix ? wordsStart + 1 : wordsStart;
    const phraseEnd = wordsStart + found.length;
    const wordsText = phraseText(phraseStart, phraseEnd);
    const themeSuffix = phraseEnd - phraseStart >= 2 && ['theme', 'themes'].includes(key(phraseEnd - 1));
    const themeText = phraseText(phraseStart, themeSuffix ? phraseEnd - 1 : phraseEnd);
    const atStart = index === 0;
    if (!leadingSuffix ? found.length <= 4 : phraseEnd - phraseStart <= 4) {
      const term = resolveDeckTextThemeTerm(themeText);
      const previous = tokens[wordsStart - 1];
      const articleOrMe = previous?.type === 'word' && ['a', 'an', 'me'].includes(previous.lower);
      const singleWord = !themeText.includes(' ');
      const inCardNames = singleWord && cardIndex.some((entry) => entry.words.includes(matchKey(themeText)));
      const creatureType = term != null && CREATURE_TYPE_VOCABULARY.has(term);
      if (term && (!inCardNames || articleOrMe || creatureType || atStart)) {
        const span = spanFor(index, found.end);
        if (!parsed.themes.preferred.includes(term)) parsed.themes.preferred.push(term);
        record('themes.preferred', span);
        if (!sentenceHasIntentWord && (atStart || noVerbBuildStart(index))) setIntent('build', span);
        return { next: found.end, kind: 'theme' };
      }
    }
    const colourTheme = matchColourTheme(phraseStart, phraseEnd);
    if (colourTheme && !colourRefused(colourTheme.info.startToken)
      && (!colourWish || colourWish.identity === colourTheme.info.identity)
      && acceptColourWish(colourTheme.info, colourTheme.phraseSpan)) {
      const span = spanFor(index, found.end);
      if (!parsed.themes.preferred.includes(colourTheme.term)) parsed.themes.preferred.push(colourTheme.term);
      record('themes.preferred', span);
      if (!sentenceHasIntentWord && (atStart || noVerbBuildStart(index))) setIntent('build', span);
      return { next: found.end, kind: 'theme' };
    }
    const colourEnd = phraseEnd;
    const colourDeck = matchColourPhraseAt(phraseStart);
    if (colourDeck && colourEnd > phraseStart && colourDeck.next === colourEnd) {
      const span = spanFor(index, found.end);
      if (acceptColourWish(colourDeck, colourDeck.span)) {
        if (!sentenceHasIntentWord && (atStart || noVerbBuildStart(index))) setIntent('build', span);
        return { next: found.end, kind: 'colour' };
      }
    }
    const legacyColourTheme = legacyMatchColourTheme(phraseStart, phraseEnd);
    if (legacyColourTheme) {
      const span = spanFor(index, found.end);
      if (!parsed.themes.preferred.includes(legacyColourTheme.term)) parsed.themes.preferred.push(legacyColourTheme.term);
      record('themes.preferred', span);
      const colourText = source.slice(legacyColourTheme.colourSpan.start, legacyColourTheme.colourSpan.end);
      addQuestion('unknown-phrase', `I didn't understand ${JSON.stringify(colourText)}. Rephrase it or remove it.`, legacyColourTheme.colourSpan);
      markUnparsed(legacyColourTheme.colourSpan);
      if (!sentenceHasIntentWord && (atStart || noVerbBuildStart(index))) setIntent('build', span);
      return { next: found.end, kind: 'theme' };
    }
    const canNameCommander = !leadingSuffix && phraseEnd - phraseStart <= 5 && !found.suffix && !found.formatWord
      && parsed.deck == null && !parsed.commanders.length && !sentenceHasCommanderMarker && !sentenceHasDeckPath;
    const rawWords = tokens.slice(phraseStart, phraseEnd).map((token) => token.raw);
    const nameWords = isColourWord(key(phraseStart)) ? rawWords.slice(1) : rawWords;
    const candidates = !canNameCommander || blockedDeckCommander(nameWords) ? [] : commanderCandidatesFor(wordsText).filter(({ name }) =>
      !colourDeck || matchKey(name).split(' ')[1] === matchKey(rawWords[1]));
    if (!candidates.length && colourDeck && acceptColourWish(colourDeck, colourDeck.span)) {
      if (!sentenceHasIntentWord && (atStart || noVerbBuildStart(index))) setIntent('build', colourDeck.span);
      return { next: colourDeck.next, kind: 'colour' };
    }
    if (!candidates.length) return null;
    const span = spanFor(index, found.end);
    const wordsSpan = spanFor(phraseStart, phraseEnd);
    const firstRaw = tokens[phraseStart]?.raw ?? '';
    if (candidates.length === 1) {
      const name = candidates[0].name;
      if (/^[A-Z]/.test(firstRaw)) {
        addCommander(name, span);
        if (!sentenceHasIntentWord && noVerbBuildStart(index)) setIntent('build', span);
        return { next: found.end, kind: 'commander' };
      }
      ambiguousCommanderQuestion([{ name }], wordsText, wordsSpan);
      markUnparsed(wordsSpan);
      if (!sentenceHasIntentWord && noVerbBuildStart(index)) setIntent('build', span);
      return { next: found.end, kind: 'commander-ambiguous' };
    }
    ambiguousCommanderQuestion(candidates, wordsText, wordsSpan);
    markUnparsed(wordsSpan);
    if (!sentenceHasIntentWord && noVerbBuildStart(index)) setIntent('build', span);
    return { next: found.end, kind: 'commander-ambiguous' };
  }

  function matchNoThemePhrase(index) {
    let cursor = null;
    if (key(index) === 'with' && key(index + 1) === 'no') cursor = index + 2;
    else if (key(index) === 'without') cursor = index + 1;
    else if (key(index) === 'no') cursor = index + 1;
    if (cursor == null) return null;
    while (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
    if (key(cursor) === 'theme' || key(cursor) === 'themes') {
      const span = spanFor(index, cursor + 1);
      addQuestion('missing-theme', 'What theme should the deck avoid?', span);
      markUnparsed(span);
      return { next: cursor + 1, kind: 'theme-missing' };
    }
    for (let end = cursor + 1; end <= Math.min(tokens.length, cursor + 4); end += 1) {
      if (key(end) !== 'theme' && key(end) !== 'themes') continue;
      const valueTokens = tokens.slice(cursor, end);
      if (!valueTokens.length || valueTokens.some((token) => token.type !== 'word')) return null;
      const span = spanFor(index, end + 1);
      addThemeValues(cursor, end, parsed.themes.avoid, 'themes.avoid', span);
      return { next: end + 1, kind: 'theme' };
    }
    return null;
  }

  function afterProtectedThemeList() {
    const last = recognized[recognized.length - 1];
    if (!last) return false;
    const text = last.text ?? '';
    if (/[.!?]$/.test(text)) return false;
    if (last.kind === 'refused-no-go') return true;
    return /^(?:keep|keeps|exclude|excludes|avoid|no-go|no-gos|no-goes|leave\s+out|do\s+not\s+include|don['’]t\s+include|without)\b/i.test(text);
  }

  function afterRecognizedPart(index) {
    const last = recognized[recognized.length - 1];
    if (!last) return false;
    const previous = tokens[index - 1];
    const endsAtPrevious = last.end >= previous.end
      || (/^[,;:.!?]+$/.test(previous.raw) && last.end >= previous.start);
    if (!endsAtPrevious) return false;
    const overlaps = (span) => span && span.start < last.end && span.end > last.start;
    if (explicitUnparsed.some(overlaps)) return false;
    if (overlaps(pending)) return false;
    if (questions.some((question) => overlaps(question.span))) return false;
    return true;
  }

  function matchTrailingCommaTheme(index) {
    if (index === 0) return null;
    const previous = tokens[index - 1];
    if (!previous || previous.type !== 'word' || !previous.raw.endsWith(',')) return null;
    if (afterProtectedThemeList()) return null;
    const rest = tokens.slice(index);
    if (rest.length && rest.every((token) => token.type === 'word')) {
      const fullText = phraseText(index, tokens.length);
      const trailingTerm = fullText ? resolveThemeTerm(fullText) : null;
      if (trailingTerm && (CREATURE_TYPE_VOCABULARY.has(trailingTerm) || fullText === 'superfriends' || fullText === 'walkers')) {
        const span = spanFor(index, tokens.length);
        if (!parsed.themes.preferred.includes(trailingTerm)) parsed.themes.preferred.push(trailingTerm);
        record('themes.preferred', span);
        return { next: tokens.length, kind: 'theme' };
      }
    }
    if (!afterRecognizedPart(index)) return null;
    let end = index;
    while (end < tokens.length) {
      const token = tokens[end];
      if (token.type !== 'word') return null;
      end += 1;
      if (/[.,]$/.test(token.raw)) break;
    }
    if (!tokens[index] || /^[.,;:!?]+$/.test(tokens[index].raw)) return null;
    const text = phraseText(index, end);
    if (!text) return null;
    const cardMatch = matchPhraseAt(index);
    if (cardMatch && cardMatch.entry.words.length > 1) return null;
    const term = resolveDeckTextThemeTerm(text);
    if (!term) return null;
    const span = spanFor(index, end);
    if (!parsed.themes.preferred.includes(term)) parsed.themes.preferred.push(term);
    record('themes.preferred', span);
    return { next: end, kind: 'theme' };
  }

  function matchColourInPhrase(index) {
    if (key(index) !== 'in') return null;
    const info = matchColourPhraseAt(index + 1);
    if (!info) return null;
    let end = info.next;
    let lastToken = info.lastToken;
    if (['colors', 'colours'].includes(key(end))) {
      lastToken = end;
      end += 1;
    }
    const span = { start: tokens[index].start, end: wordTokenEnd(tokens[lastToken]) };
    if (!acceptColourWish(info, span)) return null;
    return { next: end, kind: 'colour' };
  }

  function matchColourClause(index) {
    if (index === 0) return null;
    const previous = tokens[index - 1];
    if (!previous || previous.type !== 'word' || !previous.raw.endsWith(',')) return null;
    if (afterProtectedThemeList()) return null;
    if (!afterRecognizedPart(index)) return null;
    const info = matchColourPhraseAt(index);
    if (!info) return null;
    const lastToken = tokens[info.lastToken];
    const endsClause = /[,.]$/.test(lastToken.raw);
    const next = tokens[info.next];
    const nextBoundary = !next || (next.type === 'word' && /^[,.]/.test(next.raw));
    if (!endsClause && !nextBoundary) return null;
    const commaPos = source.lastIndexOf(',', previous.end - 1);
    if (commaPos < 0 || commaPos < previous.start) return null;
    const span = { start: commaPos, end: wordTokenEnd(lastToken) };
    if (!acceptColourWish(info, span)) return null;
    return { next: info.next, kind: 'colour' };
  }

  function matchColourWithCommander(index) {
    if (key(index) !== 'with') return null;
    let cursor = index + 1;
    if (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
    const info = matchColourPhraseAt(cursor);
    if (!info) return null;
    const commanderIndex = info.next;
    if (!['commander', 'commanders'].includes(key(commanderIndex))) return null;
    const after = commanderIndex + 1;
    if (after < tokens.length) {
      const next = tokens[after];
      if (next.type === 'quoted') return null;
      if (next.type !== 'word') return null;
      const lower = next.lower;
      const safe = !lower
        || /^[,.;:!?]/.test(next.raw)
        || FILLER_WORDS.has(lower)
        || NAME_STOP.has(lower)
        || ['or', 'but', 'around', 'at', 'under', 'with', 'for', 'in', 'using'].includes(lower);
      if (!safe) return null;
    }
    const span = { start: tokens[index].start, end: wordTokenEnd(tokens[commanderIndex]) };
    if (!acceptColourWish(info, span)) return null;
    return { next: commanderIndex + 1, kind: 'colour' };
  }

  function matchMattersTheme(index) {
    if (limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    let cursor = index;
    if (key(cursor) === 'where') cursor += 1;
    for (let length = Math.min(4, tokens.length - cursor - 1); length >= 1; length -= 1) {
      const matterAt = cursor + length;
      if (!['matter', 'matters'].includes(key(matterAt))) continue;
      if (tokens.slice(cursor, matterAt).some((token) => token.type !== 'word')) continue;
      const term = resolveDeckTextThemeTerm(phraseText(cursor, matterAt));
      if (!term) continue;
      const end = matterAt + 1;
      if (!mixedThemeBoundary(end) && !['deck', 'decks', 'around'].includes(key(end))) continue;
      const exact = exactNameAt(cursor);
      if (exact && exact.next >= end) return null;
      if (!parsed.themes.preferred.includes(term)) parsed.themes.preferred.push(term);
      record('themes.preferred', spanFor(index, end));
      return { next: end, kind: 'theme' };
    }
    return null;
  }

  function matchThemePhraseBeforeThemeWord(index) {
    if (['theme', 'themes'].includes(key(index))) return null;
    if (limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    for (let length = 1; length <= 4; length += 1) {
      const themeAt = index + length;
      if (themeAt >= tokens.length) break;
      if (!['theme', 'themes'].includes(key(themeAt))) continue;
      if (tokens.slice(index, themeAt).some((token) => token.type !== 'word')) return null;
      const term = resolveDeckTextThemeTerm(phraseText(index, themeAt));
      if (!term) return null;
      let end = themeAt + 1;
      if (['deck', 'decks'].includes(key(end))) end += 1;
      if (!mixedThemeBoundary(end) && key(end) !== 'around') return null;
      const exact = exactNameAt(index);
      if (exact && exact.next >= end) return null;
      if (!parsed.themes.preferred.includes(term)) parsed.themes.preferred.push(term);
      const span = spanFor(index, end);
      record('themes.preferred', span);
      if (!sentenceHasIntentWord && (index === 0 || noVerbBuildStart(index) || (index === 1 && ['a', 'an'].includes(key(0))))) {
        setIntent('build', span);
      }
      return { next: end, kind: 'theme' };
    }
    return null;
  }

  function matchTheme(index) {
    const noTheme = matchNoThemePhrase(index);
    if (noTheme) return noTheme;
    const inColour = matchColourInPhrase(index);
    if (inColour) return inColour;
    const mattersTheme = matchMattersTheme(index);
    if (mattersTheme) return mattersTheme;
    const themeWordPhrase = matchThemePhraseBeforeThemeWord(index);
    if (themeWordPhrase) return themeWordPhrase;
    const trailingTheme = matchTrailingCommaTheme(index);
    if (trailingTheme) return trailingTheme;
    const colourClause = matchColourClause(index);
    if (colourClause) return colourClause;
    const withColourCommander = matchColourWithCommander(index);
    if (withColourCommander) return withColourCommander;
    if (['theme', 'themes'].includes(key(index))) {
      let cursor = index + 1;
      if (['is', 'are', 'of'].includes(key(cursor))) cursor += 1;
      const known = matchKnownThemeAt(cursor, 4, true);
      if (known && key(known.next) !== 'or') {
        const chain = matchThemeChain(cursor) ?? { values: [known.value], next: known.next };
        addPreferredThemes(chain.values);
        record('themes.preferred', spanFor(index, chain.next));
        return { next: chain.next, kind: 'theme' };
      }
      const phrase = capturePhrase(cursor, VALUE_STOP);
      if (phrase.next === cursor || VALUE_STOP.has(key(cursor))) {
        addQuestion('missing-theme', 'What theme should the deck prefer?', spanFor(index, cursor));
        markUnparsed(spanFor(index, cursor));
        return { next: cursor, kind: 'theme-missing' };
      }
      addThemeValues(cursor, phrase.next, parsed.themes.preferred, 'themes.preferred', spanFor(index, phrase.next));
      const tail = matchThemeAndTail(phrase.next);
      if (tail) {
        addPreferredThemes(tail.values);
        record('themes.preferred', spanFor(index, tail.next));
        return { next: tail.next, kind: 'theme' };
      }
      return { next: phrase.next, kind: 'theme' };
    }
    if (['prefer', 'avoid'].includes(key(index))) {
      let cursor = index + 1;
      while (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
      const phrase = capturePhrase(cursor, VALUE_STOP);
      if (phrase.next === cursor) {
        const span = spanFor(index, index + 1);
        addQuestion('missing-theme', 'What theme should the deck ' + key(index) + '? Name one, or say "prefer fewer combos" for a social preference.', span);
        markUnparsed(span);
        return { next: cursor, kind: 'theme-missing' };
      }
      if (key(index) === 'avoid') {
        // capturePhrase stops at "and", so include the rest of an "and" list when looking for cards.
        let end = phrase.next;
        while (key(end) === 'and') {
          const start = end + 1;
          if (start >= tokens.length || (tokens[start].type === 'word' && VALUE_STOP.has(key(start)))) break;
          let next = start;
          while (next < tokens.length && !(tokens[next].type === 'word' && VALUE_STOP.has(key(next)))) next += 1;
          end = next;
        }
        const starts = [];
        for (let position = cursor; position < end; position += 1) {
          if (position !== cursor && !['and', 'or'].includes(key(position - 1))
            && !/[,;]$/.test(tokens[position - 1]?.raw ?? '')) continue;
          const start = nameStart(position);
          if (start < end && !starts.includes(start)) starts.push(start);
        }
        for (const start of starts) {
          const token = tokens[start];
          let card = null;
          if (token.type === 'quoted') {
            const entry = cardIndex.find((item) => item.key === matchKey(token.content));
            if (entry) card = entry.names[0];
          } else {
            const match = matchPhraseAt(start);
            // A one-word unquoted name (Flash, Fear, Counterspell) keeps today's result because it can be a theme word.
            if (match && match.entry.words.length >= 2
              && !matchTopic(start, SOCIAL_TOPICS) && !matchTopic(start, NO_GO_LABELS)) {
              card = match.entry.names[0];
            }
          }
          if (!card) continue;
          const span = spanFor(index, end);
          addQuestion('ambiguous-avoid-card', `"${card}" is a card, and "avoid" only sets a soft theme preference. Say exclude "${card}" to keep it out of the deck, or drop it from the request.`, span);
          markUnparsed(span);
          return { next: end, kind: 'theme-card' };
        }
      }
      const target = key(index) === 'prefer' ? parsed.themes.preferred : parsed.themes.avoid;
      addThemeValues(cursor, phrase.next, target, key(index) === 'prefer' ? 'themes.preferred' : 'themes.avoid', spanFor(index, phrase.next));
      return { next: phrase.next, kind: 'theme' };
    }
    if (['with', 'for', 'in'].includes(key(index))) {
      let cursor = index + 1;
      while (['a', 'an', 'the'].includes(key(cursor))) cursor += 1;
      for (let end = cursor + 1; end <= Math.min(tokens.length, cursor + 5); end += 1) {
        if (key(end) === 'theme' || key(end) === 'themes') {
          if (end > cursor) {
            const span = spanFor(index, end + 1);
            if (!addKnownThemeValues(cursor, end, span)) {
              addThemeValues(cursor, end, parsed.themes.preferred, 'themes.preferred', span);
            }
            const tail = matchThemeAndTail(end + 1);
            if (tail) {
              addPreferredThemes(tail.values);
              record('themes.preferred', spanFor(index, tail.next));
              return { next: tail.next, kind: 'theme' };
            }
            return { next: end + 1, kind: 'theme' };
          }
        }
      }
      if (key(index) === 'with') {
        const withThemes = matchWithThemes(index);
        if (withThemes) return withThemes;
      }
    }
    const deckTheme = matchThemeOrCommanderDeck(index);
    if (deckTheme) return deckTheme;
    return matchBareBuildTheme(index);
  }

  function matchCandidate(index) {
    if (!['candidate', 'candidates', 'try', 'consider', 'test'].includes(key(index))) return null;
    let cursor = index + 1;
    const names = [];
    let lastSpan = spanFor(index, cursor);
    while (cursor < tokens.length) {
      const nameIndex = nameStart(cursor);
      const quotedToken = quoted(nameIndex);
      if (quotedToken) {
        const name = resolveToken(quotedToken, nameIndex);
        if (name) names.push(name);
        else markUnparsed(spanFor(nameIndex, nameIndex + 1));
        lastSpan = spanFor(index, nameIndex + 1);
        cursor = nameIndex + 1;
        continue;
      }
      const match = resolveUnquoted(nameIndex);
      if (match) {
        names.push(match.name);
        lastSpan = spanFor(index, match.next);
        cursor = match.next;
        continue;
      }
      if (nameIndex === cursor) break;
      cursor = nameIndex;
    }
    if (parsed.intent != null && parsed.intent !== 'suggest') {
      addQuestion('unsupported-candidate', 'Candidate cards are only used by suggest. Should this be a suggest request?', spanFor(index, cursor));
      markUnparsed(spanFor(index, cursor));
      return { next: cursor, kind: 'candidate-unsupported' };
    }
    if (!names.length) {
      if (cursor > index) {
        addQuestion('missing-candidate', 'Which exact cached card should I try as a candidate?', spanFor(index, cursor));
        markUnparsed(spanFor(index, cursor));
      }
      return { next: cursor, kind: 'candidate-missing' };
    }
    for (const name of names) {
      if (!parsed.suggest.candidates.some((entry) => normalizeName(entry) === normalizeName(name))) parsed.suggest.candidates.push(name);
    }
    record('suggest.candidates', lastSpan);
    return { next: cursor, kind: 'candidate' };
  }

  function matchLimit(index) {
    if (!['limit', 'top', 'show'].includes(key(index))) return null;
    const valueToken = tokens[index + 1];
    const value = valueToken?.type === 'word' ? Number(valueToken.lower) : NaN;
    const span = spanFor(index, Math.min(tokens.length, index + 2));
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      addQuestion('invalid-limit', 'The suggest limit must be a whole number from 1 to 5.', span);
      markUnparsed(span);
      return { next: Math.min(tokens.length, index + 2), kind: 'limit-invalid' };
    }
    if (parsed.intent != null && parsed.intent !== 'suggest') {
      addQuestion('unsupported-limit', 'A limit is only used by suggest. Should this be a suggest request?', span);
      markUnparsed(span);
      return { next: index + 2, kind: 'limit-unsupported' };
    }
    if (parsed.suggest.limit != null && parsed.suggest.limit !== value) {
      conflict('suggest.limit', `The request gives two different suggest limits, ${parsed.suggest.limit} and ${value}. Which one?`, span);
      return { next: index + 2, kind: 'limit-conflict' };
    }
    parsed.suggest.limit = value;
    record('suggest.limit', span);
    return { next: index + 2, kind: 'limit' };
  }

  function matchSeed(index) {
    if (key(index) !== 'seed') return null;
    const token = tokens[index + 1];
    if (!token || token.type !== 'word') {
      addQuestion('missing-seed', 'What seed should the builder use?', spanFor(index, index + 1));
      markUnparsed(spanFor(index, index + 1));
      return { next: index + 1, kind: 'seed-missing' };
    }
    const value = /^-?\d+$/.test(token.lower) ? Number(token.lower) : token.lower;
    const span = spanFor(index, index + 2);
    if (parsed.intent === 'suggest') {
      addQuestion('unsupported-seed', 'Seed is builder-only; suggest is deterministic without one.', span);
      markUnparsed(span);
      return { next: index + 2, kind: 'seed-unsupported' };
    }
    if (parsed.seed != null && parsed.seed !== value) {
      conflict('seed', `The request gives two different seeds, ${parsed.seed} and ${value}. Which one?`, span);
      return { next: index + 2, kind: 'seed-conflict' };
    }
    parsed.seed = value;
    record('seed', span);
    return { next: index + 2, kind: 'seed' };
  }

  function matchIntent(index) {
    let word = key(index);
    if (!word) return null;
    const play = index === 0 ? [3, 4].find(playBuildAt) : undefined;
    if (play != null) {
      const start = play + 1;
      const theme = matchKnownThemeAt(start, 4, 'play');
      if (!['with', 'it', 'this', 'that', 'these', 'those', 'them', 'my', 'magic'].includes(key(start))
        && !matchWords(start, ['a', 'game'])
        && (theme || tokens.slice(start, start + 7).some((_, at) => key(start + at) === 'deck'))) {
        setIntent('build', spanFor(index, start));
        if (theme && key(theme.next) !== 'deck' && key(theme.next - 1) !== 'deck') {
          addPreferredThemes([theme.value]);
          record('themes.preferred', spanFor(start, theme.next));
          return { next: theme.next, kind: 'intent-theme' };
        }
        return { next: start, kind: 'intent' };
      }
    }
    if (word === 'make') {
      if (key(index + 1) === 'me') {
        word = 'build';
      } else if (['a', 'an'].includes(key(index + 1))) {
        let hasDeck = false;
        for (let offset = index + 2; offset <= index + 7; offset += 1) {
          if (key(offset) === 'deck') { hasDeck = true; break; }
        }
        if (!hasDeck) return null;
        word = 'build';
      } else {
        return null;
      }
    }
    const intent = INTENT_ALIASES.get(word);
    if (!intent) return null;
    let end = index + 1;
    if (word === 'fill' && ['out', 'in'].includes(key(end))) end += 1;
    if (['suggest', 'suggestion', 'suggestions'].includes(word) && ['improvement', 'improvements'].includes(key(end))) end += 1;
    setIntent(intent, spanFor(index, end));
    const verb = key(index);
    if (intent === 'build' && (verb === 'build' || (verb === 'make' && key(index + 1) === 'me'))) {
      const start = verb === 'make' ? index + 2 : end;
      const exact = exactCardAt(start);
      if (exact && isLegalCommanderCard(exact.name)) {
        addCommander(exact.name, spanFor(start, exact.next));
        let next = exact.next;
        const exactText = phraseText(start, exact.next);
        if (exactText.trim().split(/\s+/).filter(Boolean).length > 1) {
          const theme = matchKnownThemeAt(next, 4, true);
          if (theme) {
            addPreferredThemes([theme.value]);
            record('themes.preferred', spanFor(start, theme.next));
            next = theme.next;
          }
        }
        return { next, kind: 'intent-commander' };
      }
      if (exact && exact.next > start + 1) {
        const span = spanFor(start, exact.next);
        addQuestion('unknown-phrase', `I didn't understand ${JSON.stringify(phraseText(start, exact.next))}. Rephrase it or remove it.`, span);
        markUnparsed(span);
        return { next: exact.next, kind: 'intent' };
      }
    }
    return { next: end, kind: 'intent' };
  }

  function matchEverydayCommander(index) {
    if (index !== 0) return null;
    const legacy = key(0)?.replace(/’/g, "'") === "let's" && ['play', 'build'].includes(key(1));
    const play = [3, 4].find(playBuildAt);
    let start = play != null ? play + 1 : legacy ? 2 : 0;
    let explicitForm = false;
    if (play == null && !legacy) {
      const lead = ['my', 'the'].includes(key(0)) && key(1) === 'commander' ? 1 : key(0) === 'commander' ? 0 : null;
      if (lead != null) {
        if (/[:]$/.test(tokens[lead].raw)) {
          start = lead + 1;
          explicitForm = true;
        } else if (tokens[lead + 1]?.raw === ':') {
          start = lead + 2;
          explicitForm = true;
        } else if (key(lead + 1) === 'is') {
          start = lead + 2;
          explicitForm = true;
        }
      }
    }
    if ((play != null || (legacy && key(1) === 'play'))
      && tokens.slice(start).some((_, at) => key(start + at) === 'against')) return null;
    const exact = exactNameAt(start, { allowQuoted: true });
    if (!exact) return null;
    const names = [...new Set(exact.candidates.filter((card) => isLegalCommanderCard(card.name)).map((card) => card.name))];
    if (names.length !== 1) return null;
    if (!explicitForm && !start && (!/\s/.test(exact.text) || (exact.next < tokens.length && !matchBareBuildFollower(exact.next)
      && !/[,;]$/.test(tokens[exact.next - 1]?.raw ?? '')))) return null;
    const span = spanFor(explicitForm ? index : start, exact.next);
    setIntent('build', spanFor(index, exact.next));
    addCommander(names[0], span);
    return { next: exact.next, kind: 'commander' };
  }

  function matchFormat(index) {
    if (matchWords(index, ['pauper', 'commander']) || matchWords(index, ['pauper', 'edh'])
      || key(index) === 'pdh') {
      let end = key(index) === 'pdh' ? index + 1 : index + 2;
      if (key(end) === 'deck' || key(end) === 'decklist') end += 1;
      const span = spanFor(index, end);
      addQuestion(
        'unsupported-format',
        'Pauper Commander is not supported: the kit checks normal Commander legality, floors and bracket, not the Pauper common-only card pool. Nearest thing the kit can do is a normal Commander deck with a per-card budget cap (for example "under $1 per card") or a deck built from your collection; it will not claim Pauper legality. Which would you like?',
        span,
        ['normal Commander with a per-card cap', 'normal Commander from my collection'],
      );
      markUnparsed(span);
      return { next: end, kind: 'format-unsupported' };
    }
    if (matchWords(index, ['commander', 'deck']) || matchWords(index, ['commander', 'format'])
      || matchWords(index, ['commander', 'decklist']) || key(index) === 'edh') {
      const end = key(index) === 'edh' ? index + 1 : index + 2;
      if (parsed.format != null && parsed.format !== 'commander') conflict('format', 'The request names two formats. Commander is the only supported format.', spanFor(index, end));
      parsed.format = 'commander';
      record('format', spanFor(index, end));
      return { next: end, kind: 'format' };
    }
    if (UNSUPPORTED_FORMATS.has(key(index))) {
      const span = spanFor(index, index + 1);
      addQuestion(
        'unsupported-format',
        `Only Commander is supported; ${key(index)} is not. Nearest thing the kit can do is a normal Commander deck: it checks Commander legality, floors and bracket, not ${key(index)} rules.`,
        span,
      );
      markUnparsed(span);
      return { next: index + 1, kind: 'format-unsupported' };
    }
    return null;
  }

  function wholeOrFrontNameEquals(card, value) {
    const wanted = normalizeName(value);
    if (!wanted) return false;
    return cardNames(card).some((name) => normalizeName(name) === wanted);
  }

  function exactNameAt(index, { allowQuoted = false } = {}) {
    const token = tokens[index];
    if (!token) return null;
    if (token.type === 'quoted') {
      if (!allowQuoted || !token.closed) return null;
      const text = token.content.trim();
      const candidates = exactCardCandidates(text).filter((card) => wholeOrFrontNameEquals(card, text));
      if (!candidates.length) return null;
      return { text, next: index + 1, candidates };
    }
    if (token.type !== 'word') return null;
    const maxLength = Math.min(32, tokens.length - index);
    for (let length = maxLength; length >= 1; length -= 1) {
      const slice = tokens.slice(index, index + length);
      if (slice.some((entry) => entry.type !== 'word')) continue;
      const text = phraseText(index, index + length);
      if (!text) continue;
      const candidates = exactCardCandidates(text).filter((card) => wholeOrFrontNameEquals(card, text));
      if (candidates.length) return { text, next: index + length, candidates };
    }
    return null;
  }

  function exactCommanderNameAt(index, { allowQuoted = true } = {}) {
    const exact = exactNameAt(index, { allowQuoted });
    if (!exact) return null;
    const quotedName = tokens[index]?.type === 'quoted';
    if (!quotedName && exact.text.trim().split(/\s+/).filter(Boolean).length <= 1) return null;
    const legal = exact.candidates.filter((card) => isLegalCommanderCard(card.name));
    const names = [...new Set(legal.map((card) => normalizeName(card.name)))];
    if (names.length !== 1) return null;
    const card = legal.find((entry) => normalizeName(entry.name) === names[0]);
    return { name: card.name, next: exact.next, text: exact.text, card };
  }

  function exactCardAt(index, { allowQuoted = false } = {}) {
    const exact = exactNameAt(index, { allowQuoted });
    if (!exact) return null;
    return { name: exact.candidates[0].name, next: exact.next };
  }

  function isHeadName(card, word) {
    const front = String(card?.name ?? '').split(' // ')[0];
    const head = front.split(',')[0];
    return matchKey(head) === matchKey(word);
  }

  function shortCommanderAt(index) {
    for (let length = Math.min(4, tokens.length - index); length >= 1; length -= 1) {
      const slice = tokens.slice(index, index + length);
      if (slice.some((token) => token.type !== 'word')) continue;
      if (slice.slice(0, -1).some((token) => ['and', 'with', 'for', 'around'].includes(token.lower))) continue;
      const candidates = commanderCandidatesFor(phraseText(index, index + length));
      if (candidates.length !== 1) continue;
      return { name: candidates[0].name, next: index + length };
    }
    return null;
  }

  function matchCommanderPair(index) {
    if (multiDeck) return null;
    if (!['around', 'with', 'for'].includes(key(index))) return null;
    const start = key(index) === 'with' && ['commander', 'commanders'].includes(key(index + 1))
      ? index + 2
      : index + 1;
    let first = exactCardAt(start, { allowQuoted: true });
    if (!first && ['the', 'a', 'an'].includes(key(start))) first = exactCardAt(start + 1, { allowQuoted: true });
    if (!first) first = shortCommanderAt(start);
    if (!first) return null;
    let andIndex = first.next;
    if (tokens[andIndex]?.type === 'word' && /^[,;]$/.test(tokens[andIndex].raw)) andIndex += 1;
    if (key(andIndex) !== 'and') return null;
    let secondStart = andIndex + 1;
    let second = exactCardAt(secondStart, { allowQuoted: true });
    if (!second && ['the', 'a', 'an'].includes(key(secondStart))) second = exactCardAt(secondStart + 1, { allowQuoted: true });
    if (!second) second = shortCommanderAt(secondStart);
    if (!second || key(second.next) === 'and') return null;
    if (!commandersMayPair(cards, first.name, second.name)) return null;
    const span = spanFor(index, second.next);
    addCommander(first.name, span);
    addCommander(second.name, span);
    return { next: second.next };
  }

  function asCommanderEnd(index) {
    if (key(index) !== 'as') return null;
    let cursor = index + 1;
    while (['the', 'my', 'a', 'an'].includes(key(cursor))) cursor += 1;
    return key(cursor) === 'commander' ? cursor + 1 : null;
  }

  function isLegalCommanderCard(name) {
    const found = (Array.isArray(cards) ? cards : []).find(
      (entry) => entry && typeof entry.name === 'string' && normalizeName(entry.name) === normalizeName(name),
    );
    return Boolean(found && isRequestCommander(found));
  }

  function commanderNameFits(name) {
    if (!isLegalCommanderCard(name)) return false;
    return parsed.commanders.length === 0
      || parsed.commanders.some((entry) => normalizeName(entry) === normalizeName(name));
  }

  function matchCommander(index) {
    const pair = matchCommanderPair(index);
    if (pair) return { next: pair.next, kind: 'commander' };
    const bareAs = exactCardAt(index);
    if (bareAs) {
      const end = asCommanderEnd(bareAs.next);
      if (end && commanderNameFits(bareAs.name)) {
        addCommander(bareAs.name, spanFor(index, end));
        return { next: end, kind: 'commander' };
      }
    }
    if (key(index) === 'with') {
      const start = index + 1;
      const quotedToken = quoted(start);
      const match = quotedToken ? null : matchPhraseAt(start);
      const wholeAtStart = quotedToken ? null : exactNameAt(start);
      const longerExact = wholeAtStart && wholeAtStart.next > (match?.next ?? start + 1) ? wholeAtStart : null;
      if (longerExact) {
        const legal = longerExact.candidates.find((card) => isLegalCommanderCard(card.name));
        if (legal && !sentenceHasCommanderMarker && !sentenceHasDeckPath && parsed.deck == null && !parsed.commanders.length) {
          addCommander(legal.name, spanFor(index, longerExact.next));
          return { next: longerExact.next, kind: 'commander' };
        }
      }
      const phraseMatch = longerExact ? null : match;
      // Prefer the complete name before trying a one-word nickname or a theme.
      if (!sentenceHasCommanderMarker && !sentenceHasDeckPath && parsed.deck == null && !parsed.commanders.length) {
        const names = quotedToken
          ? cardIndex.find((entry) => entry.key === matchKey(quotedToken.content))?.names
          : phraseMatch?.entry.names;
        const next = phraseMatch?.next ?? start + 1;
        if ((quotedToken || next > start + 1) && names?.length === 1 && isLegalCommanderCard(names[0]) && key(next) !== 'and') {
          addCommander(names[0], spanFor(index, next));
          return { next, kind: 'commander' };
        }
      }
      if (quotedToken) {
        const resolved = resolveName(nameIndex, quotedToken.content);
        const end = asCommanderEnd(start + 1);
        if (resolved.card && end && commanderNameFits(resolved.card.name)) {
          addCommander(resolved.card.name, spanFor(index, end));
          return { next: end, kind: 'commander' };
        }
      } else {
        const exact = phraseMatch && { name: phraseMatch.entry.names[0], next: phraseMatch.next };
        const end = exact ? asCommanderEnd(exact.next) : null;
        if (exact && end && commanderNameFits(exact.name)) {
          addCommander(exact.name, spanFor(index, end));
          return { next: end, kind: 'commander' };
        }
        const token = tokens[start];
        const singleWordCommander = Boolean(exact && exact.next === start + 1 && isLegalCommanderCard(exact.name));
        const wholeCard = wholeAtStart ?? exactNameAt(start);
        const wholeNonCommanderCard = Boolean(wholeCard && wholeCard.next > start + 1
          && !wholeCard.candidates.some((card) => isLegalCommanderCard(card.name)));
        if (token?.type === 'word' && (!exact || singleWordCommander) && !wholeNonCommanderCard
          && !['commander', 'commanders', 'a', 'an', 'the'].includes(key(start))
          && !asCommanderEnd(start + 1)
          && parsed.commanders.length === 0 && !sentenceHasCommanderMarker) {
          const candidates = commanderCandidatesFor(token.raw);
          const nameSpan = spanFor(start, start + 1);
          const wordText = phraseText(start, start + 1);
          if (/^[A-Z]/.test(token.raw)) {
            if (candidates.length === 1 && isHeadName(candidates[0], token.raw)) {
              addCommander(candidates[0].name, spanFor(index, start + 1));
              return { next: start + 1, kind: 'commander' };
            }
            if (candidates.length > 0) {
              ambiguousCommanderQuestion(candidates, wordText, nameSpan);
              markUnparsed(nameSpan);
              return { next: start + 1, kind: 'commander-ambiguous' };
            }
          } else if (/^[a-z]/.test(token.raw)) {
            const headCandidates = candidates.filter((candidate) => isHeadName(candidate, token.raw));
            if (headCandidates.length > 0) {
              ambiguousCommanderQuestion(headCandidates, wordText, nameSpan);
              markUnparsed(nameSpan);
              return { next: start + 1, kind: 'commander-ambiguous' };
            }
          }
        }
      }
    }
    if (key(index) === 'for') {
      const start = index + 1;
      const newDeckRequest = parsed.intent === 'build'
        || (parsed.intent == null && sentenceHasBuildRequest);
      if (newDeckRequest && !sentenceIsSuggest && !['fill', 'suggest'].includes(parsed.intent)
        && !sentenceHasCommanderMarker && !sentenceHasDeckPath && parsed.deck == null
        && !parsed.commanders.length && !cardRefusedAt(start)) {
        const exact = exactCommanderNameAt(start);
        if (exact && key(exact.next) !== 'and') {
          addCommander(exact.name, spanFor(index, exact.next));
          return { next: exact.next, kind: 'commander' };
        }
      }
    }
    let markerEnd = null;
    if (key(index) === 'around') markerEnd = index + 1;
    else if (['led', 'headed'].includes(key(index)) && key(index + 1) === 'by') markerEnd = index + 2;
    else if (['commander', 'commanders'].includes(key(index))) {
      markerEnd = index + 1;
      if (['is', 'are'].includes(key(markerEnd))) markerEnd += 1;
    } else if (['with', 'for', 'using'].includes(key(index)) && ['commander', 'commanders'].includes(key(index + 1))) {
      markerEnd = index + 2;
    } else if (key(index) === 'built' && key(index + 1) === 'around') {
      markerEnd = index + 2;
    }
    if (markerEnd == null) return null;
    const markerLead = ['with', 'around', 'using', 'for', 'by', 'as', 'is', 'are', 'my', 'the', 'a', 'an'];
    if (key(index) === 'commander'
      && !markerLead.includes(key(index - 1))
      && tokens[markerEnd]?.type === 'word') {
      const term = resolveThemeTerm(phraseText(markerEnd, markerEnd + 1));
      const exact = exactNameAt(markerEnd);
      if (term && CREATURE_TYPE_VOCABULARY.has(term) && (!exact || exact.next === markerEnd + 1)) return null;
    }
    while (['the', 'a', 'an'].includes(key(markerEnd))) markerEnd += 1;
    if (markerEnd >= tokens.length) {
      return { next: markerEnd, kind: 'commander-missing' };
    }
    const nextKey = key(markerEnd);
    if (nextKey && (nextKey.startsWith('$') || /^\d/.test(nextKey) || ['bracket', 'power', 'under', 'budget'].includes(nextKey))) {
      return null;
    }
    const quotedToken = quoted(markerEnd);
    if (quotedToken) {
      const span = spanFor(index, markerEnd + 1);
      const resolved = resolveName(nameIndex, quotedToken.content);
      if (resolved.card) {
        addCommander(resolved.card.name, span);
        return { next: markerEnd + 1, kind: 'commander' };
      }
      const candidates = commanderCandidatesFor(quotedToken.content);
      if (candidates.length === 1) {
        addCommander(candidates[0].name, span);
        return { next: markerEnd + 1, kind: 'commander' };
      }
      if (candidates.length > 1) {
        ambiguousCommanderQuestion(candidates, quotedToken.content, spanFor(markerEnd, markerEnd + 1));
        markUnparsed(spanFor(markerEnd, markerEnd + 1));
        return { next: markerEnd + 1, kind: 'commander-ambiguous' };
      }
      addQuestion('unknown-card', unknownNameMessage(quotedToken.content), spanFor(markerEnd, markerEnd + 1));
      return { next: markerEnd + 1, kind: 'commander-unknown' };
    }
    const match = resolveUnquoted(markerEnd);
    if (match) {
      addCommander(match.name, spanFor(index, match.next));
      return { next: match.next, kind: 'commander' };
    }
    const phrase = capturePhrase(markerEnd);
    const parts = phraseCommaParts(markerEnd, phrase.next);
    for (let count = parts.length; count >= 1; count -= 1) {
      const candidate = phraseText(parts[0].start, parts[count - 1].end);
      if (!candidate) continue;
      const resolution = resolveCommanderPhraseText(candidate);
      if (!resolution) continue;
      const consumedNext = parts[count - 1].end;
      const span = spanFor(index, consumedNext);
      if (resolution.name) {
        addCommander(resolution.name, span);
        return { next: consumedNext, kind: 'commander' };
      }
      ambiguousCommanderQuestion(resolution.candidates, candidate, spanFor(parts[0].start, consumedNext));
      markUnparsed(spanFor(parts[0].start, consumedNext));
      return { next: consumedNext, kind: 'commander-ambiguous' };
    }
    const unknownText = phrase.text.replace(/[.,;:!?]+$/g, '').trim();
    const unknownSpan = trimSpan(source, phrase.span) ?? phrase.span;
    addQuestion('unknown-card', unknownNameMessage(unknownText), unknownSpan);
    markUnparsed(unknownSpan);
    return { next: phrase.next, kind: 'commander-ambiguous' };
  }

  function addCommander(name, span) {
    if (parsed.commanders.some((entry) => normalizeName(entry) === normalizeName(name))) {
      record('commanders', span);
      return;
    }
    if (parsed.commanders.length >= 2) {
      addQuestion('too-many-commanders', 'Commander supports at most two commanders. Which pair should I use?', span);
      markUnparsed(span);
      return;
    }
    parsed.commanders.push(name);
    record('commanders', span);
  }

  function looksLikePath(value) {
    return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value) || /\.(?:txt|deck|dek|json|csv|mwdeck)$/i.test(value);
  }

  function matchOpenDeck(index) {
    if (!openDeck) return null;
    let length = 0;
    if (matchWords(index, ['this', 'deck']) || matchWords(index, ['my', 'deck'])) length = 2;
    else if (matchWords(index, ['the', 'open', 'deck'])) length = 3;
    else if (key(index) === 'this') {
      const nextKey = key(index + 1);
      if (index + 1 >= tokens.length || !nextKey || matchMoney(index + 1)
        || ['for', 'from', 'under', 'below', 'with', 'over', 'plus', 'buy', 'buying', 'at', 'bracket', 'keep', 'exclude', 'without', 'no', 'theme', 'prefer', 'avoid', 'around', 'in'].includes(nextKey)) {
        length = 1;
      }
    }
    if (!length) return null;
    const span = spanFor(index, index + length);
    setScalar('deck', 'open', span);
    return { next: index + length, kind: 'open-deck' };
  }

  function matchDeck(index) {
    let cursor = index;
    let marker = false;
    if (['deck', 'decklist'].includes(key(cursor))) {
      if (POOL_COLLECTION_PHRASES.some((phrase) => matchWords(cursor + 1, phrase))
        && !['this', 'my', 'open', 'that', 'these', 'those'].includes(key(cursor - 1))) return null;
      const nextToken = tokens[cursor + 1];
      const nextKey = key(cursor + 1);
      if (matchWords(cursor + 1, ['at', 'bracket'])) return null;
      if (key(cursor + 1) === 'at' && ['precon', 'precon-level'].includes(key(cursor + 2))) return null;
      const nextLooksLikePath = Boolean(quoted(cursor + 1)
        || (nextToken?.type === 'word' && looksLikePath(nextToken.raw)));
      if (!['file', 'list', 'path', 'at', 'from'].includes(nextKey) && !nextLooksLikePath) return null;
      cursor += 1;
      marker = true;
      if (['file', 'list', 'path'].includes(key(cursor))) cursor += 1;
    } else if (['file', 'list', 'path'].includes(key(cursor))) {
      cursor += 1;
      marker = true;
    } else if (['improvements', 'improvement', 'suggestions', 'suggestion'].includes(key(cursor)) && ['to', 'for'].includes(key(cursor + 1))) {
      cursor += 2;
      marker = true;
    } else if (['to', 'for'].includes(key(cursor)) && ['suggest', 'fill'].includes(parsed.intent)) {
      if (!quoted(cursor + 1) && !looksLikePath(tokens[cursor + 1]?.raw ?? '')) return null;
      cursor += 1;
      marker = true;
    } else if (['out', 'in'].includes(key(cursor)) && parsed.intent === 'fill') {
      cursor += 1;
      marker = true;
    } else if (['suggest', 'fill'].includes(parsed.intent) && !parsed.deck) {
      const token = quoted(cursor);
      if (!token || !looksLikePath(token.content)) return null;
      marker = true;
    }
    if (!marker) return null;
    while (['at', 'from', 'the', 'a', 'an'].includes(key(cursor))) cursor += 1;
    const token = tokens[cursor];
    let deckPath = null;
    if (token?.type === 'quoted') deckPath = token.content.trim();
    else if (token?.type === 'word' && looksLikePath(token.raw)) deckPath = token.raw.replace(/[.,;:]+$/g, '');
    if (!deckPath) {
      addQuestion('missing-deck', 'Which deck file should I use? Put the path in quotes, for example "my-decks/deck.txt".', spanFor(index, cursor));
      markUnparsed(spanFor(index, cursor));
      return { next: cursor, kind: 'deck-missing' };
    }
    const span = spanFor(index, cursor + 1);
    if (parsed.intent === 'build') {
      addQuestion('conflicting-intent', 'Build asks for a new deck; it does not use a deck file. Use "fill" to extend a partial list.', span);
      markUnparsed(span);
      return { next: cursor + 1, kind: 'deck-build' };
    }
    if (parsed.deck != null && parsed.deck !== deckPath) {
      conflict('deck', `The request names two deck files: "${parsed.deck}" and "${deckPath}". Which one?`, span);
      return { next: cursor + 1, kind: 'deck-conflict' };
    }
    parsed.deck = deckPath;
    record('deck', span);
    return { next: cursor + 1, kind: 'deck' };
  }

  function matchBuys(index) {
    const moneyAfterCap = (cursor) => {
      if (matchWords(cursor, ['up', 'to']) || matchWords(cursor, ['at', 'most'])) return cursor + 2;
      if (matchWords(cursor, ['no', 'more', 'than'])) return cursor + 3;
      if (key(cursor) === 'max') return cursor + 1;
      return cursor;
    };
    const afterMoney = (money) => {
      let end = money.next;
      if (key(end) === 'worth') end += 1;
      if (key(end) === 'of') end += 1;
      if (['new', 'extra', 'more', 'missing'].includes(key(end))) end += 1;
      return end;
    };
    const trailingTotal = (end) => {
      if (key(end) === 'total') return end + 1;
      if (matchWords(end, ['in', 'total'])) return end + 2;
      return end;
    };
    const perCardAfter = (end) => key(end) === 'each' || key(end) === 'per-card'
      || matchWords(end, ['per', 'card']) || matchWords(end, ['a', 'card']);
    const finish = (money, end) => {
      end = trailingTotal(end);
      if (perCardAfter(end)) return null;
      const span = spanFor(index, end);
      setBudget('total', money.value, span);
      Object.defineProperty(parsed, 'buys', { value: true, enumerable: false, configurable: true, writable: true });
      return { next: end, kind: 'buys' };
    };
    const buyWords = ['buy', 'buying', 'purchase', 'purchasing'];
    let cursor = index;
    if (['and', 'plus'].includes(key(cursor)) && buyWords.includes(key(cursor + 1))) cursor += 1;
    if (buyWords.includes(key(cursor))) {
      cursor = moneyAfterCap(cursor + 1);
      const money = matchMoney(cursor);
      if (!money || money.invalid) return null;
      let end = afterMoney(money);
      if (end === money.next && key(end) === 'cards') return null;
      if (key(end) === 'cards') end += 1;
      return finish(money, end);
    }
    if (!['plus', 'with'].includes(key(index))) return null;
    cursor = index + 1;
    if (matchWords(cursor, ['up', 'to']) || matchWords(cursor, ['at', 'most'])) cursor += 2;
    const money = matchMoney(cursor);
    if (!money || money.invalid) return null;
    let end = afterMoney(money);
    if (end === money.next && key(end) === 'cards') return null;
    if (key(end) !== 'cards') return null;
    end += 1;
    return finish(money, end);
  }

  function matchPool(index) {
    let end = null;
    let kind = null;
    let poolPath = null;
    for (const phrase of POOL_ANY_PHRASES) {
      if (matchWords(index, phrase)) { end = index + phrase.length; kind = 'any'; break; }
    }
    if (!end) {
      for (const phrase of POOL_COLLECTION_PHRASES) {
        if (matchWords(index, phrase)) { end = index + phrase.length; kind = 'csv'; break; }
      }
    }
    if (!end && ['collection', 'pool', 'cards'].includes(key(index))
      && !(key(index) === 'cards' && pending != null)) {
      let cursor = index + 1;
      if (key(cursor) === 'any') { end = cursor + 1; kind = 'any'; }
      else {
        while (['at', 'from', 'of', 'the', 'my', 'a'].includes(key(cursor))) cursor += 1;
        if (key(cursor) === 'any') { end = cursor + 1; kind = 'any'; }
        else {
          const token = tokens[cursor];
          const value = token?.type === 'quoted' ? token.content.trim() : (token?.type === 'word' && looksLikePath(token.raw) ? token.raw.replace(/[.,;:]+$/g, '') : null);
          if (value) { end = cursor + 1; kind = 'csv'; poolPath = value; }
          else { end = cursor; kind = 'csv'; }
        }
      }
    }
    if (!end) return null;
    if (kind === 'csv' && !poolPath) {
      // A collection phrase may be followed by its CSV path. Consume it when it
      // is explicit; otherwise the strict schema asks for the path after merge
      // (so a context-supplied pool path can still satisfy the phrase).
      let cursor = end;
      while (['at', 'from', 'with', 'of'].includes(key(cursor))) {
        if (key(cursor) === 'with' && quoted(cursor + 1) && !looksLikePath(quoted(cursor + 1).content)) break;
        cursor += 1;
      }
      const token = tokens[cursor];
      const value = token?.type === 'quoted' ? token.content.trim() : (token?.type === 'word' && looksLikePath(token.raw) ? token.raw.replace(/[.,;:]+$/g, '') : null);
      if (value) { poolPath = value; end = cursor + 1; }
    }
    const span = spanFor(index, end);
    setPool(kind, poolPath, span);
    return { next: end, kind: 'pool' };
  }

  function matchBracket(index) {
    let cursor = index;
    if (key(cursor) === 'bracket') cursor += 1;
    else if (key(cursor) === 'power' && ['level', 'bracket'].includes(key(cursor + 1))) cursor += 2;
    else return null;
    if (['is', 'of'].includes(key(cursor))) cursor += 1;
    const token = tokens[cursor];
    const value = token?.type === 'word' ? (WORD_NUMBERS[token.lower] ?? (/^\d+$/.test(token.lower) ? Number(token.lower) : null)) : null;
    if (value == null) {
      addQuestion('missing-bracket', 'Which bracket (1-5) should the deck target?', spanFor(index, cursor));
      markUnparsed(spanFor(index, cursor));
      return { next: cursor, kind: 'bracket-missing' };
    }
    const span = spanFor(index, cursor + 1);
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      addQuestion('invalid-bracket', 'Bracket must be a whole number 1-5.', span);
      markUnparsed(span);
      return { next: cursor + 1, kind: 'bracket-invalid' };
    }
    setBracket(value, span);
    return { next: cursor + 1, kind: 'bracket' };
  }

  function numericWord(index) {
    const token = tokens[index];
    if (!token || token.type !== 'word') return null;
    if (WORD_NUMBERS[token.lower] != null) return WORD_NUMBERS[token.lower];
    return /^\d+(?:\.\d+)?$/.test(token.lower) ? Number(token.lower) : null;
  }

  function numericLimit(index) {
    const word = key(index) ?? '';
    return numericWord(index) ?? (/^-?\d*\.\d+$|^-\d+$/.test(word) ? Number(word) : null);
  }

  function numberAmountAt(index) {
    const token = tokens[index];
    if (!token || token.type !== 'word') return null;
    const word = key(index) ?? '';
    const basic = numericLimit(index);
    if (basic != null) return { value: basic, next: index + 1 };
    if (TEEN_NUMBERS[word] != null) return { value: TEEN_NUMBERS[word], next: index + 1 };
    const tensHyphen = /^(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)-(one|two|three|four|five|six|seven|eight|nine)$/.exec(word);
    if (tensHyphen) return { value: TENS_NUMBERS[tensHyphen[1]] + UNIT_NUMBERS[tensHyphen[2]], next: index + 1 };
    if (TENS_NUMBERS[word] != null) {
      const nextToken = tokens[index + 1];
      const unit = nextToken?.type === 'word' ? UNIT_NUMBERS[key(index + 1) ?? ''] : undefined;
      if (unit != null && !/[.,;:]$/.test(token.raw) && !/^[,;:]/.test(nextToken.raw)) {
        return { value: TENS_NUMBERS[word] + unit, next: index + 2 };
      }
      return { value: TENS_NUMBERS[word], next: index + 1 };
    }
    return null;
  }

  function approximateNumberAt(index) {
    const word = key(index) ?? '';
    const ish = /^(\d+)(?:ish|-ish)$/.exec(word);
    if (ish) return { value: Number(ish[1]), next: index + 1 };
    const info = numberAmountAt(index);
    if (!info) return null;
    let next = info.next;
    if (key(next) === 'or' && key(next + 1) === 'so') next += 2;
    return { value: info.value, next };
  }

  function matchFastWin(index) {
    let cursor = index;
    if (['must', 'should', 'can'].includes(key(cursor))) cursor += 1;
    if (!['win', 'wins', 'winning'].includes(key(cursor))) return null;
    cursor += 1;
    if (key(cursor) === 'by' && key(cursor + 1) === 'turn') cursor += 2;
    else if (key(cursor) === 'on' && key(cursor + 1) === 'turn') cursor += 2;
    else return null;
    const turn = numericWord(cursor);
    if (turn == null || !Number.isInteger(turn) || turn < 1) return null;
    const span = spanFor(index, cursor + 1);
    if (fastWinTurn != null && fastWinTurn !== turn) {
      conflict('fastWinTurn', `The request gives two different win turns, ${fastWinTurn} and ${turn}. Which one?`, span);
      return { next: cursor + 1, kind: 'fast-win-conflict' };
    }
    fastWinTurn = turn;
    fastWinSpan = span;
    return { next: cursor + 1, kind: 'fast-win' };
  }

  function parsedDateValue(value, { after = false } = {}) {
    if (/^\d{4}$/.test(value)) return after ? `${value}-12-31` : `${value}-01-01`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
  }

  function matchManaValues(index) {
    let cursor = index;
    if (key(cursor) === 'exact') cursor += 1;
    if (key(cursor) !== 'mana' || !['value', 'values'].includes(key(cursor + 1))) return null;
    cursor += 2;
    while (['of', 'is', 'are'].includes(key(cursor))) cursor += 1;
    const values = [];
    while (cursor < tokens.length) {
      const value = numericWord(cursor);
      if (value != null) { values.push(value); cursor += 1; continue; }
      if (['and', 'or'].includes(key(cursor)) || /^[,;]$/.test(tokens[cursor].raw)) {
        if (numericWord(cursor + 1) != null) { cursor += 1; continue; }
      }
      break;
    }
    while (['only', 'card', 'cards'].includes(key(cursor))) cursor += 1;
    const span = spanFor(index, cursor);
    if (!values.length) {
      addQuestion('missing-mana-values', 'Which exact mana value(s) should the cards have?', span);
      markUnparsed(span);
      return { next: cursor, kind: 'mana-values-missing' };
    }
    addComplexityList('manaValues', values, span);
    return { next: cursor, kind: 'mana-values' };
  }

  // Null when the words name something narrower ("artifact creatures", "creature removal").
  function typeWords(index) {
    const values = [];
    let cursor = index;
    let next = index;
    let first = index;
    let comma = false;
    let joined = false;
    while (TYPE_WORDS.has(key(cursor))) {
      if (values.length && cursor === next && !/,$/.test(tokens[next - 1].raw)) return null;
      values.push(TYPE_WORDS.get(key(cursor)));
      cursor += 1;
      next = cursor;
      if (values.length === 1) first = next;
      if (/,$/.test(tokens[cursor - 1].raw) || /^[,;]$/.test(tokens[cursor]?.raw ?? '')) comma = true;
      if (/^[,;]$/.test(tokens[cursor]?.raw ?? '')) cursor += 1;
      if (['and', 'or'].includes(key(cursor)) && TYPE_WORDS.has(key(cursor + 1))) { joined = true; cursor += 1; }
    }
    if (!values.length) return { values, next };
    const after = key(next);
    // "no planeswalkers, artifact deck" is two wishes.
    if (values.length > 1 && comma && TYPE_THEME_TAILS.has(after)) return { values: [values[0]], next: first };
    const singular = TYPE_WORDS.get(key(next - 1)) === key(next - 1) && !/,$/.test(tokens[next - 1].raw);
    if (['card', 'cards', 'spell', 'spells'].includes(after)) next += 1;
    else if (singular && tokens[next]?.type === 'word' && !/^[,;]$/.test(tokens[next].raw)
      && !FILLER_WORDS.has(after) && !['only', 'deck', 'but'].includes(after)) return null;
    return { values: [...new Set(values)], next, pair: values.length === 2 && comma && !joined };
  }

  // "no planeswalkers, artifacts" can leave out one or both.
  function askAboutPair(span) {
    const [first, second] = source.slice(span.start, span.end).toLowerCase().replace(/^\S+\s+|[.!?]+$/g, '').split(/\s*,\s*/);
    addQuestion('ambiguous-limit-list', `Do you want to leave out ${second} too?`, span, [`no ${first} or ${second}`, `no ${first}`]);
  }

  function matchTypeLimit(index) {
    let cursor = index;
    let field = null;
    if (['only', 'just'].includes(key(cursor))) { field = 'onlyTypes'; cursor += 1; }
    else if (matchWords(cursor, ['nothing', 'but'])) { field = 'onlyTypes'; cursor += 2; }
    else if (['no', 'without', 'not', 'exclude', 'excludes'].includes(key(cursor))) { field = 'excludeTypes'; cursor += 1; }
    while (['card', 'cards'].includes(key(cursor))) cursor += 1;
    const types = typeWords(cursor);
    if (!types?.values.length) return null;
    if (!field) {
      if (key(types.next) !== 'only') return null;
      field = 'onlyTypes';
      types.next += 1;
    }
    // "no lands over $3" limits a price, not the lands.
    if (types.values.includes('land') && ['over', 'above', 'under', 'below'].includes(key(types.next))) return null;
    if (limitDescribesOtherDecks(index)) return null;
    const span = spanFor(index, types.next);
    if (types.pair && field === 'excludeTypes') {
      askAboutPair(span);
      return { next: types.next, kind: 'exclude-types' };
    }
    const nonlands = types.values.filter((type) => type !== 'land');
    if (types.values.includes('land') && (field === 'excludeTypes' || !nonlands.length)) {
      if (field === 'excludeTypes') addQuestion('lands-required', 'A Commander deck needs lands. How many do you want?', span);
      else addQuestion('lands-only', 'Which types of spells do you want alongside your lands?', span);
    }
    if (nonlands.length) {
      addComplexityList(field, nonlands, span);
      const editEnd = wordTokenEnd(tokens[types.next - 1]);
      typeLimitEdits.push({ field, types: nonlands, start: span.start, end: editEnd, option: source.slice(span.start, editEnd) });
    }
    return { next: types.next, kind: field === 'onlyTypes' ? 'only-types' : 'exclude-types' };
  }

  function matchPrintedDate(index) {
    let cursor = index;
    if (key(cursor) === 'cards') {
      if (key(cursor + 1) !== 'printed') return null;
      cursor += 1;
    }
    if (key(cursor) !== 'printed') return null;
    cursor += 1;
    let direction = null;
    if (key(cursor) === 'prior' && key(cursor + 1) === 'to') { direction = 'before'; cursor += 2; }
    else if (['before', 'after'].includes(key(cursor))) { direction = key(cursor); cursor += 1; }
    else return null;
    while (['the', 'year'].includes(key(cursor))) cursor += 1;
    const value = tokens[cursor]?.type === 'word' ? tokens[cursor].lower : null;
    if (!value) {
      addQuestion('missing-printed-date', 'Which year or date should the printed-date limit use?', spanFor(index, cursor));
      markUnparsed(spanFor(index, cursor));
      return { next: cursor, kind: 'printed-date-missing' };
    }
    const span = spanFor(index, cursor + 1);
    const normalized = parsedDateValue(value, { after: direction === 'after' });
    if (normalized == null) {
      addQuestion('invalid-printed-date', 'A printed date must be YYYY or YYYY-MM-DD.', span);
      markUnparsed(span);
      return { next: cursor + 1, kind: 'printed-date-invalid' };
    }
    const field = direction === 'before' ? 'printedBefore' : 'printedAfter';
    setScalar(`complexity.${field}`, normalized, span);
    return { next: cursor + 1, kind: 'printed-date' };
  }

  function matchRarities(index) {
    let cursor = index;
    if (key(cursor) === 'some') cursor += 1;
    const exclude = ['no', 'without', 'exclude'].includes(key(cursor));
    let only = ['only', 'just', 'all'].includes(key(cursor));
    if (matchWords(cursor, ['nothing', 'but'])) { only = true; cursor += 2; }
    else if (exclude || only) cursor += 1;
    const values = [];
    while (cursor < tokens.length) {
      const word = key(cursor)?.replace(/-only$/, '');
      const parts = word == null ? [] : word.split('/').filter(Boolean);
      const mapped = parts.length > 1 ? parts.map((part) => RARITY_WORDS.get(part)) : [RARITY_WORDS.get(word)];
      if (!mapped.length || mapped.some((value) => value == null)) break;
      if (key(cursor)?.endsWith('-only')) only = true;
      values.push(...mapped);
      cursor += 1;
      const separator = ['and', 'or'].includes(key(cursor)) || /^[,;]$/.test(tokens[cursor]?.raw ?? '');
      if (separator && RARITY_WORDS.has(key(cursor + 1)?.replace(/-only$/, ''))) { cursor += 1; continue; }
      if (/,$/.test(tokens[cursor - 1].raw) && RARITY_WORDS.has(key(cursor)?.replace(/-only$/, ''))) continue;
      break;
    }
    if (!values.length) return null;
    while (['cards', 'card', 'only'].includes(key(cursor)) && !/,$/.test(tokens[cursor - 1].raw)) {
      if (key(cursor) === 'only') only = true;
      cursor += 1;
    }
    if (limitDescribesOtherDecks(index)) {
      markUnparsed(spanFor(index, cursor));
      return { next: cursor, kind: 'rarities-unparsed' };
    }
    if (key(cursor) === 'deck' && (only || (!exclude && values[0] === 'common'))) {
      only = true;
      cursor += 1;
      if (!parsed.intent) setIntent('build', spanFor(index, cursor));
    }
    const span = spanFor(index, cursor);
    if (exclude && values.length === 2 && /^\S+\s+\S+\s*,\s*\S+$/.test(source.slice(span.start, span.end))) {
      askAboutPair(span);
      return { next: cursor, kind: 'rarities' };
    }
    if (exclude || only || new Set(values).size > 1) {
      for (const value of values) (exclude ? excludedRarities : allowedRarities).add(value);
      const remaining = (allowedRarities.size ? [...allowedRarities] : RARITIES).filter((value) => !excludedRarities.has(value));
      if (remaining.length) {
        parsed.complexity.rarities = [];
        addComplexityList('rarities', remaining, span);
      } else addQuestion('rarities-required', 'Which rarities should the deck use?', span);
    } else {
      const plural = values[0] === 'bonus' ? 'bonus cards' : `${values[0]}s`;
      addQuestion('ambiguous-rarity', `Do you want only ${plural}?`, span, [`only ${plural}`]);
    }
    return { next: cursor, kind: 'rarities' };
  }

  function limitDescribesOtherDecks(index, roleEnd = null) {
    const before = source.slice(0, tokens[index].start).split(/[,;]/).at(-1);
    if (/\b(?:against|beats?|beating|handles?|handling|facing|versus)\b/i.test(before)
      || /\b(?:no|not|without|avoid|never|don['’]t|do not|ramp)(?:\s+(?:a|an|the|want|run|use|with))*\s+$/i.test(before)) return true;
    if (roleEnd == null) return false;
    return /\b(?:punish(?:es)?|fear|friends?\s+(?:who\s+)?(?:plays?|has|have|likes?|loves?))\b/i.test(before)
      || /\bthan\s+$/i.test(before)
      || /^(?:is|are|proof|hate)$/.test(key(roleEnd) ?? '')
      || key(roleEnd) === 'than';
  }

  function roleDescribesOtherDecks(index) {
    const before = source.slice(0, tokens[index].start).split(/[,;!?]|\.\s/).at(-1);
    return /\b(?:opponents?|playgroup|pod|meta|table|survive|recover(?:s|ed|ing)?\s+from|resilient\s+to|(?:don|doesn|didn)['’]t\s+need|(?:do|does|did)\s+not\s+need)\b/i.test(before);
  }

  function matchLandCount(index) {
    const land = (at) => ['land', 'lands'].includes(key(at));
    let cursor = index;
    let min;
    let max;
    let range = false;
    const prefix = LAND_COUNT_PREFIXES.find(([words]) => matchWords(index, words));
    if (prefix) cursor = index + prefix[0].length;
    else if (key(cursor) === 'between') { range = true; cursor += 1; }
    const approximate = approximateNumberAt(cursor);
    const count = approximate?.value ?? null;
    const countEnd = approximate?.next ?? cursor + 1;
    const compact = /^(\d+)[-–](\d+)$/.exec(key(cursor) ?? '');
    const plus = /^(\d+)\+$/.exec(key(cursor) ?? '');
    let end = count != null ? countEnd : cursor + 1;
    if (!prefix && compact && land(cursor + 1)) {
      min = Number(compact[1]);
      max = Number(compact[2]);
      end = cursor + 1;
    } else if (!prefix && plus && land(cursor + 1)) {
      min = Number(plus[1]);
      end = cursor + 1;
    } else if (count != null) {
      const separator = key(countEnd);
      const second = numberAmountAt(countEnd + 1);
      if (!prefix && (range ? separator === 'and' : ['to', '-', '–'].includes(separator)) && second != null && land(second.next)) {
        min = count;
        max = second.value;
        end = second.next;
      } else if (!prefix && !range && separator === 'or' && land(countEnd + 2) && ['more', 'fewer'].includes(key(countEnd + 1))) {
        if (key(countEnd + 1) === 'more') min = count;
        else max = count;
        end = countEnd + 2;
      } else if (!range && (land(countEnd) || prefix?.[0].includes('count'))) {
        const mode = prefix?.[1] ?? 'exact';
        if (['exact', 'min', 'above'].includes(mode)) min = count + (mode === 'above' ? 1 : 0);
        if (['exact', 'max', 'below'].includes(mode)) max = count - (mode === 'below' ? 1 : 0);
      } else return null;
    } else return null;
    if (land(end)) {
      if (['drop', 'drops', 'per'].includes(key(end + 1))) return null;
      end += key(end + 1) === 'count' ? 2 : 1;
    }
    const span = spanFor(index, end);
    if (limitDescribesOtherDecks(index)) {
      markUnparsed(span);
      return { next: end, kind: 'land-count-unparsed' };
    }
    if ([count, min, max].some((value) => value != null && (!Number.isInteger(value) || value < 20 || value > 50))) {
      addQuestion('invalid-land-count', 'A Commander deck needs between 20 and 50 lands. How many do you want?', span);
    } else if ((min ?? parsed.complexity.minLands ?? 20) > (max ?? parsed.complexity.maxLands ?? 50)) {
      addQuestion('conflicting-land-count', 'The land minimum is higher than the maximum. How many lands do you want?', span);
    } else {
      if (min != null) setScalar('complexity.minLands', min, span);
      if (max != null) setScalar('complexity.maxLands', max, span);
    }
    return { next: end, kind: 'land-count' };
  }

  function creatureTypeAmountRole(at, count) {
    if (count == null) return null;
    for (let length = Math.min(3, tokens.length - at); length >= 1; length -= 1) {
      const slice = tokens.slice(at, at + length);
      if (slice.some((token) => token.type !== 'word')) continue;
      const text = phraseText(at, at + length).toLowerCase().replace(/[’‘]/g, "'");
      const term = resolveThemeTerm(text);
      if (!term || !CREATURE_TYPE_VOCABULARY.has(term)) continue;
      return { kind: 'type', type: term, field: 'typeCounts', words: text.split(' '), limit: 45, singular: false };
    }
    return null;
  }

  function saveRoleAmount(role, min, max, index, end, replacement = {}) {
    const { field, limit, words } = role;
    const name = field === 'roleCounts' ? role.job : role.type;
    const label = words.join(' ');
    const span = { start: tokens[index].start, end: wordTokenEnd(tokens[end - 1]) };
    const option = replacement.option ?? source.slice(span.start, span.end);
    const edit = { ...span, ...replacement, option };
    const path = `complexity.${field}.${name}`;
    const editKey = `${field}.${name}`;
    const previous = parsed.complexity[field]?.[name];
    const conflictKey = ['min', 'max'].find((bound) => {
      const value = bound === 'min' ? min : max;
      return value != null && previous?.[bound] != null && value !== previous[bound];
    });
    const crossesBounds = (min ?? previous?.min ?? 0) > (max ?? previous?.max ?? limit);
    if ([min, max].some((value) => value != null && (!Number.isSafeInteger(value) || value < 0 || value > limit))) {
      const mode = min == null ? 'at most' : max == null ? 'at least' : 'exactly';
      addQuestion('invalid-role-count', `Choose a whole number from 0 to ${limit} for ${label}. How many do you want?`,
        span, [`${mode} ${limit} ${label}`], [edit]);
    } else if (crossesBounds || conflictKey) {
      const earlier = amountEdits.get(editKey) ?? [];
      if (earlier.length) {
        const edits = [...earlier, edit];
        addQuestion('conflicting-role-count', `The amounts for ${label} conflict. How many do you want?`,
          span, [...new Set(edits.map((item) => item.option))], edits);
      } else {
        addQuestion('invalid-role-count', `The range for ${label} runs from a higher number to a lower number. Which amount do you want?`,
          span, [`at least ${min} ${label}`, `at most ${max} ${label}`], [edit]);
      }
    } else {
      const earlier = amountEdits.get(editKey) ?? [];
      earlier.push(edit);
      amountEdits.set(editKey, earlier);
      if (min != null) setScalar(`${path}.min`, min, span);
      if (max != null) setScalar(`${path}.max`, max, span);
      if (role.kind === 'type' && min > 0 && CREATURE_TYPE_VOCABULARY.has(role.type)) {
        if (!parsed.themes.preferred.includes(role.type)) parsed.themes.preferred.push(role.type);
        record('themes.preferred', span);
      }
    }
  }

  function roleNameIsCard(index, end) {
    const exact = exactNameAt(index);
    // The catalog includes non-playable entries named "Ramp" and "Card Draw".
    return exact && (exact.next > end
      || (exact.next === end && exact.candidates.some((card) => card.legalities?.commander !== 'not_legal')));
  }

  function matchRemovalKind(index) {
    const kinds = new Set(['creature', 'artifact', 'enchantment']);
    let cursor = index;
    if (key(cursor) === 'but') cursor += 1;
    if (key(cursor) === 'with') cursor += 1;
    const prefix = ROLE_AMOUNT_PREFIXES.find(([words]) => matchWords(cursor, words));
    if (prefix) {
      cursor += prefix[0].length;
      const number = approximateNumberAt(cursor);
      if (!number) return null;
      cursor = number.next;
    } else {
      const quantifier = ROLE_QUANTIFIERS.find(([words]) => matchWords(cursor, words));
      if (quantifier) cursor += quantifier[0].length;
      else {
        const number = approximateNumberAt(cursor);
        if (number) cursor = number.next;
      }
    }
    if (matchWords(cursor, ['pieces', 'of'])) cursor += 2;
    if (!kinds.has(key(cursor)) || key(cursor + 1) !== 'removal') return null;
    const kindStart = cursor;
    let end = cursor + 2;
    if (['cards', 'card', 'spells', 'spell'].includes(key(end)) && !/[,;]$/.test(tokens[end - 1].raw)) end += 1;
    if (roleNameIsCard(kindStart, end) || roleNameIsCard(index, end)) return null;
    if (limitDescribesOtherDecks(index, end) || roleDescribesOtherDecks(index)) return null;
    addQuestion('ambiguous-removal-kind', 'I can only plan removal in general. Use that?', spanFor(index, end), ['removal']);
    return { next: end, kind: 'removal-kind' };
  }

  function matchMaximumRole(index) {
    if (cardRefusedAt(index) || limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    let cursor = index;
    let style = null;
    if (key(cursor) === 'the' && key(cursor + 1) === 'most') {
      style = 'most';
      cursor += 2;
    } else if (key(cursor) === 'maximum') {
      style = 'maximum';
      cursor += 1;
    } else if (key(cursor) === 'as' && ['much', 'many'].includes(key(cursor + 1))) {
      style = 'as';
      cursor += 2;
    } else return null;
    const role = ROLE_AMOUNTS.find(({ words }) => matchWords(cursor, words));
    if (!role || role.many == null || role.job === 'tutors') return null;
    const nameEnd = cursor + role.words.length;
    if (roleNameIsCard(cursor, nameEnd)) return null;
    let end = nameEnd;
    if (style === 'as') {
      if (!matchWords(end, ['as', 'possible'])) return null;
      end += 2;
    } else if (key(end) === 'possible') {
      end += 1;
    } else if (matchWords(end, ['you', 'can'])) {
      end += 2;
    }
    if (!mixedThemeBoundary(end) && !['and', 'or', 'but'].includes(key(end))) return null;
    saveRoleAmount(role, role.many, undefined, index, end, { option: `lots of ${role.words.join(' ')}` });
    return { next: end, kind: 'role-count' };
  }

  function matchRoleCount(index, { defaultMode = null } = {}) {
    const removalKind = matchRemovalKind(index);
    if (removalKind) return removalKind;
    const start = key(index) === 'but' ? index + 1 : index;
    const withJob = key(start) === 'with';
    let cursor = start + (withJob ? 1 : 0);
    const article = ['a', 'an'].includes(key(cursor));
    const themeStart = cursor + (article ? 1 : 0);
    const colour = isColourWord(key(themeStart)) ? matchColourPhraseAt(themeStart) : null;
    const rampBase = colour?.next ?? themeStart;
    let rampInfo = null;
    for (let length = 0; length <= 4; length += 1) {
      const rampAt = rampBase + length;
      if (key(rampAt) !== 'ramp' || !['deck', 'theme'].includes(key(rampAt + 1))) continue;
      if (length === 0) {
        rampInfo = { theme: null, themeStart: rampBase, rampAt };
        break;
      }
      if (tokens.slice(rampBase, rampAt).some((token) => token.type !== 'word')) continue;
      const term = resolveDeckTextThemeTerm(phraseText(rampBase, rampAt));
      if (!term) continue;
      rampInfo = { theme: term, themeStart: rampBase, rampAt };
      break;
    }
    if (rampInfo && !limitDescribesOtherDecks(start, rampInfo.rampAt + 2) && !roleDescribesOtherDecks(start)
      && !roleNameIsCard(themeStart, rampInfo.rampAt + 1)
      && (rampInfo.rampAt === themeStart || !roleNameIsCard(rampInfo.rampAt, rampInfo.rampAt + 1))
      && (!colour || acceptColourWish(colour, colour.span))) {
      const end = rampInfo.rampAt + 2;
      const deck = key(rampInfo.rampAt + 1) === 'deck';
      const prefix = deck ? (article || colour ? 'deck with ' : 'a deck with ') : '';
      saveRoleAmount(RAMP_AMOUNT, RAMP_AMOUNT.many, undefined, rampInfo.rampAt, end, { prefix, option: 'lots of ramp' });
      if (rampInfo.theme) {
        if (!parsed.themes.preferred.includes(rampInfo.theme)) parsed.themes.preferred.push(rampInfo.theme);
        record('themes.preferred', spanFor(rampInfo.themeStart, rampInfo.rampAt));
      }
      if (deck && !parsed.intent && (index === 0 || noVerbBuildStart(index))) {
        setIntent('build', spanFor(index, end));
      }
      return { next: end, kind: deck ? 'ramp-deck' : 'role-count' };
    }

    const prefix = ROLE_AMOUNT_PREFIXES.find(([words]) => matchWords(cursor, words));
    const between = !prefix && key(cursor) === 'between';
    const countAt = cursor + (prefix?.[0].length ?? (between ? 1 : 0));
    const compact = !prefix && !between && /^(\d+)[-–](\d+)$/.exec(key(countAt) ?? '');
    const plus = !prefix && !between && !compact ? /^(\d+)\+$/.exec(key(countAt) ?? '') : null;
    const countInfo = compact ? null
      : plus ? { value: Number(plus[1]), next: countAt + 1 }
        : key(countAt) === 'zero' ? { value: 0, next: countAt + 1 } : approximateNumberAt(countAt);
    const count = compact ? Number(compact[1]) : (countInfo?.value ?? null);
    const countEnd = countInfo?.next ?? countAt + 1;
    const separator = key(countEnd);
    const second = between ? separator === 'and' : ['to', '-', '–'].includes(separator);
    let rangeEnd = compact ? Number(compact[2]) : null;
    let rangeEndNext = countAt + 1;
    if (!compact && !prefix && second && count != null) {
      const secondInfo = numberAmountAt(countEnd + 1);
      if (secondInfo) {
        rangeEnd = secondInfo.value;
        rangeEndNext = secondInfo.next;
      }
    }
    if (between && (count == null || rangeEnd == null)) return null;
    const amountStart = cursor;
    let mode = plus ? 'min' : (prefix?.[1] ?? 'min');
    let quantifier = null;
    const orWord = !prefix && !between && !compact && count != null && separator === 'or'
      && ['more', 'fewer'].includes(key(countEnd + 1)) ? key(countEnd + 1) : null;
    if (count != null) {
      cursor = rangeEnd != null && !compact ? rangeEndNext : (compact ? countAt + 1 : countEnd);
      if (orWord) cursor = countEnd + 2;
      if (matchWords(cursor, ['pieces', 'of'])) cursor += 2;
      if (!prefix && !between && rangeEnd == null && count === 0) mode = 'max';
      if (orWord) mode = orWord === 'more' ? 'min' : 'max';
    }
    else {
      quantifier = ROLE_QUANTIFIERS.find(([words]) => matchWords(cursor, words));
      mode = quantifier?.[1] ?? (article ? 'article' : withJob ? 'default' : defaultMode);
      cursor += quantifier?.[0].length ?? (article ? 1 : 0);
    }
    const readRole = (at) => {
      let role = null;
      let hyphenHeavy = false;
      const hyphen = key(at) ? /^(.+)-heavy$/.exec(key(at)) : null;
      for (const candidate of ROLE_AMOUNTS) {
        if (matchWords(at, candidate.words)) {
          if (candidate.kind === 'type' && candidate.singular
            && count !== 1 && !['cards', 'card', 'spells', 'heavy'].includes(key(at + candidate.words.length))) continue;
          role = candidate;
          break;
        }
        if (hyphen && candidate.words.length === 1 && candidate.words[0] === hyphen[1]) {
          role = candidate;
          hyphenHeavy = true;
          break;
        }
      }
      if (!role && count != null) role = creatureTypeAmountRole(at, count);
      if (!role || ['token', 'tokens'].includes(key(at + role.words.length))) return null;
      if (role.kind === 'type' && ['makes', 'creates', 'create'].includes(key(amountStart - 1))) return null;
      const nameEnd = at + (hyphenHeavy ? 1 : role.words.length);
      if (roleNameIsCard(at, nameEnd)) return null;
      const suffix = !hyphenHeavy && role.job !== 'tutors' && !/[,;]$/.test(tokens[nameEnd - 1].raw)
        && ['cards', 'card', 'spells', 'spell'].includes(key(nameEnd));
      const end = nameEnd + (suffix ? 1 : 0);
      const heavyToken = !hyphenHeavy && key(end) === 'heavy';
      const after = heavyToken ? end + 1 : end;
      const heavy = hyphenHeavy || heavyToken;
      if (heavy && ['meta', 'table', 'tables', 'pod', 'playgroup', 'group', 'opponent', 'opponents', 'decks'].includes(key(after))) return null;
      const around = key(after) === 'around' && (exactCommanderNameAt(after + 1) || matchMoney(after + 1));
      const postfixLimit = count != null && !hyphenHeavy && ['minimum', 'min', 'maximum', 'max'].includes(key(after));
      const countAfterLead = count == null && (
        matchWords(after, ['at', 'least']) || matchWords(after, ['at', 'most'])
        || matchWords(after, ['no', 'more', 'than'])
        || ['min', 'minimum', 'max', 'maximum'].includes(key(after))
        || /^\d+\+$/.test(key(after) ?? '') || /^x\d+$/i.test(key(after) ?? '')
      );
      if (countAfterLead && readCountAfterRole(at)) return null;
      if (!heavy && ((!around && !mixedThemeBoundary(after) && !matchMoney(after) && !postfixLimit)
        || (numericLimit(after) != null && !matchMoney(after) && !/[,;]$/.test(tokens[after - 1].raw)))) return null;
      return limitDescribesOtherDecks(start, end) ? null : { role, end, hyphenHeavy };
    };
    const lotsOfTypeAt = (at) => {
      for (let length = 3; length >= 1; length -= 1) {
        const end = at + length;
        if (end > tokens.length) continue;
        if (tokens.slice(at, end).some((token) => token.type !== 'word')) continue;
        if (!mixedThemeBoundary(end) && key(end) !== 'around') continue;
        const text = phraseText(at, end).toLowerCase().replace(/[’‘]/g, "'");
        if (!singularTypeForms(text).some((form) => CREATURE_TYPE_VOCABULARY.has(form))) continue;
        const term = resolveThemeTerm(text);
        if (term && CREATURE_TYPE_VOCABULARY.has(term)) return { term, next: end };
      }
      return null;
    };
    if (count == null && mode === 'many' && quantifier && quantifier[0].join(' ') === 'lots of'
      && (parsed.intent === 'build' || (parsed.intent == null && sentenceHasBuildRequest))) {
      const pluralTheme = lotsOfTypeAt(cursor);
      if (pluralTheme && !limitDescribesOtherDecks(start, pluralTheme.next) && !roleDescribesOtherDecks(start)) {
        if (!parsed.themes.preferred.includes(pluralTheme.term)) parsed.themes.preferred.push(pluralTheme.term);
        record('themes.preferred', spanFor(amountStart, pluralTheme.next));
        let nextEnd = pluralTheme.next;
        let keepStart = null;
        let keepEnd = null;
        let addedRole = false;
        for (;;) {
          const conjunction = key(nextEnd) === 'and' || /^[,;]+$/.test(tokens[nextEnd]?.raw ?? '') ? nextEnd + 1
            : /[,;]$/.test(tokens[nextEnd - 1]?.raw ?? '') ? nextEnd : null;
          if (conjunction == null) break;
          const probe = nameStart(conjunction);
          const card = mustHaveRequestAllowed() ? mustHaveCardAt(probe) : null;
          if (card) {
            if (!parsed.keep.some((entry) => normalizeName(entry) === normalizeName(card.name))) parsed.keep.push(card.name);
            if (keepStart == null) keepStart = probe;
            keepEnd = card.next;
            nextEnd = card.next;
            continue;
          }
          const shared = readRole(probe);
          if (shared && shared.role.many != null && shared.role.job !== 'tutors') {
            const option = `lots of ${source.slice(tokens[probe].start, wordTokenEnd(tokens[shared.end - 1]))}`;
            saveRoleAmount(shared.role, shared.role.many, undefined, probe, shared.end, { option });
            addedRole = true;
            nextEnd = shared.end;
            continue;
          }
          break;
        }
        if (keepStart != null && keepEnd != null) record('keep', spanFor(keepStart, keepEnd));
        return { next: nextEnd, kind: addedRole ? 'role-count' : 'theme' };
      }
    }
    const first = readRole(cursor);
    if (!first || (cursor !== start && roleNameIsCard(start, first.end))) return null;
    if (mode === 'article' && ['deck', 'theme'].includes(key(first.end))) return null;
    let { end } = first;
    const postfixLimit = count != null && !prefix && !between ? key(end) : null;
    if (['minimum', 'min', 'maximum', 'max'].includes(postfixLimit)) {
      mode = ['minimum', 'min'].includes(postfixLimit) ? 'min' : 'max';
      end += 1;
    }
    if (count == null && !['many', 'few'].includes(mode) && (first.hyphenHeavy || key(end) === 'heavy')) {
      mode = 'many';
      if (!first.hyphenHeavy) end += 1;
    }
    if (!mode) return null;
    const limitsFor = (role) => {
      if (rangeEnd != null) return [count, rangeEnd];
      if (mode === 'article') return [role.job === 'wipes' ? 1 : undefined, undefined];
      if (!prefix && count === 1 && role.words[0] === 'tutor') return [undefined, 1];
      if (mode === 'many') return [role.many, undefined];
      if (mode === 'few') return [undefined, role.few];
      if (mode === 'default' && role.kind === 'type') return [quantifier ? 3 : undefined, undefined];
      if (mode === 'default') return [PRECON[role.job], undefined];
      return [
        ['exact', 'min', 'above'].includes(mode) ? count + (mode === 'above' ? 1 : 0) : undefined,
        ['exact', 'max', 'below'].includes(mode) ? count - (mode === 'below' ? 1 : 0) : undefined,
      ];
    };
    const supported = (role) => {
      const [min, max] = limitsFor(role);
      return (min != null || max != null) && (role.job !== 'tutors' || min == null);
    };
    if (!supported(first.role)) {
      if (first.role.job === 'tutors' && (rangeEnd != null || matchWords(amountStart, ['a', 'few'])
        || (prefix && count === 1 && first.role.words[0] === 'tutor'))) {
        markUnparsed(spanFor(amountStart, end));
        return { next: end, kind: 'filler' };
      }
      return null;
    }
    if (roleDescribesOtherDecks(start)) {
      markUnparsed(spanFor(start, end));
      return { next: end, kind: 'filler' };
    }
    const qualifier = cursor === amountStart ? (mode === 'many' ? 'heavy on ' : withJob ? 'with ' : '')
      : source.slice(tokens[amountStart].start, tokens[cursor].start);
    let current = { role: first.role, from: amountStart, end };
    while (current) {
      const next = count != null ? null : key(end) === 'and' || /^[,;]+$/.test(tokens[end]?.raw ?? '') ? end + 1
        : /[,;]$/.test(tokens[end - 1].raw) ? end : null;
      const shared = next == null ? null : readRole(next);
      const following = shared && key(shared.end) !== 'heavy' && supported(shared.role) ? { ...shared, from: next } : null;
      const [min, max] = limitsFor(current.role);
      const replacement = following ? {
        end: tokens[following.from].start,
        suffix: source.slice(wordTokenEnd(tokens[end - 1]), tokens[following.from].start) + qualifier,
      } : {};
      if (current.from !== amountStart) replacement.option = qualifier + source.slice(tokens[current.from].start, wordTokenEnd(tokens[end - 1]));
      saveRoleAmount(current.role, min, max, current.from, end, replacement);
      current = following;
      if (current) end = current.end;
    }
    let nextEnd = end;
    if (mustHaveRequestAllowed()) {
      let keepCursor = end;
      let keepStart = null;
      let keepEnd = null;
      while (keepCursor < tokens.length) {
        let probe = keepCursor;
        if (key(keepCursor) === 'and' || /^[,;]$/.test(tokens[keepCursor]?.raw ?? '')) probe = keepCursor + 1;
        else if (!/[,;]$/.test(tokens[keepCursor - 1]?.raw ?? '')) break;
        probe = nameStart(probe);
        const card = mustHaveCardAt(probe);
        if (!card) break;
        if (!parsed.keep.some((entry) => normalizeName(entry) === normalizeName(card.name))) parsed.keep.push(card.name);
        if (keepStart == null) keepStart = probe;
        keepEnd = card.next;
        keepCursor = card.next;
        nextEnd = card.next;
      }
      if (keepStart != null && keepEnd != null) record('keep', spanFor(keepStart, keepEnd));
    }
    return { next: nextEnd, kind: 'role-count' };
  }

  function readCountAfterRole(index) {
    let roleStart = index;
    if (['with', 'but'].includes(key(roleStart))) roleStart += 1;
    if (roleStart >= tokens.length) return null;
    const hyphen = key(roleStart) ? /^(.+)-heavy$/.exec(key(roleStart)) : null;
    let roleMatch = null;
    for (const candidate of ROLE_AMOUNTS) {
      if (matchWords(roleStart, candidate.words)) {
        roleMatch = { role: candidate, length: candidate.words.length };
        break;
      }
      if (hyphen && candidate.words.length === 1 && candidate.words[0] === hyphen[1]) {
        roleMatch = { role: candidate, length: 1 };
        break;
      }
    }
    if (!roleMatch) {
      const creature = creatureTypeAmountRole(roleStart, 1);
      if (creature) roleMatch = { role: creature, length: creature.words.length };
    }
    if (!roleMatch) return null;
    const { role, length } = roleMatch;
    const roleEnd = roleStart + length;
    if (['token', 'tokens'].includes(key(roleEnd))) return null;
    if (role.kind === 'type' && ['makes', 'creates', 'create'].includes(key(roleStart - 1))) return null;
    if (roleNameIsCard(roleStart, roleEnd)) return null;
    const commaAttached = /[,;]$/.test(tokens[roleEnd - 1].raw);
    let cursor = roleEnd;
    let comma = commaAttached;
    if (tokens[cursor]?.type === 'word' && /^[,;]$/.test(tokens[cursor].raw)) {
      cursor += 1;
      comma = true;
    }
    const numberAt = (at) => {
      if (tokens[at]?.type !== 'word') return null;
      if (key(at) === 'zero') return { value: 0, next: at + 1 };
      return numberAmountAt(at);
    };
    const colonRole = /:$/.test(tokens[roleEnd - 1].raw);
    let mode = null;
    let count = null;
    let end = null;
    if (colonRole) {
      const number = numberAt(cursor);
      if (!number) return null;
      mode = 'min';
      count = number.value;
      end = number.next;
    } else {
      let leading = null;
      if (matchWords(cursor, ['at', 'least'])) leading = { mode: 'min', next: cursor + 2 };
      else if (matchWords(cursor, ['at', 'most'])) leading = { mode: 'max', next: cursor + 2 };
      else if (matchWords(cursor, ['no', 'more', 'than'])) leading = { mode: 'max', next: cursor + 3 };
      else if (['minimum', 'min'].includes(key(cursor))) leading = { mode: 'min', next: cursor + 1 };
      else if (['maximum', 'max'].includes(key(cursor))) leading = { mode: 'max', next: cursor + 1 };
      if (leading) {
        const number = numberAt(leading.next);
        if (!number) return null;
        if (!mixedThemeBoundary(number.next) || matchMoney(leading.next) || matchMoney(number.next)) return null;
        mode = leading.mode;
        count = number.value;
        end = number.next;
      } else {
        if (comma) return null;
        const plus = /^(\d+)\+$/.exec(key(cursor) ?? '');
        const times = /^x(\d+)$/i.exec(key(cursor) ?? '');
        const postfix = numberAt(cursor);
        if (plus) {
          mode = 'min';
          count = Number(plus[1]);
          end = cursor + 1;
        } else if (times) {
          mode = 'min';
          count = Number(times[1]);
          end = cursor + 1;
        } else if (postfix) {
          const next = postfix.next;
          const postWord = key(next);
          if (['max', 'maximum', 'min', 'minimum'].includes(postWord)) {
            mode = ['max', 'maximum'].includes(postWord) ? 'max' : 'min';
            count = postfix.value;
            end = next + 1;
          } else {
            const bareMinimum = role.job === 'wipes' ? 1 : 5;
            if (matchMoney(cursor) || matchMoney(next) || postfix.value < bareMinimum || !mixedThemeBoundary(next)) return null;
            mode = 'min';
            count = postfix.value;
            end = next;
          }
        } else return null;
      }
    }
    if (['token', 'tokens'].includes(key(end)) || COUNT_AFTER_NEXT_BLOCKED.has(key(end) ?? '')) return null;
    if (role.kind === 'type' && role.singular && count !== 1
      && !['cards', 'card', 'spells', 'heavy'].includes(key(roleEnd))) return null;
    if (role.job === 'tutors' && mode === 'min') return null;
    if (limitDescribesOtherDecks(roleStart, end)) return null;
    return { role, roleStart, mode, count, end, otherDecks: roleDescribesOtherDecks(roleStart) };
  }

  function matchCountAfterRole(index) {
    const reading = readCountAfterRole(index);
    if (!reading) return null;
    const { role, roleStart, mode, count, end, otherDecks } = reading;
    if (otherDecks) {
      markUnparsed(spanFor(roleStart, end));
      return { next: end, kind: 'filler' };
    }
    const min = mode === 'min' ? count : null;
    const max = mode === 'max' ? count : null;
    const label = role.words.join(' ');
    const option = min != null && max != null ? `exactly ${min} ${label}`
      : min != null ? `at least ${min} ${label}` : `at most ${max} ${label}`;
    saveRoleAmount(role, min, max, roleStart, end, { option });
    return { next: end, kind: 'role-count' };
  }

  function matchAverageManaValue(index) {
    const low = LOW_CURVE_PHRASES.find((words) => matchWords(index, words));
    let cursor = index + (low?.length ?? 1);
    let value = 2.5;
    if (!low) {
      if (!['avg', 'average'].includes(key(index))) return null;
      if (key(cursor) === 'cmc') cursor += 1;
      else if (matchWords(cursor, ['mana', 'value'])) cursor += 2;
      else return null;
      if (key(cursor) === 'of') cursor += 1;
      if (matchWords(cursor, ['at', 'most'])) cursor += 2;
      else if (key(cursor) === 'under') cursor += 1;
      value = numericLimit(cursor);
      if (value == null) return null;
      cursor += 1;
    }
    if (limitDescribesOtherDecks(index)) {
      const span = spanFor(index, cursor);
      markUnparsed(span);
      return { next: cursor, kind: 'average-mana-value-unparsed' };
    }
    const span = spanFor(index, cursor);
    if (value < 1.5 || value > 5) addQuestion('invalid-average-mana-value', 'Which average mana value do you want, between 1.5 and 5?', span);
    else setScalar('complexity.maxNonlandAverageMv', value, span);
    return { next: cursor, kind: 'average-mana-value' };
  }

  function matchRequestLimit(index) {
    return matchLandCount(index) ?? matchAverageManaValue(index) ?? matchManaValues(index)
      ?? matchPrintedDate(index) ?? matchTypeLimit(index) ?? matchRarities(index);
  }

  function matchCasual(index) {
    if (cardRefusedAt(index) || limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    for (const entry of CASUAL_PHRASES) {
      if (!matchWords(index, entry.keys)) continue;
      let end = index + entry.keys.length;
      const consume = new Set([...(entry.consume ?? []), 'deck', 'decks']);
      while (consume.has(key(end))) end += 1;
      if (['meta', 'table', 'tables', 'pod', 'playgroup', 'group', 'opponent', 'opponents'].includes(key(end))) return null;
      const span = spanFor(index, end);
      if (entry.bracket != null) {
        setBracket(entry.bracket, span);
        return { next: skipPreferenceConjunction(end), kind: 'casual-bracket' };
      }
      if (entry.field === 'budget' && hasBudgetAmount(source)) {
        // The explicit "under $X per card/total" phrase owns the value; the
        // casual word only qualifies it.
        record('budget', span);
        return { next: skipPreferenceConjunction(end), kind: 'casual-budget' };
      }
      addQuestion(entry.code, entry.message, spanFor(index, index + entry.keys.length), entry.options);
      if (entry.code === 'ambiguous-beginner' && !parsed.intent && (index === 0 || noVerbBuildStart(index))) {
        setIntent('build', spanFor(index, index + entry.keys.length));
      }
      return { next: skipPreferenceConjunction(end), kind: 'casual-ambiguous' };
    }
    return null;
  }

  function matchEverydayAdjective(index) {
    const afterMakeIt = matchWords(index, ['make', 'it']);
    const adjective = afterMakeIt ? index + 2 : index;
    const word = key(adjective);
    const strong = ['strong', 'stronger', 'powerful'].includes(word);
    const praise = ['fun', 'good', 'great', 'nice', 'cool', 'awesome', 'best', 'nicest', 'greatest'].includes(word);
    const really = ['really', 'very', 'pretty'].includes(word);
    if (!strong && (afterMakeIt || (!praise && !really))) return null;
    if (cardRefusedAt(adjective) || pending || exactCommanderNameAt(adjective)
      || limitDescribesOtherDecks(adjective, adjective + 1) || roleDescribesOtherDecks(adjective)) return null;
    const next = adjective + 1;
    const nextKey = key(next);
    const nextToken = tokens[next];
    const commander = exactCommanderNameAt(next);
    const commanderWordAfter = nextToken?.type === 'word' && /^[A-Z]/.test(nextToken.raw)
      && commanderCandidatesFor(nextToken.raw).length > 0;
    const themeAfter = matchKnownThemeAt(next, 4, false);
    const colourAfter = isColourWord(nextKey) && matchColourPhraseAt(next);
    if (!afterMakeIt) {
      const looseFollow = startsLoosePreference(next)
        || next >= tokens.length || /[.,;:]$/.test(tokens[adjective].raw)
        || /^[,.;:!?]+$/.test(nextToken?.raw ?? '')
        || ['under', 'for', 'at', 'with', 'without', 'around', 'bracket', 'budget', 'max', 'total', 'keep', 'exclude'].includes(nextKey)
        || (['but', 'and'].includes(nextKey) && startsLoosePreference(next + 1));
      const followsBoundary = nextKey === 'deck' || matchWords(next, ['commander', 'deck']) || commander || commanderWordAfter || themeAfter || colourAfter
        || nextKey === 'possible' || nextKey === 'cheap'
        || (strong && looseFollow) || (praise && looseFollow);
      if (!followsBoundary) return null;
    }
    if (strong) {
      addQuestion('ambiguous-competitive', `Does ${word} mean bracket 3 (Clash) or bracket 4 (High-Power)?`,
        spanFor(index, next), ['bracket 3', 'bracket 4']);
    }
    if (commander && parsed.intent === 'build' && !parsed.commanders.length && !sentenceHasCommanderMarker) {
      addCommander(commander.name, spanFor(next, commander.next));
      return { next: commander.next, kind: 'commander' };
    }
    if (!strong && ['best', 'nicest', 'greatest'].includes(word)) praiseSeen = true;
    return { next: skipPreferenceConjunction(next), kind: strong ? 'casual-ambiguous' : 'filler' };
  }

  function matchFastPreference(index) {
    if (pending || cardRefusedAt(index) || limitDescribesOtherDecks(index, index + 1) || roleDescribesOtherDecks(index)) return null;
    const word = key(index);
    const builderTail = index + 1 >= tokens.length
      || (key(index + 1) === 'around' && (tokens[index + 2]?.type === 'quoted' || exactCommanderNameAt(index + 2)));
    if (['fast', 'quickly'].includes(word) && key(index - 1) === 'deck' && builderTail
      && !tokens.some((token) => token.type === 'word' && ['wins', 'win'].includes(token.lower))
      && sentenceHasBuildRequest) return { next: index + 1, kind: 'filler' };
    let end = null;
    if (word === 'that' && ['wins', 'win'].includes(key(index + 1)) && ['fast', 'quickly'].includes(key(index + 2))) end = index + 3;
    else if (['wins', 'win'].includes(word) && ['fast', 'quickly'].includes(key(index + 1))) end = index + 2;
    else if (matchWords(index, ['it', 'should', 'win']) && ['fast', 'quickly'].includes(key(index + 3))) end = index + 4;
    else if (matchWords(index, ['should', 'win']) && ['fast', 'quickly'].includes(key(index + 2))) end = index + 3;
    else if (['fast', 'aggro', 'aggressive', 'quick'].includes(word)) {
      if (key(index + 1) === 'mana') return null;
      end = index + 1;
    }
    if (end == null) return null;
    const startOffset = tokens[index].start;
    const boundary = Math.max(source.lastIndexOf(',', startOffset - 1), source.lastIndexOf('.', startOffset - 1), source.lastIndexOf(';', startOffset - 1));
    const before = source.slice(boundary + 1, startOffset).toLowerCase().replace(/[’]/g, "'");
    if (/\b(?:not|no|never|without|isn['’]?t|aren['’]?t|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|can['’]?t|shouldn['’]?t|wouldn['’]?t|avoid|against|beats?)\b/.test(before)) return null;
    addQuestion('ambiguous-fast', 'Should the deck use mostly cheap cards?', spanFor(index, end), ['low curve']);
    return { next: end, kind: 'casual-ambiguous' };
  }

  function matchFun(index) {
    if (matchWords(index, ['surprise', 'me'])) {
      record('fun', spanFor(index, index + 2));
      return { next: index + 2, kind: 'fun-surprise' };
    }
    let start = null;
    let end = null;
    if (matchWords(index, ['make', 'it', 'fun'])) {
      start = index;
      end = index + 3;
    } else if (matchWords(index, ['more', 'fun'])) {
      start = index;
      end = index + 2;
    } else if (matchWords(index, ['for', 'fun'])) {
      start = index;
      end = index + 2;
    } else if (key(index) === 'fun') {
      start = index;
      let cursor = index + 1;
      while (cursor < tokens.length && cursor - index <= 6) {
        if (['is', 'are', 'should', 'must', 'be', 'a', 'an', 'the'].includes(key(cursor))) { cursor += 1; continue; }
        if (['bracket', 'under', 'over', 'budget', 'keep', 'exclude', 'theme', 'prefer', 'avoid',
          'no-go', 'no-gos', 'commander', 'commanders', 'pool', 'collection', 'at', 'seed',
          'limit', 'candidate'].includes(key(cursor))) break;
        cursor += 1;
      }
      end = cursor;
    }
    if (start == null) return null;
    const span = spanFor(start, end);
    addQuestion('invalid-fun', FUN_FREE_TEXT_HINT, span);
    markUnparsed(span);
    return { next: end, kind: 'fun-invalid' };
  }

  function matchCommanderChoice(index) {
    for (const phrase of COMMANDER_CHOICE_PHRASES) {
      if (matchWords(index, phrase)) {
        commanderChoice = true;
        return { next: index + phrase.length, kind: 'commander-choice' };
      }
    }
    return null;
  }

  function amountOrLandCountAt(start) {
    const roleAt = (at) => ROLE_AMOUNTS.some(({ words }) => matchWords(at, words))
      || Boolean(creatureTypeAmountRole(at, 1));
    const landAt = (at) => ['land', 'lands'].includes(key(at));
    let cursor = start;
    const prefix = ROLE_AMOUNT_PREFIXES.find(([words]) => matchWords(cursor, words))
      ?? LAND_COUNT_PREFIXES.find(([words]) => matchWords(cursor, words));
    if (prefix) cursor += prefix[0].length;
    else if (key(cursor) === 'between') cursor += 1;
    const word = key(cursor) ?? '';
    const compact = /^(\d+)[-–](\d+)$/.exec(word);
    if (compact && (landAt(cursor + 1) || roleAt(cursor + 1))) return true;
    const plus = /^(\d+)\+$/.exec(word);
    if (plus && landAt(cursor + 1)) return true;
    const ish = /^(\d+)(?:ish|-ish)$/.exec(word);
    if (ish && (landAt(cursor + 1) || roleAt(cursor + 1))) return true;
    const number = numberAmountAt(cursor);
    if (number) {
      let after = number.next;
      if (key(after) === 'or' && key(after + 1) === 'so') after += 2;
      if (landAt(after)) return true;
      if (matchWords(after, ['pieces', 'of'])) after += 2;
      if (roleAt(after)) return true;
      if (['to', '-', '–'].includes(key(after))) {
        const second = numberAmountAt(after + 1);
        if (second && (landAt(second.next) || roleAt(second.next))) return true;
      }
      if (key(after) === 'or' && ['more', 'fewer'].includes(key(after + 1)) && landAt(after + 2)) return true;
      return false;
    }
    const quantifier = ROLE_QUANTIFIERS.find(([words]) => matchWords(cursor, words));
    if (quantifier) return roleAt(cursor + quantifier[0].length);
    if (['a', 'an'].includes(key(cursor)) && roleAt(cursor + 1)) return true;
    return false;
  }

  function negatedBeforeToken(index) {
    const startOffset = tokens[index].start;
    const boundary = Math.max(source.lastIndexOf(',', startOffset - 1), source.lastIndexOf('.', startOffset - 1), source.lastIndexOf(';', startOffset - 1));
    const before = source.slice(boundary + 1, startOffset).toLowerCase().replace(/[’]/g, "'");
    return /\b(?:not|no|never|without|avoid|isn['’]?t|aren['’]?t|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|can['’]?t|shouldn['’]?t|wouldn['’]?t)\b/.test(before);
  }

  function matchWishLead(index) {
    for (const phrase of [['should', 'have'], ['must', 'have'], ['give', 'it'], ['needs'], ['need'], ['wants']]) {
      if (!matchWords(index, phrase)) continue;
      if (negatedBeforeToken(index)) return null;
      const after = index + phrase.length;
      if (!amountOrLandCountAt(after)) return null;
      return { next: after, kind: 'filler' };
    }
    return null;
  }

  function matchFiller(index) {
    if (key(index) === 'for' && ['my', 'a'].includes(key(index + 1)) && BENEFICIARY_WORDS.has(key(index + 2))) {
      return { next: index + 3, kind: 'filler' };
    }
    if (key(index) === 'goodstuff' || matchWords(index, ['good', 'stuff'])) {
      return { next: key(index) === 'goodstuff' ? index + 1 : index + 2, kind: 'filler' };
    }
    if (praiseSeen) {
      if (matchWords(index, ['you', 'can'])) return { next: index + (key(index + 2) === 'possibly' ? 3 : 2), kind: 'filler' };
      if (key(index) === 'possible') return { next: index + 1, kind: 'filler' };
    }
    if (key(index) === 'at' && ['least', 'most'].includes(key(index + 1))) return null;
    const lead = matchWishLead(index);
    if (lead) return lead;
    if (FILLER_WORDS.has(key(index))) return { next: index + 1, kind: 'filler' };
    for (const phrase of POLITE_PHRASES) {
      if (matchWords(index, phrase)) return { next: index + phrase.length, kind: 'filler' };
    }
    return null;
  }

  const handlers = [
    matchEverydayCommander, matchFormat, matchIntent, matchMaximumRole, matchRoleCount, matchCountAfterRole, matchEverydayAdjective, matchNoVerbBuildDeck, matchCommander, matchCommanderChoice, matchOpenDeck, matchDeck, matchRequestLimit,
    matchBuys, matchPerCardBudget, matchPool, matchBracket, matchFastWin, matchBudget, matchNoBudget, matchNoGo, matchKeep, matchExclude,
    matchSocial, matchTheme, matchFastPreference, matchCandidate, matchLimit, matchSeed, matchCasual, matchFun, matchFiller,
  ];

  let index = unclosedQuote ? tokens.length : 0;
  while (index < tokens.length) {
    const token = tokens[index];
    let matched = false;
    for (const handler of handlers) {
      const result = handler(index);
      if (!result) continue;
      if (result.kind !== 'filler') addRecognized(index, result.next, result.kind);
      else flushPending();
      index = result.next;
      matched = true;
      break;
    }
    if (!matched) {
      addUnknownToken(token);
      index += 1;
    }
  }
  flushPending();

  if (parsed.buys && parsed.pool?.kind === 'csv') parsed.pool = { ...parsed.pool, kind: 'csv-plus-buys' };

  if (parsed.noGos.includes('board-wipes') && parsed.complexity.roleCounts?.wipes?.min > 0) {
    const edits = [...wipeRefusals, ...(amountEdits.get('roleCounts.wipes') ?? [])];
    addQuestion('conflicting-role-count', 'You asked for board wipes and also asked to leave them out. Which do you want?',
      fieldSpans['complexity.roleCounts.wipes.min'], [...new Set(edits.map((item) => item.option))], edits);
  }

  if (parsed.noGos.includes('stax') && parsed.themes.preferred.some((term) => textThemeConcept(term) === 'stax')) {
    addQuestion('conflicting-request', 'You asked for a stax theme and also made stax a no-go. Which do you want?',
      fieldSpans.noGos ?? fieldSpans['themes.preferred'] ?? null);
  }

  const TYPE_FILTER_NAMES = {
    creatures: ['creature'], artifacts: ['artifact'], enchantments: ['enchantment'],
    instants: ['instant'], sorceries: ['sorcery'], spells: ['instant', 'sorcery'], planeswalkers: ['planeswalker'],
    'mana-rocks': ['artifact'],
  };
  const typeFilterIncompatible = (allowed, wanted) => {
    if (allowed === 'kindred') return false;
    if (allowed === 'instant' || allowed === 'sorcery') return allowed !== wanted;
    return (wanted === 'instant' || wanted === 'sorcery')
      && ['artifact', 'battle', 'creature', 'enchantment', 'land', 'planeswalker'].includes(allowed);
  };
  const excludeTypes = parsed.complexity.excludeTypes ?? [];
  const onlyTypes = parsed.complexity.onlyTypes ?? [];
  for (const [type, amount] of Object.entries(parsed.complexity.typeCounts ?? {})) {
    const names = TYPE_FILTER_NAMES[type] ?? (CREATURE_TYPE_VOCABULARY.has(type) ? ['creature'] : null);
    if (!names) continue;
    const pluralType = type === 'mana-rocks' ? 'mana rocks'
      : TYPE_FILTER_NAMES[type] ? type : [...typeForms(type)].at(-1);
    const excluded = amount?.min > 0 && names.every((name) => excludeTypes.includes(name)
      || (onlyTypes.length && onlyTypes.every((allowed) => typeFilterIncompatible(allowed, name))));
    const cappedOut = amount?.max === 0 && onlyTypes.length
      && onlyTypes.every((entry) => names.includes(entry));
    if (!excluded && !cappedOut) continue;
    const filterEdits = typeLimitEdits.filter((edit) => (
      edit.field === 'excludeTypes' ? excluded && edit.types.some((entry) => names.includes(entry))
        : edit.field === 'onlyTypes'
    ));
    const edits = [...filterEdits, ...(amountEdits.get(`typeCounts.${type}`) ?? [])];
    if (!edits.length) continue;
    const message = excluded
      ? `You asked for ${pluralType} and also asked to leave them out. Which do you want?`
      : `You asked for at most 0 ${pluralType} and also for only ${onlyTypes.join(', ')}. Which do you want?`;
    addQuestion('conflicting-role-count', message,
      fieldSpans[`complexity.typeCounts.${type}.${excluded ? 'min' : 'max'}`] ?? fieldSpans['complexity.onlyTypes']
        ?? fieldSpans['complexity.excludeTypes'] ?? null,
      [...new Set(edits.map((item) => item.option))], edits);
  }

  const unparsed = mergeSpans(source, [
    ...explicitUnparsed,
    ...questions
      .filter((question) => question.span && !question.code?.startsWith('missing-'))
      .map((question) => question.span),
  ]).map((span) => ({ ...span, text: source.slice(span.start, span.end) }));
  for (const span of unparsed) {
    const covered = questions.some((question) => question.span && question.span.start <= span.start && question.span.end >= span.end)
      || (() => {
        const spans = questions
          .filter((question) => question.span && question.span.end > span.start && question.span.start < span.end)
          .map((question) => question.span)
          .sort((left, right) => left.start - right.start);
        let cursor = span.start;
        for (const questionSpan of spans) {
          if (questionSpan.start > cursor && /\S/.test(source.slice(cursor, questionSpan.start))) return false;
          cursor = Math.max(cursor, questionSpan.end);
        }
        return cursor >= span.end || !/\S/.test(source.slice(cursor, span.end));
      })();
    if (!covered) {
      const text = source.slice(span.start, span.end);
      if (PREFERENCE_LOOKING.test(text)) {
        addQuestion(
          'unclear-preference',
          `I don't have a documented meaning for ${JSON.stringify(text)}. Tell me the field: a bracket 1-5, a per-card or total budget, a theme, or an exact card to keep.`,
          span,
        );
      } else {
        addQuestion('unknown-phrase', `I didn't understand ${JSON.stringify(text)}. Rephrase it or remove it.`, span);
      }
    }
  }

  return {
    text: source,
    parsed,
    questions,
    unparsed,
    recognized,
    field_spans: fieldSpans,
    colour_identity: colourWish?.identity ?? null,
    colour_span: colourWish?.span ?? null,
    fast_win_turn: fastWinTurn,
    fast_win_span: fastWinSpan,
    commander_choice: commanderChoice,
    complete: questions.length === 0 && unparsed.length === 0,
  };
}

// --- Multi-deck text -------------------------------------------------------
//
// #387: one ask may describe several decks. Each is parsed by the same bounded
// single-deck grammar and comes back as its own parsed request, so a commander,
// budget or bracket never leaks between decks. A shared constraint is applied
// only when the ask says it is shared ("both decks at bracket 3"); otherwise it
// belongs to the clause it appears in. Shared physical copies need explicit
// wording; partial-sharing wording asks instead of picking silently.

const DECK_COUNT_WORDS = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 });
const DECK_COUNT_PATTERN = /\b(?:build|make|create|construct)\s+(?:me\s+)?(\d+|one|two|three|four|five|six)\s+(?:commander\s+)?decks?\b/gi;
const DECK_MARKER_PATTERNS = [
  /\b(?:and|plus|also)\s+(?:another|a\s+second|a\s+third|a\s+fourth|one\s+more)\s+(?:commander\s+)?deck\b/gi,
  /\b(?:and|plus|also)\s+(?:build|make|create|construct)\s+(?:me\s+)?(?:a|another)\s+(?:commander\s+)?deck\b/gi,
  /\b(?:and|plus)\s+(?:the\s+other|the\s+second|one\s+more)\b/gi,
  /\b(?:and|plus)\s+(?:one|the\s+other)\s+(?=(?:around|with|for|built|led|using|commander)\b)/gi,
  /(?:^|[.;\n])\s*(?:deck|list)\s*(?:#\s*)?(?:\d+|one|two|three|four|five|six)\b\s*[:.)-]?\s*/gi,
  /(?:^|[.;\n])\s*(?:first|second|third|fourth|fifth|sixth)\s+deck\b\s*[:.)-]?\s*/gi,
];
const SHARED_CLAUSE_BOUNDARY = /(?:,|;|\.)\s+(?=(?:for\s+)?(?:both|each|all|every)\s+(?:of\s+the\s+)?(?:decks?|lists?)\b)/gi;
const ALLOCATION_PHRASES = Object.freeze([
  { value: 'exclusive', pattern: /\b(?:no|without)\s+(?:shared|sharing)\s+(?:cards?|copies)\b/gi },
  { value: 'exclusive', pattern: /\bno\s+(?:card\s+)?sharing\b/gi },
  { value: 'exclusive', pattern: /\beach\s+deck\s+(?:gets|uses|has)\s+its\s+own\s+cop(?:y|ies)\b/gi },
  { value: 'exclusive', pattern: /\bexclusive\s+(?:cards?|copies|allocation)\b/gi },
  { value: 'shared', pattern: /\b(?:decks?|they|lists?)\s+(?:can|may|will|should)\s+share\s+(?:cards?|copies)\b/gi },
  { value: 'shared', pattern: /\bshared\s+(?:cards?|copies|pool|collection)\b/gi },
  { value: 'shared', pattern: /\bshare\s+(?:cards?|copies)\b/gi },
  { value: 'shared', pattern: /\bone\s+shared\s+(?:pool|collection)\b/gi },
  { value: 'ambiguous', pattern: /\bshare\s+some\b/gi },
  { value: 'ambiguous', pattern: /\bsome\s+(?:shared|overlap)\b/gi },
  { value: 'ambiguous', pattern: /\bsome\s+(?:cards?|copies)\b/gi },
  { value: 'ambiguous', pattern: /\b(?:cards?|copies)\s+can\s+overlap\b/gi },
  { value: 'ambiguous', pattern: /\bcan\s+overlap\b/gi },
  { value: 'ambiguous', pattern: /\boverlap\b/gi },
  { value: 'ambiguous', pattern: /\bshared\s+where\b/gi },
]);
const SHARED_SCOPE_PATTERN = /^(?:for\s+)?(?:both|each|all|every)\s+(?:of\s+the\s+)?(?:decks?|lists?)\b/i;
const SHARED_CONSTRAINT_PATHS = Object.freeze([
  'bracket', 'budget.maxPerCard', 'budget.maxTotal', 'pool',
  'noGos', 'themes.preferred', 'themes.avoid',
]);

function deckCountValue(value) {
  const lower = String(value ?? '').toLowerCase();
  if (DECK_COUNT_WORDS[lower] != null) return DECK_COUNT_WORDS[lower];
  return /^\d+$/.test(lower) ? Number(lower) : null;
}

function insideQuotes(source, index) {
  let quoted = false;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source[cursor] === '"' && source[cursor - 1] !== '\\') quoted = !quoted;
  }
  return quoted;
}

function findDeckCount(source) {
  const pattern = new RegExp(DECK_COUNT_PATTERN.source, DECK_COUNT_PATTERN.flags);
  let match;
  while ((match = pattern.exec(source))) {
    if (insideQuotes(source, match.index)) continue;
    const count = deckCountValue(match[1]);
    if (count != null && count > 1) {
      return {
        count,
        start: match.index,
        end: match.index + match[0].length,
        span: { start: match.index, end: match.index + match[0].length },
      };
    }
    return null;
  }
  return null;
}

function findDeckMarkers(source, from, allowSeparators) {
  const markers = [];
  if (allowSeparators) {
    for (let index = from; index < source.length; index += 1) {
      if ((source[index] === ';' || source[index] === '\n'
        || (source[index] === ':' && source[index + 1] === ' '))
        && !insideQuotes(source, index)) {
        markers.push({ start: index, contentEnd: index + 1 });
      }
    }
  }
  const sharedBoundary = new RegExp(SHARED_CLAUSE_BOUNDARY.source, SHARED_CLAUSE_BOUNDARY.flags);
  let sharedMatch;
  while ((sharedMatch = sharedBoundary.exec(source))) {
    if (insideQuotes(source, sharedMatch.index) || sharedMatch.index < from) continue;
    markers.push({ start: sharedMatch.index, contentEnd: sharedMatch.index + sharedMatch[0].length });
  }
  for (const pattern of DECK_MARKER_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    let match;
    while ((match = re.exec(source))) {
      if (insideQuotes(source, match.index)) continue;
      if (match.index < from) continue;
      markers.push({ start: match.index, contentEnd: match.index + match[0].length });
    }
  }
  markers.sort((left, right) => left.start - right.start || right.contentEnd - left.contentEnd);
  const kept = [];
  for (const marker of markers) {
    if (kept.length && marker.start < kept[kept.length - 1].contentEnd) continue;
    kept.push(marker);
  }
  return kept;
}

function cleanSegment(slice) {
  let offset = 0;
  const skip = (pattern) => {
    const match = pattern.exec(slice.slice(offset));
    if (match && match.index === 0) offset += match[0].length;
  };
  skip(/^[\s,;:.\-]+/);
  skip(/^(?:and|plus|also)\b\s*/i);
  skip(/^(?:deck|list)\s*(?:#\s*)?(?:\d+|one|two|three|four|five|six)\b\s*[:.)-]?\s*/i);
  skip(/^(?:(?:the\s+)?(?:first|second|third|fourth|fifth|sixth)\s+(?:deck|list))\b\s*[:.)-]?\s*/i);
  skip(/^(?:another|a\s+second|a\s+third|a\s+fourth|one\s+more)\s+(?:commander\s+)?/i);
  skip(/^(?:the\s+other|the\s+second|one)\s+(?=(?:around|with|for|built|led|using|commander)\b)/i);
  skip(/^deck\s+(?=(?:around|with|for|built|led|using|commander)\b)/i);
  let text = slice.slice(offset);
  text = text.replace(/[\s,;:.\-]+$/g, '');
  return { text, offset };
}

function maskSource(source, spans) {
  if (!spans.length) return source;
  const characters = source.split('');
  for (const span of spans) {
    for (let index = span.start; index < span.end; index += 1) characters[index] = ' ';
  }
  return characters.join('');
}

function detectAllocation(source) {
  const found = [];
  for (const entry of ALLOCATION_PHRASES) {
    const re = new RegExp(entry.pattern.source, entry.pattern.flags);
    let match;
    while ((match = re.exec(source))) {
      if (insideQuotes(source, match.index)) continue;
      found.push({
        value: entry.value,
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
      });
    }
  }
  found.sort((left, right) => left.start - right.start || right.end - left.end);
  const kept = [];
  for (const span of found) {
    if (kept.some((entry) => span.start < entry.end && span.end > entry.start)) continue;
    kept.push(span);
  }
  return kept;
}

function shiftSpan(span, offset, source, seen) {
  if (!span || typeof span.start !== 'number' || seen.has(span)) return;
  seen.add(span);
  span.start += offset;
  span.end += offset;
  span.text = source.slice(span.start, span.end);
}

function shiftParsedSpans(parsed, offset, source) {
  const seen = new WeakSet();
  parsed.text = source;
  for (const question of parsed.questions) {
    shiftSpan(question.span, offset, source, seen);
    for (const edit of question.amountEdits ?? []) shiftSpan(edit, offset, source, seen);
  }
  for (const span of parsed.unparsed) shiftSpan(span, offset, source, seen);
  for (const span of parsed.recognized) shiftSpan(span, offset, source, seen);
  for (const key of Object.keys(parsed.field_spans)) shiftSpan(parsed.field_spans[key], offset, source, seen);
  if (parsed.colour_span) shiftSpan(parsed.colour_span, offset, source, seen);
  if (parsed.fast_win_span) shiftSpan(parsed.fast_win_span, offset, source, seen);
  return parsed;
}

function splitDeckSegments(source, countInfo) {
  const from = countInfo ? countInfo.end : 0;
  const markers = findDeckMarkers(source, from, Boolean(countInfo));
  let cursor = from;
  const ranges = [];
  for (const marker of markers) {
    if (marker.start > cursor) ranges.push({ start: cursor, end: marker.start });
    cursor = Math.max(cursor, marker.contentEnd);
  }
  if (cursor < source.length) ranges.push({ start: cursor, end: source.length });
  return {
    hasMarkers: markers.length > 0,
    segments: ranges.map((range) => {
      const cleaned = cleanSegment(source.slice(range.start, range.end));
      return { start: range.start, end: range.end, text: cleaned.text, offset: range.start + cleaned.offset };
    }).filter((segment) => segment.text),
  };
}

function sharedScopeIn(text) {
  const match = SHARED_SCOPE_PATTERN.exec(text);
  if (!match) return null;
  if (/\b(?:around|commander|commanders|led\s+by|headed\s+by|built\s+around)\b/i.test(text)) return null;
  return { start: match.index, end: match.index + match[0].length };
}

function readConstraintPath(value, pathName) {
  let target = value;
  for (const part of pathName.split('.')) {
    if (target == null) return undefined;
    target = target[part];
  }
  return target;
}

function constraintIsSet(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.values(value).some(constraintIsSet);
  return true;
}

function applySharedConstraints(deck, shared, sharedSpan) {
  for (const pathName of SHARED_CONSTRAINT_PATHS) {
    const sharedValue = readConstraintPath(shared, pathName);
    if (!constraintIsSet(sharedValue)) continue;
    const current = readConstraintPath(deck.parsed, pathName);
    if (pathName === 'noGos' || pathName === 'themes.preferred' || pathName === 'themes.avoid') {
      const target = current ?? [];
      const merged = [...target];
      for (const entry of sharedValue) {
        if (!merged.some((existing) => sameValue(existing, entry))) merged.push(entry);
      }
      if (pathName === 'noGos') deck.parsed.noGos = merged;
      else {
        const field = pathName.split('.')[1];
        deck.parsed.themes[field] = merged;
      }
      recordSharedSpan(deck, pathName, sharedSpan);
      continue;
    }
    if (pathName === 'pool') {
      if (deck.parsed.pool != null && !sameValue(deck.parsed.pool, sharedValue)) {
        deck.questions.push({
          code: 'conflicting-request',
          message: `A shared pool and this deck's own pool disagree. Which pool should this deck use?`,
          ...(sharedSpan ? { span: { ...sharedSpan } } : {}),
        });
        continue;
      }
      deck.parsed.pool = { ...sharedValue };
      recordSharedSpan(deck, pathName, sharedSpan);
      continue;
    }
    if (constraintIsSet(current)) {
      if (!sameValue(current, sharedValue)) {
        deck.questions.push({
          code: 'conflicting-request',
          message: `A shared ${pathName} conflicts with this deck's own value. Which should this deck use?`,
          ...(sharedSpan ? { span: { ...sharedSpan } } : {}),
        });
      }
      continue;
    }
    const parts = pathName.split('.');
    let target = deck.parsed;
    for (const part of parts.slice(0, -1)) {
      target[part] = target[part] ?? {};
      target = target[part];
    }
    target[parts[parts.length - 1]] = sharedValue;
    recordSharedSpan(deck, pathName, sharedSpan);
  }
  if (shared.buys && shared.pool == null && deck.parsed.pool?.kind === 'csv') {
    deck.questions.push({
      code: 'conflicting-request',
      message: 'A shared buying phrase names no collection for this deck; put the buying wording in this deck clause or name the shared collection.',
      ...(sharedSpan ? { span: { ...sharedSpan } } : {}),
    });
  }
}

function recordSharedSpan(deck, pathName, span) {
  if (span) deck.field_spans[pathName] = { ...span };
}

function aggregateDeckQuestions(decks) {
  const questions = [];
  const unparsed = [];
  for (const deck of decks) {
    for (const question of deck.questions) {
      questions.push({ ...question, deck: deck.index, ...(question.span ? { span: { ...question.span } } : {}) });
    }
    for (const span of deck.unparsed) unparsed.push({ ...span, deck: deck.index });
  }
  return { questions, unparsed };
}

export function parseDeckRequestText(text, { cards = [], openDeck = false } = {}) {
  const source = String(text ?? '');
  const countInfo = findDeckCount(source);
  const allocationSpans = detectAllocation(source);
  const markerProbe = findDeckMarkers(source, countInfo ? countInfo.end : 0, Boolean(countInfo));
  if (!countInfo && markerProbe.length === 0) return parseSingleDeckText(source, { cards, openDeck });

  const masked = maskSource(source, allocationSpans);
  const split = splitDeckSegments(masked, countInfo);
  const allocation = {
    value: allocationSpans.some((span) => span.value === 'ambiguous')
      ? null
      : allocationSpans.some((span) => span.value === 'shared') ? 'shared' : 'exclusive',
  };
  const questions = [];
  const recognized = allocationSpans.map((span) => ({ kind: 'allocation', ...span }));
  if (allocationSpans.some((span) => span.value === 'ambiguous')
    || (allocationSpans.some((span) => span.value === 'shared') && allocationSpans.some((span) => span.value === 'exclusive'))) {
    allocation.value = null;
    const span = allocationSpans.find((entry) => entry.value === 'ambiguous')
      ?? allocationSpans.find((entry) => entry.value === 'shared');
    questions.push({
      code: 'ambiguous-sharing',
      message: 'Do the decks share physical card copies, or does each deck get its own copies? Say "shared cards" or "no shared cards".',
      ...(span ? { span: { ...span } } : {}),
    });
  }

  const deckInputs = [];
  const sharedParses = [];
  for (const segment of split.segments) {
    const scope = sharedScopeIn(segment.text);
    if (scope) {
      const rawRest = segment.text.slice(scope.end);
      const leading = rawRest.match(/^\s*/)?.[0].length ?? 0;
      const rest = rawRest.trim();
      const parsed = shiftParsedSpans(
        parseSingleDeckText(rest, { cards, openDeck, multiDeck: true }),
        segment.offset + scope.end + leading,
        source,
      );
      sharedParses.push({
        parsed,
        span: {
          start: segment.offset + scope.start,
          end: segment.offset + scope.end,
          text: source.slice(segment.offset + scope.start, segment.offset + scope.end),
        },
      });
      recognized.push({ kind: 'shared-scope', ...sharedParses[sharedParses.length - 1].span });
      continue;
    }
    const parsed = shiftParsedSpans(parseSingleDeckText(segment.text, { cards, openDeck, multiDeck: true }), segment.offset, source);
    segment.result = parsed;
    const hasCommander = parsed.parsed.commanders.length > 0;
    const hasConstraint = SHARED_CONSTRAINT_PATHS.some((pathName) => constraintIsSet(readConstraintPath(parsed.parsed, pathName)))
      || constraintIsSet(parsed.parsed.socialPolicy)
      || constraintIsSet(parsed.parsed.complexity)
      || constraintIsSet(parsed.parsed.keep)
      || constraintIsSet(parsed.parsed.fun)
      || constraintIsSet(parsed.parsed.suggest?.candidates)
      || parsed.parsed.suggest?.limit != null
      || parsed.parsed.seed != null;
    // A clause with constraints but no commander is a shared statement such as
    // "from my collection" or "both decks at bracket 3", not a silent deck 1.
    if (!hasCommander && parsed.parsed.deck == null && hasConstraint) {
      sharedParses.push({
        parsed,
        span: { start: segment.start, end: segment.end, text: source.slice(segment.start, segment.end) },
      });
      recognized.push({ kind: 'shared-constraints', start: segment.start, end: segment.end, text: source.slice(segment.start, segment.end) });
      continue;
    }
    deckInputs.push(segment);
  }

  const expectedCount = countInfo?.count ?? Math.max(1, deckInputs.length);
  const sharedParsed = sharedParses.length ? parseSingleDeckText('', { cards, openDeck, multiDeck: true }) : null;
  if (sharedParsed) {
    if (sharedParses.some((entry) => entry.parsed.parsed.buys === true)) {
      Object.defineProperty(sharedParsed.parsed, 'buys', { value: true, enumerable: false, configurable: true, writable: true });
    }
    for (const entry of sharedParses) {
      for (const pathName of SHARED_CONSTRAINT_PATHS) {
        const value = readConstraintPath(entry.parsed.parsed, pathName);
        if (constraintIsSet(value)) {
          const parts = pathName.split('.');
          let target = sharedParsed.parsed;
          for (const part of parts.slice(0, -1)) {
            target[part] = target[part] ?? {};
            target = target[part];
          }
          target[parts[parts.length - 1]] = value;
        }
      }
    }
  }

  const sharedIntent = countInfo ? 'build'
    : deckInputs.map((segment) => segment.result?.parsed.intent).find(Boolean) ?? null;

  const decks = [];
  const buildDeck = (segment, index) => {
    const result = segment?.result
      ?? (segment
        ? shiftParsedSpans(parseSingleDeckText(segment.text, { cards, openDeck, multiDeck: true }), segment.offset, source)
        : parseSingleDeckText('', { cards, openDeck, multiDeck: true }));
    const parsed = result.parsed;
    if (parsed.intent == null && sharedIntent) {
      parsed.intent = sharedIntent;
      if (countInfo?.span) result.field_spans.intent = { ...countInfo.span };
    }
    const deck = {
      index,
      segment: segment ? { start: segment.start, end: segment.end } : { start: countInfo?.end ?? source.length, end: countInfo?.end ?? source.length },
      text: source,
      parsed,
      colour_identity: result.colour_identity ?? null,
      colour_span: result.colour_span ? { ...result.colour_span } : null,
      questions: [...result.questions],
      unparsed: [...result.unparsed],
      recognized: [...result.recognized],
      field_spans: result.field_spans,
    };
    if (sharedParsed) applySharedConstraints(deck, sharedParsed.parsed, sharedParses[0]?.span ?? null);
    if (deck.parsed.intent == null) {
      deck.questions.push({
        code: 'missing-intent',
        message: `Deck ${index}: what should I do: build a new deck, fill out a partial list, or suggest improvements?`,
      });
    } else if (deck.parsed.commanders.length === 0 && deck.parsed.intent === 'build' && deck.parsed.deck !== 'open') {
      deck.questions.push({
        code: 'missing-commander',
        message: `Deck ${index} needs its own commander. Name one, for example "around \\"Exact Card Name\\"".`,
        ...(segment ? { span: { start: segment.start, end: segment.end, text: source.slice(segment.start, segment.end) } } : {}),
      });
    }
    deck.complete = deck.questions.length === 0 && deck.unparsed.length === 0;
    decks.push(deck);
  };
  for (const segment of deckInputs) buildDeck(segment, decks.length + 1);
  for (let index = decks.length + 1; index <= expectedCount; index += 1) buildDeck(null, index);

  if (deckInputs.length > expectedCount) {
    questions.push({
      code: 'multi-deck-count',
      message: `You asked for ${expectedCount} decks but described ${deckInputs.length}. Which ones should I use?`,
      ...(countInfo?.span ? { span: { ...countInfo.span, text: source.slice(countInfo.span.start, countInfo.span.end) } } : {}),
    });
  }

  const aggregated = aggregateDeckQuestions(decks);
  questions.push(...aggregated.questions);
  const unparsed = aggregated.unparsed;
  const complete = questions.length === 0 && unparsed.length === 0;
  return {
    text: source,
    multi: true,
    count: expectedCount,
    described: deckInputs.length,
    allocation: allocation.value,
    allocation_spans: allocationSpans,
    decks,
    parsed: null,
    questions,
    unparsed,
    recognized,
    field_spans: {},
    colour_identity: null,
    colour_span: null,
    fast_win_turn: null,
    fast_win_span: null,
    complete,
  };
}

// --- Merge and validate -----------------------------------------------------

const ATOMIC_PATHS = new Set([
  'intent', 'format', 'commanders', 'deck', 'owned', 'bracket', 'seed',
  'roles', 'playbooks', 'plan', 'themes.plan',
]);

function mergeValue(base, patch, pathName, textSpans, questions) {
  if (isUnspecified(patch)) return base;
  if (isUnspecified(base) || (pathName === 'pool.kind' && base === 'not-requested')
    || (pathName.startsWith('socialPolicy.') && base === 'neutral')) return patch;
  if (ATOMIC_PATHS.has(pathName)) {
    const equal = pathName === 'commanders' && Array.isArray(base) && Array.isArray(patch)
      ? sameValue(base.map(normalizeName).sort(), patch.map(normalizeName).sort())
      : sameValue(base, patch);
    if (!equal) {
      questions.push({
        code: 'conflicting-request',
        message: `The text and context disagree about ${pathName}. Which should I use?`,
        ...(textSpans[pathName] ? { span: textSpans[pathName] } : {}),
      });
    }
    return base;
  }
  if (Array.isArray(base) && Array.isArray(patch)) {
    const merged = [...base];
    for (const entry of patch) {
      if (!merged.some((existing) => sameValue(existing, entry))) merged.push(entry);
    }
    return merged;
  }
  if (isPlainObject(base) && isPlainObject(patch)) {
    const merged = { ...base };
    const keys = new Set([...Object.keys(base), ...Object.keys(patch)]);
    for (const key of keys) {
      merged[key] = mergeValue(base[key], patch[key], pathName ? `${pathName}.${key}` : key, textSpans, questions);
    }
    return merged;
  }
  if (!sameValue(base, patch)) {
    questions.push({
      code: 'conflicting-request',
      message: `The text and context disagree about ${pathName}. Which should I use?`,
      ...(textSpans[pathName] ? { span: textSpans[pathName] } : {}),
    });
  }
  return base;
}

function mergeRequests(context, textRequest, textSpans) {
  const questions = [];
  const base = isPlainObject(context) ? { ...context } : {};
  if (isPlainObject(base.pool)) base.pool = { ...base.pool };
  let patch = isPlainObject(textRequest) ? { ...textRequest } : textRequest;
  const buys = textRequest?.buys === true;
  if (isPlainObject(patch?.pool)) patch.pool = { ...patch.pool };
  if (base.pool?.kind === 'csv-plus-buys' && patch?.pool?.kind === 'csv') patch.pool.kind = 'csv-plus-buys';
  if (base.pool?.kind === 'csv' && buys) {
    base.pool.kind = 'csv-plus-buys';
    if (patch?.pool?.kind === 'csv') patch.pool.kind = 'csv-plus-buys';
  }
  const merged = mergeValue(base, patch, '', textSpans, questions);
  return { request: merged, questions };
}

function statusForCode(code) {
  if (!code) return 'invalid';
  if (code.startsWith('missing-') || code.startsWith('unknown-') || code.startsWith('ambiguous-')
    || code.startsWith('conflicting-') || code.startsWith('unsupported-') || code === 'social-exclusion-conflict'
    || code === 'too-many-commanders' || code === 'unclosed-quote') return 'needs-clarification';
  return 'invalid';
}

// #944: P30's vague asks never reached the AGENTS.md intake. Once a build ask is
// already stopping for clarification, name only the intake fields it did not
// resolve, each with the documented default. A supplied field is never asked
// again and nothing is defaulted silently.
function intakeQuestions(request, { commanderChoice = false, feelResolved = false } = {}) {
  const questions = [];
  const commanders = Array.isArray(request?.commanders) ? request.commanders : [];
  if (commanders.length === 0) {
    questions.push(commanderChoice
      ? {
        code: 'commander-choice',
        message: 'Pick a commander: run node kit.mjs commanders to rank legal commanders, then name one with around "Exact Card Name". Nothing was built yet.',
        options: ['node kit.mjs commanders', 'name a commander'],
      }
      : {
        code: 'intake-commander',
        message: 'Commander: name one, or say "pick for me" to start from the kit\'s commander ranking (node kit.mjs commanders).',
      });
  }
  const poolKind = request?.pool?.kind;
  if (!poolKind || poolKind === 'not-requested') {
    questions.push({ code: 'intake-pool', message: 'Card pool: your collection CSV, or "with any cards" (default: any card).' });
  }
  if (request?.bracket == null) {
    questions.push({ code: 'intake-bracket', message: 'Bracket 1-5, from exhibition to cEDH (default: 3, the usual game night).' });
  }
  if (request?.budget?.maxPerCard == null && request?.budget?.maxTotal == null) {
    questions.push({ code: 'intake-budget', message: 'Budget per card or total for cards you don\'t own (default: no limit, show prices).' });
  }
  if (!feelResolved) {
    questions.push({ code: 'intake-feel', message: 'Feel: how you want to win, or "surprise me" (default: surprise me).' });
  }
  if (!(Array.isArray(request?.noGos) && request.noGos.length > 0)) {
    questions.push({ code: 'intake-no-gos', message: 'Table no-gos: mass land denial, extra turns, two-card combos, Game Changers, tutors or stax (default: none).' });
  }
  return questions;
}

function contextKeyCheck(context) {
  if (context == null) return;
  if (!isPlainObject(context)) throw requestError('invalid-request', 'context must be a JSON object');
  knownKeys(context, DECK_REQUEST_KEYS, 'context');
}

// #945: P9's ask could not see that a required card was banned or priced above
// the whole-deck budget until after a long build. Check only known cache facts:
// an absent legality or price stays unknown, and an unknown price never becomes
// an inferred budget contradiction.
function requiredCardQuestions(request, cards) {
  const keep = Array.isArray(request?.keep) ? request.keep : [];
  if (!keep.length) return [];
  const byName = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    if (card && typeof card.name === 'string') byName.set(normalizeName(card.name), card);
  }
  const maxTotal = request?.budget?.maxTotal;
  const questions = [];
  for (const name of keep) {
    const card = byName.get(normalizeName(name));
    if (!card) continue;
    const legality = card.legalities?.commander;
    if (legality === 'banned' || legality === 'not_legal') {
      questions.push({
        code: 'conflicting-request',
        message: `You asked to keep ${card.name}, but it is ${legality.replace('_', ' ')} in Commander. Which should win: the card or Commander legality?`,
      });
      continue;
    }
    // #945 review: with a collection pool, owned copies are free and ownership is
    // resolved by the build, so a catalog price is not a known budget conflict here.
    if (request?.pool?.kind === 'csv' || request?.pool?.kind === 'csv-plus-buys') continue;
    if (maxTotal == null) continue;
    const rawPrice = card.prices?.usd;
    const price = rawPrice == null || rawPrice === '' ? null : Number(rawPrice);
    if (price == null || !Number.isFinite(price) || price <= 0) {
      questions.push({
        code: 'unknown-price',
        message: `You asked to keep ${card.name}, but its price is unknown, so I can't compare it with your whole-deck budget of ${formatPrice(maxTotal)}. Keep it and leave the budget check unknown, or drop it?`,
        options: ['keep it; budget check stays unknown', 'drop it'],
      });
      continue;
    }
    if (price > maxTotal) {
      questions.push({
        code: 'conflicting-request',
        message: `You asked to keep ${card.name}, but its price ${formatPrice(price)} is above your whole-deck budget ${formatPrice(maxTotal)}. Which should win: the card or the budget?`,
      });
    }
  }
  return questions;
}

function parseMultiDeckRequest(parsed, { context = null, contextFile = null, cards = [] } = {}) {
  const questions = [...parsed.questions];
  const unparsed = [...parsed.unparsed];
  const decks = parsed.decks.map((deck) => {
    const extra = [];
    const colourConflict = colourConflictQuestion(
      deck.parsed.commanders,
      deck.colour_identity,
      deck.colour_span,
      parsed.text,
      cards,
    );
    if (colourConflict) extra.push(colourConflict);
    let request = null;
    if (deck.questions.length === 0 && deck.unparsed.length === 0 && extra.length === 0) {
      try {
        const merged = mergeRequests({}, deck.parsed, deck.field_spans);
        if (merged.questions.length) extra.push(...merged.questions);
        else request = normalizeDeckRequest(merged.request);
      } catch (error) {
        const code = error.code ?? 'invalid-request';
        const message = code === 'missing-pool-path'
          ? `Deck ${deck.index}: which collection CSV should I use? Put the path in quotes, or say "with any cards".`
          : `Deck ${deck.index}: ${error.message}`;
        extra.push({ code, message });
      }
    }
    for (const question of extra) {
      questions.push({
        ...question,
        deck: deck.index,
        ...(question.span ? { span: { ...question.span } } : {}),
      });
    }
    return {
      ...deck,
      questions: [...deck.questions, ...extra],
      request,
      valid: request != null,
    };
  });
  if (context != null) {
    questions.push({
      code: 'multi-deck-context',
      message: 'A context file applies to one request. Put the shared fields in each deck clause, or run the decks one at a time.',
    });
  }
  const requests = decks.map((deck) => deck.request).filter(Boolean);
  if (decks.every((deck) => deck.valid)) {
    questions.push({
      code: 'multi-deck-split',
      message: `This ask describes ${decks.length} decks. I parsed ${requests.length} separate request${requests.length === 1 ? '' : 's'}; ask runs one request per call, so nothing ran. Build them one at a time.`,
    });
  }
  return {
    schema_version: DECK_REQUEST_SCHEMA_VERSION,
    valid: false,
    status: 'needs-clarification',
    multi: true,
    text: parsed.text,
    context_file: contextFile,
    count: parsed.count,
    allocation: parsed.allocation,
    requests,
    decks,
    request: null,
    partial_request: null,
    questions,
    unparsed,
    recognized: parsed.recognized,
    fields: parsed.field_spans,
    colour_identity: null,
    colour_span: null,
  };
}

export function parseDeckRequest(text, { cards = [], context = null, contextFile = null, openDeck = false } = {}) {
  const parsed = parseDeckRequestText(text, { cards, openDeck });
  if (parsed.multi) return parseMultiDeckRequest(parsed, { context, contextFile, cards });
  const questions = [...parsed.questions];
  const unparsed = [...parsed.unparsed];
  try {
    contextKeyCheck(context);
  } catch (error) {
    return {
      schema_version: DECK_REQUEST_SCHEMA_VERSION,
      valid: false,
      status: statusForCode(error.code),
      text: parsed.text,
      context_file: contextFile,
      request: null,
      partial_request: null,
      questions: [{ code: error.code ?? 'invalid-request', message: error.message }],
      unparsed,
      recognized: parsed.recognized,
      fields: parsed.field_spans,
      colour_identity: parsed.colour_identity ?? null,
      colour_span: parsed.colour_span ?? null,
    };
  }
  const merged = mergeRequests(context ?? {}, parsed.parsed, parsed.field_spans);
  for (const question of merged.questions) {
    if (question.span && question.span.text == null) {
      question.span.text = parsed.text.slice(question.span.start, question.span.end);
    }
  }
  questions.push(...merged.questions);
  const colourConflict = colourConflictQuestion(
    merged.request.commanders,
    parsed.colour_identity,
    parsed.colour_span,
    parsed.text,
    cards,
  );
  if (colourConflict) questions.push(colourConflict);
  questions.push(...requiredCardQuestions(merged.request, cards));
  const requestedBracket = merged.request.bracket;
  if ([1, 2].includes(requestedBracket) && parsed.fast_win_turn != null && parsed.fast_win_turn <= BRACKET_FAST_WIN_TURN) {
    questions.push({
      code: 'bracket-evidence-conflict',
      message: `bracket ${requestedBracket} expects ${requestedBracket === 1 ? '9+' : '8+'} turn games; a turn-${parsed.fast_win_turn} win asks for a faster game (fast-win threshold: turn ${BRACKET_FAST_WIN_TURN} or earlier). Should I keep bracket ${requestedBracket} or raise it?`,
      ...(parsed.fast_win_span ? { span: { ...parsed.fast_win_span, text: parsed.text.slice(parsed.fast_win_span.start, parsed.fast_win_span.end) } } : {}),
    });
  }
  if (merged.request.intent == null && !questions.some((question) => question.code === 'unclosed-quote')) {
    questions.push({ code: 'missing-intent', message: 'What do you want me to do: build a new deck, fill out a partial list, or suggest improvements?' });
  }
  if (parsed.commander_choice && merged.request.commanders?.length) {
    questions.push({
      code: 'conflicting-request',
      message: `The request names ${merged.request.commanders.join(' + ')} and also asks me to pick a commander. Which should I use?`,
    });
  }
  const buildMissingCommander = merged.request.intent === 'build' && !merged.request.commanders?.length && merged.request.deck !== 'open';
  if (buildMissingCommander && parsed.commander_choice !== true) {
    questions.push({
      code: 'missing-commander',
      message: 'Build needs at least one commander. Name one with around "Exact Card Name", or say "pick for me".',
    });
  }
  const intakeApplies = merged.request.intent == null || merged.request.intent === 'build';
  const choiceMissing = parsed.commander_choice === true && !merged.request.commanders?.length;
  if (intakeApplies && (questions.length || unparsed.length || choiceMissing || buildMissingCommander)
    && !questions.some((question) => question.code === 'unclosed-quote')) {
    questions.push(...intakeQuestions(merged.request, {
      commanderChoice: parsed.commander_choice === true,
      feelResolved: Boolean(parsed.field_spans.fun || context?.fun != null),
    }));
  }
  if (questions.length || unparsed.length) {
    return {
      schema_version: DECK_REQUEST_SCHEMA_VERSION,
      valid: false,
      status: 'needs-clarification',
      text: parsed.text,
      context_file: contextFile,
      request: null,
      partial_request: merged.request,
      questions,
      unparsed,
      recognized: parsed.recognized,
      fields: parsed.field_spans,
      colour_identity: parsed.colour_identity ?? null,
      colour_span: parsed.colour_span ?? null,
    };
  }
  try {
    const request = normalizeDeckRequest(merged.request);
    return {
      schema_version: DECK_REQUEST_SCHEMA_VERSION,
      valid: true,
      status: 'ready',
      text: parsed.text,
      context_file: contextFile,
      request,
      partial_request: null,
      questions: [],
      unparsed: [],
      recognized: parsed.recognized,
      fields: parsed.field_spans,
      colour_identity: parsed.colour_identity ?? null,
      colour_span: parsed.colour_span ?? null,
    };
  } catch (error) {
    const code = error.code ?? 'invalid-request';
    const message = code === 'missing-pool-path'
      ? 'Which collection CSV should I use? Put the path in quotes, or say "with any cards".'
      : error.message;
    const span = code === 'missing-pool-path' ? parsed.field_spans.pool
      : code === 'missing-deck' ? parsed.field_spans.deck
        : null;
    return {
      schema_version: DECK_REQUEST_SCHEMA_VERSION,
      valid: false,
      status: statusForCode(code),
      text: parsed.text,
      context_file: contextFile,
      request: null,
      partial_request: merged.request,
      questions: [{ code, message, ...(span ? { span: { ...span, text: parsed.text.slice(span.start, span.end) } } : {}) }],
      unparsed,
      recognized: parsed.recognized,
      fields: parsed.field_spans,
      colour_identity: parsed.colour_identity ?? null,
      colour_span: parsed.colour_span ?? null,
    };
  }
}
