import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, isBasicLand, isLand, normalizeName, requestHeaders } from './util.mjs';
import { textSimilarity } from './text-similarity.mjs';
import { fetchPreconCatalog, loadPrecon, loadPreconCatalog, mapLimit, DEFAULT_FORGE_DIR, parseForgeDck } from './forge.mjs';
import { commanderCardEligibility, commanderEligibility } from './validate.mjs';

export const PFIRPFEL_URL = 'https://codeload.github.com/pfirpfel/commander-decks/tar.gz/refs/heads/main';
export const CEDH_DDB_URL = 'https://raw.githubusercontent.com/cEDH-Decklist-Database/cEDH-Decklist-Database/main/_data/database.json';
export const REFS_FILE = 'refs.json';
export const REFS_CREDIT =
  'Credits: Scryfall prices; MTGJSON official precons; pfirpfel/commander-decks by Michael Kuenzli (CC BY 4.0); cEDH Decklist Database (MIT, © 2020 AverageDragon); Forge and forge-extras (GPL-3.0).';

// #374: below ten decks one list moves a card's share by more than ten points
// (1/10), so a smaller sample is a set of ideas, not a frequency estimate.
export const REF_SMALL_SAMPLE_DECKS = 10;

export function referenceSampleWarning(decks) {
  const n = Number(decks);
  if (!Number.isInteger(n) || n <= 0 || n >= REF_SMALL_SAMPLE_DECKS) return null;
  return `small sample: ${n} deck${n === 1 ? '' : 's'}; treat as ideas`;
}

// A commander can be stored by its full split/transform name or by one face.
// Compare aliases so "The Prismatic Bridge" and
// "Esika, God of the Tree // The Prismatic Bridge" match either way.
export function commanderAliases(name) {
  const text = String(name ?? '').trim();
  if (!text) return [];
  const faces = text
    .split(/\s*\/\/\s*|\s+\/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set([text, ...faces])];
}

export function commanderMatches(stored, wanted) {
  const wantedAliases = new Set(commanderAliases(wanted).map(normalizeName).filter(Boolean));
  return commanderAliases(stored).some((alias) => wantedAliases.has(normalizeName(alias)));
}

const asArray = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

// --- Minimal tar reader -----------------------------------------------------
// 512-byte headers: name 0..100, octal size 124..136, typeflag 156, ustar prefix 345..500.
// Regular files are typeflag '0' or '\0'; pax 'g'/'x' entries and anything else are skipped.

function readTarField(header, start, length) {
  const bytes = header.subarray(start, start + length);
  const nul = bytes.indexOf(0);
  return (nul === -1 ? bytes : bytes.subarray(0, nul)).toString('utf8').trim();
}

function readTarOctal(header, start, length) {
  const value = Number.parseInt(readTarField(header, start, length), 8);
  return Number.isFinite(value) ? value : 0;
}

export function readTar(buffer) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const entries = [];
  let offset = 0;
  while (offset + 512 <= source.length) {
    const header = source.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // end of archive
    const name = readTarField(header, 0, 100);
    const size = readTarOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const prefix = readTarField(header, 345, 155);
    const dataStart = offset + 512;
    if (dataStart + size > source.length) break; // truncated archive
    if ((typeflag === '0' || typeflag === '\0') && name) {
      entries.push({ name: prefix ? `${prefix}/${name}` : name, data: source.subarray(dataStart, dataStart + size) });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// --- MTGO deck parser -------------------------------------------------------
// `1 Card Name` lines in a main block, a blank line, then a 1-2 line commander
// block. Some decks put the commanders first and a couple have no blank line;
// the commander block is whichever block has 1-2 lines. Files with a single
// block (no blank line) keep commanders: [].

export function parseMtgo(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const blocks = [];
  let current = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (current.length) {
        blocks.push(current);
        current = [];
      }
      continue;
    }
    if (line.startsWith('//')) continue;
    const match = line.match(/^(\d+)\s+(.+)$/);
    const quantity = match ? Number.parseInt(match[1], 10) : 1;
    const name = (match ? match[2] : line).trim();
    if (!name) continue;
    current.push({ name, quantity });
  }
  if (current.length) blocks.push(current);
  if (!blocks.length) return { cards: [], commanders: [] };
  if (blocks.length === 1) return { cards: blocks[0], commanders: [] };
  // A real main block is long, so the commander block is the 1–2 line block.
  // When a tiny synthetic file has more than one short block, a two-line block
  // (partners or a Background) wins over a one-line block, and the later block
  // wins a tie (the common "main, blank line, commanders" layout).
  const candidates = blocks.filter((block) => block.length <= 2);
  const commanderBlock = candidates.length
    ? candidates.reduce((best, block) => (block.length >= best.length ? block : best))
    : blocks[blocks.length - 1];
  return {
    cards: blocks.filter((block) => block !== commanderBlock).flat(),
    commanders: commanderBlock.map((entry) => entry.name),
  };
}

