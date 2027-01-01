import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DATA_DIR = path.join(ROOT, 'data');
export const USER_AGENT = 'mtg-deck-kit/0.1';
export const WUBRG = 'WUBRG';

export function requestHeaders(accept = 'application/json') {
  return { 'User-Agent': USER_AGENT, Accept: accept };
}

export function normalizeName(name) {
  // Blank-name cards ("_____ Goblin") are typed with any number of underscores.
  return String(name ?? '').trim().toLowerCase().replace(/_{2,}/g, '_____');
}

const landType = (type) => /\bLand\b/i.test(type ?? '');
const faceTypes = (card) => card?.faces?.length > 1 && card.faces.every((face) => typeof face.type_line === 'string')
  ? card.faces.map((face) => face.type_line)
  : String(card?.type_line ?? '').split(/\s*\/\/\s*/);

export function isSpellLand(card) {
  const types = faceTypes(card);
  return card?.layout === 'modal_dfc' && types.length === 2 && types.filter(landType).length === 1;
}

export function isLand(card) {
  const types = faceTypes(card);
  // A transform with a nonland front and land back cannot be played as a land.
  return landType(types[0]) || isSpellLand(card);
}

export function ambiguousLand(card) {
  if (typeof card?.type_line !== 'string') return true;
  const types = faceTypes(card);
  if (types.length < 2) return false;
  if (types.some((type) => typeof type !== 'string' || !type)) return true;
  return !card.layout && !landType(types[0]) && types.slice(1).some(landType);
}

export function isBasicLand(card) {
  return /\bBasic\b/i.test(card?.type_line ?? '') && /\bLand\b/i.test(card?.type_line ?? '');
}

// #208: the only basics a deck-builder may assume are supplied for free. Snow-Covered
// basics are ordinary cards: they are priced and must be owned or bought. Match the
// exact English names, so "Snow-Covered Plains" never matches "Plains".
export const SUPPLIED_BASIC_NAMES = Object.freeze(['Plains', 'Island', 'Swamp', 'Mountain', 'Forest', 'Wastes']);
const suppliedBasicNames = new Set(SUPPLIED_BASIC_NAMES);

export function isSuppliedBasic(card) {
  return suppliedBasicNames.has(card?.name);
}

export function isLegendaryCreature(card) {
  const type = card?.type_line ?? '';
  return /\bLegendary\b/i.test(type) && /\bCreature\b/i.test(type);
}

export function isBackground(card) {
  return /\bBackground\b/i.test(card?.type_line ?? '');
}

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
};

// Copy limit from the card's own deck-building text:
//   "A deck can have any number of cards named Relentless Rats." -> unlimited
//   "A deck can have up to seven cards named Seven Dwarves." -> 7
//   otherwise 1, which is the Commander singleton rule.
export function singletonLimit(card) {
  const text = card?.oracle_text ?? '';
  if (/deck can have any number of cards named|may have any number of .* named/i.test(text)) {
    return Number.POSITIVE_INFINITY;
  }
  const capped = text.match(/\bdeck can have up to ([a-z]+|\d+) cards? named\b/i);
  if (capped) {
    const word = capped[1].toLowerCase();
    const value = NUMBER_WORDS[word] ?? Number(word);
    if (Number.isInteger(value) && value > 1) return value;
  }
  return 1;
}

export function hasAnyNumberRule(card) {
  return singletonLimit(card) === Number.POSITIVE_INFINITY;
}

export function canBeCommander(card) {
  return /can be your commander/i.test(card?.oracle_text ?? '');
}

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function choose(n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) return 0;
  k = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return result;
}

// Exact binomial coefficient as a BigInt, for ratios whose direct double
// product would overflow to Infinity. The hot path stays in choose() above so
// normal deck sizes keep their exact historical floating-point results.
export function chooseExact(n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) return 0n;
  k = Math.min(k, n - k);
  let result = 1n;
  for (let i = 1; i <= k; i += 1) result = (result * BigInt(n - k + i)) / BigInt(i);
  return result;
}

export function round(value, digits = 4) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatProbability(value) {
  return value == null || !Number.isFinite(value) ? 'unknown' : value.toFixed(4);
}

export function formatPrice(value) {
  return value == null || !Number.isFinite(value) ? 'unknown' : `$${value.toFixed(2)}`;
}

export function colorString(colors) {
  if (!Array.isArray(colors)) return 'unknown';
  return colors.length ? colors.join('') : 'none';
}

export function uniqueBy(items, key) {
  const seen = new Set();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
