import { isOrdinaryCard, popularityRank, POPULARITY_LABEL } from './data.mjs';
import { formatPrice, normalizeName } from './util.mjs';
import { budgetPrice } from './prices.mjs';
import { classifyRamp, ROLE_PATTERNS, roleCondition } from './analysis.mjs';
import { strengthParts } from './strength.mjs';

// CLI --role names map to the internal role keys analyze uses; only "wipe" differs.
export const ROLE_FILTERS = Object.freeze({ ramp: 'ramp', draw: 'draw', removal: 'removal', wipe: 'wipes' });
// --sort role: role strength is the kit's floor order, so a card that fills an earlier
// role comes first; reliability, strength, mana value and price break ties.
export const ROLE_STRENGTH_ORDER = Object.freeze(['ramp', 'draw', 'removal', 'wipes']);

// #940: Git Bash (MSYS) rewrites a "/Dragon/" argument into a Windows path such
// as "C:/Program Files/Git/Dragon/". A pattern argument that starts at the Git
// install prefix and ends in a separator is that rewrite, not a real path. Match
// ".../Git/" instead of one install location so a per-user or Program Files Git
// is caught the same way.
export function gitBashPathConversion(value) {
  if (typeof value !== 'string') return null;
  const match = /^([A-Za-z]:[\\/][^]*?[\\/]Git[\\/])([^\\/][^]*[\\/])$/.exec(value);
  if (!match) return null;
  return { installPrefix: match[1], suffix: match[2] };
}

// #445: commander card-type filter. Values are whole type-line words, plus the
// Background subtype and the "noncreature" complement. A missing type line is
// unknown: it never matches and never counts as noncreature.
export const COMMANDER_TYPE_FILTERS = Object.freeze([
  'artifact',
  'background',
  'battle',
  'creature',
  'enchantment',
  'instant',
  'kindred',
  'land',
  'noncreature',
  'planeswalker',
  'sorcery',
  'spacecraft',
  'tribal',
  'vehicle',
]);

