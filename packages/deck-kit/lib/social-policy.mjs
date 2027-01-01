// #38: one validated social policy for table preferences. Preferences are
// ranking evidence only; they never reject a candidate. Only an explicit
// excluded card name is a hard exclusion, and fixed/keep conflicts must fail.
import { readFileSync } from 'node:fs';
import { normalizeName } from './util.mjs';

export const SOCIAL_POLICY_SCHEMA_VERSION = 1;
export const SOCIAL_PREFERENCES = Object.freeze(['neutral', 'avoid', 'prefer']);
export const SALT_FLAGS = Object.freeze(['stax', 'freeInteraction']);

// #45: the five table flags approved on 2026-11-18. A row needs one public
// dated source; the per-card table is advisory text only.
export const SOCIAL_FLAG_SCHEMA_VERSION = 1;
export const SOCIAL_FLAG_RULE_VERSION = 'reviewed-social-flags-1';
export const SOCIAL_FLAGS = Object.freeze(['stax_lock', 'fast_combo', 'long_turn', 'mass_land_denial', 'theft']);
export const REVIEWED_SOCIAL_FLAGS_FILE = new URL('./reviewed-social-flags.json', import.meta.url);
const POLICY_KEYS = new Set([
  'massLandDenial', 'chainedExtraTurns', 'comboTolerance', 'saltFlags', 'excludedCards',
]);
const SALT_KEYS = new Set(SALT_FLAGS);

function policyError(message, code = 'invalid-social-policy') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function preference(value, name) {
  if (value == null) return 'neutral';
  if (!SOCIAL_PREFERENCES.includes(value)) {
    throw policyError(`${name} must be one of ${SOCIAL_PREFERENCES.join(', ')}; got ${JSON.stringify(value)}`);
  }
  return value;
}

function flagsError(message) {
  return policyError(`invalid social flags: ${message}`, 'invalid-social-flags');
}

function flagText(value, where) {
  if (typeof value !== 'string' || !value.trim()) throw flagsError(`${where} must be a non-empty string`);
  return value.trim();
}

function flagDate(value, where) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw flagsError(`${where} must be a real YYYY-MM-DD date`);
  }
  return value;
}

