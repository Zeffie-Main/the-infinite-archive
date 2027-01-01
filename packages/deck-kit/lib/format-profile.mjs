import { createHash } from 'node:crypto';

// One immutable, source-cited rules object per format. Validation reads these
// fields instead of branching on a format name. A missing field stays unknown;
// it never becomes a passing default.
export const FORMAT_PROFILE_SCHEMA_VERSION = 1;

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RETRIEVED_AT = '2026-11-16';
const STANDARD_RETRIEVED_AT = '2026-11-18';

const SCOPES = new Set(['commanders', 'main', 'sideboard', 'companion']);
const SIDEBOARD_MODES = new Set(['ignored', 'bounded']);
const RESTRICTED_MODES = new Set(['ignore', 'unknown']);
const LEGALITY_SOURCES = new Set(['scryfall-current']);

function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Deterministic canonical JSON: sorted object keys, no undefined properties.
// This is the identity hashed into a profile, so key order never changes it.
export function canonicalJson(value, seen = new Set()) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('profile cannot contain a non-finite number');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value !== 'object') throw new Error(`profile cannot contain a ${typeof value}`);
  if (seen.has(value)) throw new Error('profile cannot contain a cycle');
  seen.add(value);
  let text;
  if (Array.isArray(value)) {
    text = `[${value.map((entry) => canonicalJson(entry, seen)).join(',')}]`;
  } else {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    text = `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return text;
}

export function canonicalHash(value) {
  return sha256(canonicalJson(value));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function sourceHashOf(sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const pinned = sources.map((source) => {
    if (!isPlainObject(source) || typeof source.url !== 'string' || !source.url) {
      throw new Error('profile sources need a URL');
    }
    if (source.contentHash != null && (typeof source.contentHash !== 'string' || !SHA256.test(source.contentHash))) {
      throw new Error(`source content hash for ${source.url} is not a sha256 digest or null`);
    }
    return { url: source.url, contentHash: source.contentHash ?? null };
  });
  if (pinned.some((source) => source.contentHash == null)) return null;
  return canonicalHash(pinned);
}

function checkScope(value, path) {
  if (!Array.isArray(value) || !value.length || value.some((scope) => !SCOPES.has(scope))) {
    throw new Error(`${path} must list one or more of commanders, main, sideboard, companion`);
  }
  if (new Set(value).size !== value.length) {
    throw new Error(`${path} must not list the same section twice`);
  }
}

function checkInteger(value, path, { min = 0, nullable = false } = {}) {
  if (value == null && nullable) return;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${path} must be an integer >= ${min}${nullable ? ' or null' : ''}`);
  }
}

