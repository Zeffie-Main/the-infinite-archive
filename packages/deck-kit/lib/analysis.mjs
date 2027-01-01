import { readFileSync } from 'node:fs';
import { memoSpeedAxis, simHash, speedAxis } from './speed.mjs';
import { BLOOD_MOON_ORACLE_ID, REVIEWED_LAND_DENIAL, ROLE_PATTERNS, classifyLand, classifyLandEntry, landSupport, RAMP_SOURCES, classifyRamp, rampRole } from './roles.mjs';
import { bracketCaps, gameChangerStatus, isPermanentFastMana } from './bracket-policy.mjs';
import { scoreCedh } from './cedh-signal.mjs';
import { isLand, isSpellLand, isSuppliedBasic, WUBRG } from './util.mjs';
import { budgetPrice } from './prices.mjs';
import { tappedProbability } from './odds.mjs';
import { manaClassification, manaSourceLedger, manaColors } from './mana-sources.mjs';
import { collectGaps } from './gaps.mjs';
import { applyRoleReview, checkThemePlan } from './review.mjs';
import { ORACLE_TAG_SOURCE } from './data.mjs';
import { forgeFacts } from './forge-lists.mjs';
import { normalizeName } from './util.mjs';
import { loadCommanderCards, manaLimitFor } from './commander-cards.mjs';
import { COMMANDER_PROFILE, formatProfileIdentity, isCommanderProfile, unsupportedFloorProfile } from './format-profile.mjs';
import { addComboTiming, bracketForTag } from './combos.mjs';
import { simulateDeck } from './sim.mjs';
import { comboTurn, estimateWinTurn } from './win-turn.mjs';

// Wizards' Commander Brackets (beta) as of the Dec 14, 2026 update; the rules in bracketFit follow it.
export const BRACKET_RULES_VERSION = 'wotc-brackets-2026-12-14';
const WOTC_BRACKETS = 'Wizards of the Coast: Commander Brackets Beta Update – December 14, 2026 (https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026)';
// The five examples in the official guidance provide positive evidence only.
const WOTC_LAND_DENIAL = new Set(['armageddon', 'ruination', 'sunder', 'winter orb', 'blood moon']);
const SPELLBOOK_ESTIMATE = 'Commander Spellbook estimate-bracket';
const SPELLBOOK_COMBOS = 'Commander Spellbook find-my-combos';

export { BLOOD_MOON_ORACLE_ID, ROLE_PATTERNS, classifyLand, classifyLandEntry, landSupport, RAMP_SOURCES, classifyRamp, rampRole };

// A build re-analyzes hundreds of candidate decks in one process. The goldfish reference,
// the Forge ratings and the source hash are the same for every call, so read and hash them
// once. speedAxis keeps its own file-reading defaults for callers outside this module.
const SPEED_REFERENCE = new URL('../fixtures/research/speed-precon-goldfish-20261115.json', import.meta.url);
const SPEED_RATINGS = new URL('../fixtures/research/ladder-ratings-20261115.json', import.meta.url);
let speedInputs;
function cachedSpeedInputs() {
  if (speedInputs === undefined) {
    try {
      speedInputs = {
        reference: JSON.parse(readFileSync(SPEED_REFERENCE, 'utf8')),
        ratings: JSON.parse(readFileSync(SPEED_RATINGS, 'utf8')),
        hash: simHash(),
      };
    } catch {
      speedInputs = null;
    }
  }
  return speedInputs;
}

// Tagger flags these single-target effects; retain the flag but expose the disagreement.
const DISPUTED_LAND_TAGS = {
  '2a3b29c3-f69d-4671-8907-600d21528153': 'disputed: destroys one nonbasic land and may replace it',
  '713eba2e-d19d-4056-b224-f93857dbdafe': 'disputed: taps one target land per combat hit',
  '8a7f446b-557a-41cc-b9ef-369e220a0eeb': 'disputed: taps one target land',
  'f72d2074-2f32-4b56-a172-947bf6104fae': 'disputed: taps one target land',
};