function flagFields(value, allowed, required, where) {
  if (!isPlainObject(value)) throw flagsError(`${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw flagsError(`${where} has unknown field ${key}`);
  }
  for (const key of required) {
    if (!(key in value)) throw flagsError(`${where} is missing ${key}`);
  }
}

// The table is reviewed like the other per-card documents: a signed header and
// exact rows. It is not a cache, so an absent row is unknown, never "safe".
export function validateReviewedSocialFlags(document) {
  flagFields(document, ['schema_version', 'rule_version', 'reviewer', 'date', 'source', 'cards'],
    ['schema_version', 'rule_version', 'reviewer', 'date', 'source', 'cards'], 'document');
  if (document.schema_version !== SOCIAL_FLAG_SCHEMA_VERSION || document.rule_version !== SOCIAL_FLAG_RULE_VERSION) {
    throw flagsError(`document version must be ${SOCIAL_FLAG_SCHEMA_VERSION} / ${SOCIAL_FLAG_RULE_VERSION}`);
  }
  flagText(document.reviewer, 'document reviewer');
  flagDate(document.date, 'document date');
  flagText(document.source, 'document source');
  if (!Array.isArray(document.cards)) throw flagsError('document cards must be a list');
  const seen = new Set();
  for (const [index, row] of document.cards.entries()) {
    const where = `row ${index + 1}`;
    flagFields(row, ['oracle_id', 'flag', 'evidence', 'source', 'date'],
      ['oracle_id', 'flag', 'evidence', 'source', 'date'], where);
    const oracleId = flagText(row.oracle_id, `${where} oracle_id`);
    if (!SOCIAL_FLAGS.includes(row.flag)) {
      throw flagsError(`${where} has unknown flag ${JSON.stringify(row.flag)}; expected one of ${SOCIAL_FLAGS.join(', ')}`);
    }
    flagText(row.evidence, `${where} evidence`);
    flagText(row.source, `${where} source`);
    flagDate(row.date, `${where} date`);
    const key = `${oracleId}\u0000${row.flag}`;
    if (seen.has(key)) throw flagsError(`${where} duplicates ${row.flag} for ${oracleId}`);
    seen.add(key);
  }
  return document;
}

export function loadReviewedSocialFlags(file = REVIEWED_SOCIAL_FLAGS_FILE) {
  return validateReviewedSocialFlags(JSON.parse(readFileSync(file, 'utf8')));
}

function deckCardRows(deck) {
  if (!deck || !Array.isArray(deck.commanders) || !Array.isArray(deck.main)) return null;
  const cards = new Map();
  for (const entry of [...deck.commanders, ...deck.main]) {
    const card = entry?.card;
    if (!card || typeof card.oracle_id !== 'string' || !card.oracle_id) continue;
    const quantity = Number.isSafeInteger(entry.quantity) && entry.quantity > 0 ? entry.quantity : 1;
    const row = cards.get(card.oracle_id);
    if (row) row.quantity += quantity;
    else cards.set(card.oracle_id, { name: card.name ?? card.oracle_id, oracle_id: card.oracle_id, quantity });
  }
  return [...cards.values()];
}

// Match by oracle_id only. A card with no oracle_id or no row is unknown, not
// clear, and every row is kept separate so two flags print two lines.
export function socialFlagReport(deck, { document = null } = {}) {
  const cards = deckCardRows(deck);
  const byOracle = new Map();
  for (const row of document?.cards ?? []) {
    const rows = byOracle.get(row.oracle_id) ?? [];
    rows.push(row);
    byOracle.set(row.oracle_id, rows);
  }
  const rows = [];
  const seen = new Set();
  let cardsWithoutRecord = 0;
  for (const card of cards ?? []) {
    const matches = byOracle.get(card.oracle_id) ?? [];
    if (!matches.length) {
      cardsWithoutRecord += 1;
      continue;
    }
    for (const row of matches) {
      const key = `${card.oracle_id}\u0000${row.flag}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        name: card.name,
        oracle_id: card.oracle_id,
        quantity: card.quantity,
        flag: row.flag,
        evidence: row.evidence,
        source: row.source,
        date: row.date,
      });
    }
  }
  // Without a deck card list there is no match evidence, so the result stays
  // unknown even when a table is loaded.
  const known = cards != null && document != null && Array.isArray(document.cards);
  return {
    status: !known ? 'unknown' : rows.length ? 'flagged' : 'none-stored',
    known,
    rows,
    cards_checked: cards?.length ?? null,
    cards_flagged: new Set(rows.map((row) => row.oracle_id)).size,
    cards_without_record: known ? cardsWithoutRecord : null,
    limits: [
      'Advisory only: a flag changes no legality, bracket, floor, ranking or eligibility result.',
      'Missing data is unknown: a card with no stored row is never printed as safe or clear.',
      'Each row quotes one public dated source; fast_combo comes only from a dated Commander Spellbook combo record.',
    ],
  };
}

export function formatSocialFlagSection(socialFlags) {
  if (!socialFlags || socialFlags.status === 'unknown') {
    return 'Social table flags: unknown (no per-card flag data was available); a missing record is not proof of safety.';
  }
  if (!socialFlags.rows.length) {
    return `Social table flags: none stored for ${socialFlags.cards_checked} card(s) (no record is unknown, not safe); advisory only.`;
  }
  const lines = ['Social table flags (advisory only; no effect on legality, bracket, floors, ranking or eligibility):'];
  for (const row of socialFlags.rows) {
    lines.push(`  ${row.name}${row.quantity > 1 ? ` x${row.quantity}` : ''} [${row.flag}]: ${row.evidence}; source: ${row.source}; date: ${row.date}`);
  }
  lines.push(`No stored record is proof of safety: ${socialFlags.cards_without_record} card(s) in the deck have no flag row.`);
  return lines.join('\n');
}