function validateRules(rules) {
  if (!isPlainObject(rules)) throw new Error('profile rules must be an object');
  const deck = rules.deck;
  if (deck == null) return;
  if (!isPlainObject(deck)) throw new Error('profile rules.deck must be an object');

  if (deck.size != null) {
    const size = deck.size;
    if (!isPlainObject(size)) throw new Error('profile rules.deck.size must be an object');
    checkInteger(size.min, 'rules.deck.size.min', { nullable: true });
    checkInteger(size.max, 'rules.deck.size.max', { nullable: true });
    if (size.min == null && size.max == null) throw new Error('rules.deck.size needs min or max');
    if (size.min != null && size.max != null && size.min > size.max) {
      throw new Error('rules.deck.size.min cannot exceed max');
    }
    if (size.scope != null) checkScope(size.scope, 'rules.deck.size.scope');
    if (size.label != null && typeof size.label !== 'string') throw new Error('rules.deck.size.label must be a string');
  }

  if (deck.commanders != null) {
    const commanders = deck.commanders;
    if (!isPlainObject(commanders)) throw new Error('profile rules.deck.commanders must be an object');
    checkInteger(commanders.min, 'rules.deck.commanders.min', { nullable: true });
    checkInteger(commanders.max, 'rules.deck.commanders.max', { nullable: true });
    if (commanders.min != null && commanders.max != null && commanders.min > commanders.max) {
      throw new Error('rules.deck.commanders.min cannot exceed max');
    }
    if (commanders.eligibility != null && commanders.eligibility !== 'commander') {
      throw new Error('rules.deck.commanders.eligibility must be "commander" or null');
    }
    for (const field of ['partner', 'colorIdentity']) {
      if (commanders[field] != null && typeof commanders[field] !== 'boolean') {
        throw new Error(`rules.deck.commanders.${field} must be a boolean or null`);
      }
    }
    if (commanders.label != null && typeof commanders.label !== 'string') {
      throw new Error('rules.deck.commanders.label must be a string');
    }
  }

  if (deck.copies != null) {
    const copies = deck.copies;
    if (!isPlainObject(copies)) throw new Error('profile rules.deck.copies must be an object');
    checkInteger(copies.default, 'rules.deck.copies.default', { min: 1, nullable: true });
    if (copies.scope != null) checkScope(copies.scope, 'rules.deck.copies.scope');
    for (const field of ['basicsUnlimited', 'cardTextCaps']) {
      if (copies[field] != null && typeof copies[field] !== 'boolean') {
        throw new Error(`rules.deck.copies.${field} must be a boolean or null`);
      }
    }
    for (const field of ['label', 'unknownDetail']) {
      if (copies[field] != null && typeof copies[field] !== 'string') {
        throw new Error(`rules.deck.copies.${field} must be a string`);
      }
    }
  }

  if (deck.sideboard != null) {
    const sideboard = deck.sideboard;
    if (!isPlainObject(sideboard)) throw new Error('profile rules.deck.sideboard must be an object');
    if (sideboard.mode != null && !SIDEBOARD_MODES.has(sideboard.mode)) {
      throw new Error('rules.deck.sideboard.mode must be "ignored", "bounded" or null');
    }
    checkInteger(sideboard.max, 'rules.deck.sideboard.max', { nullable: true });
    for (const field of ['label', 'unknownDetail']) {
      if (sideboard[field] != null && typeof sideboard[field] !== 'string') {
        throw new Error(`rules.deck.sideboard.${field} must be a string`);
      }
    }
  }

  if (deck.companion != null) {
    const companion = deck.companion;
    if (!isPlainObject(companion)) throw new Error('profile rules.deck.companion must be an object');
    checkInteger(companion.max, 'rules.deck.companion.max', { nullable: true });
    if (companion.mustBeOutsideDeck != null && typeof companion.mustBeOutsideDeck !== 'boolean') {
      throw new Error('rules.deck.companion.mustBeOutsideDeck must be a boolean or null');
    }
    if (companion.identity != null && companion.identity !== 'commander') {
      throw new Error('rules.deck.companion.identity must be "commander" or null');
    }
    if (companion.label != null && typeof companion.label !== 'string') {
      throw new Error('rules.deck.companion.label must be a string');
    }
  }

  if (deck.legality != null) {
    const legality = deck.legality;
    if (!isPlainObject(legality)) throw new Error('profile rules.deck.legality must be an object');
    if (legality.formatKey != null && (typeof legality.formatKey !== 'string' || !legality.formatKey)) {
      throw new Error('rules.deck.legality.formatKey must be a non-empty string or null');
    }
    if (legality.source != null && !LEGALITY_SOURCES.has(legality.source)) {
      throw new Error('rules.deck.legality.source must be "scryfall-current" or null');
    }
    if (legality.currentOnly != null && typeof legality.currentOnly !== 'boolean') {
      throw new Error('rules.deck.legality.currentOnly must be a boolean or null');
    }
    if (legality.scope != null) checkScope(legality.scope, 'rules.deck.legality.scope');
    if (legality.restricted != null && !RESTRICTED_MODES.has(legality.restricted)) {
      throw new Error('rules.deck.legality.restricted must be "ignore", "unknown" or null');
    }
    if (legality.curatedLists != null) {
      const curated = legality.curatedLists;
      if (!isPlainObject(curated)) throw new Error('rules.deck.legality.curatedLists must be an object');
      for (const field of ['bannedCards', 'bannedAsCommander', 'bannedAsCompanion', 'gameChangers']) {
        const list = curated[field];
        if (list != null && (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string'))) {
          throw new Error(`rules.deck.legality.curatedLists.${field} must be a string array or null`);
        }
      }
    }
  }

  if (deck.colorIdentity != null && typeof deck.colorIdentity !== 'boolean') {
    throw new Error('rules.deck.colorIdentity must be a boolean or null');
  }
}

function validatePlay(play) {
  if (play == null) return;
  if (!isPlainObject(play)) throw new Error('profile rules.play must be an object');
  for (const field of ['startingLife', 'startingHandSize', 'drawPerTurn', 'commanderDamage']) {
    if (play[field] != null) checkInteger(play[field], `rules.play.${field}`, { min: 0, nullable: true });
  }
  if (play.players != null) {
    if (!isPlainObject(play.players)) throw new Error('rules.play.players must be an object');
    checkInteger(play.players.min, 'rules.play.players.min', { nullable: true });
    checkInteger(play.players.max, 'rules.play.players.max', { nullable: true });
    if (play.players.min != null && play.players.max != null && play.players.min > play.players.max) {
      throw new Error('rules.play.players.min cannot exceed max');
    }
  }
  if (play.mulligan != null) {
    if (!isPlainObject(play.mulligan)) throw new Error('rules.play.mulligan must be an object');
    if (play.mulligan.system != null && play.mulligan.system !== 'london') {
      throw new Error('rules.play.mulligan.system must be "london" or null');
    }
    checkInteger(play.mulligan.freeMulligans, 'rules.play.mulligan.freeMulligans', { nullable: true });
    if (play.mulligan.multiplayerOnly != null && typeof play.mulligan.multiplayerOnly !== 'boolean') {
      throw new Error('rules.play.mulligan.multiplayerOnly must be a boolean or null');
    }
  }
  if (play.firstDraw != null) {
    const firstDraw = play.firstDraw;
    if (!isPlainObject(firstDraw)) throw new Error('rules.play.firstDraw must be an object');
    for (const field of ['startingPlayerSkips', 'skipOnlyInTwoPlayer', 'multiplayerSkips']) {
      if (firstDraw[field] != null && typeof firstDraw[field] !== 'boolean') {
        throw new Error(`rules.play.firstDraw.${field} must be a boolean or null`);
      }
    }
    if (firstDraw.drawPerTurn != null) {
      checkInteger(firstDraw.drawPerTurn, 'rules.play.firstDraw.drawPerTurn', { min: 0, nullable: true });
    }
    if (firstDraw.rule != null && typeof firstDraw.rule !== 'string') {
      throw new Error('rules.play.firstDraw.rule must be a string or null');
    }
  }
}

const BASELINE_METRICS = ['lands', 'nonlandAverageMv', 'interaction'];

// #510: a pinned 60-card baseline is data, not a rule. It must name its source
// and date, count every sampled deck, and explain any metric it could not
// compute instead of shipping a zero.
// #957: the sample median is descriptive. Only an explicit `min`/`max` on the
// block is a normative limit, so keep those optional and separately validated.
function validateBaseline(baseline) {
  if (!isPlainObject(baseline)) throw new Error('profile baseline must be an object');
  for (const field of ['source', 'url', 'credit']) {
    if (typeof baseline[field] !== 'string' || !baseline[field].trim()) {
      throw new Error(`profile baseline.${field} must be a non-empty string`);
    }
  }
  if (!isDate(baseline.retrievedAt)) throw new Error('profile baseline.retrievedAt must be YYYY-MM-DD');
  checkInteger(baseline.decks, 'profile baseline.decks', { min: 1 });
  if (baseline.dateRange != null) {
    const range = baseline.dateRange;
    if (!isPlainObject(range) || !isDate(range.from) || !isDate(range.to) || range.from > range.to) {
      throw new Error('profile baseline.dateRange must be {from, to} with from <= to');
    }
  }
  if (typeof baseline.deckUrlsSha256 !== 'string' || !SHA256.test(baseline.deckUrlsSha256)) {
    throw new Error('profile baseline.deckUrlsSha256 must be sha256:<64 hex>');
  }
  if (!isPlainObject(baseline.metrics)) throw new Error('profile baseline.metrics must be an object');
  for (const metric of BASELINE_METRICS) {
    const block = baseline.metrics[metric];
    if (!isPlainObject(block)) throw new Error(`profile baseline.metrics.${metric} must be an object`);
    if (block.median != null && (typeof block.median !== 'number' || !Number.isFinite(block.median) || block.median < 0)) {
      throw new Error(`profile baseline.metrics.${metric}.median must be a finite number >= 0 or null`);
    }
    for (const bound of ['min', 'max']) {
      if (block[bound] != null && (typeof block[bound] !== 'number' || !Number.isFinite(block[bound]) || block[bound] < 0)) {
        throw new Error(`profile baseline.metrics.${metric}.${bound} must be a finite number >= 0 or null`);
      }
    }
    if (block.min != null && block.max != null && block.min > block.max) {
      throw new Error(`profile baseline.metrics.${metric}.min cannot exceed max`);
    }
    checkInteger(block.n, `profile baseline.metrics.${metric}.n`, { min: 0 });
    checkInteger(block.unknown, `profile baseline.metrics.${metric}.unknown`, { min: 0 });
    if (block.n + block.unknown !== baseline.decks) {
      throw new Error(`profile baseline.metrics.${metric} n + unknown must equal baseline.decks`);
    }
    if (block.reason != null && typeof block.reason !== 'string') {
      throw new Error(`profile baseline.metrics.${metric}.reason must be a string or null`);
    }
    if (block.median == null && !block.reason) {
      throw new Error(`profile baseline.metrics.${metric} needs a reason when median is null`);
    }
  }
  if (baseline.notes != null && (!Array.isArray(baseline.notes) || baseline.notes.some((note) => typeof note !== 'string'))) {
    throw new Error('profile baseline.notes must be a string array or null');
  }
}

const REQUEST_LIMIT_FIELDS = new Set([
  'name', 'minManaValue', 'maxManaValue', 'manaValues', 'printedBefore', 'printedAfter',
  'excludeTypes', 'onlyTypes', 'rarities',
]);
const REQUEST_RARITIES = new Set(['common', 'uncommon', 'rare', 'mythic', 'special', 'bonus']);

// One parser for every request name limit: a bare value is a case-insensitive
// prefix, and /pattern/ or /pattern/i is a regular expression. Build, search
// and profile validation all share it, so they cannot drift apart.
export function parseNameLimit(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('name must be a non-empty prefix or /pattern/');
  const text = value.trim();
  if (!text.startsWith('/')) return { prefix: text, pattern: null, source: text };
  const match = /^\/(.*)\/(i?)$/s.exec(text);
  if (!match) throw new Error('name regex must be /pattern/ or /pattern/i');
  try {
    return { prefix: null, pattern: new RegExp(match[1], match[2]), source: text };
  } catch (error) {
    throw new Error(`invalid name regex: ${error.message}`);
  }
}

function requestDate(value, path, { after = false } = {}) {
  if (typeof value !== 'string') throw new Error(`${path} must be YYYY or YYYY-MM-DD`);
  const text = value.trim();
  if (/^\d{4}$/.test(text)) return after ? `${text}-12-31` : `${text}-01-01`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && isDate(text)) return text;
  throw new Error(`${path} must be YYYY or YYYY-MM-DD`);
}

