import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './forge-receipts.mjs';
import { DATA_DIR, normalizeName, requestHeaders } from './util.mjs';

export const COMBO_ENDPOINT = 'https://backend.commanderspellbook.com/find-my-combos';
export const BRACKET_ENDPOINT = 'https://backend.commanderspellbook.com/estimate-bracket';
export const COMBO_CREDIT = 'Combo data: Commander Spellbook (https://commanderspellbook.com)';
export const SPELLBOOK_CACHE_FILE = 'spellbook-brackets.json';
export const SPELLBOOK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SPELLBOOK_CACHE_LIMIT = 200;
export const SPELLBOOK_BRACKET_SOURCE = 'Commander Spellbook estimate-bracket';

const BRACKET_BY_TAG = { R: 4, S: 3, P: 3, O: 2, C: 2, E: 1, B: null };

export function bracketForTag(tag) {
  return Object.prototype.hasOwnProperty.call(BRACKET_BY_TAG, tag) ? BRACKET_BY_TAG[tag] : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One immediate retry (two attempts by default) turns a single dropped request
// or timeout into a checked result instead of an unknown.
async function withRetry(request, { attempts = 2, retryDelayMs = 0 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      lastError = error;
      if (attempt < attempts && retryDelayMs > 0) await sleep(retryDelayMs);
    }
  }
  throw lastError;
}

function isComboResult(result) {
  return result != null
    && typeof result === 'object'
    && typeof result.identity === 'string'
    && Array.isArray(result.included)
    && Array.isArray(result.almostIncluded);
}

function isBracketResult(result) {
  return result != null
    && typeof result === 'object'
    && (result.tag === null || typeof result.tag === 'string')
    && Array.isArray(result.combos);
}

// `combos` and `analyze` share spellbook-brackets.json. The cache is used only
// when the caller names a data directory; library calls and tests otherwise stay
// off the kit's real data directory.
function resolveComboCacheDir(dataDir) {
  return dataDir ?? null;
}

function normalizeCombo(combo) {
  const cards = (combo.uses ?? []).map((use) => use.card?.name).filter(Boolean);
  const requires = Array.isArray(combo.requires) ? combo.requires.length : 0;
  const prerequisites = [combo.notablePrerequisites, combo.easyPrerequisites]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim());
  return {
    id: combo.id ?? null,
    cards,
    count: cards.length + requires,
    features: (combo.produces ?? []).map((entry) => entry.feature?.name).filter(Boolean),
    bracketTag: combo.bracketTag ?? null,
    manaNeeded: combo.manaNeeded ?? null,
    requires,
    prerequisites,
    description: combo.description ?? null,
  };
}

async function readJsonReply(response) {
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`Commander Spellbook request failed: reply was not valid JSON (${error.message})`);
  }
}

// find-my-combos answers {results: {identity, included, almostIncluded}} (older
// replies put those fields at the top level). A reply without them is not a
// checked deck with zero combos; it is an unknown result.
function readComboResult(body) {
  const result = body?.results ?? body;
  if (
    result == null ||
    typeof result !== 'object' ||
    typeof result.identity !== 'string' ||
    !Array.isArray(result.included) ||
    !Array.isArray(result.almostIncluded)
  ) {
    throw new Error(
      'Commander Spellbook request failed: reply is missing results.identity, results.included or results.almostIncluded',
    );
  }
  return result;
}