export function neutralSocialPolicy() {
  return {
    schema_version: SOCIAL_POLICY_SCHEMA_VERSION,
    state: 'neutral',
    massLandDenial: 'neutral',
    chainedExtraTurns: 'neutral',
    comboTolerance: 'neutral',
    saltFlags: { stax: 'neutral', freeInteraction: 'neutral' },
    excludedCards: [],
  };
}

export function normalizeSocialPolicy(input) {
  if (input == null) return neutralSocialPolicy();
  if (!isPlainObject(input)) throw policyError('social policy must be a JSON object');
  const unknown = Object.keys(input).filter((key) => !POLICY_KEYS.has(key));
  if (unknown.length) throw policyError(`social policy has unknown field(s): ${unknown.join(', ')}`);
  const policy = neutralSocialPolicy();
  policy.massLandDenial = preference(input.massLandDenial, 'social policy massLandDenial');
  policy.chainedExtraTurns = preference(input.chainedExtraTurns, 'social policy chainedExtraTurns');
  policy.comboTolerance = preference(input.comboTolerance, 'social policy comboTolerance');
  if (input.saltFlags != null) {
    if (!isPlainObject(input.saltFlags)) throw policyError('social policy saltFlags must be a JSON object');
    const unknownSalt = Object.keys(input.saltFlags).filter((key) => !SALT_KEYS.has(key));
    if (unknownSalt.length) throw policyError(`social policy saltFlags has unknown field(s): ${unknownSalt.join(', ')}`);
    for (const key of SALT_FLAGS) {
      policy.saltFlags[key] = preference(input.saltFlags[key], `social policy saltFlags.${key}`);
    }
  }
  if (input.excludedCards != null) {
    if (!Array.isArray(input.excludedCards) || input.excludedCards.some((name) => typeof name !== 'string' || !name.trim())) {
      throw policyError('social policy excludedCards must be a list of non-empty card-name strings');
    }
    const seen = new Set();
    for (const name of input.excludedCards) {
      const key = normalizeName(name);
      if (seen.has(key)) continue;
      seen.add(key);
      policy.excludedCards.push(name.trim());
    }
  }
  policy.state = isNeutral(policy) ? 'neutral' : 'set';
  return policy;
}

function isNeutral(policy) {
  return policy.massLandDenial === 'neutral'
    && policy.chainedExtraTurns === 'neutral'
    && policy.comboTolerance === 'neutral'
    && SALT_FLAGS.every((key) => policy.saltFlags[key] === 'neutral')
    && policy.excludedCards.length === 0;
}

export function hasSocialRankingPreference(policy) {
  const normalized = policy?.state ? policy : normalizeSocialPolicy(policy);
  return normalized.massLandDenial !== 'neutral'
    || normalized.chainedExtraTurns !== 'neutral'
    || normalized.comboTolerance !== 'neutral'
    || SALT_FLAGS.some((key) => normalized.saltFlags[key] !== 'neutral');
}

// A legacy socialPreferences string has no schema. It is kept exactly as given
// and shown as unparsed; nothing is inferred from its words.
export function normalizeLegacySocialPreferences(value) {
  if (value == null) return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw policyError('socialPreferences must be a string or a list of strings', 'invalid-social-preferences');
  }
  return [...value];
}

function ruleStatus(analysis, id) {
  const rules = analysis?.bracket?.brackets?.[0]?.rules;
  return Array.isArray(rules) ? rules.find((rule) => rule.id === id)?.status ?? null : null;
}

function area(areaName, preferenceValue, count, known, detail) {
  return {
    area: areaName,
    preference: preferenceValue,
    count: Number.isFinite(count) ? count : null,
    known,
    score: null,
    detail,
  };
}

