import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, WUBRG, normalizeName } from './util.mjs';

export const ORACLE_TAG_SOURCE = 'Scryfall Tagger oracle_tags';
export const POPULARITY_LABEL = 'EDHREC rank via Scryfall';
export const REVIEWED_TUTORS_FILE = new URL('./reviewed-tutors.json', import.meta.url);
// Bump when data/cards.json changes shape so an older cache is named as stale.
// 4: per-face colours are kept, so multi-face colours are real after a refetch (#828).
export const CARD_SCHEMA_VERSION = 4;
// Every field mapBulkCard projects into data/cards.json. Add a field here when the
// code starts reading it; the emptiness check below then names old caches that lack it.
export const CARD_FIELDS = [
  'oracle_id',
  'name',
  'layout',
  'mana_cost',
  'cmc',
  'type_line',
  'oracle_text',
  'flavor_text',
  'artist',
  'illustration_id',
  'colors',
  'color_identity',
  'keywords',
  'legalities.commander',
  'legalities.modern',
  'legalities.standard',
  'game_changer',
  'edhrec_rank',
  'prices.usd',
  'prices.usd_foil',
  'prices.usd_etched',
  'produced_mana',
  'power',
  'toughness',
  'loyalty',
  'defense',
  'set',
  'released_at',
  'rarities',
  'first_released',
  'unreleased',
  'faces',
];
// Bracket-relevant Scryfall Tagger slugs. Parent tags expand through child_ids.
export const WANTED_ORACLE_TAGS = [
  'mass-land-denial',
  'freeze-land',
  'extra-turn',
  'sweeper',
  'tutor',
  'rule-of-law',
  'counterspell-free',
  'potentially-free',
  // Role seed (#643): mana-producer plus the text pattern cleared the 95% bar on #383;
  // the broader `ramp` root did not. `ramp` is kept only for scripts/measure-tag-precision.mjs.
  'mana-producer',
  'ramp',
  // These tags group deck lists in the app; no kit check reads them.
  'counterspell',
  'removal',
  'draw',
  'protection',
  'recursion',
  'hate-graveyard',
];

export async function loadCards(dataDir = DATA_DIR) {
  const file = path.join(dataDir, 'cards.json');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`card data not found at ${file}; run "node kit.mjs fetch" first`);
    }
    throw error;
  }
  return parseCards(text, file);
}

export function parseCards(text, file) {
  let cards;
  try {
    cards = JSON.parse(text);
  } catch {
    throw new Error(`card data at ${file} is not valid JSON; run "node kit.mjs fetch" again`);
  }
  if (!Array.isArray(cards)) throw new Error(`card data at ${file} is not an array; run "node kit.mjs fetch" again`);
  return cards;
}

function projectedValue(card, field) {
  let value = card;
  for (const part of field.split('.')) {
    if (value == null || typeof value !== 'object') return undefined;
    value = value[part];
  }
  return value;
}

// One line for a cache fetched before the code expected these fields, or written
// with values the code cannot use. The scan stops at the first card that has each field.
export const CARD_CACHE_MAX_AGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// #958: a seven-day-old cache is current; an older one is named with its fetch
// date, and a missing or unusable date is unknown freshness. This only warns:
// the kit never refreshes the cache on its own.
function cacheFreshnessProblem(meta, nowMs) {
  const fetchedAt = typeof meta?.fetched_at === 'string' ? Date.parse(meta.fetched_at) : NaN;
  if (!Number.isFinite(fetchedAt)) return 'data/meta.json has no usable fetched_at (cache freshness unknown)';
  const age = nowMs - fetchedAt;
  if (age <= CARD_CACHE_MAX_AGE_DAYS * DAY_MS) return null;
  return `data/meta.json fetched_at ${meta.fetched_at} is ${Math.floor(age / DAY_MS)} days old (more than ${CARD_CACHE_MAX_AGE_DAYS})`;
}