function requestWordList(value, path, { allowed = null } = {}) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new Error(`${path} must be a list of non-empty strings`);
  }
  const words = [...new Set(value.map((entry) => entry.trim().toLowerCase()))];
  if (allowed) {
    const bad = words.filter((entry) => !allowed.has(entry));
    if (bad.length) throw new Error(`${path} has unsupported value(s): ${bad.join(', ')}`);
  }
  return words;
}

// The same request limits `build` accepts can ride on a custom profile, so
// `validate --profile` can check a finished list against them.
function validateRequestLimits(request) {
  if (!isPlainObject(request)) throw new Error('profile request must be an object');
  const unknown = Object.keys(request).filter((key) => !REQUEST_LIMIT_FIELDS.has(key));
  if (unknown.length) throw new Error(`profile request has unknown field(s): ${unknown.join(', ')}`);
  const normalized = {};
  if (request.name != null) {
    try {
      parseNameLimit(request.name);
    } catch (error) {
      throw new Error(`profile request.name: ${error.message}`);
    }
    normalized.name = request.name.trim();
  }
  if (request.minManaValue != null) {
    if (typeof request.minManaValue !== 'number' || !Number.isFinite(request.minManaValue) || request.minManaValue < 0) {
      throw new Error('profile request.minManaValue must be a finite number >= 0');
    }
    normalized.minManaValue = request.minManaValue;
  }
  if (request.maxManaValue != null) {
    if (typeof request.maxManaValue !== 'number' || !Number.isFinite(request.maxManaValue) || request.maxManaValue < 0) {
      throw new Error('profile request.maxManaValue must be a finite number >= 0');
    }
    normalized.maxManaValue = request.maxManaValue;
  }
  if (request.manaValues != null) {
    if (!Array.isArray(request.manaValues) || request.manaValues.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0)) {
      throw new Error('profile request.manaValues must be a list of finite numbers >= 0');
    }
    normalized.manaValues = [...new Set(request.manaValues)];
  }
  if (request.printedBefore != null) normalized.printedBefore = requestDate(request.printedBefore, 'profile request.printedBefore');
  if (request.printedAfter != null) normalized.printedAfter = requestDate(request.printedAfter, 'profile request.printedAfter', { after: true });
  if (request.excludeTypes != null) normalized.excludeTypes = requestWordList(request.excludeTypes, 'profile request.excludeTypes');
  if (request.onlyTypes != null) normalized.onlyTypes = requestWordList(request.onlyTypes, 'profile request.onlyTypes');
  if (request.rarities != null) normalized.rarities = requestWordList(request.rarities, 'profile request.rarities', { allowed: REQUEST_RARITIES });
  const overlap = (normalized.onlyTypes ?? []).filter((type) => (normalized.excludeTypes ?? []).includes(type));
  if (overlap.length) throw new Error(`profile request cannot both only and exclude type(s): ${overlap.join(', ')}`);
  if (normalized.minManaValue != null && normalized.maxManaValue != null && normalized.minManaValue > normalized.maxManaValue) {
    throw new Error('profile request.minManaValue cannot exceed request.maxManaValue');
  }
  if (normalized.printedBefore != null && normalized.printedAfter != null && normalized.printedBefore <= normalized.printedAfter) {
    throw new Error('profile request.printedBefore must be after request.printedAfter');
  }
  return normalized;
}