function withScore(entry) {
  if (entry.preference === 'neutral' || !entry.known || entry.count == null) return entry;
  const count = Math.max(0, entry.count);
  entry.score = entry.preference === 'avoid' ? 1 / (1 + count) : 1 - 1 / (1 + count);
  return entry;
}

// Evidence comes only from facts the kit already analyzes: seed/tag role counts,
// the bracket rule status, Spellbook/Forge combo evidence and Scryfall tag groups.
// There is no new salt corpus, so absent tag data stays unknown, never "safe".
export function socialPolicyEvidence(analysis, { combosKnown = false } = {}) {
  const mldSeed = analysis?.roles?.massLandDenial?.count;
  const mldRule = ruleStatus(analysis, 'mass_land_denial');
  const extraSeed = analysis?.roles?.extraTurns?.count;
  const extraRule = ruleStatus(analysis, 'extra_turns');
  // #435: land-interference text-pattern seeds (targeted destruction, sacrifice,
  // bounce, suppression) are named beside the mass-land-denial count. Missing
  // card text leaves the absence unknown, never a zero.
  const interference = analysis?.landInterference;
  const interferenceCount = interference == null
    ? 0
    : Number.isFinite(interference.count) ? interference.count : null;
  const interferenceKnown = interference == null || (interference.known === true && interferenceCount != null);
  // A card already counted as mass land denial (for example Winter Orb) must
  // not be counted twice under another pattern.
  const massNames = new Set((analysis?.roles?.massLandDenial?.cards ?? []).map((card) => normalizeName(card.name)));
  const additionalInterference = (interference?.cards ?? [])
    .filter((card) => !massNames.has(normalizeName(card.name)))
    .reduce((total, card) => total + card.quantity, 0);
  const landSeed = Number.isFinite(mldSeed) && interferenceCount != null ? mldSeed + additionalInterference : mldSeed;
  const interferenceNames = Object.values(interference?.patterns ?? {})
    .filter((pattern) => pattern.cards?.length)
    .map((pattern) => `${pattern.label}: ${pattern.cards.map((card) => card.name).join(', ')}`);
  // A positive bracket flag can come from tags or Forge while the seed count
  // stays zero. Without a numeric count for that source, keep the count unknown.
  const mldKnown = Number.isFinite(landSeed) && interferenceKnown && (landSeed > 0 || mldRule === 'clear');
  const extraKnown = Number.isFinite(extraSeed) && (extraSeed > 0 || extraRule === 'clear');
  const combos = analysis?.combos ?? null;
  const stax = analysis?.bracket?.warp_info?.stax?.count;
  const free = analysis?.bracket?.warp_info?.free_interaction?.count;
  return {
    massLandDenial: {
      count: mldKnown ? landSeed : null,
      rule_status: mldRule,
      known: mldKnown,
      detail: mldKnown
        ? `${landSeed} mass-land-denial/land-interference detection(s)${interferenceNames.length ? ` (${interferenceNames.join('; ')})` : ''}; bracket rule ${mldRule ?? 'unknown'}`
        : `mass-land-denial/land-interference count unknown (tag/Forge flag without a numeric count); bracket rule ${mldRule ?? 'unknown'}`,
      land_interference: {
        known: interferenceKnown && interferenceCount != null,
        count: interferenceKnown ? interferenceCount : null,
        cards: interference?.cards ?? [],
        detail: interferenceNames.length ? interferenceNames.join('; ') : 'no land-interference text-pattern seed',
      },
    },
    chainedExtraTurns: {
      count: extraKnown ? extraSeed : null,
      rule_status: extraRule,
      chaining: 'unknown',
      known: extraKnown,
      detail: extraKnown
        ? `${extraSeed} extra-turn detection(s); chaining not assessed; bracket rule ${extraRule ?? 'unknown'}`
        : `extra-turn count unknown (tag/Forge flag without a numeric count); chaining not assessed; bracket rule ${extraRule ?? 'unknown'}`,
    },
    combos: {
      known: combosKnown === true && combos != null && Array.isArray(combos.twoCardCombos),
      two_card: Array.isArray(combos?.twoCardCombos) ? combos.twoCardCombos.length : null,
      included: Array.isArray(combos?.included) ? combos.included.length : null,
      detail: combosKnown ? (combos == null ? 'combo check returned no evidence' : 'exact changed-deck combo evidence supplied') : 'combo check was not run',
    },
    saltFlags: {
      stax: {
        count: Number.isFinite(stax) ? stax : null,
        known: Number.isFinite(stax),
        detail: Number.isFinite(stax) ? `${stax} existing stax/rule-of-law tag(s)` : 'no existing stax tag evidence',
      },
      freeInteraction: {
        count: Number.isFinite(free) ? free : null,
        known: Number.isFinite(free),
        detail: Number.isFinite(free) ? `${free} existing free-interaction tag(s)` : 'no existing free-interaction tag evidence',
      },
    },
  };
}