export function parseForgePrecon(text, file = '') {
  const name = String(text).match(/^\s*Name=(.*)$/im)?.[1]?.trim() || path.basename(file, '.dck');
  const parsed = parseForgeDck(text);
  const commanders = [], cards = [];
  for (const entry of parsed.entries) {
    // Forge marks some printings with a trailing "+" ("Atraxa, Praetors' Voice+").
    const card = { name: entry.inputName.split('|')[0].trim().replace(/\+$/, '').trim(), quantity: entry.quantity };
    if (entry.section === 'commander') commanders.push(card.name); else cards.push(card);
  }
  return { name, commanders, cards };
}

// Forge names carry "[SET] [YEAR]" suffixes, so match MTGJSON precons on the commander set alone.
export function dedupeForgePrecons(forgeDecks, precons) {
  const key = (d) => (d.commanders ?? []).map(normalizeName).sort().join('|');
  const keys = new Set((precons ?? []).map(key));
  const kept = (forgeDecks ?? []).filter(d => !keys.has(key(d)));
  return { kept, skipped: (forgeDecks ?? []).length - kept.length };
}

// #377: exact list identity across sources. Commanders and non-commander card
// quantities are normalized and sorted, so a list mirrored by another source
// fingerprints the same even when the commander is also listed with the cards
// (Archidekt does that). A list with missing commanders or cards has no
// fingerprint, so unknown data is never merged.
export function deckFingerprint(deck) {
  // Aggregate records count several decks at once; never guess them apart.
  if (Number.isFinite(deck?.decks) && deck.decks !== 1) return null;
  const rawCommanders = Array.isArray(deck?.commanders) ? deck.commanders.filter(Boolean) : [];
  const commanders = [...new Set(rawCommanders.map(normalizeName).filter(Boolean))].sort();
  if (!commanders.length || !Array.isArray(deck?.cards) || !deck.cards.length) return null;
  const commanderNames = new Set(rawCommanders.flatMap(commanderAliases).map(normalizeName).filter(Boolean));
  const quantities = new Map();
  for (const card of deck.cards) {
    const name = normalizeName(card?.name);
    if (!name) return null;
    if (commanderNames.has(name)) continue;
    const quantity = card?.quantity;
    if (!Number.isInteger(quantity) || quantity <= 0) return null;
    quantities.set(name, (quantities.get(name) ?? 0) + quantity);
  }
  if (!quantities.size) return null;
  const cards = [...quantities].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify([commanders, cards]);
}

// #377: mirrored copies of one list (pfirpfel paper/online, a precon in two
// sources) count once. Only exact full lists are merged; aggregate records
// pass through untouched. `provenance` keeps every source that supplied a kept
// list.
export function dedupeRefDecks(decks) {
  const kept = [];
  const seen = new Map();
  let skipped = 0;
  for (const deck of decks ?? []) {
    const fingerprint = deckFingerprint(deck);
    if (fingerprint == null) {
      kept.push(deck);
      continue;
    }
    const existing = seen.get(fingerprint);
    if (!existing) {
      const provenance = Array.isArray(deck.provenance) ? deck.provenance : [];
      const record = { ...deck, provenance: [...new Set([...provenance, deck.source ?? 'reference'])] };
      seen.set(fingerprint, record);
      kept.push(record);
      continue;
    }
    skipped += 1;
    const source = deck.source ?? 'reference';
    if (!existing.provenance.includes(source)) existing.provenance.push(source);
  }
  return { kept, skipped };
}

// --- Pure queries -----------------------------------------------------------