function validateProfileShape(profile) {
  if (profile.schemaVersion != null && profile.schemaVersion !== FORMAT_PROFILE_SCHEMA_VERSION) {
    throw new Error(`unsupported profile schemaVersion ${profile.schemaVersion}`);
  }
  if (typeof profile.id !== 'string' || !profile.id.trim()) throw new Error('profile id must be a non-empty string');
  if (profile.name != null && typeof profile.name !== 'string') throw new Error('profile name must be a string');
  if (profile.version != null && typeof profile.version !== 'string') throw new Error('profile version must be a string');
  if (profile.effectiveDate != null && !isDate(profile.effectiveDate)) {
    throw new Error('profile effectiveDate must be YYYY-MM-DD or null');
  }
  if (profile.provenance != null) {
    if (!isPlainObject(profile.provenance)) throw new Error('profile provenance must be an object');
    if (profile.provenance.sources != null && !Array.isArray(profile.provenance.sources)) {
      throw new Error('profile provenance.sources must be an array');
    }
    for (const source of profile.provenance.sources ?? []) {
      if (!isPlainObject(source)) throw new Error('profile provenance source must be an object');
      if (typeof source.url !== 'string' || !source.url) throw new Error('profile source needs a URL');
      if (source.retrievedAt != null && !isDate(source.retrievedAt)) {
        throw new Error(`source retrievedAt must be YYYY-MM-DD: ${source.url}`);
      }
      if (source.effectiveDate != null && !isDate(source.effectiveDate)) {
        throw new Error(`source effectiveDate must be YYYY-MM-DD or null: ${source.url}`);
      }
      if (source.contentHash != null && (typeof source.contentHash !== 'string' || !SHA256.test(source.contentHash))) {
        throw new Error(`source contentHash must be sha256:<64 hex> or null: ${source.url}`);
      }
    }
  }
  if (!isPlainObject(profile.rules)) throw new Error('profile rules must be an object');
  validateRules(profile.rules);
  validatePlay(profile.rules.play);
  if (profile.baseline != null) validateBaseline(profile.baseline);
  if (profile.request != null) profile.request = validateRequestLimits(profile.request);
}

// Compile one profile. The complete supplied object is pinned: every supplied
// field is kept (including extensions), source hashes are derived from it, and
// the canonical hash covers everything except the hash itself. A supplied hash
// is verified, never trusted.
export function compileFormatProfile(input) {
  if (!isPlainObject(input)) throw new Error('format profile must be an object');
  const profile = structuredClone(input);
  const suppliedHash = profile.hash ?? null;
  if (suppliedHash != null && (typeof suppliedHash !== 'string' || !SHA256.test(suppliedHash))) {
    throw new Error('profile hash must be sha256:<64 hex> or null');
  }
  const suppliedSourceHash = profile.sourceHash ?? null;
  if (suppliedSourceHash != null && (typeof suppliedSourceHash !== 'string' || !SHA256.test(suppliedSourceHash))) {
    throw new Error('profile sourceHash must be sha256:<64 hex> or null');
  }
  validateProfileShape(profile);
  const sourceHash = sourceHashOf(profile.provenance?.sources);
  if (suppliedSourceHash != null && suppliedSourceHash !== sourceHash) {
    throw new Error('profile sourceHash does not match its sources');
  }
  const { hash: _hash, ...payload } = profile;
  const pinned = { ...payload, sourceHash };
  const hash = canonicalHash(pinned);
  if (suppliedHash != null && suppliedHash !== hash) throw new Error('profile hash does not match its contents');
  return deepFreeze({ ...pinned, hash });
}

const WIZARDS = 'Wizards of the Coast';
const COMMANDER_SOURCES = [
  {
    id: 'commander-format',
    title: 'Commander Format',
    publisher: WIZARDS,
    url: 'https://magic.wizards.com/en/formats/commander',
    retrievedAt: RETRIEVED_AT,
    effectiveDate: null,
    contentHash: 'sha256:8e645d7c0aa30b31318857f30438b5da7a6bf33f0b29ff2126d8620365863fd7',
    note: 'The format page does not state an effective date; effectiveDate is null.',
  },
  {
    id: 'rules-page',
    title: 'Magic Rules',
    publisher: WIZARDS,
    url: 'https://magic.wizards.com/en/rules',
    retrievedAt: RETRIEVED_AT,
    effectiveDate: null,
    contentHash: 'sha256:384e48703b46d06dd7704a5c185258f4b99221e21ac4be161944131f65dcadf1',
    note: 'Index page that links the Comprehensive Rules; it states no effective date of its own.',
  },
  {
    id: 'comprehensive-rules-20261106',
    title: 'Magic: The Gathering Comprehensive Rules (effective 2026-11-06)',
    publisher: WIZARDS,
    url: 'https://media.wizards.com/2026/downloads/MagicCompRules%2020261106.txt',
    retrievedAt: RETRIEVED_AT,
    effectiveDate: '2026-11-06',
    contentHash: 'sha256:eabcc73a695b6a453aa4b3cde409108e4c68483afc3b65e8c836aa3906159231',
    note: 'The document states: These rules are effective as of November 6, 2026.',
  },
  {
    id: 'banned-restricted-list',
    title: 'Banned and Restricted Lists',
    publisher: WIZARDS,
    url: 'https://magic.wizards.com/en/banned-restricted-list',
    retrievedAt: RETRIEVED_AT,
    effectiveDate: null,
    contentHash: 'sha256:33eb74845525a0dad85c7c213c47957b8e7d7231bc6e26e47ea875429cf86f7a',
    note: 'The page states no effective date; effectiveDate is null. It is cited as provenance, not parsed into a pinned ban list.',
  },
];

