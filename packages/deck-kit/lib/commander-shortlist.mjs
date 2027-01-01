import { acquisitionSpend } from './total-budget.mjs';
import { priceSplit } from './prices.mjs';
import { indexByName, popularityRank } from './data.mjs';
import { countInclusion, matchRefDecks } from './refs.mjs';
import { cardKey, cardPrice, COMMANDER_TYPE_FILTERS, matchesCommanderType, searchCards } from './search.mjs';
import {
  conceptText,
  creatureSubtypes,
  everyCreatureType,
  guessedTextThemeConcept,
  hasCreatureType,
  isLord,
  describeTypeAlias,
  resolveTribeTypeInfo,
  seedClassifier,
  suggestThemePlan,
  textThemeConcept,
  tribeDepth,
  typeForms,
  typeMatcher,
} from './theme-plan.mjs';
import { validateDeck } from './validate.mjs';
import {
  WUBRG,
  canBeCommander,
  colorString,
  formatPrice,
  isBackground,
  isBasicLand,
  isLegendaryCreature,
  normalizeName,
  round,
} from './util.mjs';

// Pairing is bounded: only commanders with a pairing ability are combined, and
// at most this many of them (the ones with the most reference decks, then name).
// The current card data has about 200, so the bound is not hit.
const PAIR_CANDIDATE_LIMIT = 400;

// Theme depth is the number of distinct legal theme cards in a commander's
// colour identity. The two #214 helpers disagree on their buckets, so each kind
// of theme uses its own natural count: a creature type uses the union of
// tribe-depth's creatures, lords and type-matters cards; a wording theme uses
// the non-overlapping plan buckets.
function resolveTheme(cards, theme) {
  const asked = String(theme ?? '').trim();
  if (!asked) throw new Error('--theme needs a type or text');
  try {
    const info = resolveTribeTypeInfo(cards, asked);
    return {
      requested: asked,
      kind: 'type',
      name: info.type,
      renamed_from: info.alias?.kind === 'renamed' ? info.alias.from : null,
      type_note: describeTypeAlias(info.alias, info.type),
    };
  } catch {
    return { requested: asked, kind: 'text', name: asked, renamed_from: null, type_note: null };
  }
}

function themeDepthFor(cards, themeInfo, card, cache, poolQuantities = null) {
  const identity = Array.isArray(card.color_identity) ? card.color_identity.join('') : null;
  const key = identity ?? 'unknown';
  if (!cache.has(key)) {
    if (themeInfo.kind === 'type') {
      const report = tribeDepth(cards, { type: themeInfo.name, colors: identity, poolQuantities });
      const names = new Set([...report.cards.creatures, ...report.cards.lords, ...report.cards.type_matters]);
      cache.set(key, {
        depth: names.size,
        creatures: report.counts.creatures,
        realCreatures: report.counts.real_creatures,
        changelings: report.counts.changelings,
      });
    } else {
      const report = suggestThemePlan(cards, { theme: themeInfo.name, colors: identity, poolQuantities });
      cache.set(key, {
        depth: report.counts.producers + report.counts.payoffs + report.counts.enablers + report.counts.wincons,
        creatures: null,
        realCreatures: null,
        changelings: null,
      });
    }
  }
  return cache.get(key);
}

// The owned count of the same theme set themeDepthFor counts, or null when the
// owned data cannot answer it. An unmatched pool is a real zero; a failed lookup
// is unknown, never zero.
function ownedThemeCardsFor(cards, themeInfo, card, cache, poolQuantities) {
  try {
    const depth = themeDepthFor(cards, themeInfo, card, cache, poolQuantities)?.depth;
    return Number.isFinite(depth) ? depth : null;
  } catch {
    return null;
  }
}

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Tribe fit is the commander's own fit, not the shared pool depth: 2 when it is
// the tribe (real subtype or changeling) and its text rewards it (names the type
// or lord wording), 1 for one of the two, 0 for neither, null when the type line
// or text is missing. Unknown is never counted as a fit.
function tribeFitFor(card, type, pattern) {
  const hasTypeLine = hasText(card?.type_line);
  const hasOracleText = hasText(card?.oracle_text);
  if (!hasTypeLine || !hasOracleText) {
    const missing = [
      hasTypeLine ? null : 'type line',
      hasOracleText ? null : 'text',
    ].filter(Boolean).join(' and ');
    return { fit: null, reason: `unknown: missing ${missing}` };
  }
  const realSubtype = creatureSubtypes(card).some((subtype) => subtype.toLowerCase() === type.toLowerCase());
  const changeling = !realSubtype && everyCreatureType(card);
  const member = hasCreatureType(card, type);
  const namesType = pattern.test(card.oracle_text);
  const lord = isLord(card, type, pattern);
  const memberReason = realSubtype
    ? `${type} subtype`
    : changeling
      ? `${type} changeling`
      : `not ${type}`;
  const rewardReason = lord
    ? 'lord wording'
    : namesType
      ? `text names ${type}`
      : 'no tribe reward';
  return {
    fit: Number(member) + Number(namesType || lord),
    reason: `${memberReason}; ${rewardReason}`,
  };
}