export function cacheSchemaWarning(meta, cards = [], { now = Date.now() } = {}) {
  const problems = [];
  if (meta?.schemaVersion == null) problems.push('data/meta.json has no schemaVersion');
  else if (meta.schemaVersion !== CARD_SCHEMA_VERSION) {
    problems.push(`data/meta.json schemaVersion ${meta.schemaVersion} is stale (code expects ${CARD_SCHEMA_VERSION})`);
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const freshness = cacheFreshnessProblem(meta, Number.isFinite(nowMs) ? nowMs : Date.now());
  if (freshness) problems.push(freshness);
  const empty = CARD_FIELDS.filter((field) => !cards.some((card) => projectedValue(card, field) != null));
  if (empty.length) problems.push(`field(s) empty on every card: ${empty.join(', ')}`);
  if (Array.isArray(meta?.fields) && meta.schemaVersion === CARD_SCHEMA_VERSION) {
    const unlisted = CARD_FIELDS.filter((field) => !meta.fields.includes(field));
    if (unlisted.length) problems.push(`data/meta.json does not list expected field(s): ${unlisted.join(', ')}`);
  }
  return problems.length ? `Card data warning: ${problems.join('; ')}. Refresh with "node kit.mjs fetch".` : null;
}

// Optional compact printing index: [Scryfall ID, set, collector number, Oracle ID].
// Price evidence is in prices.json; tuple identity stays backward compatible.
export async function loadPrintings(dataDir = DATA_DIR) {
  try {
    const rows = JSON.parse(await readFile(path.join(dataDir, 'printings.json'), 'utf8'));
    if (!Array.isArray(rows)) throw new Error('not an array');
    return rows;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`invalid printing index: ${error.message}`);
  }
}

export function loadReviewedTutors(file = REVIEWED_TUTORS_FILE) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`reviewed tutor list at ${file} is unreadable: ${error.message}`);
  }
  if (data == null || typeof data !== 'object' || !Array.isArray(data.cards)) {
    throw new Error(`reviewed tutor list at ${file} is missing "cards"`);
  }
  return data;
}

// Slim Scryfall Tagger file: {source, updated_at, tags: {slug: [oracle_id, ...]}, unreviewed_tutors: [oracle_id, ...]}.
// Returns a Set per wanted slug, or null when fetch never wrote the file.
export async function loadOracleTags(dataDir = DATA_DIR) {
  const file = path.join(dataDir, 'oracle-tags.json');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`oracle tag data at ${file} is not valid JSON; run "node kit.mjs fetch" again`);
  }
  if (data == null || typeof data !== 'object' || typeof data.tags !== 'object' || data.tags == null) {
    throw new Error(`oracle tag data at ${file} is missing "tags"; run "node kit.mjs fetch" again`);
  }
  const tags = new Map(
    WANTED_ORACLE_TAGS.map((slug) => [slug, new Set(Array.isArray(data.tags[slug]) ? data.tags[slug] : [])]),
  );
  const unreviewedTutors = new Set(Array.isArray(data.unreviewed_tutors) ? data.unreviewed_tutors : []);
  return { source: data.source ?? ORACLE_TAG_SOURCE, updated_at: data.updated_at ?? null, tags, unreviewedTutors };
}

export function parseOracleTagLines(text) {
  const rows = [];
  let lineNumber = 0;
  for (const line of String(text).split(/\r?\n/)) {
    lineNumber += 1;
    let trimmed = line.trim();
    if (lineNumber === 1) trimmed = trimmed.replace(/^\uFEFF/, '');
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      throw new Error(`could not parse Scryfall oracle_tags JSON at line ${lineNumber}`);
    }
  }
  return rows;
}

// Parent tags often have no direct taggings, so union a slug's taggings with every
// descendant's. A tag id is visited once, which also stops child/parent cycles.
export function expandOracleTags(rows, wanted = WANTED_ORACLE_TAGS) {
  const byId = new Map();
  const bySlug = new Map();
  for (const row of rows ?? []) {
    if (row == null || typeof row !== 'object') continue;
    if (row.id != null) byId.set(row.id, row);
    if (typeof row.slug === 'string') bySlug.set(row.slug, row);
  }
  const expanded = {};
  for (const slug of wanted) {
    const oracleIds = new Set();
    const root = bySlug.get(slug);
    if (root) {
      const seen = new Set();
      const pending = [root];
      while (pending.length) {
        const tag = pending.pop();
        const key = tag.id ?? tag.slug ?? tag;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const tagging of Array.isArray(tag.taggings) ? tag.taggings : []) {
          if (typeof tagging?.oracle_id === 'string' && tagging.oracle_id) oracleIds.add(tagging.oracle_id);
        }
        for (const childId of Array.isArray(tag.child_ids) ? tag.child_ids : []) {
          const child = byId.get(childId);
          if (child) pending.push(child);
        }
      }
    }
    expanded[slug] = [...oracleIds].sort();
  }
  return expanded;
}