// #376: a pair query requires the same commander set, not just one common
// commander. Alias matching (full name vs one face) and order stay irrelevant,
// and the count must agree, so one partner or an extra commander fails.
export function commanderSetMatches(storedNames, wantedNames) {
  const stored = Array.isArray(storedNames) ? storedNames.filter(Boolean) : [];
  const wanted = Array.isArray(wantedNames) ? wantedNames.filter(Boolean) : [];
  if (!wanted.length || stored.length !== wanted.length) return false;
  const remaining = [...stored];
  for (const name of wanted) {
    const index = remaining.findIndex((candidate) => commanderMatches(candidate, name));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

// #379: explain why a requested name cannot lead a Commander deck, using the
// kit's own eligibility rules. Known ineligible cards get an actionable sentence;
// missing card facts stay "eligibility unknown". A legal pair is silent even
// when one half only works as a Background partner.
const COMMANDER_REASON = "can't be a commander: it isn't a legendary creature and doesn't say it can be your commander.";

export function commanderEligibilityIssues(names, index) {
  const entries = [];
  const seen = new Set();
  for (const name of names ?? []) {
    if (!name) continue;
    const card = index?.get(normalizeName(name)) ?? null;
    const key = card?.oracle_id ?? (card ? normalizeName(card.name) : normalizeName(name));
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ name, card });
  }
  if (!entries.length) return [];
  const resolved = entries.filter((entry) => entry.card);
  const setCheck = resolved.length
    ? commanderEligibility({ commanders: resolved.map(({ card }) => ({ card, quantity: 1 })) })
    : null;
  const factsComplete = entries.every(({ card }) =>
    card && card.legalities?.commander != null && !['banned', 'not_legal'].includes(card.legalities.commander));
  if (setCheck?.status === 'pass' && factsComplete) return [];
  const issues = [];
  for (const { name, card } of entries) {
    if (!card) {
      issues.push({ name, status: 'unknown', message: `${name}: eligibility unknown (card data is missing).` });
      continue;
    }
    if (!card.legalities || card.legalities.commander == null) {
      issues.push({ name, status: 'unknown', message: `${name}: eligibility unknown (Commander legality is missing).` });
      continue;
    }
    const legality = card.legalities.commander;
    if (legality === 'banned' || legality === 'not_legal') {
      issues.push({
        name,
        status: 'fail',
        message: `${name} can't be a commander: it is ${legality === 'banned' ? 'banned' : 'not legal'} in Commander.`,
      });
      continue;
    }
    const eligibility = commanderCardEligibility(card);
    if (eligibility === 'not_legal') {
      issues.push({ name, status: 'fail', message: `${name} ${COMMANDER_REASON}` });
    } else if (eligibility === 'unknown') {
      issues.push({ name, status: 'unknown', message: `${name}: eligibility unknown (type line or rules text is missing).` });
    }
  }
  if (!issues.length && setCheck && setCheck.status !== 'pass') {
    issues.push({
      name: resolved.map((entry) => entry.name).join(' + '),
      status: setCheck.status === 'unknown' ? 'unknown' : 'fail',
      message: `Commander eligibility ${setCheck.status === 'unknown' ? 'unknown' : 'failed'}: ${setCheck.detail || 'the commander set is not legal'}.`,
    });
  }
  return issues;
}

// cEDH entries whose commander list includes any of the given (canonical) names.
// `exactSet` makes a multi-commander request require the whole pair instead.
export function cedhEntriesFor(refs, commanderNames, { exactSet = false } = {}) {
  const wanted = (commanderNames ?? []).filter(Boolean);
  if (!wanted.length) return [];
  return (refs?.cedh ?? []).filter((entry) =>
    exactSet
      ? commanderSetMatches(entry.commanders, wanted)
      : (entry.commanders ?? []).some((name) => wanted.some((wantedName) => commanderMatches(name, wantedName))),
  );
}

// #952: analyze's cEDH hint is about the deck's whole commander set, so a
// shared partner never suggests a different pair's bracket-5 ceiling.
export function analyzeCedhEntries(refs, commanderNames) {
  return cedhEntriesFor(refs, commanderNames, { exactSet: true });
}

// #954: cached official precons that can be printed as a benchmark list. The
// MTGJSON catalog and Forge's commander precons are both supported sources.
export const CACHED_PRECON_SOURCES = ['precons', 'forge-precons'];