// #931: a wording theme's own-text fit. Pool breadth alone made every five-colour
// commander win "pick a commander for my theme", so a token or counter commander
// whose own text makes or rewards the theme ranks ahead of a wider identity with
// no matching text. Unknown text is null (no fit), never zero.
const TOKEN_TEXT_PRODUCER = /\bcreate\b[^.]{0,120}\btokens?\b|\bpopulate\b/i;
const TOKEN_TEXT_PAYOFF = /\bwhenever you create (?:one or more )?tokens?\b|\btokens? you control\b|\bfor each (?:creature )?token you control\b|\bif you control [^.]{0,80}\btokens?\b/i;
const COUNTER_TEXT_PRODUCER = /\bput\b[^.]{0,80}\bcounters? on\b|\benters? with\b[^.]{0,60}\bcounters?\b|\bproliferate\b/i;
const COUNTER_TEXT_PAYOFF = /\bwhenever\b[^.]{0,100}\bcounters? (?:is|are) put\b|\bfor each\b[^.]{0,60}\bcounters? on\b|\bcreatures? you control with\b[^.]{0,80}\bcounters? on\b|\bif\b[^.]{0,80}\bhas\b[^.]{0,40}\bcounters? on it\b/i;
const TOKEN_THEME_KEYS = new Set(['token', 'creature token', 'token maker', 'token swarm']);
const COUNTER_THEME_KEYS = new Set(['counter', '+1/+1 counter', 'plus one counter', 'counter synergy']);
const BARE_TEXT_THEME_WORDS = new Set(['treasure']);

function textThemeFitKind(theme) {
  const raw = String(theme ?? '').trim().toLowerCase().replace(/[’‘]/g, "'");
  const key = /s$/i.test(raw) && !/ss$/i.test(raw) ? raw.slice(0, -1) : raw;
  if (TOKEN_THEME_KEYS.has(key)) return 'tokens';
  if (COUNTER_THEME_KEYS.has(key)) return 'counters';
  return null;
}

// #2317: build the seed classifier once per shortlist or suggestion call.
function textThemeFitRules(theme) {
  const kind = textThemeFitKind(theme);
  if (kind != null) return { kind };
  const concept = textThemeConcept(theme) ?? guessedTextThemeConcept(theme);
  // Commander text does not show control, so it keeps the no-rule behaviour.
  if (concept === 'control') return null;
  if (concept == null) {
    const raw = String(theme ?? '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
    const word = /s$/i.test(raw) && !/ss$/i.test(raw) ? raw.slice(0, -1) : raw;
    if (!BARE_TEXT_THEME_WORDS.has(word)) return null;
  }
  return {
    classifier: seedClassifier({
      kind: 'text',
      name: theme,
      supportCards: [],
      supportUnknown: false,
      guessed: !textThemeConcept(theme),
    }),
    concept,
  };
}

function commanderHasText(card) {
  if (hasText(card?.oracle_text)) return true;
  return Array.isArray(card?.faces) && card.faces.some((face) => hasText(face?.oracle_text));
}

function commanderOracleText(card) {
  return hasText(card?.oracle_text)
    ? card.oracle_text
    : Array.isArray(card?.faces) && card.faces.every((face) => typeof face?.oracle_text === 'string')
      ? card.faces.map((face) => face.oracle_text).join('\n')
      : '';
}

function textThemeFitFor(card, theme, rules) {
  if (rules == null) return null;
  if (!commanderHasText(card)) return { fit: null, reason: 'unknown: missing text' };
  if (rules.kind != null) {
    const text = commanderText(card);
    const makes = (rules.kind === 'tokens' ? TOKEN_TEXT_PRODUCER : COUNTER_TEXT_PRODUCER).test(text);
    const rewards = (rules.kind === 'tokens' ? TOKEN_TEXT_PAYOFF : COUNTER_TEXT_PAYOFF).test(text);
    const noun = rules.kind === 'tokens' ? 'tokens' : 'counters';
    const reason = makes && rewards
      ? `text makes and rewards ${noun}`
      : makes
        ? `text makes ${noun}`
        : rewards
          ? `text rewards ${noun}`
          : `no ${rules.kind === 'tokens' ? 'token' : 'counter'} text`;
    return { fit: Number(makes) + Number(rewards), reason };
  }
  const text = conceptText({ ...card, oracle_text: commanderOracleText(card) });
  // A literal word inside reminder text ("modified" lists Equipment) is not the commander's plan.
  const seen = rules.classifier.classify({
    ...card,
    type_line: 'Creature',
    oracle_text: rules.concept == null ? text.replace(/\([^)]*\)/g, '') : text,
  });
  const roles = seen.candidate.roles;
  const makes = roles.includes('producer');
  const rewards = roles.includes('payoff');
  const names = roles.includes('enabler');
  const reason = makes && rewards
    ? `text makes and rewards ${theme}`
    : rewards
      ? `text rewards ${theme}`
      : makes
        ? `text makes ${theme}`
        : names
          ? `text names ${theme}`
          : `no ${theme} text`;
  const fit = rules.concept === 'blink'
    ? (makes ? 2 : rewards ? 1 : names ? 0.5 : 0)
    : (rewards ? 2 : makes ? 1 : names ? 0.5 : 0);
  return { fit, reason };
}