export function matchesCommanderType(card, requested) {
  const asked = String(requested ?? '').trim().toLowerCase();
  if (!COMMANDER_TYPE_FILTERS.includes(asked)) return { supported: false, matched: false, unknown: false };
  if (typeof card?.type_line !== 'string' || !card.type_line.trim()) {
    return { supported: true, matched: false, unknown: true };
  }
  // Compare whole words, as --type does in matchCard, so "noncreature" is not a
  // substring match and a face separator never hides a type.
  const words = new Set(
    card.type_line
      .toLowerCase()
      .split(/\s+|\/\//)
      .filter((word) => word && !/^[—–-]+$/.test(word)),
  );
  const matched = asked === 'noncreature' ? !words.has('creature') : words.has(asked);
  return { supported: true, matched, unknown: false };
}

// Reuse analyze's mana-producer-plus-pattern ramp decision (and its text patterns for the
// other roles) so a role search and analyze's role counts agree.
export function classifySearchRole(card, role, { tags = null } = {}) {
  const key = ROLE_FILTERS[role] ?? role;
  if (key === 'ramp') {
    const decision = classifyRamp(card, { tags });
    const condition = decision.isRamp && /\bif\b[^.\n]*\badd\b|\badd\b[^.\n]*\bif\b/i.test(card.oracle_text ?? '') ? 'conditional' : null;
    return { role: key, isRole: decision.isRamp, source: decision.byTag ? 'tag' : 'pattern', condition };
  }
  const condition = roleCondition(card, key);
  return { role: key, isRole: Boolean(ROLE_PATTERNS[key]?.(card)) || condition != null, source: 'pattern', condition };
}

function roleStrengthRank(card, tags) {
  for (const [index, key] of ROLE_STRENGTH_ORDER.entries()) {
    const role = key === 'wipes' ? 'wipe' : key;
    if (classifySearchRole(card, role, { tags }).isRole) return index;
  }
  return ROLE_STRENGTH_ORDER.length;
}

export function cardKey(card) {
  return card?.oracle_id ?? card?.name;
}

export function cardPrice(card) {
  return budgetPrice(card);
}

function firstReleaseDate(card) {
  return typeof card.first_released === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(card.first_released) ? card.first_released : null;
}

export function gameChangerLabel(value) {
  return value == null ? 'unknown' : value ? 'yes' : 'no';
}

export function budgetStatus(price, budget) {
  if (price == null || !Number.isFinite(price)) return 'unknown';
  return price <= budget ? 'within' : 'over';
}

// Reminder text is parenthetical rules help, not the card's own text; --no-reminder
// strips it before --text so a word that only appears in a reminder cannot match.
export function stripReminderText(text) {
  const source = String(text ?? '');
  let stripped = '';
  let depth = 0;
  for (const character of source) {
    if (character === '(') {
      depth += 1;
      continue;
    }
    if (character === ')') {
      if (depth > 0) depth -= 1;
      else stripped += character;
      continue;
    }
    if (depth === 0) stripped += character;
  }
  return stripped.replace(/\s+/g, ' ').trim();
}

// A short, single-line window around the first regex match, for auditing a --text hit.
export function matchSnippet(text, pattern, context = 30) {
  const source = String(text ?? '');
  pattern.lastIndex = 0;
  const match = pattern.exec(source);
  pattern.lastIndex = 0;
  if (!match) return null;
  const start = Math.max(0, match.index - context);
  const end = Math.min(source.length, match.index + match[0].length + context);
  const snippet = source.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '...' : ''}${snippet}${end < source.length ? '...' : ''}`;
}

// Stickers and Attractions (Unfinity) are auxiliary game pieces, not ordinary deck
// cards. The type line is the only cached field that tells them apart: both use
// layout "normal", Attraction is an Artifact subtype, and Stickers can be
// Commander-legal. This is deck-card eligibility, not legality.
const AUXILIARY_GAME_PIECE = /\b(?:Stickers?|Attraction)\b/i;

// Returns { matched } when every active filter passes, or { excluded } naming the
// counter to bump. Pool membership is a filter that silently drops other cards.
export function matchCard(card, filters = {}) {
  const {
    colors = null,
    type = null,
    notTypes = [],
    textPattern = null,
    noReminder = false,
    mv = null,
    mvMin = null,
    mvMax = null,
    maxPrice = null,
    gc = null,
    legal = false,
    legalFormat = 'commander',
    rarity = null,
    namePrefix = null,
    namePattern = null,
    flavorPattern = null,
    artist = null,
    illustrationId = null,
    printedBefore = null,
    printedAfter = null,
    includeUnreleased = false,
    poolQuantities = null,
    unowned = false,
    role = null,
    tags = null,
  } = filters;
  const key = cardKey(card);
  if (poolQuantities) {
    const inPool = poolQuantities.has(key);
    if (unowned ? inPool : !inPool) return { matched: null, excluded: null };
  }
  if (colors != null && !(card.color_identity ?? ['?']).every((color) => colors.includes(color))) return { matched: null, excluded: null };
  const typeLine = String(card.type_line ?? '').toLowerCase();
  // Type-line words are compared whole: split on whitespace and the // between
  // faces, then drop dash-only tokens so " — " and " - " separators vanish.
  // Hyphenated subtypes such as Assembly-Worker stay one word. Without this,
  // "Ape" matched Shapeshifter and "Bat" matched Wombat and Battle.
  const typeLineWords = new Set(typeLine.split(/\s+|\/\//).filter((word) => word && !/^[—–-]+$/.test(word)));
  const typeLineUnknown = typeof card.type_line !== 'string' || !card.type_line.trim();
  // Tokens and emblems are auxiliary printings, not deck cards. isOrdinaryCard is
  // the kit's single rule for telling them apart (pool.mjs uses it too); the layout
  // also catches one whose type line is missing.
  const auxiliaryLayout = card.layout === 'token' || card.layout === 'double_faced_token' || card.layout === 'emblem';
  if (auxiliaryLayout || (typeof card.type_line === 'string' && !isOrdinaryCard(card))) return { matched: null, excluded: null };
  // Each --type value is a set of words; all words across all values must appear,
  // in any order. A missing type line therefore never passes a non-empty check.
  const typeValues = type == null ? [] : Array.isArray(type) ? type : [type];
  const typeWords = typeValues.flatMap((value) => String(value).toLowerCase().split(/\s+/).filter(Boolean));
  if (typeWords.length && (typeLineWords.size === 0 || !typeWords.every((word) => typeLineWords.has(word)))) return { matched: null, excluded: null };
  // An excluded type value matches only when all its words appear; a missing type
  // line cannot pass an exclusion either, because unknown is not "not the type".
  const notTypeMatches = notTypes.some((entry) => {
    const words = String(entry).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    return typeLineWords.size === 0 || words.every((word) => typeLineWords.has(word));
  });
  if (notTypeMatches) return { matched: null, excluded: null };
  const name = String(card.name ?? '');
  if (namePrefix != null && !name.toLowerCase().startsWith(namePrefix.toLowerCase())) return { matched: null, excluded: null };
  if (namePattern && !namePattern.test(name)) return { matched: null, excluded: null };
  let roleDecision = null;
  if (role != null) {
    roleDecision = classifySearchRole(card, role, { tags });
    if (!roleDecision.isRole) return { matched: null, excluded: null };
  }
  let textSnippet = null;
  if (textPattern) {
    textSnippet = matchSnippet(noReminder ? stripReminderText(card.oracle_text) : card.oracle_text, textPattern);
    if (textSnippet == null) return { matched: null, excluded: null };
  }
  // Scryfall flavour text, artist and illustration ID are optional facts. A cache
  // written before they were projected has no key at all: that is unknown evidence,
  // so it is counted separately instead of being reported as "no match". A current
  // cache always has the key, so a null value there means the card has no such fact.
  let flavorSnippet = null;
  if (flavorPattern) {
    if (!Object.hasOwn(card, 'flavor_text')) return { matched: null, excluded: 'flavorUnknown' };
    if (card.flavor_text == null) return { matched: null, excluded: null };
    flavorSnippet = matchSnippet(card.flavor_text, flavorPattern);
    if (flavorSnippet == null) return { matched: null, excluded: null };
  }
  if (artist != null) {
    if (!Object.hasOwn(card, 'artist')) return { matched: null, excluded: 'artistUnknown' };
    if (typeof card.artist !== 'string' || !card.artist.trim()) return { matched: null, excluded: null };
    if (card.artist.trim().toLowerCase() !== artist) return { matched: null, excluded: null };
  }
  let illustrationMatch = null;
  if (illustrationId != null) {
    const faceIds = (card.faces ?? []).filter((face) => face != null && Object.hasOwn(face, 'illustration_id'));
    if (!Object.hasOwn(card, 'illustration_id') && !faceIds.length) return { matched: null, excluded: 'illustrationUnknown' };
    const illustrationIds = [card.illustration_id, ...faceIds.map((face) => face.illustration_id)]
      .filter((value) => typeof value === 'string' && value.trim());
    illustrationMatch = illustrationIds.find((value) => value.toLowerCase() === illustrationId) ?? null;
    if (illustrationMatch == null) return { matched: null, excluded: null };
  }
  if (mv != null && (card.cmc == null || card.cmc !== mv)) return { matched: null, excluded: null };
  if (mvMin != null && (card.cmc == null || card.cmc < mvMin)) return { matched: null, excluded: null };
  if (mvMax != null && (card.cmc == null || card.cmc > mvMax)) return { matched: null, excluded: null };
  // Printing facts are aggregate card data: an absent value is unknown, never a
  // reason to match or to treat the card as released.
  if (rarity != null) {
    if (!Array.isArray(card.rarities) || !card.rarities.length) return { matched: null, excluded: 'rarityUnknown' };
    if (!card.rarities.includes(rarity)) return { matched: null, excluded: null };
  }
  if (printedBefore != null || printedAfter != null) {
    const released = firstReleaseDate(card);
    if (released == null) return { matched: null, excluded: 'releaseUnknown' };
    if (printedBefore != null && !(released < printedBefore)) return { matched: null, excluded: null };
    if (printedAfter != null && !(released > printedAfter)) return { matched: null, excluded: null };
  }
  const price = cardPrice(card);
  if (maxPrice != null) {
    if (price == null) return { matched: null, excluded: 'priceUnknown' };
    if (price > maxPrice) return { matched: null, excluded: null };
  }
  if (gc != null) {
    if (card.game_changer == null) return { matched: null, excluded: 'gcUnknown' };
    if (gameChangerLabel(card.game_changer) !== gc) return { matched: null, excluded: null };
  }
  // Stickers and Attractions pass every ordinary filter (Stickers are even
  // Commander-legal), so deck-card eligibility is checked here instead of being
  // confused with legality. Asking for the piece by type lists it on purpose; any
  // other search hides it, and the count says what this search actually hid.
  const auxiliaryPiece = typeLineUnknown ? null : card.type_line.match(AUXILIARY_GAME_PIECE);
  const requestedAuxiliary = typeWords.some((word) => AUXILIARY_GAME_PIECE.test(word));
  if (auxiliaryPiece && !requestedAuxiliary) return { matched: null, excluded: 'auxiliary' };
  const legality = card.legalities?.[legalFormat] ?? null;
  if (legal) {
    if (legality == null) return { matched: null, excluded: 'legalityUnknown' };
    if (legality !== 'legal') return { matched: null, excluded: 'notLegal' };
    if (!includeUnreleased && card.unreleased === true) return { matched: null, excluded: 'unreleased' };
  }

  const matched = {};
  if (colors != null) matched.ci = `within ${colors}`;
  if (typeWords.length) matched.type = Array.isArray(type) ? typeValues.map((value) => String(value).trim()).filter(Boolean).join(' ') : type;
  if (textPattern) matched.text = textSnippet;
  if (flavorPattern) matched.flavor = flavorSnippet;
  if (artist != null) matched.artist = card.artist;
  if (illustrationMatch != null) matched.illustration = illustrationMatch;
  if (namePrefix != null || namePattern) matched.name = namePrefix ?? String(namePattern);
  if (mv != null || mvMin != null || mvMax != null) matched.mv = card.cmc;
  if (rarity != null) matched.rarity = rarity;
  if (printedBefore != null || printedAfter != null) matched.printed = card.first_released;
  if (maxPrice != null) matched.price = price;
  if (legal) matched.legal = legality;
  if (roleDecision) matched.role = `${role} (${roleDecision.source}${roleDecision.condition ? `, ${roleDecision.condition}` : ''})`;
  if (gc != null) matched.gc = gameChangerLabel(card.game_changer);
  if (poolQuantities) matched.pool = unowned ? 'not owned' : `owned ${poolQuantities.get(key)}`;
  // A missing type line cannot be classified as an ordinary deck card or as an
  // auxiliary piece. Say so on the row rather than guessing eligibility either way.
  if (typeLineUnknown) matched.auxiliary = 'unknown (type line missing)';
  else if (auxiliaryPiece) matched.auxiliary = `game piece (${auxiliaryPiece[0]})`;
  return { matched, excluded: null };
}

export function searchCards(cards, filters = {}) {
  const excluded = { priceUnknown: 0, gcUnknown: 0, legalityUnknown: 0, notLegal: 0, unreleased: 0, rarityUnknown: 0, releaseUnknown: 0, flavorUnknown: 0, artistUnknown: 0, illustrationUnknown: 0, auxiliary: 0 };
  const entries = [];
  for (const card of cards) {
    const outcome = matchCard(card, filters);
    if (!outcome.matched) {
      if (outcome.excluded) excluded[outcome.excluded] += 1;
      continue;
    }
    const owned = filters.ownedQuantities ? (filters.ownedQuantities.get(cardKey(card)) ?? 0) : null;
    entries.push({ card, matched: outcome.matched, price: cardPrice(card), owned });
  }
  return { entries, excluded };
}

function compareName(a, b) {
  return a.card.name.localeCompare(b.card.name);
}

// Undefined values stay last in both directions: unknown is not a low value.
function compareDesc(left, right) {
  const leftKnown = left != null;
  const rightKnown = right != null;
  if (!leftKnown && !rightKnown) return 0;
  if (!leftKnown) return 1;
  if (!rightKnown) return -1;
  return right - left;
}

function compareMv(a, b, desc = false) {
  const left = a.card.cmc ?? null;
  const right = b.card.cmc ?? null;
  return (desc ? compareDesc(left, right) : (left ?? Infinity) - (right ?? Infinity)) || compareName(a, b);
}

function comparePrice(a, b, desc = false) {
  const left = a.price ?? null;
  const right = b.price ?? null;
  return (desc ? compareDesc(left, right) : (left ?? Infinity) - (right ?? Infinity)) || compareName(a, b);
}

// A malformed or missing first printing date is unknown, so it stays last in both directions.
function compareRelease(a, b, desc = false) {
  const left = firstReleaseDate(a.card);
  const right = firstReleaseDate(b.card);
  if (left == null || right == null) return left == right ? compareName(a, b) : left == null ? 1 : -1;
  return (left === right ? 0 : left < right ? -1 : 1) * (desc ? -1 : 1) || compareName(a, b);
}

function comparePopularity(a, b, desc = false) {
  return (desc ? compareDesc(popularityRank(a.card), popularityRank(b.card)) : (popularityRank(a.card) ?? Infinity) - (popularityRank(b.card) ?? Infinity)) || compareName(a, b);
}

// #46: one inclusion value per card against the cached reference cohort. A known
// cohort with the card absent is a true 0/M; no cohort at all is unknown.
export function referenceInclusion(card, context) {
  if (!context?.refCount) return null;
  return context.inclusion.get(normalizeName(card.name)) ?? 0;
}

function referenceInclusionLabel(card, context) {
  const count = referenceInclusion(card, context);
  return count == null ? 'unknown' : `${count}/${context.refCount}`;
}

function popularitySnapshotLabel(value) {
  return typeof value === 'string' && value.trim() ? value : 'unknown';
}

const REFERENCE_SOURCE_LABELS = Object.freeze({
  pfirpfel: 'pfirpfel/commander-decks by Michael Kuenzli (CC BY 4.0)',
  precons: 'MTGJSON official precons',
  'forge-precons': 'Forge precons (GPL-3.0)',
});

// The cohort is every cached reference deck. Naming it, its sources and its fetch
// date keeps the N/M column auditable; without refs the whole column is unknown.
export function referenceHeader(context) {
  if (!context) return 'Reference inclusion: unknown (data/refs.json missing or unusable); N/M stays unknown, never zero.';
  const sources = (context.sources ?? []).length
    ? context.sources.map(({ source, decks }) => `${REFERENCE_SOURCE_LABELS[source] ?? source}: ${decks}`).join('; ')
    : 'sources unknown';
  return `Reference inclusion: ${context.refCount} cached reference decks (${sources}); data/refs.json fetched ${context.fetchedAt}. N/M counts decks running the card; it is display and sort evidence only.`;
}

function compareRole(a, b, rankA, rankB, desc = false, strengthContext = { refCount: 0, inclusion: new Map() }) {
  const conditionA = /, (?:conditional|narrow)\)/.test(a.matched?.role ?? '') ? 1 : 0;
  const conditionB = /, (?:conditional|narrow)\)/.test(b.matched?.role ?? '') ? 1 : 0;
  const strengthA = strengthParts(a.card, strengthContext);
  const strengthB = strengthParts(b.card, strengthContext);
  const knownA = strengthA.popularity != null || strengthA.inclusion != null;
  const knownB = strengthB.popularity != null || strengthB.inclusion != null;
  return (desc ? rankB - rankA : rankA - rankB) || conditionA - conditionB
    || Number(knownB) - Number(knownA) || strengthB.strength - strengthA.strength
    || (a.card.cmc ?? Infinity) - (b.card.cmc ?? Infinity)
    || (a.price ?? Infinity) - (b.price ?? Infinity) || compareName(a, b);
}

function compareForSort(sort, a, b, { rankA = 0, rankB = 0, desc = false, strengthContext } = {}) {
  if (sort === 'price') return comparePrice(a, b, desc);
  if (sort === 'popularity') return comparePopularity(a, b, desc);
  if (sort === 'role') return compareRole(a, b, rankA, rankB, desc, strengthContext);
  if (sort === 'release') return compareRelease(a, b, desc);
  return compareMv(a, b, desc);
}

// Ranking groups: budget first (within, over, unknown), then ownership when the
// caller asked for it, then the chosen sort. Descending reverses only the chosen
// sort; groups, tie-breakers and exact ties keep their ascending order.
export function rankSearchResults(entries, { sort = 'mv', budget = null, owned = false, tags = null, desc = false, strengthContext } = {}) {
  return entries
    .map((entry, index) => ({
      entry,
      index,
      roleRank: sort === 'role' && !entry.matched?.role ? roleStrengthRank(entry.card, tags) : 0,
      budgetRank: budget == null ? 0 : budgetStatus(entry.price, budget) === 'within' ? 0 : budgetStatus(entry.price, budget) === 'over' ? 1 : 2,
      ownedRank: owned ? (entry.owned > 0 ? 0 : 1) : 0,
    }))
    .sort(
      (a, b) =>
        a.budgetRank - b.budgetRank ||
        a.ownedRank - b.ownedRank ||
        compareForSort(sort, a.entry, b.entry, { rankA: a.roleRank, rankB: b.roleRank, desc, strengthContext }) ||
        a.index - b.index,
    )
    .map((item) => item.entry);
}

export function searchSortLabel({ sort = 'mv', budget = null, owned = false, desc = false, popularitySnapshot = null } = {}) {
  const base = sort === 'price'
    ? 'sorted by price, then name'
    : sort === 'owned'
      ? 'sorted by owned, then mana value, then name'
      : sort === 'popularity'
        ? `sorted by popularity (${POPULARITY_LABEL}; bulk snapshot ${popularitySnapshotLabel(popularitySnapshot)}), unknown last, then name`
        : sort === 'role'
          ? 'sorted by role (ramp, draw, removal, wipe), reliability, strength (popularity; reference inclusion), mana value, then price'
          : sort === 'release'
            ? 'sorted by first release date, unknown last, then name'
            : 'sorted by mana value, then name';
  const prefix = budget != null ? 'within budget first, then over budget, then unknown price; ' : '';
  return `${prefix}${owned && sort !== 'owned' ? 'owned first; ' : ''}${base}${desc ? ' (descending)' : ''}`;
}

export function formatSearchRow(entry, { owned = false, budget = null, popularitySnapshot = null, reference = undefined } = {}) {
  const { card } = entry;
  let row = `${card.name} | ${card.mana_cost ?? 'unknown'} | MV ${card.cmc ?? 'unknown'} | ${card.type_line ?? 'unknown'} | GC ${gameChangerLabel(card.game_changer)} | ${formatPrice(entry.price)}`;
  if (owned) row += ` | ${entry.owned > 0 ? `owned ${entry.owned}` : 'not owned'}`;
  if (budget != null) row += ` | ${budgetStatus(entry.price, budget) === 'within' ? 'within budget' : budgetStatus(entry.price, budget) === 'over' ? 'over budget' : 'price unknown'}`;
  if (entry.matched?.role) {
    row += ` | role ${entry.matched.role} | popularity ${popularityRank(card) ?? 'unknown'} (${POPULARITY_LABEL}; bulk snapshot ${popularitySnapshotLabel(popularitySnapshot)})`;
  }
  if (reference !== undefined) row += ` | inclusion ${referenceInclusionLabel(card, reference)}`;
  if (entry.matched?.rarity) row += ` | rarity ${entry.matched.rarity} (any printing)`;
  if (entry.matched?.auxiliary) row += ` | auxiliary ${entry.matched.auxiliary}`;
  return row;
}
