import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeName } from './util.mjs';

// Shipped written card lists: lib/commander-cards.json, checked into git.
// { schema_version: 1, source, lists: { "<commander name>": ["<card name>", ...] }, mana_limits?: { name: number } }
export const COMMANDER_CARDS_FILE = new URL('./commander-cards.json', import.meta.url);
const isObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);
const storeName = (file) => (file instanceof URL ? fileURLToPath(file) : String(file));
let defaultStore = null;

// A missing file is an empty store. Anything else wrong throws: never a silent pass.
export function loadCommanderCards(file = COMMANDER_CARDS_FILE) {
  if (file === COMMANDER_CARDS_FILE && defaultStore) return defaultStore;
  const name = storeName(file);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      const empty = { source: '', byName: new Map(), manaLimits: new Map() };
      if (file === COMMANDER_CARDS_FILE) defaultStore = empty;
      return empty;
    }
    throw new Error(`commander cards ${name} is unreadable: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`commander cards ${name} is not valid JSON: ${error.message}`);
  }
  const bad = (why) => new Error(`malformed commander cards ${name}: ${why}`);
  if (!isObject(data) || data.schema_version !== 1) throw bad('schema_version must be 1');
  if (typeof data.source !== 'string') throw bad('source must be text');
  if (!isObject(data.lists)) throw bad('"lists" must be an object');
  const byName = new Map();
  for (const [commander, cards] of Object.entries(data.lists)) {
    if (!commander.trim()) throw bad('commander names must be non-empty text');
    if (!Array.isArray(cards) || cards.some((card) => typeof card !== 'string' || !card.trim())) {
      throw bad(`list for ${commander} must be an array of non-empty card names`);
    }
    byName.set(normalizeName(commander), cards);
  }
  const manaLimits = new Map();
  if (data.mana_limits !== undefined) {
    if (!isObject(data.mana_limits)) throw bad('"mana_limits" must be an object');
    for (const [commander, value] of Object.entries(data.mana_limits)) {
      if (!Object.hasOwn(data.lists, commander)) throw bad(`mana_limits commander ${commander} has no list`);
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 3.52 || value > 8) {
        throw bad(`mana limit for ${commander} must be a finite number above 3.52 and at most 8`);
      }
      manaLimits.set(normalizeName(commander), value);
    }
  }
  const store = { source: data.source, byName, manaLimits };
  if (file === COMMANDER_CARDS_FILE) defaultStore = store;
  return store;
}

export function writtenDecks(store, commanders) {
  const names = (Array.isArray(commanders) ? commanders : []).map((entry) => typeof entry === 'string' ? entry : entry?.name);
  if (!store || names.length !== 1) return [];
  const [name] = names;
  if (typeof name !== 'string' || !name.trim()) return [];
  const list = store.byName.get(normalizeName(name));
  if (!Array.isArray(list) || !list.length) return [];
  // Nested 40/60/all decks turn a card's place in the list into its weight.
  const make = (cards) => ({ source: 'written', name, commanders: [name], cards: cards.map((card) => ({ name: card, quantity: 1 })) });
  return [make(list.slice(0, 40)), make(list.slice(0, 60)), make(list)];
}

const OFFICIAL_PRECON_SOURCES = new Set(['precons', 'forge-precons']);
// A merged duplicate (dedupeRefDecks) keeps the first source and lists every source in provenance,
// so a precon merged with a player's copy must fail the provenance check too.
const isOfficialPreconDeck = (deck) => typeof deck?.source === 'string'
  && OFFICIAL_PRECON_SOURCES.has(deck.source)
  && (deck.provenance === undefined
    || (Array.isArray(deck.provenance) && deck.provenance.every((source) => OFFICIAL_PRECON_SOURCES.has(source))));

export function referenceDecksFor(realDecks, store, commanders) {
  const real = Array.isArray(realDecks) ? realDecks : [];
  const onlyPrecons = real.length > 0 && real.every(isOfficialPreconDeck);
  const written = real.length === 0 || onlyPrecons ? writtenDecks(store, commanders) : [];
  return { decks: [...real, ...written], written };
}

export function manaLimitFor(store, commanders) {
  const names = (Array.isArray(commanders) ? commanders : []).map((entry) => typeof entry === 'string' ? entry : entry?.name);
  if (!store?.manaLimits?.get || names.length !== 1) return null;
  const [name] = names;
  if (typeof name !== 'string' || !name.trim()) return null;
  const limit = store.manaLimits.get(normalizeName(name));
  return typeof limit === 'number' ? limit : null;
}