const MODERN_SOURCES = [
  {
    id: 'modern-format',
    title: 'Modern Format',
    publisher: WIZARDS,
    url: 'https://magic.wizards.com/en/formats/modern',
    retrievedAt: RETRIEVED_AT,
    effectiveDate: null,
    contentHash: 'sha256:0eeb71ddce10675dc2a7868539518749f4f25682e34ca5336437c7043ec30fee',
    note: 'The format page does not state an effective date; effectiveDate is null.',
  },
  ...COMMANDER_SOURCES.filter((source) => source.id !== 'commander-format'),
];

const STANDARD_SOURCES = [
  {
    id: 'standard-format',
    title: 'Standard Format',
    publisher: WIZARDS,
    url: 'https://magic.wizards.com/en/formats/standard',
    retrievedAt: STANDARD_RETRIEVED_AT,
    effectiveDate: null,
    contentHash: 'sha256:d83fbce0dd8d9d60c6a5615a4c985a0d1b7549e0a39d6639203831e2a305ac21',
    note: 'The format page does not state an effective date; effectiveDate is null.',
  },
  ...COMMANDER_SOURCES.filter((source) => source.id !== 'commander-format'),
];

const COMMANDER_PROFILE_INPUT = {
  schemaVersion: FORMAT_PROFILE_SCHEMA_VERSION,
  id: 'commander',
  name: 'Commander',
  version: '2026-11-16.1',
  effectiveDate: RETRIEVED_AT,
  effectiveDateBasis:
    'Profile pin date. Per-source effective dates are recorded separately and stay null where the source states none. This is not a claim that every rule took effect on this date.',
  provenance: {
    publisher: WIZARDS,
    retrievedAt: RETRIEVED_AT,
    sources: COMMANDER_SOURCES,
    notes: [
      'Structural rules come from the Comprehensive Rules (903, 100.2a, 100.4a) and the official Commander format page.',
      'Card legality is Scryfall current-only data, not historical evidence. Curated ban/Game Changer lists are not parsed or invented.',
    ],
  },
  rules: {
    deck: {
      size: {
        min: 100,
        max: 100,
        scope: ['commanders', 'main'],
        label: 'exactly 100 cards including commander(s)',
      },
      commanders: {
        min: 1,
        max: 2,
        eligibility: 'commander',
        partner: true,
        colorIdentity: true,
        label: 'commander is legendary creature or can be commander',
      },
      copies: {
        default: 1,
        scope: ['commanders', 'main'],
        basicsUnlimited: true,
        cardTextCaps: true,
        label: 'singleton except basics, any-number cards and stated copy caps',
        unknownDetail: 'unresolved cards could be duplicates',
      },
      colorIdentity: true,
      sideboard: {
        mode: 'ignored',
        max: 0,
        label: 'sideboard and maybeboard ignored',
        unknownDetail: 'sideboard and maybeboard are not counted in the 100',
      },
      companion: {
        max: 1,
        mustBeOutsideDeck: true,
        identity: 'commander',
        label: 'companion (outside the 100)',
      },
      legality: {
        formatKey: 'commander',
        source: 'scryfall-current',
        currentOnly: true,
        scope: ['commanders', 'main'],
        restricted: 'ignore',
        curatedLists: {
          bannedCards: null,
          bannedAsCommander: null,
          bannedAsCompanion: ['Lutri, the Spellchaser'],
          gameChangers: null,
        },
      },
    },
    play: {
      startingLife: 40,
      players: { min: 2, max: null },
      startingHandSize: 7,
      mulligan: {
        system: 'london',
        freeMulligans: 1,
        multiplayerOnly: true,
        rule: 'CR 103.5c: in multiplayer, the first mulligan is free.',
      },
      firstDraw: {
        startingPlayerSkips: true,
        skipOnlyInTwoPlayer: true,
        multiplayerSkips: false,
        drawPerTurn: 1,
        rule: 'CR 103.8a: the starting player skips their first draw in a two-player game; multiplayer does not.',
      },
      commanderDamage: 21,
    },
  },
};