// Union of the reference decks that run any of the given commanders. A deck with
// both halves of a pair counts once, so the pair coverage is not double-counted.
function referenceStatsForNames(index, decks, commanderNames, poolQuantities) {
  const matched = matchRefDecks(decks, commanderNames);
  if (!matched.length) {
    return { reference_decks: 0, reference_cards: 0, owned_cards: null, owned_share: null };
  }
  const rows = countInclusion(
    matched.map((deck) => ({
      source: deck.source,
      cards: (deck.cards ?? []).map((entry) => {
        const card = index.get(normalizeName(entry.name));
        return { name: card?.name ?? entry.name, basic: Boolean(card && isBasicLand(card)) };
      }),
    })),
  );
  if (!rows.length || !poolQuantities) {
    return { reference_decks: matched.length, reference_cards: rows.length, owned_cards: null, owned_share: null };
  }
  let owned = 0;
  for (const row of rows) {
    const card = index.get(normalizeName(row.name));
    if (card && poolQuantities.has(cardKey(card))) owned += 1;
  }
  return {
    reference_decks: matched.length,
    reference_cards: rows.length,
    owned_cards: owned,
    owned_share: owned / rows.length,
  };
}

function referenceStats(index, decks, commanderName, poolQuantities) {
  return referenceStatsForNames(index, decks, [commanderName], poolQuantities);
}

function compareKnownFirst(left, right, descending = false) {
  const leftKnown = left != null;
  const rightKnown = right != null;
  if (!leftKnown && !rightKnown) return 0;
  if (!leftKnown) return 1;
  if (!rightKnown) return -1;
  return descending ? right - left : left - right;
}

function ownedIdentityCount(cards, pool, identity, incomplete, cache) {
  if (!pool?.size || !Array.isArray(identity) || incomplete) return null;
  const key = identity.join('');
  if (cache.has(key)) return cache.get(key);
  const owned = cards.filter((card) => (pool.get(cardKey(card)) ?? 0) > 0);
  const knownKeys = new Set(owned.map((card) => cardKey(card)));
  if (!owned.length || [...pool].some(([id, quantity]) => quantity > 0 && !knownKeys.has(id)) || owned.some((card) => !Array.isArray(card.color_identity) || card.legalities?.commander == null || !card.type_line)) return null;
  const legal = searchCards(owned, { legal: true }).entries;
  const count = new Set(legal.filter(({ card }) => card.color_identity.every((color) => identity.includes(color))).map(({ card }) => cardKey(card))).size;
  cache.set(key, count);
  return count;
}

function orderKeys({ theme, pool, themeFit = false }) {
  const keys = [];
  if (theme != null) {
    if (theme.kind === 'type') keys.push('tribe_fit');
    else if (themeFit) keys.push('theme_fit');
    if (!pool && (theme.kind === 'type' || themeFit)) keys.push('popularity_rank');
    keys.push('theme_depth');
  }
  if (pool) keys.push('owned_share');
  keys.push('reference_decks', 'price', 'name');
  return keys;
}

function orderText(keys) {
  const labels = {
    tribe_fit: 'tribe fit (high to low)',
    theme_fit: 'theme fit (high to low)',
    popularity_rank: 'EDHREC rank via Scryfall (most played first)',
    theme_depth: 'theme depth (high to low)',
    owned_share: 'owned share (high to low)',
    reference_decks: 'reference decks (high to low)',
    price: 'price (low to high)',
    name: 'name (A-Z)',
  };
  return `Order: ${keys.map((key) => labels[key]).join(' -> ')}. Unknown values sort after known values. Reference decks is the sample size.`;
}

function commanderText(card) {
  return `${commanderOracleText(card)}\n${(card?.keywords ?? []).join('\n')}`;
}

