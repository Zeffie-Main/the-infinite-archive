import { createNameIndex } from './data.mjs';
import { normalizeName } from './util.mjs';

function parsePrinting(value) {
  let text = value.trim();
  let finish = null;
  const marker = text.match(/\s*\*([A-Z0-9]+)\*\s*$/i);
  if (marker) {
    if (marker[1].toUpperCase() === 'F') finish = 'foil';
    else if (marker[1].toUpperCase() === 'E') finish = 'etched';
    text = text.slice(0, marker.index).trim();
  }
  const printing = text.match(/\(([A-Z0-9]{1,16})\)\s+(\S+)\s*$/i);
  if (!printing) return { name: text, setCode: null, collectorNumber: null, finish };
  return {
    name: text.slice(0, printing.index).trim(),
    setCode: printing[1],
    collectorNumber: printing[2],
    finish: finish ?? 'nonfoil',
  };
}

function cleanCardName(value) {
  let name = value.trim();
  let previous;
  do {
    previous = name;
    name = parsePrinting(name).name;
  } while (name !== previous);
  return name;
}

const EXCLUDED_SECTIONS = new Set(['sideboard', 'maybeboard', 'companion']);

// Section headings arrive plain (`Deck`), bracketed (`[Commander]`, the MTGO
// .dek export) or behind a comment marker (`// Commander`, `# Sideboard`). A
// comment that is not one of these names stays a comment (#938).
const SECTION_HEADINGS = new Map([
  ['commander', 'commander'],
  ['deck', 'main'],
  ['main', 'main'],
  ['mainboard', 'main'],
  ['sideboard', 'sideboard'],
  ['maybeboard', 'maybeboard'],
  ['companion', 'companion'],
]);

// The Infinite Archive's deck import only reads `// <board>` markers.
export const deckHeading = (section) => `// ${section === 'main' ? 'MAINBOARD' : section.toUpperCase()}`;

function sectionHeading(text) {
  const cleaned = text.trim().replace(/:$/, '');
  const bracketed = cleaned.match(/^\[(.*)\]$/);
  const name = (bracketed ? bracketed[1] : cleaned).trim().toLowerCase();
  return SECTION_HEADINGS.get(name) ?? null;
}

// Pasted lists often carry typographic quotes from a word processor or website.
// Normalise them for lookup only; the entry and unknown name keep the original spelling.
const TYPOGRAPHIC_SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u2035\u02BC\u02B9\u0060\u00B4]/g;
const TYPOGRAPHIC_DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u2036]/g;

function normalizeListQuotes(value) {
  return String(value).replace(TYPOGRAPHIC_SINGLE_QUOTES, "'").replace(TYPOGRAPHIC_DOUBLE_QUOTES, '"');
}

function findCandidates(index, name) {
  const normalized = normalizeListQuotes(name);
  const exact = index.get(normalizeName(normalized));
  if (exact || !normalized.includes(' / ')) return exact ?? [];
  // A single slash is how split and modal cards are often pasted. Retry only
  // when the full name is unknown, so a real single-slash name keeps priority.
  return index.get(normalizeName(normalized.replaceAll(' / ', ' // '))) ?? [];
}