// Match a cached precon by title or commander. A missing or ambiguous match
// returns a diagnostic instead of a partial deck.
export function selectCachedPrecon(refs, title) {
  const query = normalizeName(String(title ?? '').trim());
  if (!query) return { status: 'missing', reason: 'a precon title or commander is required' };
  const candidates = (refs?.decks ?? []).filter((deck) => CACHED_PRECON_SOURCES.includes(deck.source));
  const matches = candidates.filter((deck) => normalizeName(deck.name).includes(query)
    || (deck.commanders ?? []).some((name) => normalizeName(name).includes(query)));
  if (!matches.length) {
    return { status: 'missing', reason: `no cached official precon matches "${String(title).trim()}"`, sources: CACHED_PRECON_SOURCES };
  }
  // An exact title or commander match wins over longer titles that contain it.
  const exact = matches.filter((deck) => normalizeName(deck.name) === query
    || (deck.commanders ?? []).some((name) => normalizeName(name) === query));
  if (exact.length === 1) return { status: 'found', deck: exact[0] };
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      matches: matches.map((deck) => ({ source: deck.source, name: deck.name, commanders: deck.commanders ?? [] })),
    };
  }
  return { status: 'found', deck: matches[0] };
}

// Decks whose commanders include any of `wantedNames` (canonical names). Returns
// matching decks with `matchedCommander` set to the commander that matched.
// `exactSet` is opt-in for pair queries: it requires the canonical commander set,
// so a deck with only one partner or a different partner does not match.
export function matchRefDecks(decks, wantedNames, { exactSet = false } = {}) {
  const wanted = (wantedNames ?? []).filter(Boolean);
  const matches = [];
  if (!wanted.length) return matches;
  for (const deck of decks ?? []) {
    const commanders = deck.commanders ?? [];
    let matched = null;
    if (exactSet) {
      if (commanderSetMatches(commanders, wanted)) {
        matched = commanders.find((name) => wanted.some((wantedName) => commanderMatches(name, wantedName))) ?? null;
      }
    } else {
      matched = commanders.find((name) => wanted.some((wantedName) => commanderMatches(name, wantedName))) ?? null;
    }
    if (matched != null) matches.push({ ...deck, matchedCommander: matched });
  }
  // #377: the same list mirrored by another source is one deck for counting.
  return dedupeRefDecks(matches).kept;
}

// #378: only a bracket the source itself states is usable. A numeric 1-5 in
// `bracket` or `declared_bracket` is stated provenance; a cEDH section name,
// precon status, event format or Forge list is not, so those stay unknown.
export function referenceBracket(deck) {
  const raw = deck?.bracket ?? deck?.declared_bracket;
  const bracket = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isInteger(bracket) && bracket >= 1 && bracket <= 5 ? bracket : null;
}