const MODERN_PROFILE_INPUT = {
  schemaVersion: FORMAT_PROFILE_SCHEMA_VERSION,
  id: 'modern',
  name: 'Modern',
  version: '2026-11-16.1',
  effectiveDate: RETRIEVED_AT,
  effectiveDateBasis:
    'Profile pin date. Per-source effective dates are recorded separately and stay null where the source states none. This is not a claim that every rule took effect on this date.',
  provenance: {
    publisher: WIZARDS,
    retrievedAt: RETRIEVED_AT,
    sources: MODERN_SOURCES,
    notes: [
      'Structural rules come from the official Modern format page and the Comprehensive Rules (100.2a, 100.4a).',
      'Card legality is Scryfall current-only data, not historical evidence. The Modern banned list is not parsed or inferred.',
      'Modern has no separate banned-as-companion list; companion legality follows the same current-only Modern card legality.',
    ],
  },
  rules: {
    deck: {
      size: {
        min: 60,
        max: null,
        scope: ['main'],
        label: 'at least 60 main deck cards',
      },
      commanders: {
        min: 0,
        max: 0,
        label: 'no commanders',
      },
      copies: {
        default: 4,
        scope: ['main', 'sideboard'],
        basicsUnlimited: true,
        cardTextCaps: true,
        label: 'no more than four copies across main and sideboard, except basics and card-text exceptions',
        unknownDetail: 'unresolved cards could exceed the four-copy limit',
      },
      colorIdentity: false,
      sideboard: {
        mode: 'bounded',
        max: 15,
        label: 'at most 15 sideboard cards',
        unknownDetail: 'unresolved sideboard cards are not identified for copy or legality checks',
      },
      companion: {
        max: 1,
        mustBeOutsideDeck: false,
        identity: null,
        label: 'companion (outside the deck)',
      },
      legality: {
        formatKey: 'modern',
        source: 'scryfall-current',
        currentOnly: true,
        scope: ['main', 'sideboard', 'companion'],
        restricted: 'unknown',
        curatedLists: {
          bannedCards: null,
          bannedAsCommander: null,
          bannedAsCompanion: [],
          gameChangers: null,
        },
      },
    },
    play: {
      startingLife: 20,
      players: { min: 2, max: 2 },
      startingHandSize: 7,
      mulligan: {
        system: 'london',
        freeMulligans: 0,
        multiplayerOnly: false,
        rule: 'London mulligan with no free mulligan in a two-player Modern game.',
      },
      firstDraw: {
        startingPlayerSkips: true,
        skipOnlyInTwoPlayer: true,
        multiplayerSkips: false,
        drawPerTurn: 1,
        rule: 'CR 103.8a: the starting player skips their first draw in a two-player game.',
      },
      commanderDamage: null,
    },
  },
  baseline: {
    source: 'MTGTop8',
    url: 'https://mtgtop8.com',
    credit: 'Deck data from MTGTop8 (https://mtgtop8.com).',
    retrievedAt: '2026-11-18',
    decks: 100,
    dateRange: { from: '2026-11-07', to: '2026-11-17' },
    deckUrlsSha256: 'sha256:c185430b08a205516ccab2e70e28cdccd3f72537d541af7aefd520bffec63d75',
    metrics: {
      lands: { median: 22, n: 100, unknown: 0, reason: null },
      nonlandAverageMv: { median: 2.3249528598365807, n: 100, unknown: 0, reason: null },
      interaction: { median: 6, n: 100, unknown: 0, reason: null },
    },
    notes: [],
  },
};

const STANDARD_PROFILE_INPUT = {
  schemaVersion: FORMAT_PROFILE_SCHEMA_VERSION,
  id: 'standard',
  name: 'Standard',
  version: '2026-11-18.1',
  effectiveDate: STANDARD_RETRIEVED_AT,
  effectiveDateBasis:
    'Profile pin date. Per-source effective dates are recorded separately and stay null where the source states none. This is not a claim that every rule took effect on this date.',
  provenance: {
    publisher: WIZARDS,
    retrievedAt: STANDARD_RETRIEVED_AT,
    sources: STANDARD_SOURCES,
    notes: [
      'Structural rules come from the official Standard format page and the Comprehensive Rules (100.2a, 100.4a).',
      'Card legality is Scryfall current-only data, not historical evidence. The Standard banned list is not parsed or inferred.',
      'Standard has no separate banned-as-companion list; companion legality follows the same current-only Standard card legality.',
    ],
  },
  rules: {
    deck: {
      size: {
        min: 60,
        max: null,
        scope: ['main'],
        label: 'at least 60 main deck cards',
      },
      commanders: {
        min: 0,
        max: 0,
        label: 'no commanders',
      },
      copies: {
        default: 4,
        scope: ['main', 'sideboard'],
        basicsUnlimited: true,
        cardTextCaps: true,
        label: 'no more than four copies across main and sideboard, except basics and card-text exceptions',
        unknownDetail: 'unresolved cards could exceed the four-copy limit',
      },
      colorIdentity: false,
      sideboard: {
        mode: 'bounded',
        max: 15,
        label: 'at most 15 sideboard cards',
        unknownDetail: 'unresolved sideboard cards are not identified for copy or legality checks',
      },
      companion: {
        max: 1,
        mustBeOutsideDeck: false,
        identity: null,
        label: 'companion (outside the deck)',
      },
      legality: {
        formatKey: 'standard',
        source: 'scryfall-current',
        currentOnly: true,
        scope: ['main', 'sideboard', 'companion'],
        restricted: 'unknown',
        curatedLists: {
          bannedCards: null,
          bannedAsCommander: null,
          bannedAsCompanion: [],
          gameChangers: null,
        },
      },
    },
    play: {
      startingLife: 20,
      players: { min: 2, max: 2 },
      startingHandSize: 7,
      mulligan: {
        system: 'london',
        freeMulligans: 0,
        multiplayerOnly: false,
        rule: 'London mulligan with no free mulligan in a two-player Standard game.',
      },
      firstDraw: {
        startingPlayerSkips: true,
        skipOnlyInTwoPlayer: true,
        multiplayerSkips: false,
        drawPerTurn: 1,
        rule: 'CR 103.8a: the starting player skips their first draw in a two-player game.',
      },
      commanderDamage: null,
    },
  },
  baseline: {
    source: 'MTGTop8',
    url: 'https://mtgtop8.com',
    credit: 'Deck data from MTGTop8 (https://mtgtop8.com).',
    retrievedAt: '2026-11-18',
    decks: 100,
    dateRange: { from: '2026-11-14', to: '2026-11-16' },
    deckUrlsSha256: 'sha256:a1a1d327f656eaa16506260e45d10c6502507142632c6ac5b6dfa865c29a8485',
    metrics: {
      lands: { median: 23, n: 100, unknown: 0, reason: null },
      nonlandAverageMv: { median: 2.3467283072546232, n: 100, unknown: 0, reason: null },
      interaction: { median: 8, n: 100, unknown: 0, reason: null },
    },
    notes: [],
  },
};