export function buildOracleTagData(rows, { updatedAt = null, reviewedTutors = loadReviewedTutors() } = {}) {
  const tags = expandOracleTags(rows);
  // Land fetchers (tutor-land*) and seek effects aren't tutors for bracket purposes, as Commander Spellbook does.
  // A card that can also find a nonland card is a real tutor; lib/reviewed-tutors.json decides those. An unlisted
  // dual-tagged card stays out of the count but is recorded so analyze can name it as an unreviewed possible tutor.
  const landSlugs = rows.map((row) => row?.slug).filter((slug) => typeof slug === 'string' && /^tutor-(?:land|seek)/.test(slug));
  const notTutors = new Set(Object.values(expandOracleTags(rows, landSlugs)).flat());
  const review = new Map();
  for (const entry of reviewedTutors?.cards ?? []) {
    if (entry == null || typeof entry.oracle_id !== 'string' || typeof entry.tutor !== 'boolean') {
      throw new Error('reviewed tutor entries need an oracle_id and a boolean tutor');
    }
    review.set(entry.oracle_id, entry);
  }
  const unreviewedTutors = [];
  tags.tutor = tags.tutor.filter((id) => {
    if (!notTutors.has(id)) return true;
    const entry = review.get(id);
    if (entry) return entry.tutor;
    unreviewedTutors.push(id);
    return false;
  });
  return { source: ORACLE_TAG_SOURCE, updated_at: updatedAt, tags, unreviewed_tutors: unreviewedTutors.sort() };
}