// A cheap pre-filter only: a commander with no pairing ability cannot form a
// legal pair, so this keeps the pair loop bounded. Legality is decided by
// validate.mjs's partner predicate in partnerPairCheck below, never here.
function hasPairingAbility(card) {
  const text = commanderText(card);
  return isBackground(card)
    || /\bpartner\b/i.test(text)
    || /choose a background/i.test(text)
    || /doctor's companion/i.test(text);
}

function partnerPairCheck(first, second) {
  const deck = {
    commanders: [
      { card: first, quantity: 1 },
      { card: second, quantity: 1 },
    ],
    main: [],
    unknown: [],
  };
  const check = validateDeck(deck).checks.find((entry) => entry.id === 'partner');
  return check ?? { status: 'unknown', detail: 'partner check unavailable' };
}

function combinedIdentity(cards) {
  const present = new Set();
  for (const card of cards) {
    if (!Array.isArray(card.color_identity)) return null;
    for (const color of card.color_identity) present.add(color);
  }
  return WUBRG.split('').filter((color) => present.has(color));
}

function pairRow({ cards, singles, refs, index, decks, poolQuantities, poolIncomplete, identityCache, themeInfo, themeCache, ownedThemeCache }) {
  const [first, second] = singles;
  const identity = combinedIdentity([first.card, second.card]);
  const price = first.row.price != null && second.row.price != null
    ? round(first.row.price + second.row.price, 2)
    : null;
  const depth = themeInfo ? themeDepthFor(cards, themeInfo, { color_identity: identity }, themeCache) : null;
  const pairNames = [first.card.name, second.card.name];
  // Missing or empty reference data is unknown, never zero coverage.
  const hasRefs = Boolean(refs) && Array.isArray(refs.decks) && refs.decks.length > 0;
  const stats = hasRefs
    ? referenceStatsForNames(index, decks, pairNames, poolQuantities)
    : { reference_decks: null, reference_cards: null, owned_cards: null, owned_share: null };
  // The existing count is the either-half union; this one requires both partners.
  const exactDecks = hasRefs ? matchRefDecks(decks, pairNames, { exactSet: true }).length : null;
  const fitRows = [first.row, second.row].filter((row) => row.tribe_fit != null);
  const fitRow = fitRows.sort((a, b) => b.tribe_fit - a.tribe_fit)[0] ?? null;
  const textFitRows = [first.row, second.row].filter((row) => row.theme_fit != null);
  const textFitRow = textFitRows.sort((a, b) => b.theme_fit - a.theme_fit)[0] ?? null;
  return {
    name: `${first.card.name} + ${second.card.name}`,
    colors: colorString(identity),
    popularity_rank: null,
    partner_pair: true,
    pair: [first, second].map(({ card, row }) => ({
      name: card.name,
      colors: colorString(card.color_identity),
      reference_decks: hasRefs ? row.reference_decks : null,
      reference_cards: hasRefs ? row.reference_cards : null,
    })),
    // Missing or empty refs data is unknown, not zero reference decks.
    reference_decks: stats.reference_decks,
    reference_decks_exact: exactDecks,
    sample_size: stats.reference_decks,
    reference_cards: stats.reference_cards,
    owned_cards: stats.owned_cards,
    owned_identity_cards: ownedIdentityCount(cards, poolQuantities, identity, poolIncomplete, identityCache),
    owned_share: stats.owned_share == null ? null : round(stats.owned_share, 4),
    ...(poolQuantities
      ? {
          owned_theme_cards: themeInfo
            ? ownedThemeCardsFor(cards, themeInfo, { color_identity: identity }, ownedThemeCache, poolQuantities)
            : null,
        }
      : {}),
    theme_depth: depth?.depth ?? null,
    theme_creatures: depth?.creatures ?? null,
    theme_real_creatures: depth?.realCreatures ?? null,
    theme_changelings: depth?.changelings ?? null,
    tribe_fit: fitRow?.tribe_fit ?? null,
    tribe_fit_reason: fitRow ? `${fitRow.name}: ${fitRow.tribe_fit_reason}` : null,
    theme_fit: textFitRow?.theme_fit ?? null,
    theme_fit_reason: textFitRow ? `${textFitRow.name}: ${textFitRow.theme_fit_reason}` : null,
    price,
  };
}