export const COMMANDER_PROFILE = compileFormatProfile(COMMANDER_PROFILE_INPUT);
export const MODERN_PROFILE = compileFormatProfile(MODERN_PROFILE_INPUT);
export const STANDARD_PROFILE = compileFormatProfile(STANDARD_PROFILE_INPUT);
export const BUILTIN_FORMAT_PROFILES = Object.freeze({
  commander: COMMANDER_PROFILE,
  modern: MODERN_PROFILE,
  standard: STANDARD_PROFILE,
});
export const BUILTIN_FORMAT_IDS = Object.freeze(Object.keys(BUILTIN_FORMAT_PROFILES));

// Commander-only guidance (precon floors, the Commander keep rule) is selected by
// the profile's identity, never by deck size.
export function isCommanderProfile(profile) {
  return profile?.id === COMMANDER_PROFILE.id;
}

export function getFormatProfile(id) {
  const profile = BUILTIN_FORMAT_PROFILES[id];
  if (!profile) {
    throw new Error(`unknown format "${id}"; built-in formats: ${BUILTIN_FORMAT_IDS.join(', ')}`);
  }
  return profile;
}

// The metadata every validation result carries. The profile hash pins the
// complete canonical object; the source hash pins the source manifest.
export function formatProfileIdentity(profile) {
  return Object.freeze({
    id: profile.id,
    name: profile.name ?? null,
    version: profile.version ?? null,
    effectiveDate: profile.effectiveDate ?? null,
    hash: profile.hash,
    sourceHash: profile.sourceHash ?? null,
  });
}

// The precon medians are Commander data. A profile without known floors gets
// this descriptor instead of a pass or fail: it names the format and the pinned
// profile source, and says the floor analysis is unsupported. A missing source
// stays unknown rather than borrowing Commander's.
export function unsupportedFloorProfile(profile) {
  const identity = profile && typeof profile.id === 'string' ? formatProfileIdentity(profile) : null;
  const id = identity?.id ?? null;
  const name = identity?.name ?? id;
  const version = identity?.version ?? null;
  const sourceHash = identity?.sourceHash ?? null;
  const label = name == null ? 'this format' : version ? `${name} ${version}` : name;
  const source = sourceHash == null ? 'source unknown (no pinned source content hash)' : `source ${sourceHash}`;
  const detail = `floor analysis is unsupported for ${label} (profile ${id ?? 'unknown'}; ${source})`;
  return Object.freeze({
    supported: false,
    format: Object.freeze({ id, name, version }),
    profile: identity,
    profileSource: sourceHash,
    detail,
    reason: `${detail}; no floors defined for ${id ?? 'this format'}`,
  });
}

// Draw consumers accept a bounded, resolved view of a play profile. These are
// consumer limits, not rules: a supplied rule outside them is reported unknown
// instead of driving an absurd hand or trial loop.
export const PLAY_SUPPORT_LIMITS = Object.freeze({
  minPlayers: 2,
  maxPlayers: 16,
  minStartingHandSize: 1,
  maxStartingHandSize: 20,
  maxFreeMulligans: 20,
  maxDrawsPerTurn: 20,
  minHandSize: 5,
});

function defaultPlayersFor(profile, rules) {
  if (profile.hash === COMMANDER_PROFILE.hash) {
    return { players: 4, reason: null };
  }
  if (profile.hash === MODERN_PROFILE.hash) {
    return { players: 2, reason: null };
  }
  const min = rules.players?.min ?? null;
  const max = rules.players?.max ?? null;
  if (Number.isInteger(min) && min === max) return { players: min, reason: null };
  return { players: null, reason: 'profile does not set a default player count; pass --players' };
}

/**
 * Resolve the play rules a draw consumer needs from one immutable profile.
 * A supplied profile is compiled again at this boundary, so a raw object is
 * pinned and a forged or mutated one is rejected. Every missing or unsupported
 * rule stays null with a reason; it never becomes a Commander default.
 */