// Lower is worse for an "avoid" preference and better for a "prefer" one.
// Missing facts leave that area unscored; the other known areas still rank.
export function assessSocialPolicy(analysis, policy, { combosKnown = false } = {}) {
  const normalized = policy?.state ? policy : normalizeSocialPolicy(policy);
  if (normalized.state === 'neutral') {
    return {
      known: false,
      value: null,
      source: 'neutral social policy',
      areas: [],
      unknown_areas: [],
      note: 'Neutral/unset policy is ranking evidence only and changes no order.',
    };
  }
  const evidence = socialPolicyEvidence(analysis, { combosKnown });
  const areas = [
    withScore(area('mass_land_denial', normalized.massLandDenial, evidence.massLandDenial.count, evidence.massLandDenial.known, evidence.massLandDenial.detail)),
    withScore(area('chained_extra_turns', normalized.chainedExtraTurns, evidence.chainedExtraTurns.count, evidence.chainedExtraTurns.known, evidence.chainedExtraTurns.detail)),
    withScore(area('combo_tolerance', normalized.comboTolerance, evidence.combos.two_card, evidence.combos.known, evidence.combos.detail)),
  ];
  for (const key of SALT_FLAGS) {
    const salt = evidence.saltFlags[key];
    const areaName = key === 'freeInteraction' ? 'free_interaction' : 'stax';
    areas.push(withScore(area(areaName, normalized.saltFlags[key], salt.count, salt.known, salt.detail)));
  }
  const scored = areas.filter((entry) => entry.score != null);
  const unknownAreas = areas.filter((entry) => entry.preference !== 'neutral' && entry.score == null).map((entry) => entry.area);
  return {
    known: scored.length > 0,
    value: scored.length ? scored.reduce((sum, entry) => sum + entry.score, 0) / scored.length : null,
    source: 'structured social policy; existing analysis tags/combos only',
    areas,
    unknown_areas: unknownAreas,
    note: 'Social preferences rank only; they never reject a card or deck.',
  };
}

export function socialPolicyReport(policy, { legacyNotes = [], evidence = null } = {}) {
  const normalized = policy?.state ? policy : normalizeSocialPolicy(policy);
  const report = {
    schema_version: SOCIAL_POLICY_SCHEMA_VERSION,
    state: normalized.state,
    mass_land_denial: normalized.massLandDenial,
    chained_extra_turns: normalized.chainedExtraTurns,
    combo_tolerance: normalized.comboTolerance,
    salt_flags: { ...normalized.saltFlags },
    excluded_cards: [...normalized.excludedCards],
    legacy_notes: normalizeLegacySocialPreferences(legacyNotes),
    legacy_parsed: false,
    ranking: normalized.state === 'neutral'
      ? 'neutral; no ranking effect'
      : hasSocialRankingPreference(normalized) ? 'soft ranking only; never rejects' : 'exclusions only; no ranking effect',
  };
  if (evidence) {
    report.evidence = { known: evidence.known, value: evidence.value, unknown_areas: evidence.unknown_areas, areas: evidence.areas };
  }
  return report;
}