// #435: text-pattern seeds for land interference beyond mass land denial. Seeds
// stay suggestions until reviewed, so these are table warnings only: they never
// change bracket rules, legality or floors, except the `counts` kinds below
// (#1009). Each pattern keeps its own cards so
// an uncovered pattern stays unknown instead of hiding behind the mass count.
// A card that bounces or destroys your own land, or recurs one from a
// graveyard, is not interference with an opponent's mana.
const OWN_LAND_OR_GRAVEYARD = /\blands? you control\b|\bfrom (?:your|their|a|the|an opponent's) graveyard\b/i;

export const LAND_INTERFERENCE_PATTERNS = [
  {
    key: 'targetedDestruction',
    label: 'targeted land destruction',
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      if (OWN_LAND_OR_GRAVEYARD.test(sentence)) return false;
      return /\b(?:destroy|exile)\s+(?:up to (?:\w+|\d+)\s+)?target\b[^.\n]*\blands?\b/i.test(sentence);
    }),
  },
  {
    key: 'sacrifice',
    label: 'land sacrifice',
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      // A forced outlet names another player and uses the third-person
      // "sacrifices" ("that player sacrifices", "each opponent sacrifices",
      // "its controller sacrifices"). Optional ("may sacrifice", "any player
      // may sacrifice"), upkeep-cost and self-only ("you sacrifice",
      // "sacrifice a land") wordings use the base form or name only the
      // caster, so they are not interference with another player's mana.
      if (/\b(?:players?|opponents?|controllers?)\b[^.\n]*\bsacrifices\b[^.\n]*\blands?\b/i.test(sentence)) return true;
      // #650: "each player chooses N lands or N permanents ... then sacrifices
      // the rest" keeps only the chosen cards, so the mass sacrifice includes
      // lands even though "the rest" follows the verb. Require the third-person
      // forced form and a land or permanent among the chosen set; "nonland
      // permanents" (Cataclysmic Gearhulk, Mythos of Snapdax, Ajani) never
      // matches, and creature/planeswalker/party-only choices name neither noun.
      // The singular "a permanent of each permanent type" (Liliana, Dreadhorde
      // General, −9) is a second wording: one permanent of each permanent type
      // is kept, so lands can be among the rest. It names permanent types, not
      // "nonland permanents", so it joins the chosen set.
      return /\b(?:players?|opponents?|controllers?)\b[^.\n]*\bchooses?\b[^.\n]*\b(?:lands?|(?<!nonland )permanents|a permanent\b[^.\n]*\bof each permanent type)\b[^.\n]*\b(?:and|then)\s+sacrifices\s+the\s+rest\b/i.test(sentence);
    }),
  },
  {
    key: 'bounce',
    label: 'land bounce',
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      // Own-land bounce, graveyard recursion, self-hops and cards moved from a
      // library or pile are not interference with an opponent's land.
      if (OWN_LAND_OR_GRAVEYARD.test(sentence) || /\bthis land\b|\bfrom among\b/i.test(sentence)) return false;
      return /\breturns?\b[^.\n]*\blands?\b(?!\s+cards?\b)[^.\n]*\b(?:hand|hands|library)\b/i.test(sentence)
        || /\bput\b[^.\n]*\blands?\b(?!\s+cards?\b)[^.\n]*\bon top of\b/i.test(sentence);
    }),
  },
  {
    key: 'suppression',
    label: 'land suppression',
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      // "This land doesn't untap" and "you can't play lands" are self costs.
      if (/\bthis land\b/i.test(sentence)) return false;
      return /\blands? (?:don't|do not|doesn't|does not|can't|cannot) untap\b/i.test(sentence)
        || /\b(?:can't|cannot|don't|do not) untap (?:more than )?(?:one|1|any|no|zero|\d+) lands?\b/i.test(sentence)
        || /\buntap (?:no|zero) lands?\b/i.test(sentence)
        || /\b(?:players?|opponents?|target player|other players|each player|a player)\b[^.\n]*\b(?:can't|cannot) play lands?\b/i.test(sentence);
    }),
  },
  // #1009: the three kinds the tag check never modelled. Unlike `bounce` and
  // `suppression` above these name every land of a kind or of an opponent, so
  // a single target land never matches. `counts` marks a kind whose reviewed
  // precision cleared the 95% bar (docs/ANALYZE_CONTRACT.md):
  // only counting kinds flag the bracket rule and close its coverage gap.
  {
    key: 'massBounce',
    label: 'mass land bounce',
    counts: true,
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      if (OWN_LAND_OR_GRAVEYARD.test(sentence) || /\bnonland\b|\bof the colors?\b|\bexcept\b[^.\n]*\blands?\b/i.test(sentence)) return false;
      return /\breturns? all (?:(?:non)?basic )?(?:lands|permanents|plains|islands|swamps|mountains|forests)\b[^.\n]*\bhands?\b/i.test(sentence);
    }),
  },
  {
    key: 'massSuppression',
    label: 'mass untap suppression',
    counts: true,
    match: (text) => text.split(/[.\n]/).some((raw) => {
      const sentence = raw.trim();
      if (/\bthis land\b|\byou control\b|\byour\b|\btarget (?:land|creature)/i.test(sentence)) return false;
      return /^(?:(?:non)?basic )?(?:lands|permanents|islands|swamps|plains|mountains|forests|each land\b[^.\n]*?) (?:don't|do not|doesn't|does not) untap\b/i.test(sentence)
        || /\blands (?:target (?:player|opponent)|an opponent) controls (?:don't|do not) untap\b/i.test(sentence)
        || /\b(?:players|opponents) (?:can't|cannot) untap (?:more than \w+ )?(?:nonbasic )?lands?\b/i.test(sentence)
        || /\bplayers skip their untap steps\b/i.test(sentence)
        || /\b(?:an opponent|a player) taps a (?:nonbasic )?land for mana, that land doesn't untap\b/i.test(sentence);
    }),
  },
  {
    key: 'manaChange',
    label: 'land mana change',
    counts: true,
    match: (text) => text.split(/[.\n]/).some((sentence) => {
      // "in addition to" keeps the land's own mana (Urborg, Yavimaya); a target,
      // an enchanted land or your own lands are single or own-land effects. A
      // chosen colour (Hall of Gemstone) is the player's own fixing, not denial.
      if (/\bin addition to\b|\byou (?:control|tap)\b|\byour\b|\btarget\b|\benchanted\b|\bchosen\b|\bof your choice\b/i.test(sentence)) return false;
      return /\b(?:nonbasic lands|all (?:lands|plains|islands|swamps|mountains|forests)|each land) (?:are|is) (?:a |an )?(?:plains|islands?|swamps?|mountains?|forests?)\b/i.test(sentence)
        || /\b(?:lands?|plains|islands|swamps|mountains|forests)\b[^.\n]*\bfor (?:two or more )?mana\b[^.\n]*\bproduces?\b[^.\n]*\binstead\b/i.test(sentence)
        || /\bfor mana, (?:plains|islands|swamps|mountains|forests) produce\b[^.\n]*\binstead\b/i.test(sentence);
    }),
  },
];

function landInterferenceCards(entries) {
  const patterns = Object.fromEntries(LAND_INTERFERENCE_PATTERNS.map((pattern) => [pattern.key, {
    label: pattern.label,
    ...(pattern.counts ? { counts: true } : {}),
    count: 0,
    cards: [],
  }]));
  const matched = new Map();
  const counted = new Map();
  let unknownText = 0;
  for (const entry of entries) {
    const text = entry.card.oracle_text;
    if (typeof text !== 'string') {
      unknownText += entry.quantity;
      continue;
    }
    let hit = false;
    for (const pattern of LAND_INTERFERENCE_PATTERNS) {
      if (!pattern.match(text)) continue;
      patterns[pattern.key].cards.push({ name: entry.card.name, quantity: entry.quantity });
      patterns[pattern.key].count += entry.quantity;
      hit = true;
      if (pattern.counts) counted.set(entry.card.oracle_id ?? entry.card.name, { name: entry.card.name, quantity: entry.quantity });
    }
    if (hit) matched.set(entry.card.oracle_id ?? entry.card.name, { name: entry.card.name, quantity: entry.quantity });
  }
  for (const pattern of Object.values(patterns)) pattern.cards.sort((a, b) => a.name.localeCompare(b.name));
  const cards = [...matched.values()].sort((a, b) => a.name.localeCompare(b.name));
  const countedCards = [...counted.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    count: cards.reduce((total, card) => total + card.quantity, 0),
    cards,
    // Cards from reviewed (counting) kinds: these flag the bracket rule.
    counted: { count: countedCards.reduce((total, card) => total + card.quantity, 0), cards: countedCards },
    patterns,
    unknown_text: unknownText,
    known: unknownText === 0,
  };
}

function formatLandInterference(interference) {
  return Object.values(interference?.patterns ?? {})
    .filter((pattern) => pattern.cards.length)
    .map((pattern) => `${pattern.label}: ${pattern.cards.map((card) => card.name).join(', ')}`)
    .join('; ');
}

export const PRECON_SOURCE = 'source: MTGJSON 5.3.0+20261105, 88 Commander precons from 2023 on, medians';
export const PRECON = {
  lands: { min: 37, max: 38 },
  tappedAlwaysFetch: 8,
  tappedFirstThree: 0.52,
  nonlandAverageMv: 3.52,
  ramp: 10,
  draw: 11,
  removal: 6,
  wipes: 2,
};
// AGENTS.md: 36 lands and 9 ramp are fine when the nonland average MV is under 3.
export const LOW_CURVE = { averageMv: 3, lands: 36, ramp: 9 };
export const FLOOR_ROLES = ['ramp', 'draw', 'removal', 'wipes'];

// #2410: real decks without white, black or red hold almost no board wipes, so a minimum only forced weak ones in.
export function roleFloorFor(role, colors) {
  if (role === 'wipes' && colors != null && ![...colors].some((color) => 'WBR'.includes(color))) return 0;
  return PRECON[role];
}

// Why a card the loose (pre-#275) draw/wipe text matched is not counted by ROLE_PATTERNS: 'narrow' (a subset of
// creatures: with flying, except for…, power N or less, one side only), 'conditional' (if-clause, coven, modal, land,
// kicker), or null (counted, or no loose match). Removal has none: its only held-back text is graveyard-card
// exile, which is not removal. Seeds stay unreviewed either way; this is a hint for the reviewer.
const LOOSE_ROLE_PATTERNS = {
  draw: /\bdraw(?:s)? (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x|that many) cards?\b|\bdraw cards equal to\b/i,
  wipes: /\b(?:destroy|exile) all (?:other )?(?:creatures?|nonland permanents?|permanents?)\b|\bdeals? (?:\d+|x) damage to each creature\b/i,
};
const NARROW_WIPE = /\b(?:destroy|exile) all [^.]*?\b(?:with|without|except)\b|\bdamage to each creature (?:with|without|you control|you don't control|your opponents? control|target player controls|controlled by|except)\b/i;
export function roleCondition(card, role) {
  const text = card.oracle_text ?? '';
  if (!LOOSE_ROLE_PATTERNS[role]?.test(text) || ROLE_PATTERNS[role](card)) return null;
  return role === 'wipes' && NARROW_WIPE.test(text) ? 'narrow' : 'conditional';
}

export const ROLE_LABELS = {
  ramp: 'ramp',
  draw: 'draw',
  removal: 'targeted removal',
  wipes: 'board wipes',
  counters: 'counters',
  tutors: 'tutors',
  extraTurns: 'extra turns',
  massLandDenial: 'mass land denial',
};

export function manaPips(manaCost) {
  if (manaCost == null) return null;
  const pips = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  const symbols = String(manaCost).match(/\{[^}]+\}/g) ?? [];
  for (const symbol of symbols) {
    const colors = WUBRG.split('').filter((color) => symbol.includes(color));
    // A two-color hybrid (Phyrexian or not) is half a pip of each color; mono-hybrid and mono-Phyrexian are one.
    for (const color of colors) pips[color] += colors.length === 2 ? 0.5 : 1;
  }
  return pips;
}

function aggregateEntries(entries) {
  const aggregate = new Map();
  for (const entry of entries) {
    const key = entry.card.oracle_id ?? entry.card.name;
    const existing = aggregate.get(key);
    if (existing) existing.quantity += entry.quantity;
    else aggregate.set(key, { card: entry.card, quantity: entry.quantity });
  }
  return [...aggregate.values()];
}

// One analysis per deck still re-checks the same card objects hundreds of times during a
// build. The text patterns are card-only and deterministic, so keep their role set per
// card object; a changed card is a different object and misses the WeakMap.
const CARD_ROLE_CACHE = new WeakMap();
function cardRoles(card) {
  let roles = CARD_ROLE_CACHE.get(card);
  if (!roles) {
    roles = new Set();
    for (const [key, matches] of Object.entries(ROLE_PATTERNS)) if (matches(card)) roles.add(key);
    CARD_ROLE_CACHE.set(card, roles);
  }
  return roles;
}
function roleCounts(entries) {
  const roles = Object.fromEntries(Object.keys(ROLE_PATTERNS).map((key) => [key, { count: 0, cards: [] }]));
  for (const entry of entries) {
    for (const key of cardRoles(entry.card)) {
      roles[key].cards.push({ name: entry.card.name, quantity: entry.quantity });
    }
  }
  for (const key of Object.keys(roles)) {
    roles[key].cards.sort((a, b) => a.name.localeCompare(b.name));
    roles[key].count = roles[key].cards.reduce((total, card) => total + card.quantity, 0);
  }
  return roles;
}

// #437: one review-aware floor count for every printer. Only a signed, complete
// review replaces the seed count; an unsigned or incomplete review stays seed.
function reviewAwareRoleCounts(roles, review) {
  const complete = review?.complete === true;
  return Object.fromEntries(FLOOR_ROLES.map((role) => {
    const seed = roles[role] ?? { count: 0, cards: [] };
    const reviewed = review?.counts?.[role] ?? null;
    const useReviewed = complete && reviewed != null;
    return [role, {
      count: useReviewed ? reviewed.count : seed.count,
      cards: useReviewed ? reviewed.cards : seed.cards,
      source: useReviewed ? 'reviewed' : 'seed',
      seed: seed.count,
      reviewed: reviewed?.count ?? null,
    }];
  }));
}

// #523: composition counts only. They are informational and never pass a check.
const CARD_TYPE_PATTERNS = [
  ['creature', /\bCreature\b/i],
  ['instant', /\bInstant\b/i],
  ['sorcery', /\bSorcery\b/i],
  ['artifact', /\bArtifact\b/i],
  ['enchantment', /\bEnchantment\b/i],
  ['planeswalker', /\bPlaneswalker\b/i],
  ['battle', /\bBattle\b/i],
];
const CARD_RARITIES = ['common', 'uncommon', 'rare', 'mythic', 'special', 'bonus'];

function compositionCounts(entries, commanders) {
  const types = Object.fromEntries([...CARD_TYPE_PATTERNS.map(([key]) => [key, 0]), ['unknown', 0]]);
  const rarities = Object.fromEntries([...CARD_RARITIES.map((key) => [key, 0]), ['unknown', 0]]);
  let nonland = 0;
  for (const entry of entries) {
    nonland += entry.quantity;
    const typeLine = typeof entry.card.type_line === 'string' ? entry.card.type_line : '';
    const matchedTypes = CARD_TYPE_PATTERNS.filter(([, pattern]) => pattern.test(typeLine));
    // A two-type card counts in each type; a card with no known type stays unknown.
    if (!matchedTypes.length) types.unknown += entry.quantity;
    else for (const [key] of matchedTypes) types[key] += entry.quantity;

    const printings = Array.isArray(entry.card.rarities)
      ? entry.card.rarities.filter((value) => typeof value === 'string' && value).map((value) => value.toLowerCase())
      : [];
    const knownRarities = new Set(printings.filter((value) => CARD_RARITIES.includes(value)));
    // One card can have several printing rarities; it counts in each, never as a guessed one.
    if (!knownRarities.size) rarities.unknown += entry.quantity;
    else for (const rarity of knownRarities) rarities[rarity] += entry.quantity;
  }
  return { commanders: [...commanders], nonland, types, rarities };
}

function taggedEntries(entries, slugs, tagFile) {
  const sets = slugs.map((slug) => tagFile.tags.get(slug) ?? new Set());
  return entries.filter((entry) => entry.card.oracle_id && sets.some((set) => set.has(entry.card.oracle_id)));
}

function tagGroup(entries, slugs, tagFile) {
  const cards = taggedEntries(entries, slugs, tagFile)
    .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { count: cards.reduce((total, card) => total + card.quantity, 0), cards };
}

function oracleTagData(entries, tagFile) {
  const massLandDenial = tagGroup(entries, ['mass-land-denial', 'freeze-land'], tagFile);
  const taggedIds = new Set([
    ...(tagFile.tags.get('mass-land-denial') ?? []),
    ...(tagFile.tags.get('freeze-land') ?? []),
  ]);
  const reviewedMass = entries
    .filter((entry) => REVIEWED_LAND_DENIAL[entry.card.oracle_id] && !taggedIds.has(entry.card.oracle_id))
    .map(({ card, quantity }) => ({ name: card.name, quantity }));
  massLandDenial.count += reviewedMass.reduce((total, entry) => total + entry.quantity, 0);
  const tutors = tagGroup(entries, ['tutor'], tagFile);
  // Dual-tagged cards without a review are not counted; name them so unknown never looks like a silent pass.
  const unreviewedIds = tagFile.unreviewedTutors ?? new Set();
  tutors.unreviewed = entries
    .filter((entry) => entry.card.oracle_id && unreviewedIds.has(entry.card.oracle_id))
    .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // #719: `hatebear` measured 35% precision (7/20), below the 95% bar, so the
  // stax salt group counts only rule-of-law tags. The text seed below still runs.
  const stax = tagGroup(entries, ['rule-of-law'], tagFile);
  // #285: keep the text seed visible beside the tag hit and never count a copy twice.
  const staxSeedCards = entries
    .filter((entry) => ROLE_PATTERNS.stax(entry.card))
    .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }))
    .sort((a, b) => a.name.localeCompare(b.name));
  stax.seeds = staxSeedCards.reduce((total, card) => total + card.quantity, 0);
  stax.seed_cards = staxSeedCards;
  const taggedStaxNames = new Set(stax.cards.map((card) => normalizeName(card.name)));
  const seedOnly = staxSeedCards.filter((card) => !taggedStaxNames.has(normalizeName(card.name)));
  if (seedOnly.length) {
    stax.count += seedOnly.reduce((total, card) => total + card.quantity, 0);
    stax.cards = [...stax.cards, ...seedOnly].sort((a, b) => a.name.localeCompare(b.name));
  }
  const extraTurns = tagGroup(entries, ['extra-turn'], tagFile);
  return {
    massLandDenial: massLandDenial.count,
    massLandDenialCards: [...massLandDenial.cards, ...reviewedMass],
    extraTurns: extraTurns.count,
    extraTurnCards: extraTurns.cards,
    warpInfo: {
      tutors,
      stax,
      free_interaction: tagGroup(entries, ['counterspell-free', 'potentially-free'], tagFile),
    },
    updatedAt: tagFile.updated_at ?? null,
  };
}