export function resolvePlayProfile(profileInput, { players = null, onTheDraw = false } = {}) {
  if (players != null && (!Number.isInteger(players) || players < PLAY_SUPPORT_LIMITS.minPlayers || players > PLAY_SUPPORT_LIMITS.maxPlayers)) {
    throw new Error(`players must be an integer from ${PLAY_SUPPORT_LIMITS.minPlayers} to ${PLAY_SUPPORT_LIMITS.maxPlayers}`);
  }
  if (typeof onTheDraw !== 'boolean') throw new TypeError('onTheDraw must be a boolean');
  const profile = compileFormatProfile(profileInput);
  const rules = profile.rules.play ?? {};
  const reasons = [];
  const unknowns = { players: null, startingHandSize: null, mulligan: null, drawPerTurn: null, firstDraw: null };
  const note = (field, reason) => {
    if (!reason) return;
    unknowns[field] ??= reason;
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  let playerCount = players;
  if (playerCount == null) {
    const fallback = defaultPlayersFor(profile, rules);
    playerCount = fallback.players;
    note('players', fallback.reason);
  }
  if (playerCount != null && rules.players) {
    const min = rules.players.min ?? null;
    const max = rules.players.max ?? null;
    const outside = (min != null && playerCount < min) || (max != null && playerCount > max);
    if (outside) {
      const range = min != null && max != null ? `${min}-${max}` : min != null ? `at least ${min}` : `at most ${max}`;
      throw new Error(`players ${playerCount} is outside the profile's player count (${range})`);
    }
  }

  let startingHandSize = rules.startingHandSize ?? null;
  if (!Number.isInteger(startingHandSize)
    || startingHandSize < PLAY_SUPPORT_LIMITS.minStartingHandSize
    || startingHandSize > PLAY_SUPPORT_LIMITS.maxStartingHandSize) {
    note('startingHandSize', `rules.play.startingHandSize must be an integer from ${PLAY_SUPPORT_LIMITS.minStartingHandSize} to ${PLAY_SUPPORT_LIMITS.maxStartingHandSize}`);
    startingHandSize = null;
  }

  let freeMulligans = null;
  const mulligan = rules.mulligan;
  if (mulligan?.system !== 'london') {
    note('mulligan', 'rules.play.mulligan.system is missing or not "london"');
  } else if (!Number.isInteger(mulligan.freeMulligans)
    || mulligan.freeMulligans < 0
    || mulligan.freeMulligans > PLAY_SUPPORT_LIMITS.maxFreeMulligans) {
    note('mulligan', `rules.play.mulligan.freeMulligans must be an integer from 0 to ${PLAY_SUPPORT_LIMITS.maxFreeMulligans}`);
  } else if (mulligan.multiplayerOnly == null && mulligan.freeMulligans > 0) {
    note('mulligan', 'rules.play.mulligan.multiplayerOnly is missing, so the free mulligan count depends on the player count');
  } else if (mulligan.multiplayerOnly === true && playerCount == null) {
    note('mulligan', 'the free mulligan depends on the player count, which the profile does not set');
  } else {
    freeMulligans = mulligan.multiplayerOnly === true && playerCount <= 2 ? 0 : mulligan.freeMulligans;
  }

  const firstDraw = rules.firstDraw ?? {};
  const drawValues = [rules.drawPerTurn, firstDraw.drawPerTurn].filter((value) => value != null);
  let drawPerTurn = null;
  if (!drawValues.length) {
    note('drawPerTurn', 'rules.play.firstDraw.drawPerTurn is missing');
  } else if (new Set(drawValues).size > 1) {
    note('drawPerTurn', 'rules.play.drawPerTurn and rules.play.firstDraw.drawPerTurn disagree');
  } else if (!Number.isInteger(drawValues[0]) || drawValues[0] < 0 || drawValues[0] > PLAY_SUPPORT_LIMITS.maxDrawsPerTurn) {
    note('drawPerTurn', `the natural draw per turn must be an integer from 0 to ${PLAY_SUPPORT_LIMITS.maxDrawsPerTurn}`);
  } else {
    drawPerTurn = drawValues[0];
  }

  let startingPlayerSkipsFirstDraw = null;
  if (onTheDraw) {
    startingPlayerSkipsFirstDraw = false;
  } else if (firstDraw.startingPlayerSkips == null) {
    note('firstDraw', 'rules.play.firstDraw.startingPlayerSkips is missing');
  } else if (firstDraw.startingPlayerSkips === false) {
    startingPlayerSkipsFirstDraw = false;
  } else if (playerCount === 2) {
    // The starting player's first draw is skipped in a two-player game.
    startingPlayerSkipsFirstDraw = true;
  } else if (playerCount == null) {
    note('firstDraw', 'the starting player draw depends on the player count, which the profile does not set');
  } else if (firstDraw.skipOnlyInTwoPlayer === true) {
    startingPlayerSkipsFirstDraw = false;
  } else if (firstDraw.multiplayerSkips == null) {
    note('firstDraw', 'rules.play.firstDraw.multiplayerSkips is missing for a multiplayer game');
  } else {
    startingPlayerSkipsFirstDraw = firstDraw.multiplayerSkips;
  }

  const commanderMax = profile.rules.deck?.commanders?.max;
  const commanderMin = profile.rules.deck?.commanders?.min;
  const allowsCommanders = commanderMax === 0 ? false : commanderMax != null || commanderMin != null ? true : null;
  const openingHandKnown = startingHandSize != null && freeMulligans != null;
  const naturalDrawsKnown = drawPerTurn != null && startingPlayerSkipsFirstDraw != null;
  const play = Object.freeze({
    players: playerCount,
    onTheDraw,
    startingHandSize,
    freeMulligans,
    drawPerTurn,
    startingPlayerSkipsFirstDraw,
    minHandSize: PLAY_SUPPORT_LIMITS.minHandSize,
    commanderMode: allowsCommanders === false ? 'none' : allowsCommanders === true ? 'allowed' : 'unknown',
  });
  return Object.freeze({
    status: openingHandKnown && naturalDrawsKnown ? 'known' : 'unknown',
    profile: formatProfileIdentity(profile),
    profileObject: profile,
    play,
    unknowns: Object.freeze({ ...unknowns }),
    reasons: Object.freeze(reasons),
    openingHand: Object.freeze({ status: openingHandKnown ? 'known' : 'unknown', reasons: Object.freeze([unknowns.startingHandSize, unknowns.mulligan].filter(Boolean)) }),
    naturalDraws: Object.freeze({ status: naturalDrawsKnown ? 'known' : 'unknown', reasons: Object.freeze([unknowns.drawPerTurn, unknowns.firstDraw].filter(Boolean)) }),
    allowsCommanders,
  });
}

/** Natural draws on one turn, or null when the resolved draw rules are unknown. */
export function naturalDrawsOnTurn(play, turn) {
  if (!Number.isSafeInteger(turn) || turn < 1) throw new RangeError('turn must be a positive integer');
  if (!play || !Number.isInteger(play.drawPerTurn) || typeof play.startingPlayerSkipsFirstDraw !== 'boolean') return null;
  return turn === 1 && play.startingPlayerSkipsFirstDraw ? 0 : play.drawPerTurn;
}

/** Natural draws through the end of a turn, or null when the draw rules are unknown. */
export function naturalDrawsThroughTurn(play, turn) {
  if (!Number.isSafeInteger(turn) || turn < 0) throw new RangeError('turn must be a nonnegative integer');
  if (!play || !Number.isInteger(play.drawPerTurn) || typeof play.startingPlayerSkipsFirstDraw !== 'boolean') return null;
  return play.startingPlayerSkipsFirstDraw ? play.drawPerTurn * Math.max(0, turn - 1) : play.drawPerTurn * turn;
}