// Scryfall documents edhrec_rank as a nullable integer. Old caches have no
// field, and malformed values stay unknown rather than becoming a rank.
export function popularityRank(card) {
  const value = card?.edhrec_rank;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

// Scryfall lists a card's related pieces in `all_parts`; only token entries are
// kept, so the deck report can name tokens without a second bulk request. `null`
// means an old cache (link unknown), while `[]` means the file has no token link.
function tokenParts(raw) {
  if (!Array.isArray(raw.all_parts)) return null;
  return raw.all_parts
    .filter((part) => part?.component === 'token' && typeof part.name === 'string' && part.name.trim())
    .map((part) => ({ id: part.id ?? null, name: part.name, component: 'token' }));
}

function unionFaceColors(faces) {
  if (!faces?.length || !faces.every((face) => Array.isArray(face.colors))) return null;
  return [...new Set(faces.flatMap((face) => face.colors))].sort((a, b) => WUBRG.indexOf(a) - WUBRG.indexOf(b));
}

// The colours the cache can vouch for, or null. Caches built before the face colours
// were kept stored [] for multi-face rows, so [] over such faces is unknown, not colourless.
export function cardColors(card) {
  if (!Array.isArray(card?.colors)) return null;
  if (!card.colors.length && Array.isArray(card.faces) && card.faces.some((face) => !Array.isArray(face?.colors))) return null;
  return card.colors;
}

export function mapBulkCard(raw) {
  const faces = Array.isArray(raw.card_faces)
    ? raw.card_faces.map((face) => ({
        name: face.name ?? null,
        mana_cost: face.mana_cost ?? null,
        type_line: face.type_line ?? null,
        oracle_text: face.oracle_text ?? null,
        flavor_text: face.flavor_text ?? null,
        illustration_id: face.illustration_id ?? null,
        produced_mana: Array.isArray(face.produced_mana) ? face.produced_mana : null,
        power: face.power ?? null,
        toughness: face.toughness ?? null,
        loyalty: face.loyalty ?? null,
        defense: face.defense ?? null,
        colors: Array.isArray(face.colors) ? face.colors : null,
      }))
    : null;
  const joinFaces = (field, separator) => {
    if (!faces?.length) return null;
    const values = faces.map((face) => face[field]).filter((value) => value != null && value !== '');
    return values.length ? values.join(separator) : null;
  };
  return {
    oracle_id: raw.oracle_id ?? null,
    name: raw.name ?? null,
    layout: raw.layout ?? null,
    mana_cost: raw.mana_cost ?? joinFaces('mana_cost', ' // '),
    cmc: typeof raw.cmc === 'number' ? raw.cmc : null,
    type_line: raw.type_line ?? joinFaces('type_line', ' // '),
    oracle_text: raw.oracle_text ?? joinFaces('oracle_text', '\n//\n'),
    // Face text follows oracle_text: the top-level field when Scryfall has it,
    // otherwise each face's text joined so a multi-face card keeps both.
    flavor_text: raw.flavor_text ?? joinFaces('flavor_text', '\n//\n'),
    // Scryfall prints the artist at card level even for multi-face cards, so the
    // plain name is enough; artist_ids would add bytes without a search use.
    artist: raw.artist ?? null,
    // Multi-face cards usually carry the illustration ID per face; search checks
    // the card value and every face, so neither is silently unknown.
    illustration_id: raw.illustration_id ?? null,
    // Scryfall sends null colours on multi-face rows; the faces' union is the card's colours, and null stays unknown.
    colors: Array.isArray(raw.colors) ? raw.colors : unionFaceColors(faces),
    color_identity: Array.isArray(raw.color_identity) ? raw.color_identity : null,
    keywords: Array.isArray(raw.keywords) ? raw.keywords : [],
    legalities: {
      commander: raw.legalities?.commander ?? null,
      modern: raw.legalities?.modern ?? null,
      standard: raw.legalities?.standard ?? null,
    },
    game_changer: raw.game_changer ?? null,
    edhrec_rank: popularityRank(raw),
    prices: {
      usd: raw.prices?.usd ?? null,
      usd_foil: raw.prices?.usd_foil ?? null,
      usd_etched: raw.prices?.usd_etched ?? null,
    },
    produced_mana: Array.isArray(raw.produced_mana) ? raw.produced_mana : null,
    power: raw.power ?? null,
    toughness: raw.toughness ?? null,
    loyalty: raw.loyalty ?? null,
    defense: raw.defense ?? null,
    set: raw.set ?? null,
    released_at: raw.released_at ?? null,
    // Printing-wide facts are filled by reduceBulk from the paper printing index;
    // an oracle bulk row (or an old cache) has no rarity or first release here.
    rarities: null,
    first_released: null,
    unreleased: null,
    faces,
    all_parts: tokenParts(raw),
  };
}

export const isOrdinaryCard = card => !/\b(?:Token|Emblem|Art Series)\b/i.test(card.type_line ?? '') && !/^\s*Card(?:\s*\/\/\s*Card)*\s*$/i.test(card.type_line ?? '');

export function createNameIndex(cards) {
  const full = new Map(), faces = new Map();
  const add = (map, name, card) => {
    const key = normalizeName(name);
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(card);
  };
  for (const card of cards) {
    if (!card) continue;
    add(full, card.name, card);
    for (const face of card.faces ?? []) add(faces, face?.name, card);
  }
  const index = new Map();
  for (const key of new Set([...full.keys(), ...faces.keys()])) {
    let candidates = [...(full.get(key) ?? [])];
    if (!candidates.some(isOrdinaryCard)) {
      const viaFace = [...(faces.get(key) ?? [])];
      if (viaFace.some(isOrdinaryCard) || !candidates.length) candidates = viaFace;
    }
    const ordinary = candidates.filter(isOrdinaryCard);
    if (ordinary.length) candidates = ordinary;
    const playable = candidates.filter(card => ['legal', 'banned'].includes(card.legalities?.commander));
    if (playable.length) candidates = playable;
    index.set(key, candidates);
  }
  return index;
}

export function indexByName(cards) {
  const index = new Map();
  for (const [key, candidates] of createNameIndex(cards)) {
    if (candidates.length === 1 && typeof candidates[0].oracle_id === 'string' && candidates[0].oracle_id.trim()) index.set(key, candidates[0]);
  }
  return index;
}

export const unknownNameMessage = name => `no card found for "${name}"`;

export function resolveName(index, query) {
  const wanted = normalizeName(query);
  if (!wanted) return { unknown: true };
  let candidates = index.get(wanted);
  if (!candidates) {
    const keys = [...index.keys()];
    let matching = keys.filter(key => key.startsWith(wanted));
    if (!matching.length) matching = keys.filter(key => key.includes(wanted));
    candidates = [...new Set(matching.flatMap(key => index.get(key)))];
  }
  if (candidates.length === 1) return { card: candidates[0] };
  if (candidates.length > 1) return { ambiguous: candidates.map(card => card.name), matches: candidates };
  return { unknown: true };
}