// Merge reference-deck inclusion counts. Each unit is one deck (`decks: 1`) or
// one aggregated Forge net-deck group (`decks: n`), with cards as
// `{name, basic?, count?}`; `count` is how many of the unit's decks run the card.
// A card counts at most once per deck, and basic lands are skipped.
export function mergeInclusion(units) {
  const counts = new Map();
  const sources = new Map();
  let n = 0;
  for (const unit of units ?? []) {
    const decks = Number.isFinite(unit?.decks) ? unit.decks : 1;
    n += decks;
    const source = unit?.source ?? 'unknown';
    sources.set(source, (sources.get(source) ?? 0) + decks);
    const cards = Array.isArray(unit?.cards)
      ? unit.cards
      : Object.entries(unit?.cards ?? {}).map(([name, count]) => ({ name, count }));
    const perUnit = new Map();
    for (const card of cards) {
      if (!card || !card.name || card.basic) continue;
      const count = Number.isFinite(card.count) ? card.count : 1;
      perUnit.set(card.name, Math.max(perUnit.get(card.name) ?? 0, count));
    }
    for (const [name, count] of perUnit) counts.set(name, (counts.get(name) ?? 0) + count);
  }
  return {
    n,
    sources: [...sources.entries()]
      .map(([source, decks]) => ({ source, decks }))
      .sort((a, b) => a.source.localeCompare(b.source)),
    rows: [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
  };
}

// #378: split the same units into known-bracket cohorts and one unknown cohort.
// Each cohort has its own denominator and rows; units without stated bracket
// provenance always land in the unknown cohort, never in a guessed one.
export function mergeInclusionCohorts(units) {
  const byBracket = new Map();
  for (const unit of units ?? []) {
    const bracket = referenceBracket(unit);
    const key = bracket ?? 'unknown';
    if (!byBracket.has(key)) byBracket.set(key, []);
    byBracket.get(key).push(unit);
  }
  const cohorts = [...byBracket.entries()]
    .map(([key, cohortUnits]) => ({
      bracket: key === 'unknown' ? null : key,
      ...mergeInclusion(cohortUnits),
    }))
    .sort((a, b) => (a.bracket ?? 6) - (b.bracket ?? 6));
  return { known: cohorts.some((cohort) => cohort.bracket != null && cohort.n > 0), cohorts };
}

// Inclusion count "in k of n decks" across decks whose cards are already resolved
// to `{name, basic}`. Basic lands are skipped and a card counts once per deck.
export function countInclusion(decks) {
  return mergeInclusion(
    dedupeRefDecks(decks).kept.map((deck) => ({ source: deck?.source, decks: 1, cards: deck?.cards })),
  ).rows;
}

const GENERAL_COLOR_BITS = { W: 1, U: 2, B: 4, R: 8, G: 16 };

function generalColorMask(identity) {
  let mask = 0;
  for (const color of identity ?? []) mask |= GENERAL_COLOR_BITS[color] ?? 0;
  return mask;
}

// #2079: the deck weight and card-text bonus fixed in the issue experiment.
const SIMILAR_DECK_WEIGHT = 300;
const SIMILAR_CARD_BONUS = 0.6;

// #1972: a commander with no reference decks of its own uses the share of
// reference decks whose commander colour identity can hold the card that run it.
// Each deck counts once, basic lands get none, and no compatible deck is unknown.
// #2079: decks led by a commander with similar rules text count for more,
// nonland cards with text like the target commander get a small bonus (a share
// may exceed 1), and lands keep the plain unweighted share.
export function generalInclusion(decks, cards, resolveCard, targetCommanders = []) {
  const targets = (targetCommanders ?? []).filter(Boolean);
  const similarity = targets.length ? textSimilarity(cards) : null;
  const resolved = new Map();
  const resolve = (name) => {
    const key = normalizeName(name);
    if (resolved.has(key)) return resolved.get(key);
    const card = resolveCard(name) ?? null;
    resolved.set(key, card);
    return card;
  };
  const deckMasks = [];
  const deckWeights = [];
  const holders = new Map();
  for (const deck of decks ?? []) {
    const commanderNames = (deck?.commanders ?? []).filter(Boolean);
    if (!commanderNames.length) continue;
    let mask = 0;
    let known = false;
    const commanderCards = [];
    for (const name of commanderNames) {
      let card = resolve(name);
      if (!card) {
        for (const alias of commanderAliases(name)) {
          card = resolve(alias);
          if (card) break;
        }
      }
      if (!card || !Array.isArray(card.color_identity)) continue;
      known = true;
      mask |= generalColorMask(card.color_identity);
      commanderCards.push(card);
    }
    if (!known) continue;
    deckMasks.push(mask);
    const weight = similarity ? 1 + SIMILAR_DECK_WEIGHT * similarity(targets, commanderCards) : 1;
    deckWeights.push(weight);
    const held = new Set();
    for (const entry of deck?.cards ?? []) {
      if (!entry?.name) continue;
      const card = resolve(entry.name);
      if (!card || isBasicLand(card)) continue;
      held.add(normalizeName(card.name));
    }
    for (const name of held) {
      let countsByMask = holders.get(name);
      if (!countsByMask) {
        countsByMask = new Map();
        holders.set(name, countsByMask);
      }
      const counts = countsByMask.get(mask) ?? { count: 0, weight: 0 };
      countsByMask.set(mask, { count: counts.count + 1, weight: counts.weight + weight });
    }
  }
  if (!deckMasks.length) return null;
  const legalByMask = Array.from({ length: 32 }, (_, cardMask) =>
    deckMasks.reduce((total, deckMask) => total + ((deckMask & cardMask) === cardMask ? 1 : 0), 0));
  const weightedLegalByMask = Array.from({ length: 32 }, (_, cardMask) =>
    deckMasks.reduce(
      (total, deckMask, index) => total + ((deckMask & cardMask) === cardMask ? deckWeights[index] : 0),
      0,
    ));
  const shares = new Map();
  for (const card of cards ?? []) {
    if (!card || isBasicLand(card) || !Array.isArray(card.color_identity)) continue;
    const name = normalizeName(card.name);
    if (!name || shares.has(name)) continue;
    const cardMask = generalColorMask(card.color_identity);
    const legal = legalByMask[cardMask];
    if (!legal) continue;
    const weighted = !isLand(card) && similarity !== null;
    let held = 0;
    for (const [deckMask, counts] of holders.get(name) ?? []) {
      if ((deckMask & cardMask) === cardMask) held += weighted ? counts.weight : counts.count;
    }
    const denominator = weighted ? weightedLegalByMask[cardMask] : legal;
    let share = denominator ? held / denominator : 0;
    if (weighted) share += SIMILAR_CARD_BONUS * similarity(targets, [card]);
    shares.set(name, share);
  }
  return shares;
}

// #375: a card already in the supplied deck is not a suggestion. `canonicalName`
// resolves a reference row through the card index so a split or DFC face matches
// the deck's canonical entry; names the deck could not resolve are not in
// `deckNames`, so they stay visible. Owned status is irrelevant here.
export function excludeDeckCards(rows, deckNames, canonicalName = (name) => name) {
  if (!(deckNames instanceof Set) || deckNames.size === 0) return rows ?? [];
  return (rows ?? []).filter((row) => !deckNames.has(normalizeName(canonicalName(row?.name))));
}

// #350: how many stored reference decks match these commanders and which sources
// they came from. A missing refs file is unknown coverage, never an empty count.
export function referenceCoverage(refs, commanderNames) {
  if (refs == null) return { known: false, count: null, sources: null, fetched_at: null };
  const wanted = (commanderNames ?? []).filter(Boolean);
  const decks = matchRefDecks(refs.decks ?? [], wanted, { exactSet: wanted.length > 1 });
  const counts = new Map();
  for (const deck of decks) {
    const source = deck.source ?? 'unknown';
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return {
    known: true,
    count: decks.length,
    sources: [...counts.entries()]
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => a.source.localeCompare(b.source)),
    fetched_at: refs.fetched_at ?? null,
  };
}

// --- Load and fetch ---------------------------------------------------------

export async function loadRefs(dataDir = DATA_DIR) {
  const file = path.join(dataDir, REFS_FILE);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`reference deck data at ${file} is not valid JSON; run "node kit.mjs fetch" again`);
  }
}