export function socialExclusionConflicts(policy, names = []) {
  const normalized = policy?.state ? policy : normalizeSocialPolicy(policy);
  const excluded = new Map(normalized.excludedCards.map((name) => [normalizeName(name), name]));
  return [...new Set(names.filter(Boolean).map((name) => name.trim()).filter((name) => excluded.has(normalizeName(name))))];
}

// #946: board wipes and theft as table restrictions. A known match is enough to
// fail; a missing match is not enough to pass, because the wipe text pattern and
// the reviewed theft table (threaten only) do not classify every card.
export const TABLE_NO_GOS = Object.freeze(['board-wipes', 'theft']);
const TABLE_NO_GO_LABELS = Object.freeze({ 'board-wipes': 'board wipes', theft: 'theft / control magic' });

function wipeEvidence(analysis) {
  const role = analysis?.role_counts?.wipes ?? analysis?.roles?.wipes ?? null;
  if (!role) return null;
  const cards = Array.isArray(role.cards) ? role.cards.map((card) => card?.name ?? String(card)) : [];
  return {
    count: Number.isFinite(role.count) ? role.count : null,
    cards,
    source: role.source ?? 'seed',
    // #946 review: `reviewed` is the reviewed count, which exists even when the
    // review is incomplete; only a fully reviewed count may pass this no-go.
    reviewed: role.source === 'reviewed',
  };
}

// Match the reviewed per-card theft table against the resolved rows the analysis
// already carries. No card rows means unknown, never "no theft".
function analysisTheftRows(analysis) {
  if (!Array.isArray(analysis?.card_rows)) return null;
  let document;
  try {
    document = loadReviewedSocialFlags();
  } catch {
    return null;
  }
  const byOracle = new Map(document.cards.filter((row) => row.flag === 'theft').map((row) => [row.oracle_id, row]));
  const rows = [];
  for (const card of analysis.card_rows) {
    const row = card?.oracle_id ? byOracle.get(card.oracle_id) : null;
    if (!row) continue;
    rows.push({ ...row, name: card.name, quantity: card.quantity ?? 1 });
  }
  return rows;
}

export function tableNoGoCheck(analysis, noGo, { socialFlags = null } = {}) {
  if (!TABLE_NO_GOS.includes(noGo)) return null;
  const label = TABLE_NO_GO_LABELS[noGo];
  if (noGo === 'board-wipes') {
    const evidence = wipeEvidence(analysis);
    if (!evidence || evidence.count == null) {
      return { no_go: noGo, label, status: 'unknown', detail: 'wipe role data unavailable' };
    }
    if (evidence.count > 0) {
      return {
        no_go: noGo,
        label,
        status: 'fail',
        detail: `${evidence.count} board wipe(s)${evidence.cards.length ? `: ${evidence.cards.join(', ')}` : ''}`,
      };
    }
    if (evidence.reviewed) return { no_go: noGo, label, status: 'pass', detail: 'no board wipe in the complete role review' };
    return {
      no_go: noGo,
      label,
      status: 'unknown',
      detail: 'no board wipe in the text-pattern seed; the wipe pattern misses some cards, so absence needs a complete role review',
    };
  }
  const rows = socialFlags?.rows != null
    ? socialFlags.rows.filter((row) => row.flag === 'theft')
    : analysisTheftRows(analysis);
  if (rows == null) {
    return {
      no_go: noGo,
      label,
      status: 'unknown',
      detail: 'no card rows or no reviewed theft table were available; absence is not certified',
    };
  }
  if (rows.length) {
    return { no_go: noGo, label, status: 'fail', detail: `${rows.length} theft card(s): ${[...new Set(rows.map((row) => row.name))].join(', ')}` };
  }
  return {
    no_go: noGo,
    label,
    status: 'unknown',
    detail: 'the reviewed theft table covers temporary control (threaten) only; permanent control and reanimation are unclassified, so absence is not certified',
  };
}