// Pair only commanders that have a pairing ability, and at most
// PAIR_CANDIDATE_LIMIT of them. Each pair is still checked by validate.mjs.
function partnerPairs({ singles, budget, allowBuys, owned, ...context }) {
  const capable = singles.filter(({ card }) => hasPairingAbility(card));
  const ordered = [...capable].sort(
    (a, b) =>
      compareKnownFirst(a.row.reference_decks, b.row.reference_decks, true) ||
      a.row.name.localeCompare(b.row.name),
  );
  const considered = ordered.slice(0, PAIR_CANDIDATE_LIMIT);
  const rows = [];
  let unknown = 0;
  for (let first = 0; first < considered.length; first += 1) {
    for (let second = first + 1; second < considered.length; second += 1) {
      const check = partnerPairCheck(considered[first].card, considered[second].card);
      if (check.status === 'unknown') {
        unknown += 1;
        continue;
      }
      if (check.status !== 'pass') continue;
      const row = pairRow({ singles: [considered[first], considered[second]], ...context });
      if (allowBuys) {
        const spend = acquisitionSpend({ commanders: [considered[first], considered[second]].map(({ card }) => ({ card, quantity: 1 })), main: [] }, { owned });
        if (!spend.known || spend.total > budget) continue;
        row.acquisition = priceSplit(spend, { hasCollection: true });
      } else if (budget != null && row.price != null && row.price > budget) continue;
      rows.push(row);
    }
  }
  return {
    rows,
    candidates: considered.length,
    checked: (considered.length * (considered.length - 1)) / 2,
    unknown,
    truncated: capable.length > considered.length,
  };
}

function legalCommanderCards(cards) {
  const { entries } = searchCards(cards, { legal: true });
  return entries
    .map((entry) => entry.card)
    .filter((card) => isLegendaryCreature(card) || canBeCommander(card));
}

export function suggestCommanders({ cards, theme = null, colors = null, top = 5 } = {}) {
  const hasTheme = theme != null && String(theme).trim() !== '';
  const themeInfo = hasTheme ? resolveTheme(cards, theme) : null;
  const typePattern = themeInfo?.kind === 'type' ? typeMatcher(themeInfo.name) : null;
  const rules = themeInfo?.kind === 'text' ? textThemeFitRules(themeInfo.name) : null;
  if (themeInfo?.kind === 'text' && rules == null) return [];
  const matches = [];
  for (const card of legalCommanderCards(cards)) {
    if (colors != null) {
      const identity = Array.isArray(card.color_identity)
        ? WUBRG.split('').filter((color) => card.color_identity.includes(color)).join('')
        : null;
      if (identity !== colors) continue;
    }
    if (themeInfo) {
      const fit = themeInfo.kind === 'type'
        ? tribeFitFor(card, themeInfo.name, typePattern)
        : textThemeFitFor(card, themeInfo.name, rules);
      if (fit?.fit == null || fit.fit <= 0) continue;
      matches.push({ name: card.name, fit: fit.fit, popularity_rank: popularityRank(card) });
    } else {
      matches.push({ name: card.name, fit: 0, popularity_rank: popularityRank(card) });
    }
  }
  matches.sort(
    (a, b) =>
      (themeInfo ? b.fit - a.fit : 0) ||
      compareKnownFirst(a.popularity_rank, b.popularity_rank) ||
      a.name.localeCompare(b.name),
  );
  return matches.slice(0, top).map(({ name }) => ({ name }));
}