export function preconComparison(analysis) {
  const lowCurve = analysis.nonlandAverageMv != null && analysis.nonlandMvUnknown === 0 && analysis.nonlandAverageMv < LOW_CURVE.averageMv;
  const curveLimit = analysis.manaLimit ?? PRECON.nonlandAverageMv;
  const landsPrecon = analysis.lands >= PRECON.lands.min && analysis.lands <= PRECON.lands.max;
  const unknownSupport = analysis.tapped.unknownSupport ?? [];
  const unknownSupportNote = unknownSupport.length
    ? `unknown support: ${[...new Set(unknownSupport.map((entry) => entry.name))].join(', ')}`
    : null;
  const metrics = [
    {
      key: 'lands',
      label: 'lands',
      value: analysis.lands,
      target: `37–38 (36 with average MV under ${LOW_CURVE.averageMv})`,
      pass: landsPrecon || (lowCurve && analysis.lands === LOW_CURVE.lands),
      ...(!landsPrecon && lowCurve && analysis.lands === LOW_CURVE.lands ? { note: 'low-curve exception' } : {}),
    },
    {
      key: 'tappedAlwaysFetch',
      label: 'tapped lands (always+fetch)',
      value: analysis.tapped.always + analysis.tapped.fetch,
      target: `≤ ${PRECON.tappedAlwaysFetch}`,
      // A known overage still fails; otherwise unknown support is never a pass.
      pass: analysis.tapped.always + analysis.tapped.fetch > PRECON.tappedAlwaysFetch
        ? false
        : unknownSupport.length ? null : true,
      ...(unknownSupportNote ? { note: unknownSupportNote } : {}),
    },
    {
      key: 'tappedFirstThree',
      label: 'P(tapped in first three lands)',
      value: analysis.tapped.probability,
      target: `≤ ${PRECON.tappedFirstThree.toFixed(2)}`,
      pass: analysis.tapped.probability == null
        ? null
        : analysis.tapped.probability > PRECON.tappedFirstThree ? false
          : unknownSupport.length ? null : true,
      ...(unknownSupportNote ? { note: unknownSupportNote } : {}),
    },
    {
      key: 'nonlandAverageMv',
      label: 'nonland average MV',
      value: analysis.nonlandAverageMv,
      target: `≤ ${curveLimit.toFixed(2)}`,
      // Unknown mana values leave the average unknown, never a fail.
      pass:
        analysis.nonlandAverageMv == null || analysis.nonlandMvUnknown > 0
          ? null
          : analysis.nonlandAverageMv <= curveLimit,
    },
  ];
  const review = analysis.review?.complete ? analysis.review : null;
  const roleCounts = analysis.role_counts ?? reviewAwareRoleCounts(analysis.roles, analysis.review);
  const wipeException = review?.exceptions?.wipes ?? null;
  for (const [key, label] of [['ramp', 'ramp'], ['draw', 'draw'], ['removal', 'removal'], ['wipes', 'board wipes']]) {
    const role = roleCounts[key];
    const seed = role.seed;
    const reviewed = role.reviewed;
    const value = role.count;
    const floor = key === 'ramp' && lowCurve ? LOW_CURVE.ramp : roleFloorFor(key, analysis.colorIdentity);
    const belowFloor = value < floor;
    // #393: a signed, deck-specific creature-plan exception is shown beside a missed
    // wipe floor. It never turns the miss into a pass or hides the measured count.
    const exception = key === 'wipes' && wipeException && belowFloor
      ? {
          reviewer: wipeException.reviewer ?? review.reviewer ?? null,
          date: wipeException.date ?? review.date ?? null,
          reason: wipeException.reason,
        }
      : null;
    const note = review && key === 'ramp' && value < PRECON.ramp && value >= floor
      ? 'low-curve exception'
      : exception
        ? `reviewed exception for this deck by ${exception.reviewer ?? 'unknown reviewer'} (${exception.date}): ${exception.reason}; floor still missed`
        : null;
    // Seeds are regex suggestions; only a complete review may pass or fail a role floor.
    metrics.push({
      key,
      label,
      value,
      seed,
      reviewed,
      source: role.source,
      target: key === 'ramp' ? `≥ ${PRECON.ramp} (${LOW_CURVE.ramp} with average MV under ${LOW_CURVE.averageMv})` : floor === 0 ? 'none needed without white, black or red' : `≥ ${floor}`,
      pass: floor === 0 ? true : review ? value >= floor : null,
      status: floor === 0 ? 'pass' : review ? (value >= floor ? 'pass' : 'fail') : 'unreviewed',
      ...(note ? { note } : {}),
      ...(exception ? { exception } : {}),
    });
  }
  for (const metric of metrics) metric.status ??= metric.pass === true ? 'pass' : metric.pass === false ? 'fail' : 'unknown';
  const failing = metrics.filter((metric) => metric.status === 'fail').map((metric) => metric.label);
  const unknown = metrics.filter((metric) => metric.status === 'unknown').map((metric) => metric.label);
  if (analysis.unknownNames?.length) unknown.push(`unrecognised cards: ${analysis.unknownNames.join(', ')}`);
  const unreviewed = metrics.filter((metric) => metric.status === 'unreviewed').map((metric) => metric.label);
  let status = 'pass';
  if (failing.length) status = 'fail';
  else if (unknown.length) status = 'unknown';
  else if (unreviewed.length) status = 'unreviewed';
  return { status, metrics, failing, unknown, unreviewed, lowCurve, source: PRECON_SOURCE };
}

// The precon medians are Commander data. Under any other profile without a
// baseline every floor is explicitly not applicable, never a pass or a fail.
function notApplicablePrecon(analysis, profile) {
  const comparison = preconComparison(analysis);
  return {
    applicable: false,
    ...unsupportedFloorProfile(profile),
    status: 'not-applicable',
    metrics: comparison.metrics.map(({ note: _note, ...metric }) => ({ ...metric, pass: null, status: 'not-applicable' })),
    failing: [],
    unknown: [],
    unreviewed: [],
    lowCurve: false,
    source: null,
  };
}