export function parseDeckText(text, { commanders = [] } = {}) {
  const entries = [];
  let section = 'main';
  let commanderSeen = false;
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      // A blank separator ends the commander block, so a pasted list without a
      // `Deck` heading does not turn its 99 into extra commanders (#938).
      if (section === 'commander' && commanderSeen) section = 'main';
      continue;
    }
    // A trailing hash comment annotates the line; it is not part of the name.
    const uncommented = line.replace(/\s+#.*$/, '').trim();
    // A leading comment marker can still introduce a section heading.
    const commented = uncommented.match(/^(?:\/\/+|#+)\s*(.*)$/);
    const heading = sectionHeading(commented ? commented[1] : uncommented);
    if (heading) {
      section = heading;
      continue;
    }
    if (commented) continue;
    const match = uncommented.match(/^(\d+)\s*[xX]?\s+(.+)$/);
    const prefixed = match ? null : uncommented.match(/^[xX](\d+)\s+(.+)$/);
    const trailing = match || prefixed ? null : uncommented.match(/^(.*\S)\s+[xX×]\s*(\d+)$/);
    const quantity = match
      ? Number.parseInt(match[1], 10)
      : prefixed
        ? Number.parseInt(prefixed[1], 10)
        : trailing ? Number.parseInt(trailing[2], 10) : 1;
    const cardText = match ? match[2] : prefixed ? prefixed[2] : trailing ? trailing[1] : uncommented;
    const { setCode, collectorNumber, finish } = parsePrinting(cardText);
    const inputName = cleanCardName(cardText);
    if (!inputName) continue;
    entries.push({ inputName, setCode, collectorNumber, finish, section, quantity, raw: rawLine });
    if (section === 'commander') commanderSeen = true;
  }
  for (const name of commanders) {
    const { setCode, collectorNumber, finish } = parsePrinting(name);
    const inputName = cleanCardName(name);
    if (!inputName) continue;
    entries.push({
      inputName,
      setCode,
      collectorNumber,
      finish,
      section: 'commander',
      quantity: 1,
      raw: name,
      fromFlag: true,
    });
  }
  return { entries };
}

export function resolveDeck(parsed, cards) {
  const index = createNameIndex(cards);
  const commanders = [];
  const main = [];
  const excluded = [];
  const unknown = new Map();
  const excludedUnknown = [];
  for (const entry of parsed.entries) {
    const candidates = findCandidates(index, entry.inputName);
    const card = candidates.length === 1 && typeof candidates[0].oracle_id === 'string' && candidates[0].oracle_id.trim()
      ? candidates[0]
      : undefined;
    if (!card) {
      if (EXCLUDED_SECTIONS.has(entry.section)) {
        excludedUnknown.push({ name: entry.inputName, quantity: entry.quantity, section: entry.section });
        continue;
      }
      const key = normalizeName(normalizeListQuotes(entry.inputName));
      const existing = unknown.get(key);
      if (existing) existing.quantity += entry.quantity;
      else unknown.set(key, { name: entry.inputName, quantity: entry.quantity });
      continue;
    }
    const resolved = { ...entry, card };
    if (entry.section === 'commander') commanders.push(resolved);
    else if (EXCLUDED_SECTIONS.has(entry.section)) excluded.push(resolved);
    else main.push(resolved);
  }
  return {
    commanders,
    main,
    excluded,
    excludedUnknown,
    unknown: [...unknown.values()],
    entries: [...commanders, ...main],
  };
}

// resolveDeck treats a name that matches more than one cache card as unknown.
// Callers that own the UI need to tell that collision from a card missing from
// the cache, so report the candidates instead of silently dropping the line.
export function ambiguousDeckCards(parsed, cards) {
  const index = createNameIndex(cards);
  const ambiguous = new Map();
  for (const entry of parsed.entries) {
    const candidates = findCandidates(index, entry.inputName);
    if (candidates.length > 1) {
      ambiguous.set(normalizeName(normalizeListQuotes(entry.inputName)), {
        name: entry.inputName,
        matches: candidates.map((card) => card.name),
      });
    }
  }
  return [...ambiguous.values()];
}

export function excludedSummary(deck) {
  const counts = new Map();
  for (const entry of [...(deck.excluded ?? []), ...(deck.excludedUnknown ?? [])]) {
    const label = entry.section[0].toUpperCase() + entry.section.slice(1);
    counts.set(label, (counts.get(label) ?? 0) + entry.quantity);
  }
  return [...counts].map(([label, quantity]) => `${label} ${quantity}`).join(', ');
}

export function deckCardNames(deck) {
  return {
    main: deck.main.map((entry) => entry.card.name),
    commanders: deck.commanders.map((entry) => entry.card.name),
  };
}