async function comboRequest(main, commanders, timeoutMs) {
  return fetch(COMBO_ENDPOINT, {
    method: 'POST',
    headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      main: main.map((card) => ({ card })),
      commanders: commanders.map((card) => ({ card })),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function findCombos(mainNames, commanderNames = [], { timeoutMs = 15000, attempts = 2, retryDelayMs = 0 } = {}) {
  const main = [...new Set(mainNames)];
  const commanders = [...new Set(commanderNames)];
  if (!main.length && !commanders.length) {
    return { identity: '', included: [], almostIncluded: [] };
  }
  const result = await withRetry(async () => {
    let response;
    try {
      response = await comboRequest(main, commanders, timeoutMs);
      if (response.status === 429) {
        await sleep(retryAfterMs(response));
        response = await comboRequest(main, commanders, timeoutMs);
      }
    } catch (error) {
      throw new Error(`Commander Spellbook request failed: ${error.message}`);
    }
    if (!response.ok) throw new Error(`Commander Spellbook request failed (HTTP ${response.status})`);
    return readComboResult(await readJsonReply(response));
  }, { attempts, retryDelayMs });
  return {
    identity: result.identity,
    included: result.included.map(normalizeCombo),
    almostIncluded: result.almostIncluded.map(normalizeCombo),
  };
}

async function fetchDeckCombos(deck, options) {
  const mainNames = deck.main.map((entry) => entry.card.name);
  const commanderNames = deck.commanders.map((entry) => entry.card.name);
  const result = await findCombos(mainNames, commanderNames, options);
  const deckNames = new Set([...mainNames, ...commanderNames].map(normalizeName));
  const almostIncluded = result.almostIncluded
    .map((combo) => ({
      ...combo,
      missing: combo.cards.filter((name) => !deckNames.has(normalizeName(name))),
    }))
    .filter((combo) => combo.missing.length === 1);
  return { ...result, almostIncluded };
}

// The same deck-hash entry holds both find-my-combos and estimate-bracket
// results, so `combos`, `combos --identity`'s file and `analyze` share one cache.
export async function findDeckCombos(deck, {
  timeoutMs = 15000,
  dataDir = undefined,
  now = Date.now(),
  attempts = 2,
  retryDelayMs = 0,
} = {}) {
  const cacheDir = resolveComboCacheDir(dataDir);
  const file = cacheDir ? path.join(cacheDir, SPELLBOOK_CACHE_FILE) : null;
  const hash = spellbookDeckHash(deck);
  let cache = null;
  let entry = {};
  if (file) {
    cache = await readSpellbookCache(file);
    entry = cacheEntry(cache.entries, hash);
    const cached = entry.find_my_combos;
    if (cached?.result && isComboResult(cached.result) && now - entryTime(cached) < SPELLBOOK_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const result = await fetchDeckCombos(deck, { timeoutMs, attempts, retryDelayMs });
  if (file) {
    cache.entries[hash] = {
      ...entry,
      find_my_combos: { fetched_at: new Date(now).toISOString(), result },
    };
    await writeSpellbookCache(file, cache.entries);
  }
  return result;
}

export function addComboTiming(result, deck, sim) {
  const cards = new Map([...deck.main, ...deck.commanders].map(({ card }) => [normalizeName(card.name), card]));
  const timing = (combo) => {
    const pieces = combo.cards.map((name) => cards.get(normalizeName(name)));
    const values = pieces.map((card) => card?.cmc);
    const manaValue = values.length && values.every((value) => typeof value === 'number' && Number.isFinite(value))
      ? values.reduce((sum, value) => sum + value, 0) : null;
    // #955: the card mana values are only the casting cost. X costs, activation
    // or other additional mana, and Spellbook prerequisites are not modelled, so
    // this goldfish turn stays unknown instead of voting early.
    const timingUnknowns = [];
    if (pieces.some((card) => /\{X\}/i.test(card?.mana_cost ?? ''))) timingUnknowns.push('X cost');
    if (/\bactivate\b/i.test(combo.description ?? '')) timingUnknowns.push('activation');
    if ((combo.requires ?? 0) > 0 || (combo.prerequisites?.length ?? 0) > 0) timingUnknowns.push('prerequisite');
    const limited = [...new Set(timingUnknowns)];
    const turns = sim?.status === 'known' && sim.manaAvailable
      ? Object.entries(sim.manaAvailable).filter(([, mana]) => mana?.median != null) : [];
    const affordable = manaValue == null || limited.length ? null : turns.find(([, mana]) => mana.median >= manaValue)?.[0];
    // A known sim that never reaches the cost means the combo is later than its horizon, not unknown.
    const turn = manaValue == null || limited.length || !turns.length ? null
      : affordable != null ? Number(affordable) : `after turn ${turns.at(-1)[0]}`;
    return { ...combo, manaValue, estimatedTurn: turn, ...(limited.length ? { timingUnknowns: limited } : {}) };
  };
  return { ...result, included: result.included.map(timing), almostIncluded: result.almostIncluded.map(timing) };
}

function estimateRequest(deck) {
  const entries = (list) => list.map((entry) => ({ card: entry.card.name, quantity: entry.quantity ?? entry.count ?? 1 }));
  return { main: entries(deck.main), commanders: entries(deck.commanders) };
}

function retryAfterMs(response) {
  const seconds = Number(response.headers?.get?.('retry-after'));
  const bounded = Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 10) : 1;
  return bounded * 1000;
}

async function bracketRequest(deck, timeoutMs) {
  return fetch(BRACKET_ENDPOINT, {
    method: 'POST',
    headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(estimateRequest(deck)),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// One 429 retry, honouring Retry-After up to 10 seconds. Other failures get one
// immediate retry, then throw like findCombos.
export async function estimateBracket(deck, { timeoutMs = 15000, attempts = 2, retryDelayMs = 0 } = {}) {
  return withRetry(async () => {
    let response;
    try {
      response = await bracketRequest(deck, timeoutMs);
      if (response.status === 429) {
        await sleep(retryAfterMs(response));
        response = await bracketRequest(deck, timeoutMs);
      }
    } catch (error) {
      throw new Error(`Commander Spellbook request failed: ${error.message}`);
    }
    if (!response.ok) throw new Error(`Commander Spellbook request failed (HTTP ${response.status})`);
    return normalizeBracketEstimate(await readJsonReply(response));
  }, { attempts, retryDelayMs });
}

function flagNames(entries, key) {
  return (entries ?? []).filter((entry) => entry?.[key] === true).map((entry) => entry.card?.name).filter(Boolean);
}

// API 8.1 (2026-12) sends one entry per rule with card names or combo ids.
// Rules named "unlikely" are not reported as a fact about the deck.
const COMBO_FLAG_BY_RULE = {
  two_card_combo: 'definitelyTwoCard',
  contextual_two_card_combo: 'arguablyTwoCard',
  mass_land_denial: 'massLandDenial',
  infinite_extra_turns: 'extraTurn',
  lock: 'lock',
  skip_turns: 'skipTurns',
  control_all_opponents: 'controlAllOpponents',
  control_some_opponents: 'controlSomeOpponents',
};

function normalizeReasons(body) {
  const names = (...rules) => [...new Set(body.reasons.filter((entry) => rules.includes(entry?.rule))
    .flatMap((entry) => entry.cards ?? []))];
  const combos = new Map();
  for (const { rule, variants } of body.reasons.filter((entry) => Object.hasOwn(COMBO_FLAG_BY_RULE, entry?.rule))) {
    for (const id of variants ?? []) {
      if (!combos.has(id)) {
        combos.set(id, {
          id, cards: [], relevant: true, borderlineRelevant: false, arguablyTwoCard: false, definitelyTwoCard: false,
          speed: null, massLandDenial: false, extraTurn: false, lock: false, skipTurns: false,
          controlAllOpponents: false, controlSomeOpponents: false,
        });
      }
      combos.get(id)[COMBO_FLAG_BY_RULE[rule]] = true;
    }
  }
  return {
    tag: null,
    bracket: body.bracket ?? null,
    combos: [...combos.values()],
    cards: {
      // The reply lists only matches, and leaves out a single extra-turn card,
      // so it never proves that a card was checked and is clear.
      checked: [],
      gameChanger: names('game_changers', 'many_game_changers', 'too_many_game_changers',
        'fast_mana_game_changers', 'too_many_fast_mana_game_changers'),
      massLandDenial: names('mass_land_denial'),
      extraTurn: names('extra_turn_cards'),
      banned: names('banned_cards'),
    },
  };
}

// The new reply names combos by id only; the combo lookup knows their cards.
function nameEstimateCombos(estimate, lookup) {
  const cards = new Map((lookup?.included ?? []).map((combo) => [combo.id, combo.cards]));
  return {
    ...estimate,
    combos: estimate.combos.map((combo) => (combo.cards.length ? combo : { ...combo, cards: cards.get(combo.id) ?? [] })),
  };
}

// Keep only bracket-relevant facts; Scryfall image URIs and card metadata are dropped.
// A 200 reply without the estimate's fields is unknown, not a clean deck: the
// caller turns this error into a reported unknown.
export function normalizeBracketEstimate(body) {
  if (Array.isArray(body?.reasons) && (body.bracket === null || Number.isInteger(body.bracket))) return normalizeReasons(body);
  if (
    body == null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    typeof body.bracketTag !== 'string' ||
    !Array.isArray(body.cards) ||
    !Array.isArray(body.combos)
  ) {
    throw new Error(
      'Commander Spellbook request failed: reply has neither bracket and reasons nor bracketTag, cards and combos',
    );
  }
  const rawCards = body.cards;
  const rawCombos = body.combos;
  const tag = body.bracketTag;
  return {
    tag,
    bracket: bracketForTag(tag),
    combos: rawCombos.map((entry) => {
      const combo = entry?.combo ?? {};
      return {
        id: combo.id ?? null,
        cards: (combo.uses ?? []).map((use) => use.card?.name).filter(Boolean),
        relevant: entry?.relevant === true,
        borderlineRelevant: entry?.borderlineRelevant === true,
        arguablyTwoCard: entry?.arguablyTwoCard === true,
        definitelyTwoCard: entry?.definitelyTwoCard === true,
        speed: typeof entry?.speed === 'number' ? entry.speed : null,
        massLandDenial: entry?.massLandDenial === true,
        extraTurn: entry?.extraTurn === true,
        lock: entry?.lock === true,
        skipTurns: entry?.skipTurns === true,
        controlAllOpponents: entry?.controlAllOpponents === true,
        controlSomeOpponents: entry?.controlSomeOpponents === true,
      };
    }),
    cards: {
      checked: rawCards.filter((entry) => typeof entry?.massLandDenial === 'boolean' && typeof entry.extraTurn === 'boolean')
        .map((entry) => entry.card?.name).filter(Boolean),
      gameChanger: flagNames(rawCards, 'gameChanger'),
      massLandDenial: flagNames(rawCards, 'massLandDenial'),
      extraTurn: flagNames(rawCards, 'extraTurn'),
      banned: flagNames(rawCards, 'banned'),
    },
  };
}

export function spellbookDeckHash(deck) {
  const lines = (entries) => entries.map(
    (entry) => `${normalizeName(entry.card?.name ?? entry.name)}|${entry.quantity ?? entry.count ?? 1}`,
  ).sort();
  // The endpoints distinguish the command zone and main deck. Older keys did not.
  return createHash('sha256').update(JSON.stringify([lines(deck.commanders), lines(deck.main)])).digest('hex');
}

function entryTime(entry) {
  const time = Date.parse(entry?.fetched_at ?? entry?.find_my_combos?.fetched_at ?? '');
  return Number.isFinite(time) ? time : 0;
}

function cacheEntry(entries, key) {
  const entry = entries[key];
  return entry != null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
}

async function writeSpellbookCache(file, entries) {
  const kept = Object.entries(entries)
    .sort(([, left], [, right]) => entryTime(left) - entryTime(right))
    .slice(-SPELLBOOK_CACHE_LIMIT);
  await mkdir(path.dirname(file), { recursive: true });
  await atomicJson(file, { entries: Object.fromEntries(kept) });
}

async function readSpellbookCache(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { entries: {} };
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
      ? { entries: parsed.entries }
      : { entries: {} };
  } catch {
    // A damaged cache is ignored, not fatal: the next successful call rewrites it.
    return { entries: {} };
  }
}

// The file identity a caller can key a cached bracket on. Any refresh write
// changes it; a missing or unreadable file stays "missing" and is never cached.
export async function spellbookCacheIdentity(dataDir) {
  try {
    const info = await stat(path.join(dataDir, SPELLBOOK_CACHE_FILE));
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return 'missing';
  }
}

// Desktop analysis is local. Read the same cache the CLI writes, without a fetch on a miss.
export async function loadCachedDeckSpellbook(deck, dataDir, now = Date.now()) {
  const cache = await readSpellbookCache(path.join(dataDir, SPELLBOOK_CACHE_FILE));
  const estimate = cacheEntry(cache.entries, spellbookDeckHash(deck));
  const lookup = estimate.find_my_combos;
  const fresh = (entry) => {
    const age = now - Date.parse(entry?.fetched_at ?? '');
    return age >= 0 && age < SPELLBOOK_CACHE_TTL_MS;
  };
  const names = (list) => Array.isArray(list) && list.every((name) => typeof name === 'string' && name.trim());
  const deckNames = new Set([...deck.commanders, ...deck.main].map(({ card }) => normalizeName(card.name)));
  const validIncluded = (combo) => names(combo?.cards) && combo.cards.length > 0
    && combo.count === combo.cards.length + (combo.requires ?? 0)
    && combo.cards.every((name) => deckNames.has(normalizeName(name)));
  const validEstimate = (combo) => names(combo?.cards) && ['relevant', 'definitelyTwoCard', 'arguablyTwoCard', 'lock',
    'skipTurns', 'controlSomeOpponents', 'controlAllOpponents', 'massLandDenial', 'extraTurn']
    .every((flag) => typeof combo[flag] === 'boolean');
  const flags = estimate.result?.cards;
  return {
    combos: fresh(lookup) && isComboResult(lookup?.result) && lookup.result.included.every(validIncluded) ? lookup.result : null,
    spellbook: fresh(estimate) && isBracketResult(estimate.result) && estimate.result.combos.every(validEstimate)
      && (flags == null || ['checked', 'massLandDenial', 'extraTurn'].every((flag) => flags[flag] == null || names(flags[flag])))
      ? { ...estimate.result, fetched_at: estimate.fetched_at ?? null }
      : null,
  };
}

// #1326: the desktop app fills the cache the CLI writes. Both endpoints are
// fetched in one bounded pass and written together, so a failure leaves every
// previous entry exactly as it was.
export async function refreshDeckSpellbook(deck, {
  dataDir = DATA_DIR,
  timeoutMs = 10000,
  now = Date.now(),
  attempts = 1,
} = {}) {
  const file = path.join(dataDir, SPELLBOOK_CACHE_FILE);
  const hash = spellbookDeckHash(deck);
  const cache = await readSpellbookCache(file);
  const entry = cacheEntry(cache.entries, hash);
  const combo = entry.find_my_combos;
  const freshCombos = combo?.result && isComboResult(combo.result) && now - entryTime(combo) < SPELLBOOK_CACHE_TTL_MS;
  const freshBracket = entry.result && isBracketResult(entry.result) && now - entryTime(entry) < SPELLBOOK_CACHE_TTL_MS;
  if (freshCombos && freshBracket) return;
  const [combos, bracket] = await Promise.all([
    fetchDeckCombos(deck, { timeoutMs, attempts, retryDelayMs: 0 }),
    estimateBracket(deck, { timeoutMs, attempts, retryDelayMs: 0 }),
  ]);
  const fetchedAt = new Date(now).toISOString();
  cache.entries[hash] = {
    ...entry,
    fetched_at: fetchedAt,
    result: nameEstimateCombos(bracket, combos),
    find_my_combos: { fetched_at: fetchedAt, result: combos },
  };
  await writeSpellbookCache(file, cache.entries);
}

export async function loadSpellbookEstimate(deck, {
  dataDir = DATA_DIR,
  timeoutMs = 15000,
  now = Date.now(),
  attempts = 2,
  retryDelayMs = 0,
} = {}) {
  const file = path.join(dataDir, SPELLBOOK_CACHE_FILE);
  const hash = spellbookDeckHash(deck);
  const cache = await readSpellbookCache(file);
  const entry = cacheEntry(cache.entries, hash);
  if (entry.result && isBracketResult(entry.result) && now - entryTime(entry) < SPELLBOOK_CACHE_TTL_MS) {
    return { ...entry.result, fetched_at: entry.fetched_at ?? null };
  }

  const result = nameEstimateCombos(
    await estimateBracket(deck, { timeoutMs, attempts, retryDelayMs }), entry.find_my_combos?.result,
  );
  const fetchedAt = new Date(now).toISOString();
  cache.entries[hash] = { ...entry, fetched_at: fetchedAt, result };
  await writeSpellbookCache(file, cache.entries);
  return { ...result, fetched_at: fetchedAt };
}

export async function findIdentityCombos(identity, {
  dataDir = DATA_DIR,
  timeoutMs = 15000,
  now = Date.now(),
  limit = 100,
  attempts = 2,
  retryDelayMs = 0,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be between 1 and 1000');
  const colours = identity.toUpperCase();
  if (!/^(C|[WUBRG]+)$/.test(colours) || new Set(colours).size !== colours.length) throw new Error('invalid colour identity');
  const canonical = colours === 'C' ? 'C' : [...'WUBRG'].filter((c) => colours.includes(c)).join('');
  const file = path.join(dataDir, SPELLBOOK_CACHE_FILE);
  const key = `identity:${canonical}:${limit}`;
  const cache = await readSpellbookCache(file);
  const entry = cacheEntry(cache.entries, key);
  if (entry.result && isComboResult(entry.result) && now - entryTime(entry) < SPELLBOOK_CACHE_TTL_MS) return entry.result;
  let url = `https://backend.commanderspellbook.com/variants/?q=${encodeURIComponent(`identity<=${canonical}`)}&limit=100`;
  const combos = [];
  let total = null;
  let truncated = false;
  while (url) {
    const body = await withRetry(async () => {
      let response;
      try {
        response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(timeoutMs) });
        if (response.status === 429) {
          await sleep(retryAfterMs(response));
          response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(timeoutMs) });
        }
      } catch (error) { throw new Error(`Commander Spellbook request failed: ${error.message}`); }
      if (!response.ok) throw new Error(`Commander Spellbook request failed (HTTP ${response.status})`);
      const reply = await readJsonReply(response);
      if (!Array.isArray(reply?.results) || !(reply.next === null || typeof reply.next === 'string') || (reply.next && !reply.results.length)) throw new Error('Commander Spellbook request failed: invalid variants reply');
      return reply;
    }, { attempts, retryDelayMs });
    if (total === null && typeof body.count === 'number' && Number.isFinite(body.count)) total = body.count;
    const remaining = limit - combos.length;
    combos.push(...body.results.slice(0, remaining).map(normalizeCombo));
    truncated = body.results.length > remaining || (combos.length >= limit && (body.next !== null || (total !== null && total > combos.length)));
    url = combos.length >= limit ? null : body.next;
    if (url) {
      const next = new URL(url);
      if (next.origin !== 'https://backend.commanderspellbook.com' || next.pathname !== '/variants/') throw new Error('Commander Spellbook request failed: invalid next page');
      await sleep(1000);
    }
  }
  const result = { identity: canonical, included: combos, almostIncluded: [], total, truncated };
  cache.entries[key] = { ...entry, fetched_at: new Date(now).toISOString(), result };
  await writeSpellbookCache(file, cache.entries);
  return result;
}