// #651/#957: a non-Commander profile with a pinned baseline shows its three
// documented sample medians as references, never as failing floors. Only an
// explicit `min`/`max` on a metric block is a normative limit and can fail. A
// null median, an unknown value or an unresolved card stays unknown.
function formatBaselineComparison(analysis, profile) {
  const baseline = profile.baseline;
  const blocks = baseline.metrics;
  const unresolved = (analysis.unknownCards ?? 0) > 0;
  const numberText = (value) => Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
  const limitText = (block) => {
    if (block.min != null && block.max != null) return `≥ ${numberText(block.min)} and ≤ ${numberText(block.max)} (explicit profile limits; sample median ${numberText(block.median)})`;
    if (block.min != null) return `≥ ${numberText(block.min)} (explicit profile minimum; sample median ${numberText(block.median)})`;
    if (block.max != null) return `≤ ${numberText(block.max)} (explicit profile maximum; sample median ${numberText(block.median)})`;
    return `sample median ${numberText(block.median)} (reference, not a floor)`;
  };
  const metric = (key, label, value, block, { reviewed = null, note = null } = {}) => {
    const known = block.median != null && value != null && !unresolved;
    const notes = [note, block.reason].filter(Boolean).join('; ');
    if (!known) {
      return {
        key,
        label,
        value,
        median: block.median ?? null,
        difference: null,
        target: block.median == null ? 'unknown' : limitText(block),
        pass: null,
        status: 'unknown',
        ...(reviewed != null ? { reviewed } : {}),
        ...(notes ? { note: notes } : {}),
      };
    }
    const failed = (block.min != null && value < block.min) || (block.max != null && value > block.max);
    const hasLimit = block.min != null || block.max != null;
    // An explicit limit on an unreviewed role seed waits for the review, never a pass or fail.
    const waiting = hasLimit && reviewed === false;
    return {
      key,
      label,
      value,
      median: block.median,
      difference: Math.round((value - block.median) * 1000) / 1000,
      ...(block.min != null ? { min: block.min } : {}),
      ...(block.max != null ? { max: block.max } : {}),
      target: limitText(block),
      pass: hasLimit && !waiting ? !failed : null,
      status: waiting ? 'unreviewed' : failed ? 'fail' : hasLimit ? 'pass' : 'reference',
      ...(reviewed != null ? { reviewed } : {}),
      ...(notes ? { note: notes } : {}),
    };
  };
  const interaction = analysis.role_counts?.removal ?? { count: analysis.roles.removal.count, source: 'seed' };
  const reviewed = interaction.source === 'reviewed';
  const metrics = [
    metric('lands', 'lands', analysis.lands, blocks.lands),
    metric('nonlandAverageMv', 'nonland average MV', analysis.nonlandAverageMv, blocks.nonlandAverageMv),
    metric('interaction', 'interaction', interaction.count, blocks.interaction, {
      reviewed,
      ...(reviewed ? {} : { note: 'median measured with the unreviewed removal seed' }),
    }),
  ];
  const failing = metrics.filter((entry) => entry.status === 'fail').map((entry) => entry.label);
  const unknown = metrics.filter((entry) => entry.status === 'unknown').map((entry) => entry.label);
  const reference = metrics.filter((entry) => entry.status === 'reference').map((entry) => entry.label);
  const unreviewed = metrics.filter((entry) => entry.status === 'unreviewed').map((entry) => entry.label);
  return {
    applicable: true,
    kind: 'format-baseline',
    supported: true,
    status: failing.length ? 'fail' : unknown.length ? 'unknown' : unreviewed.length ? 'unreviewed' : reference.length ? 'reference' : 'pass',
    format: { id: profile.id, name: profile.name ?? null, version: profile.version ?? null },
    profile: formatProfileIdentity(profile),
    profileSource: profile.sourceHash ?? null,
    baseline: {
      source: baseline.source,
      url: baseline.url,
      credit: baseline.credit,
      retrievedAt: baseline.retrievedAt,
      decks: baseline.decks,
      dateRange: baseline.dateRange ?? null,
      deckUrlsSha256: baseline.deckUrlsSha256,
    },
    source: `${baseline.source} ${baseline.retrievedAt} baseline, ${baseline.decks} decks`,
    detail: `format baseline from ${baseline.source} (${baseline.decks} decks, retrieved ${baseline.retrievedAt})`,
    metrics,
    failing,
    unknown,
    reference,
    unreviewed,
    lowCurve: false,
  };
}

function formatFloorComparison(analysis, profile) {
  return profile?.baseline?.metrics ? formatBaselineComparison(analysis, profile) : notApplicablePrecon(analysis, profile);
}

function rule(id, label, status, detail, evidence = null, source = null) {
  return { id, label, status, detail, ...(evidence ? { evidence } : {}), ...(source ? { source } : {}) };
}

function sourcedBracketCards(entries, spellbook) {
  const flags = spellbook?.cards;
  const checked = new Set((flags?.checked ?? []).map(normalizeName));
  const mass = new Set((flags?.massLandDenial ?? []).map(normalizeName));
  const extra = new Set((flags?.extraTurn ?? []).map(normalizeName));
  const officialMass = [];
  const spellbookMass = [];
  const spellbookExtra = [];
  for (const { card, quantity } of entries) {
    const name = normalizeName(card.name);
    const row = { name: card.name, quantity };
    if (WOTC_LAND_DENIAL.has(name)) officialMass.push(row);
    if (mass.has(name)) spellbookMass.push(row);
    if (extra.has(name)) spellbookExtra.push(row);
  }
  return {
    officialMass, spellbookMass, spellbookExtra,
    complete: Array.isArray(flags?.massLandDenial) && Array.isArray(flags.extraTurn)
      && entries.length > 0 && entries.every(({ card }) => checked.has(normalizeName(card.name))),
  };
}

function comboFacts(spellbook) {
  const relevant = Array.isArray(spellbook?.combos) ? spellbook.combos.filter((combo) => combo.relevant === true) : [];
  const label = (combo) => (combo.cards?.length ? combo.cards.join(' + ') : combo.id ?? 'unknown combo');
  const reasons = (combos, min, kind) => combos.map((combo) => ({ min, reason: `${kind} ${label(combo)} → ${min}` }));
  // 2026-12-14: a confirmed relevant two-card combo floors at 4 regardless of speed or timing.
  const confirmedTwoCard = relevant.filter((combo) => combo.definitelyTwoCard === true);
  const arguableTwoCard = relevant.filter((combo) => combo.definitelyTwoCard !== true && combo.arguablyTwoCard === true);
  const lockish = relevant.filter((combo) => combo.lock === true || combo.skipTurns === true || combo.controlSomeOpponents === true);
  const controlAll = relevant.filter((combo) => combo.controlAllOpponents === true);
  const massLand = relevant.filter((combo) => combo.massLandDenial === true);
  const extraTurn = relevant.filter((combo) => combo.extraTurn === true);
  const twoCardAxis = reasons(confirmedTwoCard, 4, 'two-card combo');
  const lockAxis = reasons(lockish, 3, 'lock combo');
  const controlAxis = reasons(controlAll, 4, 'control-all-opponents combo');
  const massLandAxis = reasons(massLand, 5, 'mass-land-denial combo');
  const extraTurnAxis = reasons(extraTurn, 4, 'extra-turn combo');
  const warpAxes = [...lockAxis, ...controlAxis, ...massLandAxis, ...extraTurnAxis];
  return {
    twoCardMin: confirmedTwoCard.length ? 4 : null,
    warpComboMin: warpAxes.length ? Math.max(...warpAxes.map((entry) => entry.min)) : null,
    twoCardReasons: twoCardAxis.map((entry) => entry.reason),
    arguableTwoCardReasons: arguableTwoCard.map((combo) => `arguable two-card combo ${label(combo)}`),
    warpComboReasons: warpAxes.map((entry) => entry.reason),
    axis: [...twoCardAxis, ...warpAxes],
    extraTurnReasons: extraTurnAxis.map((entry) => entry.reason),
    massLandReasons: massLandAxis.map((entry) => entry.reason),
    confirmedTwoCard,
  };
}

// A goldfish turn is a mana-availability estimate; it is shown for timing context only and never votes on the bracket.
const GOLDFISH_EARLY_TURN = 6;

function pairKey(cards = []) {
  return cards.map(normalizeName).sort().join('|');
}

function comboLabel(combo) {
  return combo?.cards?.length ? combo.cards.join(' + ') : combo?.id ?? 'unknown combo';
}

// #434: one timing record per included pair, so Spellbook, goldfish and Forge
// cannot print separate early/late verdicts for the same combo.
// #775: only Spellbook (speed, else tag) and Forge vote. The goldfish turn is
// displayed evidence, so a goldfish-only record stays unknown, never early.
function timingRecord(combo, spellbookPairs, forgePairs) {
  const estimate = spellbookPairs.get(pairKey(combo.cards));
  const forge = forgePairs.get(pairKey(combo.cards));
  const record = {
    cards: combo.cards ?? [],
    spellbookSpeed: estimate?.relevant === true && typeof estimate.speed === 'number' ? estimate.speed : null,
    spellbookTag: combo.bracketTag ?? null,
    earliestTurn: combo.estimatedTurn ?? null,
    forgeLabel: forge?.category ?? null,
  };
  const verdicts = [];
  if (record.spellbookSpeed != null) verdicts.push(record.spellbookSpeed >= 4 ? 'early' : 'late');
  else if (record.spellbookTag != null) {
    const bracket = bracketForTag(record.spellbookTag);
    if (bracket != null) verdicts.push(bracket >= 4 ? 'early' : 'late');
  }
  if (record.forgeLabel != null) verdicts.push(record.forgeLabel === 'early_game' ? 'early' : 'late');
  record.conflict = new Set(verdicts).size > 1;
  record.verdict = verdicts.length === 0 ? 'unknown' : record.conflict ? 'conflict' : verdicts[0];
  return record;
}

function comboRecords(twoCardCombos, spellbook, forge) {
  const spellbookPairs = new Map((spellbook?.combos ?? []).map((combo) => [pairKey(combo.cards), combo]));
  const forgePairs = new Map((forge?.combos ?? []).map((combo) => [pairKey(combo.cards), combo]));
  return twoCardCombos.map((combo) => timingRecord(combo, spellbookPairs, forgePairs));
}

function timingRecordDetail(record) {
  const parts = [];
  if (record.spellbookSpeed != null) {
    parts.push(`Spellbook speed ${record.spellbookSpeed} (${record.spellbookSpeed >= 4 ? 'early' : 'late'})`);
  } else if (record.spellbookTag != null) {
    const bracket = bracketForTag(record.spellbookTag);
    parts.push(`Spellbook tag ${record.spellbookTag} (${bracket == null ? 'unknown' : bracket >= 4 ? 'early' : 'late'})`);
  }
  if (record.earliestTurn != null) {
    const early = typeof record.earliestTurn === 'number' && record.earliestTurn <= GOLDFISH_EARLY_TURN;
    const turn = typeof record.earliestTurn === 'number' ? `turn ${record.earliestTurn}` : record.earliestTurn;
    parts.push(`goldfish ${turn} (${early ? 'early' : 'late'})`);
  }
  if (record.forgeLabel != null) parts.push(`Forge ${record.forgeLabel} (${record.forgeLabel === 'early_game' ? 'early' : 'late'})`);
  if (!parts.length) return `${comboLabel(record)}: timing unknown (no Spellbook speed/tag, goldfish turn or Forge label)`;
  const line = `${comboLabel(record)}: ${parts.join(', ')}`;
  if (record.verdict !== 'unknown') return `${line}${record.conflict ? ' — conflict' : ''}`;
  // #775: the goldfish line is shown, but it does not decide timing on its own.
  return `${line} — timing unknown${record.earliestTurn == null ? '' : ' (goldfish alone does not decide timing)'}`;
}