export function buildCommanderShortlist({
  cards,
  refs = null,
  colors = null,
  theme = null,
  type = null,
  pairs = false,
  poolQuantities = null,
  poolIncomplete = false,
  allowBuys = false,
  budget = null,
  minEvidence = null,
  top = 10,
  sort = null,
  desc = false,
} = {}) {
  if (allowBuys && (!poolQuantities || budget == null)) throw new Error('collection plus buys needs a pool and a budget');
  const owned = allowBuys ? { matched: cards.filter((card) => (poolQuantities.get(cardKey(card)) ?? 0) > 0).map((card) => ({ card, quantity: poolQuantities.get(cardKey(card)) })) } : null;
  if (sort != null && !['price', 'owned-identity'].includes(sort)) throw new Error('--sort supports only "price" or "owned-identity"');
  const legalCommanders = legalCommanderCards(cards);
  const poolOwnedCommanders = poolQuantities
    ? legalCommanders.filter((card) => poolQuantities.has(cardKey(card))).length
    : null;
  const inColors = colors == null
    ? legalCommanders
    : legalCommanders.filter((card) => (card.color_identity ?? ['?']).every((color) => colors.includes(color)));
  const inPool = poolQuantities && !allowBuys ? inColors.filter((card) => poolQuantities.has(cardKey(card))) : inColors;
  const eligible = inPool.filter((card) => {
    if (budget == null) return true;
    if (allowBuys) {
      const spend = acquisitionSpend({ commanders: [{ card, quantity: 1 }], main: [] }, { owned });
      return spend.known && spend.total <= budget;
    }
    const price = cardPrice(card);
    return price == null || price <= budget; // Unknown prices are kept and labelled, never filtered as cheap.
  });

  const requestedType = type == null ? null : String(type).trim().toLowerCase();
  const supportedTypes = COMMANDER_TYPE_FILTERS.join(', ');
  let typeSupported = null;
  let typeUnknown = 0;
  let typed = eligible;
  if (requestedType != null) {
    typeSupported = COMMANDER_TYPE_FILTERS.includes(requestedType);
    if (!typeSupported) {
      typed = [];
    } else {
      typed = eligible.filter((card) => {
        const probe = matchesCommanderType(card, requestedType);
        if (probe.unknown) typeUnknown += 1;
        return probe.matched;
      });
    }
  }

  const themeInfo = theme == null ? null : resolveTheme(cards, theme);
  const typePattern = themeInfo?.kind === 'type' ? typeMatcher(themeInfo.name) : null;
  const textThemeRules = themeInfo?.kind === 'text' ? textThemeFitRules(themeInfo.name) : null;
  const themeTextFit = textThemeRules != null;
  const index = indexByName(cards);
  const decks = refs?.decks ?? [];
  const themeCache = new Map();
  const ownedThemeCache = new Map();
  const identityCache = new Map();
  const singles = typed.map((card) => {
    const price = cardPrice(card);
    const stats = referenceStats(index, decks, card.name, poolQuantities);
    const depth = themeInfo ? themeDepthFor(cards, themeInfo, card, themeCache) : null;
    const fit = themeInfo?.kind === 'type'
      ? tribeFitFor(card, themeInfo.name, typePattern)
      : themeInfo ? textThemeFitFor(card, themeInfo.name, textThemeRules) : null;
    return {
      card,
      row: {
        name: card.name,
        colors: colorString(card.color_identity),
        popularity_rank: popularityRank(card),
        // Missing refs data is unknown, not zero reference decks.
        reference_decks: refs ? stats.reference_decks : null,
        sample_size: refs ? stats.reference_decks : null,
        reference_cards: stats.reference_cards,
        owned_cards: stats.owned_cards,
        owned_identity_cards: ownedIdentityCount(cards, poolQuantities, card.color_identity, poolIncomplete, identityCache),
        owned_share: stats.owned_share == null ? null : round(stats.owned_share, 4),
        ...(poolQuantities
          ? {
              owned_theme_cards: themeInfo
                ? ownedThemeCardsFor(cards, themeInfo, card, ownedThemeCache, poolQuantities)
                : null,
            }
          : {}),
        theme_depth: depth?.depth ?? null,
        theme_creatures: depth?.creatures ?? null,
        theme_real_creatures: depth?.realCreatures ?? null,
        theme_changelings: depth?.changelings ?? null,
        tribe_fit: themeInfo?.kind === 'type' ? fit?.fit ?? null : null,
        tribe_fit_reason: themeInfo?.kind === 'type' ? fit?.reason ?? null : null,
        theme_fit: themeInfo?.kind === 'text' ? fit?.fit ?? null : null,
        theme_fit_reason: themeInfo?.kind === 'text' ? fit?.reason ?? null : null,
        price: price ?? null,
        ...(allowBuys ? { acquisition: priceSplit(acquisitionSpend({ commanders: [{ card, quantity: 1 }], main: [] }, { owned }), { hasCollection: true }) } : {}),
      },
    };
  });

  const pairInfo = pairs && typeSupported !== false
    ? partnerPairs({
        cards,
        singles,
        budget, allowBuys, owned,
        refs,
        index,
        decks,
        poolQuantities,
        poolIncomplete,
        identityCache,
        themeInfo,
        themeCache,
        ownedThemeCache,
      })
    : null;
  let rows = [...singles.map(({ row }) => row), ...(pairInfo?.rows ?? [])];
  for (const row of rows) row.evidence = row.reference_decks;
  if (minEvidence != null) rows = rows.filter((row) => row.evidence != null && row.evidence >= minEvidence);
  const pairCount = rows.filter((row) => row.partner_pair).length;

  const keys = sort === 'price' ? [...(themeInfo?.kind === 'type' ? ['tribe_fit'] : []), 'price'] : sort === 'owned-identity' ? ['owned_identity_cards'] : orderKeys({ theme: themeInfo, pool: poolQuantities != null, themeFit: themeTextFit });
  const rankWithinMatch = poolQuantities == null && themeInfo != null && (themeInfo.kind === 'type' || themeTextFit);
  if (sort === 'price' || sort === 'owned-identity') {
    // #932: the owned-identity order is always largest pool first. --desc only
    // reverses price, so it never turns this "best from my collection" shortlist
    // back into a weakest-first one. Unknown counts sort last either way.
    rows.sort((a, b) => (sort === 'price' && themeInfo?.kind === 'type' ? compareKnownFirst(a.tribe_fit, b.tribe_fit, true) : 0) || (sort === 'price' ? compareKnownFirst(a.price, b.price, desc) : compareKnownFirst(a.owned_identity_cards, b.owned_identity_cards, true)) || a.name.localeCompare(b.name));
  } else {
    rows.sort(
      (a, b) =>
        (themeInfo?.kind === 'type' ? compareKnownFirst(a.tribe_fit, b.tribe_fit, true) : themeTextFit ? compareKnownFirst(a.theme_fit, b.theme_fit, true) : 0) ||
        (rankWithinMatch ? compareKnownFirst(a.popularity_rank, b.popularity_rank) : 0) ||
        (themeInfo ? compareKnownFirst(a.theme_depth, b.theme_depth, true) : 0) ||
        (poolQuantities ? compareKnownFirst(a.owned_share, b.owned_share, true) : 0) ||
        compareKnownFirst(a.reference_decks, b.reference_decks, true) ||
        compareKnownFirst(a.price, b.price) ||
        a.name.localeCompare(b.name),
    );
  }
  const unknownPrices = rows.filter((row) => row.price == null).length;
  const orderTextValue = sort === 'price'
    ? `${themeInfo?.kind === 'type' ? 'Tribe fit first. ' : ''}Sorted by price (cheapest known printing; Scryfall daily estimate), ${desc ? 'most expensive first' : 'cheapest first'}; unknown last (${unknownPrices} unknown).`
    : sort === 'owned-identity' ? 'Sorted by owned legal identity cards, largest pool first; unknown last.' : orderText(keys);

  let note = null;
  if (!rows.length) {
    if (requestedType != null && typeSupported === false) {
      note = `Unsupported commander type "${requestedType}". Supported types: ${supportedTypes}.`;
    } else if (poolQuantities && !allowBuys && poolOwnedCommanders === 0) {
      note = poolQuantities.size ? 'The card pool owns no legal commanders.' : 'The card pool is empty; owned legal identity cards unknown.';
    } else if (requestedType != null) {
      const unknown = typeUnknown
        ? `; ${typeUnknown} legal commander${typeUnknown === 1 ? '' : 's'} had an unknown type line and ${typeUnknown === 1 ? 'was' : 'were'} not counted`
        : '';
      note = `No legal ${requestedType} commanders match the filters${unknown}.`;
    } else {
      note = 'No legal commanders match the filters.';
    }
  }

  return {
    schema: 'CommanderShortlist',
    colors,
    budget,
    min_evidence: minEvidence,
    theme: themeInfo
      ? {
          requested: themeInfo.requested,
          kind: themeInfo.kind,
          name: themeInfo.name,
          renamed_from: themeInfo.renamed_from ?? null,
          type_note: themeInfo.type_note ?? null,
        }
      : null,
    theme_text_fit: themeTextFit,
    commander_type: requestedType == null
      ? null
      : {
          requested: requestedType,
          supported: typeSupported === true,
          unknown_type_lines: typeUnknown,
          matched: typed.length,
        },
    pairs: Boolean(pairs),
    pairing: pairInfo
      ? {
          candidate_limit: PAIR_CANDIDATE_LIMIT,
          candidates: pairInfo.candidates,
          checked: pairInfo.checked,
          legal: pairInfo.rows.length,
          unknown: pairInfo.unknown,
          truncated: pairInfo.truncated,
        }
      : null,
    pool: poolQuantities != null,
    allow_buys: allowBuys,
    order: keys,
    order_text: orderTextValue,
    sort,
    desc: sort === 'owned-identity' ? true : sort ? Boolean(desc) : false,
    unknown_prices: unknownPrices,
    legal_commanders: legalCommanders.length,
    pool_owned_commanders: poolOwnedCommanders,
    candidates: rows.length,
    singles: rows.length - pairCount,
    partner_pairs: pairCount,
    warnings: [
      ...(!refs ? ['data/refs.json not found; reference-deck counts are unknown. Run "node kit.mjs fetch" to add them.'] : []),
      ...(minEvidence != null && !refs ? ['The evidence filter excludes rows with unknown evidence.'] : []),
    ],
    note,
    commanders: rows.slice(0, top),
  };
}