async function writeJsonAtomic(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data)}\n`, 'utf8');
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function deckNameFromFile(file) {
  return file.split('/').pop().replace(/\.txt$/i, '').replace(/_/g, ' ');
}

export async function fetchRefs({ dataDir = DATA_DIR, headers = requestHeaders(), log = console.log, warn = console.warn, signal, latestPrecons = false } = {}) {
  await mkdir(dataDir, { recursive: true });

  // 1. pfirpfel/commander-decks (CC BY 4.0, credit Michael Kuenzli): one gzipped tar.
  const pfirpfelResponse = await fetch(PFIRPFEL_URL, { headers, signal });
  if (!pfirpfelResponse.ok) throw new Error(`pfirpfel/commander-decks download failed (HTTP ${pfirpfelResponse.status})`);
  const tar = gunzipSync(Buffer.from(await pfirpfelResponse.arrayBuffer()));
  const entries = readTar(tar);

  const pfirpfelDecks = [];
  let noCommander = 0;
  for (const entry of entries) {
    const rel = entry.name.split('/').slice(1).join('/');
    if (!/^(?:paper|online)\/.+\.txt$/i.test(rel)) continue;
    const parsed = parseMtgo(entry.data.toString('utf8'));
    if (!parsed.commanders.length) noCommander += 1;
    pfirpfelDecks.push({
      source: 'pfirpfel',
      name: deckNameFromFile(rel),
      file: rel,
      commanders: parsed.commanders,
      cards: parsed.cards,
    });
  }

  // 2. cEDH Decklist Database (MIT, © 2020 AverageDragon). Moxfield links stay as text.
  const cedhResponse = await fetch(CEDH_DDB_URL, { headers, signal });
  if (!cedhResponse.ok) throw new Error(`cEDH Decklist Database request failed (HTTP ${cedhResponse.status})`);
  const cedhRaw = await cedhResponse.json();
  if (!Array.isArray(cedhRaw)) throw new Error('cEDH Decklist Database response was not an array');
  const cedh = cedhRaw.map((entry) => ({
    title: entry.title ?? null,
    commanders: asArray(entry.commander).map((card) => card?.name).filter(Boolean),
    section: entry.section ?? null,
    recommended: Boolean(entry.recommended),
    updated: entry.updated ?? null,
    description: entry.description ?? null,
    decklists: asArray(entry.decklists).map((deck) => ({
      title: deck?.title ?? null,
      primer: Boolean(deck?.primer),
      link: deck?.link ?? null,
    })),
  }));

  // 3. MTGJSON official precons (cached in <dataDir>/precons/).
  const preconDir = path.join(dataDir, 'precons');
  const fetchImpl = (url, options) => fetch(url, { ...options, signal });
  // The CLI keeps its pinned list so Forge baselines stay repeatable; individual deck files stay cached.
  const catalog = latestPrecons
    ? (await fetchPreconCatalog({ fetchImpl })).decks
    : await loadPreconCatalog({ cacheDir: preconDir, fetchImpl });
  const precons = await mapLimit(catalog, 4, async (entry) => {
    const precon = await loadPrecon(entry.fileName, { cacheDir: preconDir, fetchImpl });
    return {
      source: 'precons',
      name: precon.name ?? entry.name,
      file: entry.fileName,
      commanders: asArray(precon.commander).map((card) => card?.name).filter(Boolean),
      cards: asArray(precon.mainBoard)
        .map((card) => ({ name: card?.name, quantity: card?.count ?? 1 }))
        .filter((card) => card.name),
    };
  });

  const forgeDir = process.env.FORGE_HOME ?? DEFAULT_FORGE_DIR;
  const forgePreconDir = path.join(forgeDir, 'res', 'quest', 'commanderprecons');
  let forgePrecons = [], skippedDuplicates = 0;
  try {
    for (const file of (await readdir(forgePreconDir)).filter(f => /\.dck$/i.test(f))) {
      const parsed = parseForgePrecon(await readFile(path.join(forgePreconDir, file), 'utf8'), file);
      forgePrecons.push({ source: 'forge-precons', name: parsed.name, file, commanders: parsed.commanders, cards: parsed.cards });
    }
    ({ kept: forgePrecons, skipped: skippedDuplicates } = dedupeForgePrecons(forgePrecons, precons));
  } catch (error) {
    if (error.code === 'ENOENT') warn(`Forge precon folder missing: ${forgePreconDir}`); else throw error;
  }

  const data = {
    fetched_at: new Date().toISOString(),
    sources: {
      pfirpfel: {
        url: PFIRPFEL_URL,
        licence: 'CC BY 4.0',
        credit: 'Michael Kuenzli',
        count: pfirpfelDecks.length,
        no_commander: noCommander,
      },
      cedh_ddb: {
        url: CEDH_DDB_URL,
        licence: 'MIT',
        credit: '© 2020 AverageDragon',
        count: cedh.length,
      },
      precons: { source: 'MTGJSON', count: precons.length },
      forge_precons: { path: forgePreconDir, licence: 'GPL-3.0', count: forgePrecons.length, skipped_duplicates: skippedDuplicates },
    },
    decks: [...pfirpfelDecks, ...precons, ...forgePrecons],
    cedh,
  };

  const refsPath = path.join(dataDir, REFS_FILE);
  signal?.throwIfAborted();
  await writeJsonAtomic(refsPath, data);
  const { size } = await stat(refsPath);
  log(`Wrote ${data.decks.length} reference decks and ${cedh.length} cEDH entries to ${refsPath}`);
  return {
    fetched_at: data.fetched_at,
    sources: data.sources,
    decks: data.decks.length,
    cedh: cedh.length,
    bytes: size,
    file: refsPath,
  };
}