// One verdict from the rule statuses. It is known only when the lowest unflagged bracket is itself
// confirmed; otherwise a rule there (often combo evidence) is unchecked and the claim stays unknown,
// with no upper bound, so missing evidence can never print a wider range than evidence would.
// Bracket 4 is checked and can pass; bracket 5 is the unrestricted fallback.
function bracketVerdict(brackets, low, firstConfirmed) {
  if (low !== firstConfirmed) {
    const unchecked = [...new Set(brackets[low - 1].rules.filter((entry) => entry.status === 'unknown').map((entry) => entry.label))];
    return { status: 'unknown', lowest_passing: null, passing: [], lowest_unflagged: low, unchecked,
      text: `unknown (no rule flags bracket ${low}, but not confirmed: ${unchecked.join(', ')})` };
  }
  const passing = brackets.filter((entry) => entry.number <= 4 && entry.status === 'confirmed').map((entry) => entry.number);
  if (!passing.length) passing.push(low);
  const set = passing.length > 1 ? `; brackets ${passing[0]}–${passing.at(-1)} pass` : '';
  return { status: 'known', lowest_passing: low, passing, lowest_unflagged: low, unchecked: [],
    text: set ? `lowest passing ${low}${set}` : String(low) };
}

// #917: a per-bracket status is a static rule result, never measured strength.
// Name that beside the result, and name an unknown speed, so a rules pass on a
// deck with no speed evidence cannot read as a verified power claim.
export function bracketRuleLine(bracket, speed = null) {
  const result = bracket.status === 'confirmed'
    ? 'rules pass'
    : bracket.status === 'flagged' ? 'rules fail' : 'rules unknown';
  const speedText = speed?.lean == null || speed.lean === 'unclear' ? 'speed unknown' : `speed ${speed.lean}`;
  const notes = [bracket.status === 'possible' ? 'rule coverage incomplete' : null, 'static rule checks only', speedText].filter(Boolean);
  return `Bracket ${bracket.number}: ${result} (${notes.join('; ')})`;
}