function creatureBreakdown(row, type) {
  if (row.theme_creatures == null) return null;
  const real = row.theme_real_creatures;
  const changelings = row.theme_changelings;
  const plural = [...typeForms(type)].at(-1);
  const realLabel = `${real} real ${real === 1 ? type : plural}`;
  const changelingLabel = `${changelings} changeling${changelings === 1 ? '' : 's'}`;
  return `${realLabel} + ${changelingLabel} (${row.theme_creatures} total, includes changelings)`;
}

export function formatCommanderShortlist(report) {
  if (report.note) return report.note;
  const scope = [
    report.colors ? `within ${report.colors}` : null,
    report.budget != null ? (report.allow_buys ? `acquisition cost at most ${formatPrice(report.budget)} (unknown prices excluded)` : `price at most ${formatPrice(report.budget)} (unknown prices kept)`) : null,
    report.min_evidence != null ? `at least ${report.min_evidence} evidence points` : null,
  ].filter(Boolean);
  const lines = [
    `Commander shortlist: ${report.commanders.length} of ${report.candidates} matching legal commander${report.candidates === 1 ? '' : 's'}${scope.length ? `, ${scope.join(', ')}` : ''}.`,
    report.order_text,
  ];
  if (report.commander_type) {
    const unknown = report.commander_type.unknown_type_lines
      ? `; ${report.commander_type.unknown_type_lines} legal commander${report.commander_type.unknown_type_lines === 1 ? '' : 's'} with an unknown type line not counted`
      : '';
    lines.push(`Commander type: ${report.commander_type.requested} (applies to every commander in a row${unknown}).`);
  }
  if (report.pairing) {
    const pairing = report.pairing;
    const truncated = pairing.truncated ? ', capped at the limit' : '';
    const unknown = pairing.unknown
      ? `; ${pairing.unknown} pair check${pairing.unknown === 1 ? '' : 's'} unknown and not shown`
      : '';
    lines.push(
      `Partner pairs: ${pairing.legal} legal pair row${pairing.legal === 1 ? '' : 's'} from ${pairing.candidates} pairing-capable commander${pairing.candidates === 1 ? '' : 's'} after the other filters (${pairing.checked} pair${pairing.checked === 1 ? '' : 's'} checked, at most ${pairing.candidate_limit} commanders${truncated}); pairs rank with singles and share --top${unknown}.`,
    );
  }
  if (report.theme?.type_note) lines.push(report.theme.type_note);
  for (const [index, row] of report.commanders.entries()) {
    const parts = [];
    if (report.theme?.kind === 'type') {
      parts.push(`tribe fit ${row.tribe_fit ?? 'unknown'} (${row.tribe_fit_reason ?? 'unknown'})`);
    } else if (report.theme && report.theme_text_fit) {
      parts.push(`theme fit ${row.theme_fit ?? 'unknown'} (${row.theme_fit_reason ?? 'unknown'})`);
    }
    if (report.order?.includes('popularity_rank')) {
      parts.push(`EDHREC rank ${row.popularity_rank ?? 'unknown'}`);
    }
    if (report.theme) {
      parts.push(`${row.colors === 'WUBRG' ? 'theme breadth (five-colour identity, not commander fit)' : 'theme depth'} ${row.theme_depth}`);
      if (report.theme.kind === 'type') {
        const counts = creatureBreakdown(row, report.theme.name);
        if (counts) parts.push(`creatures: ${counts}`);
      }
    }
    if (row.partner_pair) {
      parts.push(
        `partners ${row.pair
          .map((half) => `${half.name} [${half.colors}] (refs ${half.reference_decks ?? 'unknown'}, ${half.reference_cards} cards)`)
          .join('; ')}`,
      );
    }
    if (report.pool) {
      parts.push(`owned legal identity cards ${row.owned_identity_cards ?? 'unknown'}`);
      parts.push(
        row.owned_share == null
          ? 'owned unknown'
          : `owned ${row.owned_cards}/${row.reference_cards} (${Math.round(row.owned_share * 100)}%)`,
      );
      if (report.theme) {
        parts.push(
          row.owned_theme_cards == null
            ? 'owned theme unknown'
            : `owned theme cards ${row.owned_theme_cards}`,
        );
      }
    }
    const refs = row.partner_pair
      ? `refs ${row.reference_decks ?? 'unknown'} either half (union; sample size), ${row.reference_decks_exact ?? 'unknown'} both partners (exact pair)`
      : `refs ${row.reference_decks ?? 'unknown'} (sample size)`;
    if (row.acquisition) parts.push(row.acquisition.unowned.length ? `buy ${row.acquisition.unowned.map((item) => item.name).join(', ')} for ${formatPrice(row.acquisition.buyCost)}` : 'owned; acquisition cost $0.00');
    parts.push(refs, `evidence ${row.evidence ?? 'unknown'}`, `price ${formatPrice(row.price)}`);
    lines.push(`  ${String(index + 1).padStart(2)}. ${row.name} [${row.colors}] — ${parts.join('; ')}`);
  }
  return lines.join('\n');
}