// tagData is the slim tag summary built by analyzeDeck:
// {massLandDenial, extraTurns, warpInfo, updatedAt} or null when the tag file is missing.
// spellbook is the slim estimate-bracket result, or null when the lookup was skipped or failed.
export function bracketFit({
  gameChangerCount = 0,
  unknownGameChangerCount = 0,
  permanentFastManaCount = 0,
  massLandDenial = 0,
  landDenialDisputes = [],
  landInterference = null,
  extraTurns = 0,
  multipleExtraTurns = undefined,
  twoCardCombos = [],
  combosKnown = false,
  unknownCards = 0,
  tagData = null,
  spellbook = null,
  cardEvidence = null,
  comboLookupFailed = false,
  forgeFacts: forge = null,
  cedhEntries = null,
  cedh = null,
} = {}) {
  // An unresolved card could be the very card a check looks for, so nothing is clear while any remain.
  const clear = unknownCards > 0 ? 'unknown' : 'clear';
  const tagSource = tagData?.updatedAt ? `Scryfall Tagger oracle_tags ${tagData.updatedAt}` : 'Scryfall Tagger oracle_tags';
  const combos = comboFacts(spellbook);
  const comboEvidenceCurrent = Array.isArray(spellbook?.combos) && !comboLookupFailed;
  const comboUnavailableDetail = comboLookupFailed
    ? (spellbook
      ? 'find-my-combos lookup failed; only positive cached estimate-bracket flags kept'
      : 'combo lookup failed; combos unknown')
    : 'No current Commander Spellbook estimate-bracket result for this deck (offline).';
  // 2026-12-14: any confirmed relevant two-card combo floors at 4 irrespective of speed or timing.
  const forgeComboAxis = (forge?.combos ?? []).map((combo) => ({
    min: 4,
    reason: `Forge ${combo.category} two-card combo ${(combo.cards ?? []).join(' + ')} → 4`,
  }));
  const forgeComboMin = forgeComboAxis.length ? 4 : null;
  const forgeDetail = `Forge commander-bracket-combos (build ${forge?.build})${spellbook ? "" : "; Commander Spellbook offline"}`;
  const forgeKnown = forge != null;
  const forgeExtra = (forge?.extra_turns ?? []).reduce((sum, card) => sum + card.quantity, 0);
  const forgeChainedExtra = (forge?.chained_extra_turns ?? []).reduce((sum, card) => sum + card.quantity, 0);
  const spellbookSource = `${SPELLBOOK_ESTIMATE}${
    spellbook?.tag ? ` (${spellbook.tag}${spellbook.bracket == null ? '' : `, bracket ${spellbook.bracket}`})` : ''
  }`;
  const records = comboRecords(twoCardCombos, spellbook, forge);
  const recordDetails = records.map(timingRecordDetail).join('; ');
  const findMyCombosNote =
    combosKnown && twoCardCombos.length
      ? `; find-my-combos reported ${twoCardCombos.length} included two-card result(s)`
      : '';
  // #1009: cards from reviewed (counting) land-interference kinds flag the rule like a tag hit.
  const landCounted = landInterference?.counted?.count ?? 0;
  const sourcedMass = [...(cardEvidence?.officialMass ?? []), ...(cardEvidence?.spellbookMass ?? [])];
  const massNames = [...new Set(sourcedMass.map(({ name }) => name))];
  const massSource = [cardEvidence?.officialMass?.length && WOTC_BRACKETS,
    (cardEvidence?.spellbookMass?.length || cardEvidence?.complete) && SPELLBOOK_ESTIMATE].filter(Boolean).join(' + ');
  const sourcedExtra = cardEvidence?.spellbookExtra ?? [];
  const sourcedExtraNames = sourcedExtra.map(({ name }) => name).join(', ');
  const sourcedExtraCopies = sourcedExtra.reduce((total, { quantity }) => total + quantity, 0);
  const cardCheckComplete = cardEvidence?.complete === true && unknownCards === 0;
  const landStatus = (tagData?.massLandDenial ?? 0) > 0 || (forge?.mass_land_denial?.length ?? 0) > 0 || landCounted > 0
    ? 'flagged' : massLandDenial > 0 ? 'unknown' : clear;
  // Coverage is complete only when current tag data, the Forge list, every card's text
  // and every card lookup were available; the three counting kinds then cover the rest.
  const landCoverageComplete = forgeKnown && tagData != null && landInterference?.known === true && unknownCards === 0 && landStatus !== 'unknown';
  const massEvidence = {
    tagged: tagData ? tagData.massLandDenial ?? 0 : null,
    seeds: massLandDenial,
    forge: forgeKnown ? forge.mass_land_denial.length : null,
    coverage_complete: landCoverageComplete,
    ...(landInterference ? { land_interference: landInterference.patterns } : {}),
  };
  const interferenceDetail = formatLandInterference(landInterference);
  const landCoverageNote = landCoverageComplete
    ? 'coverage complete (tags, Forge list, reviewed list and reviewed text patterns for mass bounce, untap suppression and mana changes)'
    : 'coverage incomplete (Forge list, tag data, card text or card lookups missing; mass bounce, untap suppression and mana changes not all checked)';
  const forgeLandNames = forgeKnown
    ? (forge.mass_land_denial.map((card) => card.name).join(', ') || 'none')
    : 'not available';
  const extraTagsKnown = Number.isSafeInteger(tagData?.extraTurns) && tagData.extraTurns >= 0;
  const taggedExtraTurns = extraTagsKnown ? tagData.extraTurns : 0;
  const seedExtraCopies = extraTagsKnown ? 0 : extraTurns;
  const extraCoverage = (extraTagsKnown || cardCheckComplete) && unknownCards === 0;
  const extraCopiesKnown = Math.max(sourcedExtraCopies, taggedExtraTurns, forgeExtra, seedExtraCopies);
  const extraEvidence = {
    tagged: extraTagsKnown ? taggedExtraTurns : null,
    seeds: extraTurns,
    forge: forgeKnown ? forgeExtra : null,
    spellbook: sourcedExtraCopies,
  };
  const massComboReasons = combos.massLandReasons;
  const brackets = [];
  for (let number = 1; number <= 5; number += 1) {
    const rules = [];
    if (number <= 4) {
      const { total: totalCap, permanent: fastManaCap } = bracketCaps(number);
      const totalViolation = gameChangerCount > totalCap;
      const fastManaViolation = permanentFastManaCount > fastManaCap;
      let status = 'within_cap';
      let detail = `${gameChangerCount} Game Changers (cap ${totalCap}), including ${permanentFastManaCount} listed Permanent Fast Mana (cap ${fastManaCap})`;
      if (totalViolation || fastManaViolation) {
        status = 'flagged';
        const parts = [];
        if (totalViolation) parts.push(`${gameChangerCount} known, cap ${totalCap}`);
        if (fastManaViolation) parts.push(`${permanentFastManaCount} listed Permanent Fast Mana known, cap ${fastManaCap}`);
        detail = parts.join('; ');
      } else if (unknownGameChangerCount > 0 || unknownCards > 0) {
        status = 'unknown';
        const capsNote = number === 3 || number === 4 ? `; Permanent Fast Mana cap ${fastManaCap}` : '';
        detail = unknownGameChangerCount > 0
          ? `unknown game_changer on ${unknownGameChangerCount} card(s); cap ${totalCap}${capsNote}`
          : `${unknownCards} unresolved card(s) could be Game Changers; cap ${totalCap}${capsNote}`;
      }
      const capLabel = `Game Changers ≤ ${totalCap}` + (number >= 3 ? `, Permanent Fast Mana ≤ ${fastManaCap}` : '');
      rules.push(rule('game_changers', capLabel, status, detail, null, WOTC_BRACKETS));

      if (massComboReasons.length > 0 || (massNames.length > 0 && (!tagData || landStatus !== 'flagged'))) {
        const details = [];
        if (massComboReasons.length) details.push(massComboReasons.join('; '));
        if (massNames.length) details.push(massNames.join(', '));
        const source = [massSource, massComboReasons.length && SPELLBOOK_ESTIMATE].filter(Boolean).join(' + ');
        rules.push(rule('mass_land_denial', 'mass land denial outside default expectation', 'flagged',
          details.join('; '), massEvidence, source));
      } else if (cardCheckComplete && landStatus !== 'flagged' && massLandDenial === 0) {
        rules.push(rule('mass_land_denial', 'mass land denial outside default expectation', 'clear',
          'No mass land denial flagged by Commander Spellbook.', massEvidence, massSource));
      } else if (Number.isSafeInteger(tagData?.massLandDenial) && tagData.massLandDenial >= 0) {
        const tagged = tagData.massLandDenial ?? 0;
        // #953/#1009: a clear result carries coverage unless tags, every card's
        // text and the three counting land-interference kinds were all checked.
        const mldStatus = landStatus;
        const coverageText = mldStatus === clear ? `none found; ${landCoverageNote}` : landCoverageNote;
        const mldRule = rule('mass_land_denial', 'mass land denial outside default expectation', mldStatus,
          `${tagged} tagged or reviewed copy/copies; ${massLandDenial} seed detection(s); Forge list: ${forgeLandNames}; ${tagSource}; ${interferenceDetail ? `land interference: ${interferenceDetail}; ` : ''}${coverageText}; ${landDenialDisputes.join('; ')}${landDenialDisputes.length ? '; ' : ''}${unknownCards} unresolved card(s)`, massEvidence);
        if (mldStatus !== 'flagged' && !landCoverageComplete) mldRule.coverage = 'incomplete';
        rules.push(mldRule);
      } else {
        const examplesNote = massLandDenial > 0 || landCounted > 0 || (forge?.mass_land_denial?.length ?? 0) > 0
          ? '' : 'the official examples do not cover all cards; ';
        rules.push(rule('mass_land_denial', 'mass land denial outside default expectation', massLandDenial > 0 || landCounted > 0 || (forge?.mass_land_denial?.length ?? 0) > 0 ? 'flagged' : 'unknown',
          `${massLandDenial} seed detection(s); Forge list: ${forgeLandNames}; ${interferenceDetail ? `land interference: ${interferenceDetail}; ` : ''}${landCoverageNote}; ${examplesNote}${landDenialDisputes.join('; ')}${landDenialDisputes.length ? '; ' : ''}${unknownCards} unresolved card(s)`, massEvidence));
      }

      if (number <= 3) {
        const extraLabel = 'intentional extra turns ≤ 1';
        const extraBase = `${taggedExtraTurns} tagged copy/copies (extra-turn; regex seed ${extraTurns}); ${tagSource}; ${unknownCards} unresolved card(s)`;
        const extraSource = [tagData ? tagSource : null, spellbook ? SPELLBOOK_ESTIMATE : null, forge ? 'Forge res/lists' : null]
          .filter(Boolean).join(' + ') || undefined;
        const declaredMultiple = multipleExtraTurns === true;
        const declaredSingle = multipleExtraTurns === false;
        const extraCombo = combos.extraTurnReasons;
        const multipleDirect = extraCopiesKnown >= 2;
        const forgeChain = forgeChainedExtra > 0;
        if (declaredMultiple || extraCombo.length > 0 || multipleDirect || forgeChain) {
          const reasons = [];
          if (declaredMultiple) reasons.push('multiple extra turns declared');
          if (extraCombo.length) reasons.push(...extraCombo);
          if (multipleDirect) reasons.push(`multiple direct extra-turn effects (${extraCopiesKnown})`);
          if (forgeChain) reasons.push('Forge chained extra-turn cards');
          rules.push(rule('extra_turns', extraLabel, 'flagged',
            `${reasons.join('; ')}; more than one intentional extra turn is outside brackets 1–3; ${extraBase}`,
            extraEvidence, extraSource));
        } else if (!extraCoverage) {
          rules.push(rule('extra_turns', extraLabel, 'unknown',
            `extra-turn coverage incomplete; ${extraBase}`, extraEvidence, extraSource));
        } else if (declaredSingle) {
          rules.push(rule('extra_turns', extraLabel, 'clear',
            `declared at most one intentional extra turn${extraCopiesKnown === 1 ? '; one direct extra-turn effect allowed' : ''}; ${extraBase}`,
            extraEvidence, extraSource));
        } else if (extraCopiesKnown === 1) {
          if (comboEvidenceCurrent) {
            rules.push(rule('extra_turns', extraLabel, 'clear',
              `one direct extra-turn effect allowed; no deliberate extra-turn combo found with Commander Spellbook; ${sourcedExtraNames || extraBase}`,
              extraEvidence, extraSource));
          } else {
            rules.push(rule('extra_turns', extraLabel, 'unknown',
              `one direct extra-turn effect; whether it is part of a deliberate extra-turn combo is not checked; ${extraBase}`,
              extraEvidence, extraSource));
          }
        } else if (extraTagsKnown) {
          rules.push(rule('extra_turns', extraLabel, clear,
            `No extra-turn cards flagged; ${extraBase}`, extraEvidence, extraSource));
        } else if (comboEvidenceCurrent) {
          rules.push(rule('extra_turns', extraLabel, 'clear',
            'No extra-turn cards flagged by Commander Spellbook.', extraEvidence, extraSource));
        } else {
          rules.push(rule('extra_turns', extraLabel, 'unknown',
            `extra-turn coverage incomplete; ${extraBase}`, extraEvidence, extraSource));
        }
      } else {
        rules.push(rule('extra_turns', 'extra turns', 'unrestricted', 'no bracket restriction; extra turns allowed in bracket 4'));
      }

      if (number <= 3) {
        const recordPairKeys = new Set(twoCardCombos.map((combo) => pairKey(combo.cards)));
        const spellbookUnrecorded = combos.confirmedTwoCard.filter((combo) => !recordPairKeys.has(pairKey(combo.cards)));
        const forgeUnrecorded = (forge?.combos ?? []).filter((combo) => !recordPairKeys.has(pairKey(combo.cards)));
        const confirmedParts = [];
        if (records.length) {
          confirmedParts.push(number === 3
            ? `two-card combos: ${recordDetails}`
            : `two-card combos found: ${records.map((record) => comboLabel(record)).join('; ')}`);
        }
        if (spellbookUnrecorded.length) confirmedParts.push(...spellbookUnrecorded.map((combo) => `two-card combo ${comboLabel(combo)} → 4`));
        if (forgeUnrecorded.length) {
          confirmedParts.push(...forgeUnrecorded.map((combo) => `Forge ${combo.category} two-card combo ${(combo.cards ?? []).join(' + ')} → 4`));
          confirmedParts.push(forgeDetail);
        }
        const confirmed = combos.twoCardMin != null || forgeComboMin != null || twoCardCombos.length > 0;
        const arguable = combos.arguableTwoCardReasons.length > 0;
        const comboDetailSuffix = `${spellbookSource}${findMyCombosNote}; ${unknownCards} unresolved card(s)${comboEvidenceCurrent ? '' : `; ${comboUnavailableDetail}`}`;
        if (confirmed) {
          const reasonText = confirmedParts.length
            ? confirmedParts.join('; ')
            : `${combos.twoCardReasons.join('; ')}${forgeComboMin != null ? `; ${forgeComboAxis.map((entry) => entry.reason).join('; ')}` : ''}`;
          rules.push(rule('two_card_combos', 'two-card combos', 'flagged',
            `${reasonText}; ${comboDetailSuffix}`));
        } else if (arguable) {
          rules.push(rule('two_card_combos', 'two-card combos', 'unknown',
            `${combos.arguableTwoCardReasons.join('; ')} (uncertain relevance); ${comboDetailSuffix}`));
        } else if (comboEvidenceCurrent) {
          rules.push(rule('two_card_combos', 'two-card combos', clear,
            `no relevant two-card combo found; ${comboDetailSuffix}`));
        } else {
          rules.push(rule('two_card_combos', 'two-card combos', 'unknown',
            `${comboUnavailableDetail}${forge ? "; Forge's list found none (not proof of absence)" : ''}`));
        }
      } else {
        rules.push(rule('two_card_combos', 'two-card combos', 'unrestricted', 'no bracket restriction; two-card combos allowed in bracket 4'));
      }

      if (spellbook && combos.warpComboMin != null && number < combos.warpComboMin) {
        rules.push(rule('combo_warp', 'locks, control and combo land denial or extra turns', 'flagged',
          `${combos.warpComboReasons.join('; ')}; ${spellbookSource}; ${unknownCards} unresolved card(s)`));
      } else if (!comboEvidenceCurrent) {
        rules.push(rule('combo_warp', 'locks, control and combo land denial or extra turns', 'unknown', comboUnavailableDetail));
      } else {
        rules.push(rule('combo_warp', 'locks, control and combo land denial or extra turns', clear,
          unknownCards > 0 ? `${unknownCards} unresolved card(s) prevent a complete combo lookup`
            : combos.warpComboReasons.length ? 'No relevant combo of these types breaks this bracket.'
              : 'No relevant lock, control, mass-land-denial or extra-turn combo found.'));
      }
      for (const checkedRule of rules) {
        if (checkedRule.status === 'unrestricted') continue;
        if (checkedRule.id === 'mass_land_denial' && !checkedRule.source) {
          checkedRule.source = tagData ? tagSource : forge ? 'Oracle text + Forge res/lists' : 'Oracle text';
        }
        if (checkedRule.id === 'extra_turns' && !checkedRule.source) {
          checkedRule.source = tagData ? tagSource : forge ? 'Oracle text + Forge res/lists' : 'Oracle text';
        }
        if (checkedRule.id === 'combo_warp' && spellbook) checkedRule.source = SPELLBOOK_ESTIMATE;
        if (checkedRule.id === 'two_card_combos' && (spellbook || combosKnown || forge)) {
          checkedRule.source = [spellbook && SPELLBOOK_ESTIMATE, combosKnown && SPELLBOOK_COMBOS,
            forge && 'Forge res/lists'].filter(Boolean).join(' + ');
        }
      }
    } else {
      for (const [id, label] of [['game_changers', 'Game Changers'], ['mass_land_denial', 'mass land denial'], ['extra_turns', 'extra turns'],
        ['two_card_combos', 'two-card combos'], ['combo_warp', 'locks, control and combo land denial or extra turns']]) {
        rules.push(rule(id, label, 'unrestricted', 'no bracket restriction; format legality and intent not assessed'));
      }
    }
    const flagged = rules.some(entry => entry.status === 'flagged');
    // `clear` means a current source was checked and found nothing, so it can confirm too.
    const confirmed = rules.every(entry => ['within_cap', 'clear', 'unrestricted'].includes(entry.status));
    brackets.push({
      number,
      status: flagged ? 'flagged' : confirmed ? 'confirmed' : 'possible',
      rules,
    });
  }

  // Game Warp is the floor from card and combo facts.
  const warpReasons = [];
  const gameChangerMin = gameChangerCount > 6 ? 5 : gameChangerCount >= 4 ? 4 : gameChangerCount >= 1 ? 3 : 1;
  warpReasons.push({ min: gameChangerMin, reason: `Game Changers ${gameChangerCount} → ${gameChangerMin}` });
  const fastManaMin = permanentFastManaCount > 3 ? 5 : permanentFastManaCount >= 1 ? 4 : 1;
  if (permanentFastManaCount > 0) {
    warpReasons.push({ min: fastManaMin, reason: `Permanent Fast Mana ${permanentFastManaCount} → ${fastManaMin}` });
  }
  if (multipleExtraTurns === true) warpReasons.push({ min: 4, reason: 'multiple extra turns declared → 4' });
  if (extraCopiesKnown >= 2) warpReasons.push({ min: 4, reason: `extra-turn cards ${extraCopiesKnown} → 4` });
  if (forgeChainedExtra > 0) warpReasons.push({ min: 4, reason: `Forge chained extra-turn cards ${forgeChainedExtra} → 4` });
  if (massNames.length > 0 || (tagData ? tagData.massLandDenial ?? 0 : massLandDenial) > 0 || landCounted > 0 || (forge?.mass_land_denial?.length ?? 0) > 0 || massComboReasons.length > 0) {
    warpReasons.push({ min: 5, reason: 'mass land denial detected → 5' });
  }
  if (spellbook) warpReasons.push(...combos.axis);
  warpReasons.push(...forgeComboAxis);
  const positiveTwoCardPairs = new Set([
    ...combos.confirmedTwoCard.map((combo) => pairKey(combo.cards)),
    ...(forge?.combos ?? []).map((combo) => pairKey(combo.cards)),
  ]);
  for (const combo of twoCardCombos) {
    if (positiveTwoCardPairs.has(pairKey(combo.cards))) continue;
    warpReasons.push({ min: 4, reason: `two-card combo ${comboLabel(combo)} → 4` });
  }
  const warp = {
    min: warpReasons.length ? Math.max(...warpReasons.map((entry) => entry.min)) : null,
    reasons: warpReasons.sort((left, right) => right.min - left.min).map((entry) => entry.reason),
  };

  const unknowns = ['intent, table experience and cEDH metagame fit not assessed',
    tagData
      ? 'Scryfall Tagger tag coverage is community work and has not been audited'
      : 'Scryfall Tagger oracle_tags not found; mass land denial and extra turns use incomplete text seeds (run "node kit.mjs fetch")',
    'Game Changer membership follows the pinned policy; format legality and pod exceptions need separate review'];
  if (forge?.game_changer_disagreements?.length) unknowns.push(`Game Changer lists disagree: ${forge.game_changer_disagreements.join(', ')}`);
  for (const bracket of brackets) {
    for (const entry of bracket.rules) {
      if (entry.status === 'unknown') {
        const text = `${entry.label} (${entry.detail})`;
        if (!unknowns.includes(text)) unknowns.push(text);
      }
    }
  }
  const lowUnflagged = brackets.find(bracket => bracket.status !== 'flagged')?.number ?? brackets.length;
  const low = warp.min != null && lowUnflagged < warp.min ? warp.min : lowUnflagged;
  let high = brackets.find(bracket => bracket.status === 'confirmed')?.number ?? brackets.length;
  high = Math.max(high, low);
  const verdict = bracketVerdict(brackets, low, high);
  const cedhAxis = cedh ?? { score: null, threshold: null, lean: null, source: null, date: null };
  if (cedhAxis.lean == null) unknowns.push('cEDH overlap signal missing, stale or unscoreable');
  const cedhReachable = cedhAxis.lean === 'cEDH' && warp.min >= 4;
  if (cedhReachable) high = Math.max(high, 5);
  // #1099: one firm number for every deck. It is the lowest bracket no known card or combo breaks, or 5
  // when the cEDH lean fires on a floor of 4. Unknown rules and unresolved cards never flag a bracket
  // and never make the number unknown; they only lower `confidence`.
  const firmBracket = cedhReachable ? 5 : low;
  const flaggedBelow = firmBracket > 1 && !cedhReachable
    ? brackets[firmBracket - 2].rules.filter((entry) => entry.status === 'flagged').map((entry) => `${entry.label}: ${entry.detail}`)
    : [];
  const firm = {
    bracket: firmBracket,
    confidence: unknownCards > 0 || unknownGameChangerCount > 0 ? 'low' : verdict.unchecked.length ? 'medium' : 'high',
    reasons: cedhReachable
      ? [`cEDH decklist overlap ${Math.round(cedhAxis.score * 100)}% (${cedhAxis.source} ${cedhAxis.date}) on a rule floor of ${warp.min}`,
        ...warpReasons.filter((entry) => entry.min >= 4).map((entry) => entry.reason)]
      : flaggedBelow.length ? flaggedBelow : ['no known card or combo breaks bracket 1'],
    unchecked: [...verdict.unchecked, ...(unknownCards > 0 ? [`${unknownCards} unresolved card(s)`] : [])],
  };
  return { schema_version: 5, scope: 'partial_static_checks', warp_info: tagData?.warpInfo ?? null,
    sources: [
      { name: ORACLE_TAG_SOURCE, date: tagData?.updatedAt ?? null },
      { name: 'Commander Spellbook estimate-bracket', date: spellbook?.fetched_at ?? null },
      ...(forge ? [{ name: 'Forge res/lists', date: forge.build }] : []),
    ], brackets,
    combo_timing: records,
    forge_lists: forge ? { build: forge.build, combos: forge.combos, game_changer_disagreements: forge.game_changer_disagreements ?? [] } : null,
    cedh_reference: cedhEntries == null ? null : { source: 'cEDH Decklist Database', entries: cedhEntries },
    combo_lookup_failed: comboLookupFailed,
    second_opinion: spellbook ? { source: 'Commander Spellbook', tag: spellbook.tag ?? null, bracket: spellbook.bracket ?? null } : null,
    estimate: {
      low,
      high,
      text: `${low === high ? String(low) : `${low}–${high}`}${cedhReachable ? ` (cEDH lean: ${Math.round(cedhAxis.score * 100)}% staples, ${cedhAxis.source} ${cedhAxis.date})` : ''}`,
      origin: 'research_estimated',
      basis: 'static rule checks only; intent, play pattern and table expectations not assessed',
      unknowns,
      verdict,
      firm,
      rules_version: BRACKET_RULES_VERSION,
      axes: {
        warp,
        cedh: cedhAxis,
        speed: { lean: null, basis: 'not built yet (design step 5)', games: 0, calibrated: false },
      },
    } };
}

export function analyzeDeck(deck, { combos = null, review = null, plan = null, tags = null, spellbook = null, comboLookupFailed = false, forgeLists = null, cedhEntries = null, cedhSignal = null, profile = COMMANDER_PROFILE, players = null, speedMemo = null, speed = true, multipleExtraTurns = undefined, manaLimit = undefined } = {}) {
  const entries = aggregateEntries([...deck.commanders, ...deck.main]);
  const unknownCards = deck.unknown.reduce((total, entry) => total + entry.quantity, 0);
  const total = entries.reduce((sum, entry) => sum + entry.quantity, 0);
  // #925: a Commander deck with no player count assumes the usual four-player
  // table for opponent-count lands; other formats keep their own default.
  const playersAssumed = players == null && isCommanderProfile(profile);
  const tablePlayers = players ?? (isCommanderProfile(profile) ? 4 : null);
  const commanderNames = deck.commanders.map((entry) => entry.card.name);
  const limit = manaLimit ?? manaLimitFor(loadCommanderCards(), commanderNames) ?? PRECON.nonlandAverageMv;
  const colorIdentity = new Set();
  let colorIdentityUnknown = commanderNames.length === 0;
  for (const entry of deck.commanders) {
    if (!Array.isArray(entry.card.color_identity)) colorIdentityUnknown = true;
    else for (const color of entry.card.color_identity) colorIdentity.add(color);
  }

  const landEntries = entries.filter((entry) => isLand(entry.card));
  const nonlandEntries = entries.filter((entry) => !isLand(entry.card) || isSpellLand(entry.card));
  const counts = compositionCounts(nonlandEntries, commanderNames);
  const spellLands = landEntries.filter((entry) => isSpellLand(entry.card)).reduce((sum, entry) => sum + entry.quantity, 0);
  const lands = landEntries.reduce((sum, entry) => sum + entry.quantity, 0);

  let nonlandMvTotal = 0;
  let nonlandMvCards = 0;
  let nonlandMvUnknown = 0;
  const curve = Object.fromEntries([...Array(8).keys()].map((bin) => [bin === 7 ? '7+' : String(bin), 0]));
  for (const entry of nonlandEntries) {
    if (typeof entry.card.cmc !== 'number') {
      nonlandMvUnknown += entry.quantity;
      continue;
    }
    nonlandMvTotal += entry.card.cmc * entry.quantity;
    nonlandMvCards += entry.quantity;
    const bin = Math.min(7, Math.max(0, Math.floor(entry.card.cmc)));
    curve[bin === 7 ? '7+' : String(bin)] += entry.quantity;
  }
  const nonlandAverageMv = nonlandMvCards ? nonlandMvTotal / nonlandMvCards : null;

  const tapped = { always: 0, conditional: 0, fetch: 0, none: 0 };
  const tappedUnknown = [];
  const tappedConditional = [];
  const support = landSupport(entries, { unknownCards, commanders: deck.commanders.length, players: tablePlayers });
  for (const entry of landEntries) {
    const info = classifyLandEntry(entry.card, support);
    tapped[info.tapped] += entry.quantity;
    if (info.support === 'unknown') tappedUnknown.push({ name: entry.card.name, quantity: entry.quantity, condition: info.condition });
    if (info.tapped === 'conditional') tappedConditional.push({ name: entry.card.name, quantity: entry.quantity });
  }
  const tappedAlwaysFetch = tapped.always + tapped.fetch;
  const tappedWithConditional = tappedAlwaysFetch + tapped.conditional;
  const probability = lands >= 3 ? tappedProbability(lands, Math.min(tappedAlwaysFetch, lands)) : null;
  const probabilityWithConditional =
    lands >= 3 ? tappedProbability(lands, Math.min(tappedWithConditional, lands)) : null;

  const pips = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  let manaCostUnknown = 0;
  for (const entry of nonlandEntries) {
    const cardPips = manaPips(entry.card.mana_cost);
    if (!cardPips) {
      manaCostUnknown += entry.quantity;
      continue;
    }
    for (const color of WUBRG) pips[color] += cardPips[color] * entry.quantity;
  }
  const sources = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  for (const entry of landEntries) {
    for (const color of manaColors(entry.card).colors) sources[color] += entry.quantity;
  }

  const roles = roleCounts(entries);
  const landInterference = landInterferenceCards(entries);
  // #643: the mana-producer tag unions with the ramp pattern; an older tag file without
  // mana-producer falls back to the pattern and says so.
  // A signed review is applied after this seed list, so agreement still compares the review with the seed.
  const seedRamp = rampRole(entries, { tags });
  roles.ramp = seedRamp.source === RAMP_SOURCES.pattern ? { count: seedRamp.count, cards: seedRamp.cards } : seedRamp;
  // With no review the reviewed ramp list is the seed list, so do not walk every card twice.
  const ramp = review == null ? seedRamp : rampRole(entries, { tags, review });
  const commanderCards = deck.commanders.map((entry) => entry.card);
  const manaSources = manaSourceLedger(entries, {
    identity: colorIdentityUnknown ? null : [...colorIdentity],
    commanders: commanderCards,
    pipsOf: (card) => manaPips(card.mana_cost),
  });
  Object.assign(manaSources, manaClassification(entries, { commanders: commanderCards }));
  if (unknownCards) {
    manaSources.status = 'unknown';
    manaSources.unknownCards = deck.unknown.map((entry) => entry.name);
    manaSources.checks = [];
    manaSources.model += `; check unknown due to unrecognised cards: ${manaSources.unknownCards.join(', ')}`;
  }
  const gameChangers = entries
    .filter((entry) => gameChangerStatus(entry.card) === true)
    .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }));
  const gameChangerCount = gameChangers.reduce((sum, entry) => sum + entry.quantity, 0);
  const permanentFastManaCount = entries.reduce((sum, { card, quantity }) => sum + (isPermanentFastMana(card) ? quantity : 0), 0);
  // unresolved deck lines could be Game Changers too
  const unknownGameChangerCount =
    entries.filter((entry) => gameChangerStatus(entry.card) == null).reduce((sum, entry) => sum + entry.quantity, 0) +
    unknownCards;

  let totalKnownPrice = 0;
  let pricedCards = 0;
  let unknownPrices = 0;
  let suppliedBasics = 0;
  for (const entry of entries) {
    // #208: one price rule (cheapest printing via budgetPrice) and one supply rule.
    if (isSuppliedBasic(entry.card)) {
      suppliedBasics += entry.quantity;
      continue;
    }
    const price = budgetPrice(entry.card);
    if (price == null) unknownPrices += entry.quantity;
    else {
      totalKnownPrice += Math.round(price * entry.quantity * 100) / 100;
      pricedCards += entry.quantity;
    }
  }

  const analysis = {
    commanders: commanderNames,
    colorIdentity: colorIdentityUnknown ? null : WUBRG.split('').filter((color) => colorIdentity.has(color)),
    total,
    unknownCards,
    unknownNames: deck.unknown.map((entry) => entry.name),
    // #946: the resolved card rows, so per-card checks (for example the reviewed
    // theft table) can match by oracle_id without re-reading the deck.
    card_rows: entries.map(({ card, quantity }) => ({ name: card.name, oracle_id: card.oracle_id ?? null, quantity })),
    lands,
    spellLands,
    nonlandAverageMv,
    manaLimit: limit,
    nonlandMvCards,
    nonlandMvUnknown,
    curve,
    counts,
    tapped: {
      always: tapped.always,
      conditional: tapped.conditional,
      fetch: tapped.fetch,
      alwaysFetch: tappedAlwaysFetch,
      withConditional: tappedWithConditional,
      probability,
      probabilityWithConditional,
      unknownSupport: tappedUnknown,
      players: tablePlayers,
      playersAssumed,
      conditionalCards: tappedConditional.sort((a, b) => a.name.localeCompare(b.name)),
    },
    pips,
    sources,
    manaSources,
    manaCostUnknown,
    roles,
    landInterference,
    ramp,
    gameChangers,
    permanentFastManaCount,
    gameChangerCount,
    unknownGameChangerCount,
    price: {
      basis: entries.some(({ card }) => !isSuppliedBasic(card) && budgetPrice(card) != null && !card.price_evidence?.cheapest) ? 'mixed or default printing' : 'cheapest printing',
      totalKnown: pricedCards ? Math.round(totalKnownPrice * 100) / 100 : null,
      pricedCards,
      unknown: unknownPrices,
      suppliedBasics,
    },
  };
  analysis.review = review == null ? null : applyRoleReview(entries, roles, review, FLOOR_ROLES);
  analysis.role_counts = reviewAwareRoleCounts(roles, analysis.review);
  analysis.plan = plan == null ? null : checkThemePlan(entries, plan);
  analysis.precon = isCommanderProfile(profile) ? preconComparison(analysis) : formatFloorComparison(analysis, profile);
  const combosKnown = combos != null;
  let twoCardCombos = combosKnown ? combos.included.filter((combo) => combo.count === 2) : [];
  if (twoCardCombos.some((combo) => !('estimatedTurn' in combo))) {
    // The combos command already times its result; analyze times the pairs it will print.
    let sim = null;
    // Seed 1 is the combos command's default, so both commands name the same goldfish turn.
    try { sim = simulateDeck(deck, { seed: 1, review: analysis.review, tags }); } catch { /* no goldfish timing */ }
    twoCardCombos = addComboTiming({ included: twoCardCombos, almostIncluded: [] }, deck, sim).included;
  }
  const forge = forgeLists ? forgeFacts(entries, forgeLists) : null;
  if (forge) {
    const listed = new Set(forge.game_changers.map((card) => normalizeName(card.name)));
    forge.game_changer_disagreements = entries.filter((entry) =>
      typeof entry.card.game_changer === 'boolean' && entry.card.game_changer !== listed.has(normalizeName(entry.card.name)))
      .map((entry) => entry.card.name);
  }
  const cardEvidence = sourcedBracketCards(entries, spellbook);
  const tagData = tags ? oracleTagData(entries, tags) : null;
  analysis.bracket = bracketFit({
    gameChangerCount,
    permanentFastManaCount,
    unknownGameChangerCount,
    massLandDenial: roles.massLandDenial.count,
    landInterference,
    landDenialDisputes: entries.flatMap(({ card }) => {
      const reason = DISPUTED_LAND_TAGS[card.oracle_id] ?? REVIEWED_LAND_DENIAL[card.oracle_id]?.[1];
      return reason?.startsWith('disputed:') ? [`${card.name}: ${reason}`] : [];
    }),
    extraTurns: roles.extraTurns.count,
    multipleExtraTurns,
    twoCardCombos,
    combosKnown,
    unknownCards,
    tagData,
    spellbook,
    cardEvidence,
    comboLookupFailed,
    forgeFacts: forge,
    cedhEntries,
    cedh: scoreCedh(deck, cedhSignal),
  });
  const massRule = analysis.bracket.brackets[0].rules.find(({ id }) => id === 'mass_land_denial');
  const massCards = [...roles.massLandDenial.cards, ...landInterference.counted.cards,
    ...cardEvidence.officialMass, ...cardEvidence.spellbookMass, ...(forge?.mass_land_denial ?? []),
    ...(tagData?.massLandDenialCards ?? [])];
  const massByName = new Map(massCards.map(({ name, quantity }) => [name, quantity]));
  const extraNames = new Set(cardEvidence.spellbookExtra.map(({ name }) => name));
  analysis.bracket.counts = {
    massLandDenial: unknownCards === 0 && massRule.status !== 'unknown' && landInterference.known
      ? [...massByName.values()].reduce((total, quantity) => total + quantity, 0) : undefined,
    extraTurns: unknownCards === 0 && cardEvidence.complete
      && [...roles.extraTurns.cards, ...(forge?.extra_turns ?? []), ...(tagData?.extraTurnCards ?? [])].every(({ name }) => extraNames.has(name))
      ? cardEvidence.spellbookExtra.reduce((total, { quantity }) => total + quantity, 0) : undefined,
    twoCardCombos: unknownCards === 0 && combosKnown ? twoCardCombos.length : undefined,
  };
  // #1099: the estimated win turn reads the same signals; it never feeds the bracket.
  const rampNames = new Set(ramp.cards.map((card) => card.name));
  const rampEntries = nonlandEntries.filter((entry) => rampNames.has(entry.card.name));
  const uniqueNames = (names) => [...new Set(names)].sort((a, b) => a.localeCompare(b));
  const fastManaEntries = rampEntries.filter((entry) => typeof entry.card.cmc === 'number' && entry.card.cmc <= 1);
  analysis.bracket.estimate.win_turn = estimateWinTurn({
    averageMv: nonlandAverageMv,
    unknownMv: nonlandMvUnknown,
    fastMana: fastManaEntries.reduce((sum, entry) => sum + entry.quantity, 0),
    rampCount: ramp.count,
    tutors: roles.tutors.count,
    extraTurns: roles.extraTurns.count,
    comboTurns: analysis.bracket.combo_timing.map(comboTurn).filter((turn) => turn != null),
    comboChecked: combosKnown,
    unknownCards,
  });
  // #1407: names behind the same firm counts, so the Stats box can list the cards rather than guess.
  analysis.bracket.countCards = {
    fastMana: uniqueNames(fastManaEntries.map((entry) => entry.card.name)),
    tutors: uniqueNames(roles.tutors.cards.map(({ name }) => name)),
    ...(analysis.bracket.counts.massLandDenial === undefined
      ? {} : { massLandDenial: uniqueNames(massCards.map(({ name }) => name)) }),
    ...(analysis.bracket.counts.extraTurns === undefined
      ? {} : { extraTurns: uniqueNames(cardEvidence.spellbookExtra.map(({ name }) => name)) }),
    ...(analysis.bracket.counts.twoCardCombos === undefined
      ? {} : { combos: uniqueNames(twoCardCombos.flatMap((combo) => combo.cards ?? [])) }),
  };
  // Draft evaluations in the deck builder pass speed:false (#1019): the 5-seed sim is too slow per candidate.
  if (!speed) analysis.bracket.estimate.axes.speed = { lean: null, basis: 'not computed for draft evaluations', games: 0, calibrated: false, confidence: 'unknown' };
  else if (speedMemo) analysis.bracket.estimate.axes.speed = memoSpeedAxis(speedMemo, deck, { profile, players });
  else {
    const inputs = cachedSpeedInputs();
    analysis.bracket.estimate.axes.speed = inputs ? speedAxis(deck, { ...inputs, profile, players }) : speedAxis(deck, { profile, players });
  }
  analysis.combos = combos
    ? { known: true, identity: combos.identity, included: combos.included, almostIncluded: combos.almostIncluded, twoCardCombos }
    : { known: false, included: [], almostIncluded: [], twoCardCombos: [] };
  // #1113: recorded for the developer-only gap log; never printed to users.
  analysis.gaps = collectGaps(analysis);
  return analysis;
}
