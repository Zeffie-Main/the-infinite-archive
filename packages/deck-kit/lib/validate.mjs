import {
  isBackground,
  isBasicLand,
  isLand,
  isLegendaryCreature,
  isSuppliedBasic,
  canBeCommander,
  normalizeName,
  singletonLimit,
} from './util.mjs';
import { allocateOwned } from './pool.mjs';
import { matchCard } from './search.mjs';
import {
  COMMANDER_PROFILE,
  MODERN_PROFILE,
  compileFormatProfile,
  formatProfileIdentity,
  getFormatProfile,
  parseNameLimit,
} from './format-profile.mjs';

// Re-exported so build and search keep importing one parser from validate.mjs.
export { parseNameLimit };

function statusCheck(id, label, status, detail = '', facts = null) {
  return facts ? { id, label, status, detail, facts } : { id, label, status, detail };
}

// Concrete offenders for a failing card-name check. Swaps compares these across
// two runs so a different offender cannot hide under the same failing check ID.
function nameFacts(names) {
  const offenders = new Map();
  for (const name of names) offenders.set(normalizeName(name), { key: normalizeName(name), name });
  return { offenders: [...offenders.values()] };
}

function aggregate(entries) {
  const map = new Map();
  for (const entry of entries) {
    const key = entry.card.oracle_id ?? entry.card.name;
    const existing = map.get(key);
    if (existing) existing.quantity += entry.quantity;
    else map.set(key, { card: entry.card, quantity: entry.quantity });
  }
  return [...map.values()];
}

function cardKey(card) {
  return card.oracle_id ?? normalizeName(card.name);
}

// Scryfall stores a vanilla card's rules text as "", which is complete data. A
// missing field or null is incomplete. Multi-face cards keep each face's text
// in card_faces[] (raw Scryfall) or faces[] (the kit's normalized cache).
function oracleText(card) {
  if (typeof card?.oracle_text === 'string') return card.oracle_text;
  const faces = Array.isArray(card?.card_faces)
    ? card.card_faces
    : Array.isArray(card?.faces)
      ? card.faces
      : null;
  if (!faces?.length || faces.some((face) => typeof face?.oracle_text !== 'string')) return null;
  return faces.map((face) => face.oracle_text).join('\n');
}

function hasRulesText(card) {
  return oracleText(card) != null;
}

// A companion is a sideboard card. It is a designation, not an extra physical
// card, when the sideboard already lists the same card; otherwise it adds one
// copy beside the sideboard list. Unknown names are matched by name so an
// unresolved companion is never silently dropped.
function sideboardRepresentation(deck) {
  const sideboard = (deck.excluded ?? []).filter((entry) => entry.section === 'sideboard');
  const sideboardUnknown = (deck.excludedUnknown ?? []).filter((entry) => entry.section === 'sideboard');
  const sideboardKeys = new Set(sideboard.map((entry) => cardKey(entry.card)));
  const sideboardNames = new Set([
    ...sideboard.map((entry) => normalizeName(entry.card.name)),
    ...sideboardUnknown.map((entry) => normalizeName(entry.name)),
  ]);
  const companions = (deck.excluded ?? []).filter((entry) => entry.section === 'companion');
  const companionsUnknown = (deck.excludedUnknown ?? []).filter((entry) => entry.section === 'companion');
  return {
    sideboard,
    sideboardUnknown,
    extraCompanions: companions.filter(
      (entry) =>
        !sideboardKeys.has(cardKey(entry.card)) && !sideboardNames.has(normalizeName(entry.card.name)),
    ),
    extraCompanionsUnknown: companionsUnknown.filter((entry) => !sideboardNames.has(normalizeName(entry.name))),
  };
}

function entriesFor(deck, scope) {
  const sections = new Set(scope ?? []);
  const entries = [];
  if (sections.has('commanders')) entries.push(...(deck.commanders ?? []));
  if (sections.has('main')) entries.push(...(deck.main ?? []));
  if (sections.has('sideboard')) {
    const { sideboard, extraCompanions } = sideboardRepresentation(deck);
    entries.push(...sideboard, ...extraCompanions);
  }
  if (sections.has('companion') && !sections.has('sideboard')) {
    entries.push(...(deck.excluded ?? []).filter((entry) => entry.section === 'companion'));
  }
  return entries;
}

function unknownEntriesFor(deck, scope) {
  const sections = new Set(scope ?? []);
  const entries = [];
  if (sections.has('commanders') || sections.has('main')) entries.push(...(deck.unknown ?? []));
  if (sections.has('sideboard')) {
    const { sideboardUnknown, extraCompanionsUnknown } = sideboardRepresentation(deck);
    entries.push(...sideboardUnknown, ...extraCompanionsUnknown);
  }
  if (sections.has('companion') && !sections.has('sideboard')) {
    entries.push(...(deck.excludedUnknown ?? []).filter((entry) => entry.section === 'companion'));
  }
  return entries;
}

function quantityOf(entries) {
  return entries.reduce((total, entry) => total + entry.quantity, 0);
}

function expectedSizeText(size) {
  if (size.min != null && size.max != null && size.min === size.max) return String(size.min);
  if (size.min != null && size.max == null) return `at least ${size.min}`;
  if (size.min == null && size.max != null) return `at most ${size.max}`;
  return `${size.min}-${size.max}`;
}

function checkCardNames(deck, profile) {
  const scope = profile.rules?.deck?.legality?.scope ?? ['main'];
  const unknownEntries = unknownEntriesFor(deck, scope);
  const unknownQuantity = quantityOf(unknownEntries);
  if (!unknownEntries.length) return statusCheck('card_names', 'all card names resolved', 'pass');
  const names = unknownEntries.map((entry) => `${entry.name} x${entry.quantity}`).join(', ');
  return statusCheck(
    'card_names',
    'all card names resolved',
    'unknown',
    `${unknownQuantity} unresolved card(s): ${names}`,
  );
}

// Data-quality warning, not a legality failure: an incomplete record leaves
// every text-dependent check unknown. Empty text is a legitimate vanilla card.
function checkRulesText(deck) {
  const missing = aggregate(entriesFor(deck, ['commanders', 'main', 'sideboard', 'companion']))
    .filter((entry) => !hasRulesText(entry.card))
    .map((entry) => entry.card.name);
  if (!missing.length) return null;
  return statusCheck(
    'card_text',
    'rules text present for every resolved card',
    'unknown',
    `missing rules text for ${missing.length} card(s): ${missing.join(', ')}`,
  );
}

function checkTotal(deck, profile) {
  const size = profile.rules?.deck?.size;
  if (!size || (size.min == null && size.max == null)) {
    return statusCheck('total', size?.label ?? 'deck size', 'unknown', 'profile does not define deck size');
  }
  const scope = size.scope ?? [];
  if (!scope.length) {
    return statusCheck('total', size.label ?? 'deck size', 'unknown', 'profile does not define which sections count toward deck size');
  }
  const missingBounds = ['min', 'max'].filter((bound) => size[bound] === undefined);
  if (missingBounds.length) {
    return statusCheck(
      'total',
      size.label ?? 'deck size',
      'unknown',
      `profile does not define the ${missingBounds.join(' or ')} deck size bound; explicit null means unbounded`,
    );
  }
  const known = quantityOf(entriesFor(deck, scope));
  const unknown = quantityOf(unknownEntriesFor(deck, scope));
  const label = size.label ?? 'deck size';
  if (unknown > 0) {
    return statusCheck(
      'total',
      label,
      'unknown',
      `known ${known} plus ${unknown} unresolved; cannot confirm ${expectedSizeText(size)}`,
    );
  }
  const withinMin = size.min == null || known >= size.min;
  const withinMax = size.max == null || known <= size.max;
  return statusCheck('total', label, withinMin && withinMax ? 'pass' : 'fail', `${known} cards`);
}

function checkCopies(deck, profile) {
  const copies = profile.rules?.deck?.copies;
  if (!copies || copies.default == null) {
    return statusCheck('singleton', copies?.label ?? 'copy limit', 'unknown', 'profile does not define a copy limit');
  }
  const scope = copies.scope ?? [];
  if (!scope.length) {
    return statusCheck('singleton', copies.label ?? 'copy limit', 'unknown', 'profile does not define which sections share the copy limit');
  }
  if (copies.basicsUnlimited == null || copies.cardTextCaps == null) {
    return statusCheck(
      'singleton',
      copies.label ?? 'copy limit',
      'unknown',
      'profile does not define the basic-land and card-text copy exceptions',
    );
  }
  const overLimit = aggregate(entriesFor(deck, scope))
    .map((entry) => {
      const basic = isBasicLand(entry.card) && copies.basicsUnlimited;
      const textLimit = copies.cardTextCaps ? singletonLimit(entry.card) : copies.default;
      return {
        ...entry,
        limit: basic ? Number.POSITIVE_INFINITY : Math.max(copies.default, textLimit),
        textKnown: hasRulesText(entry.card),
      };
    })
    .filter((entry) => entry.quantity > entry.limit);
  const label = copies.label ?? 'copy limit';
  const failed = overLimit.filter((entry) => entry.textKnown);
  if (failed.length) {
    return statusCheck(
      'singleton',
      label,
      'fail',
      failed
        .map(
          (entry) =>
            `${entry.card.name} x${entry.quantity}${
              Number.isFinite(entry.limit) ? ` (max ${entry.limit})` : ''
            }`,
        )
        .join(', '),
      {
        offenders: failed.map((entry) => ({
          key: cardKey(entry.card),
          name: entry.card.name,
          quantity: entry.quantity,
        })),
      },
    );
  }
  const unreadable = overLimit.filter((entry) => !entry.textKnown);
  if (unreadable.length) {
    return statusCheck(
      'singleton',
      label,
      'unknown',
      `rules text is missing for ${unreadable.map((entry) => `${entry.card.name} x${entry.quantity}`).join(', ')}; copy limit cannot be confirmed`,
    );
  }
  const unknown = quantityOf(unknownEntriesFor(deck, scope));
  if (unknown > 0) {
    return statusCheck(
      'singleton',
      label,
      'unknown',
      copies.unknownDetail ?? 'unresolved cards could exceed the copy limit',
    );
  }
  return statusCheck('singleton', label, 'pass');
}

function checkColorIdentity(deck, profile) {
  const rule = profile.rules?.deck?.colorIdentity;
  if (rule === false) return null;
  if (rule == null) {
    return statusCheck('color_identity', 'color identity rule', 'unknown', 'profile does not define color identity');
  }
  if (!deck.commanders.length) {
    return statusCheck('color_identity', 'every card within commander color identity', 'fail', 'no commander');
  }
  const identity = new Set();
  for (const entry of deck.commanders) {
    if (!Array.isArray(entry.card.color_identity)) {
      return statusCheck(
        'color_identity',
        'every card within commander color identity',
        'unknown',
        `color identity unknown for ${entry.card.name}`,
      );
    }
    for (const color of entry.card.color_identity) identity.add(color);
  }
  const bad = [];
  const unknownIdentity = [];
  for (const entry of [...deck.commanders, ...deck.main]) {
    if (!Array.isArray(entry.card.color_identity)) {
      unknownIdentity.push(entry.card.name);
      continue;
    }
    const outside = entry.card.color_identity.filter((color) => !identity.has(color));
    if (outside.length) bad.push({ name: entry.card.name, outside });
  }
  if (bad.length) {
    return statusCheck(
      'color_identity',
      'every card within commander color identity',
      'fail',
      `commander identity ${[...identity].join('') || 'colorless'}; outside: ${bad
        .map((entry) => `${entry.name} (${entry.outside.join('')})`)
        .join(', ')}`,
      nameFacts(bad.map((entry) => entry.name)),
    );
  }
  if (unknownIdentity.length) {
    return statusCheck(
      'color_identity',
      'every card within commander color identity',
      'unknown',
      `color identity unknown for ${unknownIdentity.join(', ')}`,
    );
  }
  if (deck.unknown.length) {
    return statusCheck(
      'color_identity',
      'every card within commander color identity',
      'unknown',
      'unresolved cards could be outside the color identity',
    );
  }
  return statusCheck(
    'color_identity',
    'every card within commander color identity',
    'pass',
    `identity ${[...identity].join('') || 'colorless'}`,
  );
}

function legalityConfig(profile) {
  const legality = profile.rules?.deck?.legality;
  if (!legality || !legality.formatKey || !Array.isArray(legality.scope) || !legality.scope.length) return null;
  if (legality.source !== 'scryfall-current') return null;
  return legality;
}

// Catalog facts behind a legality or banned failure (#939): what kind of print
// this is, when it was released and the catalog's own legality value. A fact the
// catalog does not carry is labelled unknown, never inferred from other fields.
function catalogLegalityReason(card, format) {
  const facts = [];
  if (card.layout === 'art_series') facts.push('art-series print, not a playable card');
  const released = typeof card.first_released === 'string' && card.first_released
    ? card.first_released
    : typeof card.released_at === 'string' && card.released_at
      ? card.released_at
      : null;
  if (card.unreleased === true) facts.push(`unreleased${released ? `, release date ${released}` : ', release date unknown'}`);
  else if (released) facts.push(`first released ${released}`);
  else facts.push('release date unknown');
  const status = card.legalities?.[format];
  facts.push(status == null ? `${format} legality unknown` : `${format} legality ${status}`);
  return facts.join('; ');
}

// An art-series print pictures a real card. Offer that card only when exactly one
// catalog card has one of its face names and is legal in this format; a tie, no
// match or no catalog is left unsuggested rather than guessed (#939).
function playableFaceSuggestion(card, catalog, format) {
  if (card.layout !== 'art_series' || !Array.isArray(card.faces) || !Array.isArray(catalog) || !catalog.length) return null;
  const faces = new Set(card.faces.map((face) => normalizeName(face?.name ?? '')).filter(Boolean));
  if (!faces.size) return null;
  const names = new Set();
  for (const candidate of catalog) {
    if (candidate === card || candidate.layout === 'art_series') continue;
    if (candidate.legalities?.[format] !== 'legal') continue;
    const candidateFaces = Array.isArray(candidate.faces) ? candidate.faces : [];
    const matches = [candidate.name, ...candidateFaces.map((face) => face?.name)]
      .some((name) => name && faces.has(normalizeName(name)));
    if (matches) names.add(candidate.name);
  }
  return names.size === 1 ? [...names][0] : null;
}

function checkBanned(deck, profile) {
  const legality = profile.rules?.deck?.legality;
  const scope = Array.isArray(legality?.scope) ? legality.scope : null;
  if (!legality || !scope || !scope.length) {
    return statusCheck('banned', 'no banned cards', 'unknown', 'profile does not define a card-legality scope');
  }
  const config = legalityConfig(profile);
  const format = config?.formatKey ?? null;
  const curatedBanned = new Set((legality.curatedLists?.bannedCards ?? []).map((name) => normalizeName(name)));
  const banned = [];
  const bannedNames = new Set();
  const restricted = [];
  let unknownLegality = 0;
  const recordBan = (name, detail) => {
    const key = normalizeName(name);
    if (bannedNames.has(key)) return;
    bannedNames.add(key);
    banned.push({ name, detail });
  };
  for (const entry of entriesFor(deck, scope)) {
    if (curatedBanned.has(normalizeName(entry.card.name))) {
      const catalog = format ? `; catalog: ${catalogLegalityReason(entry.card, format)}` : '';
      recordBan(entry.card.name, `${entry.card.name} (profile ban)${catalog}`);
      continue;
    }
    if (!format) continue;
    const status = entry.card.legalities?.[format];
    if (status === 'banned') recordBan(entry.card.name, `${entry.card.name} (${catalogLegalityReason(entry.card, format)})`);
    else if (status == null) unknownLegality += entry.quantity;
    else if (status === 'restricted' && config.restricted !== 'ignore') restricted.push(entry.card.name);
  }
  // An explicit profile ban is a name fact, so a matching unresolved entry can
  // still fail; other unresolved entries stay unknown below.
  for (const entry of unknownEntriesFor(deck, scope)) {
    if (curatedBanned.has(normalizeName(entry.name))) recordBan(entry.name, `${entry.name} (profile ban)`);
  }
  if (banned.length) {
    return statusCheck(
      'banned',
      'no banned cards',
      'fail',
      banned.map((entry) => entry.detail).join(', '),
      nameFacts(banned.map((entry) => entry.name)),
    );
  }
  if (!config) {
    return statusCheck('banned', 'no banned cards', 'unknown', 'profile does not define a current card-legality source');
  }
  if (restricted.length) {
    return statusCheck(
      'banned',
      'no banned cards',
      'unknown',
      `restricted status is not treated as banned; this profile does not model it: ${restricted.join(', ')}`,
    );
  }
  if (unknownLegality > 0) {
    return statusCheck('banned', 'no banned cards', 'unknown', `${format} legality unknown for ${unknownLegality} card(s)`);
  }
  const unknown = quantityOf(unknownEntriesFor(deck, scope));
  if (unknown > 0) {
    return statusCheck('banned', 'no banned cards', 'unknown', 'unresolved cards could be banned');
  }
  return statusCheck('banned', 'no banned cards', 'pass');
}

function checkLegal(deck, profile, catalog = null) {
  const label = `every card legal in ${profile.name ?? 'this format'}`;
  const legality = legalityConfig(profile);
  if (!legality) {
    return statusCheck('legality', label, 'unknown', 'profile does not define a current card-legality source');
  }
  const format = legality.formatKey;
  const notLegal = [];
  const restricted = [];
  let unknownLegality = 0;
  for (const entry of entriesFor(deck, legality.scope)) {
    const status = entry.card.legalities?.[format];
    if (status === 'not_legal') notLegal.push(entry.card);
    else if (status == null) unknownLegality += entry.quantity;
    else if (status === 'restricted' && legality.restricted !== 'ignore') restricted.push(entry.card.name);
  }
  if (notLegal.length) {
    // Name the catalog reason for every failed card, and for an art-series print
    // the single legal card it pictures when that match is unambiguous (#939).
    const detail = notLegal.map((card) => {
      const suggestion = playableFaceSuggestion(card, catalog, format);
      const playable = suggestion ? `; playable card: ${suggestion}` : '';
      return `${card.name} (${catalogLegalityReason(card, format)}${playable})`;
    });
    return statusCheck('legality', label, 'fail', detail.join('; '), nameFacts(notLegal.map((card) => card.name)));
  }
  if (restricted.length) {
    return statusCheck(
      'legality',
      label,
      'unknown',
      `restricted status is not treated as banned; this profile does not model it: ${restricted.join(', ')}`,
    );
  }
  if (unknownLegality > 0) {
    return statusCheck('legality', label, 'unknown', `${format} legality unknown for ${unknownLegality} card(s)`);
  }
  const unknown = quantityOf(unknownEntriesFor(deck, legality.scope));
  if (unknown > 0) {
    return statusCheck('legality', label, 'unknown', 'unresolved cards could be illegal');
  }
  return statusCheck('legality', label, 'pass');
}

function isLegendaryVehicle(card) {
  const type = card?.type_line ?? '';
  return /\bLegendary\b/i.test(type) && /\bVehicle\b/i.test(type);
}

function isLegendarySpacecraft(card) {
  const type = card?.type_line ?? '';
  return /\bLegendary\b/i.test(type) && /\bSpacecraft\b/i.test(type);
}

// Comprehensive Rules (effective 2026-11-06) 903.3: "Each deck has a
// legendary card designated as its commander. That card must be either (a) a
// creature card, (b) a Vehicle card, or (c) a Spacecraft card with one or more
// power/toughness boxes." Rule 903.3a also allows a card whose own ability
// says it can be your commander. Missing card data is unknown, never a pass.
//
// Grist, the Hunger Tide is a legendary Planeswalker whose static ability says
// "As long as Grist isn't on the battlefield, it's a 1/1 Insect creature in
// addition to its other types." Rule 113.6c: "An ability that states which
// zones it doesn't function in functions everywhere except for the specified
// zones, even outside the game and before the game begins." That clause makes
// Grist a legendary creature card in the command zone, and rule 903.3e also
// lets a commander's characteristics be read in all zones. The match is the
// clause's narrow shape, so a legendary non-creature without it stays
// ineligible.
function isLegendaryOutsideBattlefieldCreature(card) {
  if (!/\bLegendary\b/i.test(card?.type_line ?? '')) return false;
  const text = oracleText(card) ?? '';
  return /As long as [^.\n]+ isn['’]t on the battlefield, it['’]s an? [^.\n]*\bcreature\b[^.\n]*in addition to its other types/i.test(text);
}

export function commanderCardEligibility(card) {
  const type = card?.type_line ?? '';
  if (!type) return 'unknown';
  if (isLegendaryCreature(card) || isLegendaryOutsideBattlefieldCreature(card)) return 'legal';
  if (canBeCommander(card) || /can be your commander/i.test(oracleText(card) ?? '')) return 'legal';
  if (isLegendaryVehicle(card)) return 'legal';
  if (isLegendarySpacecraft(card)) {
    return card.power != null && card.toughness != null ? 'legal' : 'unknown';
  }
  if (!hasRulesText(card)) return 'unknown';
  return 'not_legal';
}

export function commanderEligibility(deck, label = 'commander is legendary creature or can be commander') {
  if (!deck.commanders.length) {
    return statusCheck('commander', label, 'fail', 'no commander specified');
  }
  if (deck.commanders.length > 2) {
    return statusCheck(
      'commander',
      label,
      'fail',
      `${deck.commanders.length} commanders; at most 2`,
    );
  }
  const missingText = deck.commanders.filter((entry) => !hasRulesText(entry.card)).map((entry) => entry.card.name);
  if (
    deck.commanders.length === 2 &&
    deck.commanders.some((entry) => isBackground(entry.card)) &&
    missingText.length
  ) {
    return statusCheck(
      'commander',
      label,
      'unknown',
      `rules text is missing for ${missingText.join(', ')}; Background pairing cannot be checked`,
    );
  }
  const allowedBackground =
    deck.commanders.length === 2 &&
    deck.commanders.some((entry) => isBackground(entry.card)) &&
    deck.commanders.some((entry) => /choose a background/i.test(oracleText(entry.card) ?? ''));
  const bad = [];
  const unknown = [];
  for (const entry of deck.commanders) {
    const card = entry.card;
    if (!card.type_line) {
      unknown.push(card.name);
      continue;
    }
    if (isBackground(card)) {
      if (!allowedBackground) {
        bad.push({ name: card.name, detail: `${card.name} (background without Choose a Background)` });
      }
      continue;
    }
    const eligibility = commanderCardEligibility(card);
    if (eligibility === 'not_legal') bad.push({ name: card.name, detail: card.name });
    else if (eligibility === 'unknown') unknown.push(card.name);
  }
  if (bad.length) {
    return statusCheck(
      'commander',
      label,
      'fail',
      bad.map((entry) => entry.detail).join(', '),
      nameFacts(bad.map((entry) => entry.name)),
    );
  }
  if (unknown.length) {
    return statusCheck('commander', label, 'unknown', `type unknown for ${unknown.join(', ')}`);
  }
  return statusCheck('commander', label, 'pass');
}

function checkCommander(deck, profile) {
  const commanders = profile.rules?.deck?.commanders;
  const label = commanders?.label ?? 'commander rule';
  if (!commanders || commanders.min == null || commanders.max == null) {
    return statusCheck('commander', label, 'unknown', 'profile does not define commander rules');
  }
  if (commanders.max === 0) {
    if (deck.commanders.length) {
      const names = deck.commanders.map((entry) => entry.card.name);
      return statusCheck('commander', label, 'fail', names.join(', '), nameFacts(names));
    }
    return statusCheck('commander', label, 'pass');
  }
  if (deck.commanders.length > commanders.max) {
    return statusCheck(
      'commander',
      commanders.eligibility === 'commander' ? label : 'commander rule',
      'fail',
      `${deck.commanders.length} commanders; at most ${commanders.max}`,
      nameFacts(deck.commanders.map((entry) => entry.card.name)),
    );
  }
  if (deck.commanders.length === 0 && commanders.min === 0) {
    return statusCheck('commander', label, 'pass', 'no commander required');
  }
  if (deck.commanders.length < commanders.min) {
    return statusCheck('commander', label, 'fail', 'no commander specified');
  }
  const bannedAsCommander = profile.rules?.deck?.legality?.curatedLists?.bannedAsCommander;
  if (Array.isArray(bannedAsCommander)) {
    const bannedNames = new Set(bannedAsCommander.map((name) => normalizeName(name)));
    const banned = deck.commanders
      .filter((entry) => bannedNames.has(normalizeName(entry.card.name)))
      .map((entry) => entry.card.name);
    if (banned.length) {
      return statusCheck('commander', label, 'fail', `${banned.join(', ')} banned as a commander`, nameFacts(banned));
    }
  }
  if (commanders.eligibility !== 'commander') {
    return statusCheck('commander', label, 'unknown', 'profile does not define commander eligibility');
  }
  return commanderEligibility(deck, label);
}

function partnerRule(deck) {
  const check = partnerRuleCheck(deck);
  if (check.status !== 'fail' || check.facts) return check;
  return statusCheck(
    check.id,
    check.label,
    check.status,
    check.detail,
    nameFacts(deck.commanders.map((entry) => entry.card.name)),
  );
}

function partnerRuleCheck(deck) {
  const commanders = deck.commanders;
  if (!commanders.length) {
    return statusCheck('partner', 'partner pairing', 'unknown', 'no commander specified');
  }
  if (commanders.length === 1) {
    if (isBackground(commanders[0].card)) {
      return statusCheck('partner', 'partner pairing', 'fail', 'a Background cannot be the only commander');
    }
    return statusCheck('partner', 'partner pairing', 'pass', 'single commander; partner not required');
  }
  if (commanders.length > 2) {
    return statusCheck('partner', 'partner pairing', 'fail', 'more than two commanders');
  }
  const [first, second] = commanders;
  const missingText = [first, second].filter((entry) => !hasRulesText(entry.card)).map((entry) => entry.card.name);
  if (missingText.length) {
    return statusCheck(
      'partner',
      'partner pairing',
      'unknown',
      `rules text is missing for ${missingText.join(', ')}; partner pairing cannot be checked`,
    );
  }
  const text = (entry) => `${oracleText(entry.card) ?? ''}\n${(entry.card.keywords ?? []).join('\n')}`.toLowerCase();
  const firstText = text(first);
  const secondText = text(second);
  const firstBackground = isBackground(first.card);
  const secondBackground = isBackground(second.card);
  const firstChoose = /choose a background/i.test(firstText);
  const secondChoose = /choose a background/i.test(secondText);
  const firstVariant = partnerVariant(first.card);
  const secondVariant = partnerVariant(second.card);
  // Card data adds a plain "Partner" keyword to "Partner with" cards, so the plain
  // ability is read from the oracle text, where the two start differently. A
  // "Partner—X" variant is not the plain ability either.
  const firstPartner = /^partner(?!\s+with)(?!\s*[—–-])\b/im.test(oracleText(first.card) ?? '');
  const secondPartner = /^partner(?!\s+with)(?!\s*[—–-])\b/im.test(oracleText(second.card) ?? '');
  const firstPartnerWith = partnerWithName(first.card);
  const secondPartnerWith = partnerWithName(second.card);
  const firstDoctor = /doctor's companion/i.test(firstText);
  const secondDoctor = /doctor's companion/i.test(secondText);

  if (firstBackground && secondBackground) {
    return statusCheck('partner', 'partner pairing', 'fail', 'two Backgrounds cannot partner');
  }
  if (firstBackground || secondBackground) {
    const otherChoose = firstBackground ? secondChoose : firstChoose;
    return statusCheck(
      'partner',
      'partner pairing',
      otherChoose ? 'pass' : 'fail',
      otherChoose ? 'Background plus Choose a Background' : 'Background needs a commander with Choose a Background',
    );
  }
  if (firstChoose && secondChoose) {
    return statusCheck('partner', 'partner pairing', 'fail', 'two Choose a Background commanders cannot partner');
  }
  if (firstChoose || secondChoose) {
    return statusCheck(
      'partner',
      'partner pairing',
      'fail',
      'Choose a Background needs a Background as the second commander',
    );
  }
  if (firstVariant?.unreadable || secondVariant?.unreadable) {
    return statusCheck('partner', 'partner pairing', 'unknown', 'partner variant text cannot be read; check it by hand');
  }
  if (firstVariant && secondVariant) {
    if (normalizeName(firstVariant.label) === normalizeName(secondVariant.label)) {
      return statusCheck('partner', 'partner pairing', 'pass', `both have Partner—${firstVariant.label}`);
    }
    return statusCheck(
      'partner',
      'partner pairing',
      'fail',
      `different Partner variants (${firstVariant.label}, ${secondVariant.label})`,
    );
  }
  if (firstPartnerWith || secondPartnerWith) {
    if (firstPartnerWith && secondPartnerWith) {
      const firstNamesSecond = firstPartnerWith === normalizeName(second.card.name);
      const secondNamesFirst = secondPartnerWith === normalizeName(first.card.name);
      return statusCheck(
        'partner',
        'partner pairing',
        firstNamesSecond && secondNamesFirst ? 'pass' : 'fail',
        firstNamesSecond && secondNamesFirst ? 'Partner with each other' : 'Partner with names do not match',
      );
    }
    // "Partner with X" only allows the named card, so a plain "Partner" partner
    // that is not named does not pair with it.
    const named = firstPartnerWith ?? secondPartnerWith;
    const other = firstPartnerWith ? second.card.name : first.card.name;
    const matches = named === normalizeName(other);
    return statusCheck(
      'partner',
      'partner pairing',
      matches ? 'pass' : 'fail',
      matches ? `Partner with ${other}` : 'Partner with names do not match',
    );
  }
  if (firstVariant || secondVariant) {
    const variant = firstVariant ?? secondVariant;
    const otherPlain = firstVariant ? secondPartner : firstPartner;
    return statusCheck(
      'partner',
      'partner pairing',
      'fail',
      otherPlain ? `plain Partner cannot pair with Partner—${variant.label}` : 'only one commander has a pairing ability',
    );
  }
  if (firstPartner && secondPartner) {
    return statusCheck('partner', 'partner pairing', 'pass', 'both have Partner');
  }
  if (firstDoctor || secondDoctor) {
    if (firstDoctor && secondDoctor) {
      return statusCheck(
        'partner',
        'partner pairing',
        'fail',
        `${first.card.name} and ${second.card.name} both have Doctor's companion; one commander must be the Doctor`,
      );
    }
    const companion = firstDoctor ? first : second;
    const doctor = firstDoctor ? second : first;
    const typeLine = frontTypeLine(doctor.card);
    if (!typeLine) {
      return statusCheck(
        'partner',
        'partner pairing',
        'unknown',
        `type line is missing for ${doctor.card.name}; Doctor's companion cannot be checked`,
      );
    }
    const subtypes = typeLineSubtypes(typeLine);
    if (!subtypes) {
      return statusCheck(
        'partner',
        'partner pairing',
        'unknown',
        `subtypes are missing for ${doctor.card.name}; Doctor's companion cannot be checked`,
      );
    }
    if (!subtypes.includes('doctor')) {
      return statusCheck(
        'partner',
        'partner pairing',
        'fail',
        `${companion.card.name} has Doctor's companion but ${doctor.card.name} is not the Doctor`,
      );
    }
    // CR 702.124m (effective 2026-11-06): "'Doctor's companion' means 'You may
    // designate two legendary creature cards as your commander rather than one
    // if one of them is this card and the other is a legendary Time Lord Doctor
    // creature card that has no other creature types.'" The numbering did not
    // move. The published wording matches this check: the other commander must
    // be a legendary creature with the Doctor subtype and no creature types
    // beyond Time Lord and Doctor, so extra subtypes fail the pair.
    const typeWords = typeLine.split(/[—–-]/)[0].trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!typeWords.includes('legendary') || !typeWords.includes('creature')) {
      return statusCheck(
        'partner',
        'partner pairing',
        'fail',
        `${companion.card.name} has Doctor's companion but ${doctor.card.name} is not a legendary creature`,
      );
    }
    const doctorTypes = ['doctor', 'lord', 'time'];
    const otherTypes = subtypes.filter((entry) => !doctorTypes.includes(entry));
    if (otherTypes.length) {
      return statusCheck(
        'partner',
        'partner pairing',
        'fail',
        `${companion.card.name} has Doctor's companion but ${doctor.card.name} has other creature types (${otherTypes.join(', ')}); the Doctor must be a legendary Time Lord Doctor with no other creature types`,
      );
    }
    if (subtypes.length !== doctorTypes.length) {
      return statusCheck(
        'partner',
        'partner pairing',
        'fail',
        `${companion.card.name} has Doctor's companion but ${doctor.card.name} is not a Time Lord Doctor`,
      );
    }
    return statusCheck(
      'partner',
      'partner pairing',
      'pass',
      `${companion.card.name} has Doctor's companion and pairs with ${doctor.card.name}, a legendary Time Lord Doctor`,
    );
  }
  if (firstPartner || secondPartner || firstChoose || secondChoose) {
    return statusCheck('partner', 'partner pairing', 'fail', 'only one commander has a pairing ability');
  }
  return statusCheck('partner', 'partner pairing', 'fail', 'neither commander has a pairing ability');
}

function checkPartner(deck, profile) {
  const commanders = profile.rules?.deck?.commanders;
  if (!commanders || commanders.max === 0) return null;
  if (commanders.partner == null) {
    return statusCheck('partner', 'partner pairing', 'unknown', 'profile does not define partner rules');
  }
  if (!commanders.partner) return null;
  return partnerRule(deck);
}

// "Partner—Friends forever (…)" names the variant before the reminder text. A
// dash with no readable label is unknown, never a pass.
function partnerVariant(card) {
  const match = String(oracleText(card) ?? '').match(/^partner\s*[—–-]\s*([^\n(]*)/im);
  if (!match) return null;
  const label = match[1].replace(/\s+/g, ' ').trim();
  return label ? { label } : { unreadable: true };
}

// "Partner with Regna, the Redeemer (When ...)" names the card before the
// reminder text, so stop at "(" or the end of the line; commas stay in the name.
function partnerWithName(card) {
  const match = String(oracleText(card) ?? '').match(/partner with ([^\n(]+)/i);
  return match ? normalizeName(match[1]) : null;
}

// Companion conditions are checked against the starting deck: the resolved
// commanders and main deck. CR 702.139b says that in a Commander game the
// starting deck is the deck before the commander is set aside, so the commander
// is included (100 cards, not 99).
const COMPANION_PERMANENT_TYPES = ['artifact', 'battle', 'creature', 'enchantment', 'land', 'planeswalker'];
const COMPANION_CARD_TYPES = [...COMPANION_PERMANENT_TYPES, 'instant', 'sorcery', 'kindred', 'tribal'];
const COMPANION_CREATURE_TYPES = ['cat', 'elemental', 'nightmare', 'dinosaur', 'beast'];

function companionConditionText(card) {
  const match = String(oracleText(card) ?? '').match(
    /^Companion\s*[—-]\s*([^\n]*?)(?:\s*\(If this card is your chosen companion.*)?$/im,
  );
  return match ? match[1].trim() : null;
}

// The front face carries the card's deck-building characteristics. A modal
// double-faced card whose back is a land is not a land card for these checks.
function frontTypeLine(card) {
  const faces = Array.isArray(card?.faces)
    ? card.faces
    : Array.isArray(card?.card_faces)
      ? card.card_faces
      : null;
  if (faces?.length && typeof faces[0]?.type_line === 'string') return faces[0].type_line;
  if (typeof card?.type_line !== 'string') return null;
  return card.type_line.split(/\s*\/\/\s*/)[0];
}

// Subtypes sit after the type line's dash. A line with no dash has no readable
// subtype data, which is unknown rather than "not a Doctor".
function typeLineSubtypes(typeLine) {
  if (typeof typeLine !== 'string') return null;
  const match = typeLine.match(/[—–-]\s*(.*)$/);
  if (!match) return null;
  const subtypes = match[1].trim().split(/\s+/).filter(Boolean);
  return subtypes.length ? subtypes.map((entry) => entry.toLowerCase()) : null;
}

function companionCardTypes(card) {
  const type = frontTypeLine(card);
  if (type == null) return null;
  return new Set(COMPANION_CARD_TYPES.filter((entry) => new RegExp(`\\b${entry}\\b`, 'i').test(type)));
}

function companionCreatureTypes(card) {
  const type = frontTypeLine(card);
  if (type == null) return null;
  const match = type.match(/[—–-]\s*(.+)$/);
  return match ? match[1].trim().split(/\s+/).filter(Boolean).map((entry) => entry.toLowerCase()) : [];
}

// Changeling and "is every creature type" are characteristic-defining abilities,
// so the card's printed subtype line does not list the types Kaheera accepts.
function companionHasEveryCreatureType(card) {
  const text = oracleText(card);
  if (text == null) return null;
  return /\bchangeling\b|(?:is|are) every creature type/i.test(text);
}

function companionManaValue(card) {
  return typeof card?.cmc === 'number' && Number.isFinite(card.cmc) && card.cmc >= 0 ? card.cmc : null;
}

function companionManaSymbols(card) {
  if (typeof card?.mana_cost !== 'string') return null;
  return card.mana_cost.match(/\{[^}]+\}/g) ?? [];
}

// Activated keyword abilities whose cost:effect may live in reminder text.
// Keep the word list in one place so a line is only a keyword line when the
// keyword opens it, not when the text merely mentions the keyword.
const COMPANION_ACTIVATED_KEYWORD_NAMES =
  'equip|crew|saddle|reconfigure|fortify|level up|outlast|unearth|eternalize|embalm|scavenge|adapt|monstrosity|(?:[a-z]+)?cycling|channel|bloodrush|ninjutsu|transmute|transfigure|reinforce|grandeur|boast|exhaust|encore|renew';
const COMPANION_ACTIVATED_KEYWORD = new RegExp(`\\b(?:${COMPANION_ACTIVATED_KEYWORD_NAMES})\\b`, 'i');
const COMPANION_ACTIVATED_KEYWORD_START = new RegExp(`^(?:${COMPANION_ACTIVATED_KEYWORD_NAMES})\\b`, 'i');

// CR 702 keywords whose rules make them non-activated: static, triggered,
// additional or alternative casting costs, or a special action. A keyword line
// that opens with one of these is "no" for Zirda, not unknown. Citations are
// from the Comprehensive Rules TXT effective 2026-11-06. Activated keywords
// (Equip, Cycling variants, Ninjutsu, Unearth, Aura swap, …) stay out of this
// list, and "Specialize" has no CR 702 entry, so it stays unknown.
const COMPANION_NONACTIVATED_KEYWORD_NAMES = [
  'affinity', // 702.41a static cost reduction
  'afflict', // 702.130a triggered
  'afterlife', // 702.135a triggered
  'amplify', // 702.38a static
  'annihilator', // 702.86a triggered
  'backup', // 702.165a triggered
  'bargain', // 702.166a static additional cost
  'bestow', // 702.103a static alternative cost
  'bloodthirst', // 702.54a static
  'blitz', // 702.152a static (plus delayed trigger)
  'bushido', // 702.45a triggered
  'buyback', // 702.27a static additional cost
  'casualty', // 702.153a static additional cost plus triggered
  'cleave', // 702.148a static alternative cost
  'convoke', // 702.51a static
  'cumulative upkeep', // 702.24a triggered
  'dash', // 702.109a static (plus delayed trigger)
  'delve', // 702.66a static
  'devour', // 702.82a static
  'disguise', // 702.168a static, a morph variant
  'disturb', // 702.146a alternative cast from the graveyard
  'dredge', // 702.52a static
  'echo', // 702.30a triggered
  'emerge', // 702.119a static alternative cost
  'escape', // 702.138a static alternative cost
  'evoke', // 702.74a static alternative cost plus triggered
  'fabricate', // 702.123a triggered
  'fading', // 702.32a static plus triggered
  'firebending', // 702.189a triggered
  'foretell', // 702.143a/b special action, not activated
  'freerunning', // 702.173a static alternative cost
  'frenzy', // 702.68a triggered
  'graft', // 702.58a static plus triggered
  'hideaway', // 702.75a triggered
  'improvise', // 702.126a static
  'kicker', // 702.33a static additional cost
  'madness', // 702.35a static plus triggered
  'mayhem', // 702.187a static alternative cost
  'megamorph', // 702.37b morph variant
  'miracle', // 702.94a static plus triggered
  'mobilize', // 702.181a triggered
  'modular', // 702.43a static plus triggered
  'morph', // 702.37a/e static; turning face up is a special action
  'multikicker', // 702.33c kicker variant
  'mutate', // 702.140a static alternative cost
  'offspring', // 702.175a static additional cost plus triggered
  'plot', // 702.170a/b special action, not activated
  'prototype', // 702.160a static alternative cast
  'prowl', // 702.76a static alternative cost
  'rampage', // 702.23a triggered
  'renown', // 702.112a triggered
  'replicate', // 702.56a static additional cost plus triggered
  'ripple', // 702.60a triggered
  'sneak', // 702.190a static alternative cost
  'soulshift', // 702.46a triggered
  'spectacle', // 702.137a static alternative cost
  'squad', // 702.157a static additional cost plus triggered
  'surge', // 702.117a static alternative cost
  'suspend', // 702.62a static plus triggered
  'teamwork', // 702.194a static additional cost
  'toxic', // 702.164a static
  'tribute', // 702.104a static
  'undaunted', // 702.125a static
  'vanishing', // 702.63a static plus triggered
  'ward', // 702.21a triggered
  'warp', // 702.185a static (plus delayed trigger)
  'web-slinging', // 702.188a static alternative cost
].join('|');
const COMPANION_NONACTIVATED_KEYWORD_START = new RegExp(`^(?:${COMPANION_NONACTIVATED_KEYWORD_NAMES})\\b`, 'i');

// A keyword the list does not know yet (a new set's mechanic, for example) is
// unknown only in the keyword shape: a one- or two-word name followed by a
// cost, a number or X, or a dash cost, with nothing after it. Ability words
// ("Landfall — Whenever …"), saga chapters ("III — …") and plain sentences
// ("This spell costs {1} less …") keep reading as "no".
const COMPANION_KEYWORD_NAME = /^([A-Za-z][A-Za-z'’-]*)(?:\s+([A-Za-z][A-Za-z'’-]*))?/;
const COMPANION_ROMAN_CHAPTER = /^(?:I{1,3}|IV|V|VI{1,3}|IX|X)\s*[—–-]/;
const COMPANION_ABILITY_WORD_DASH = /^\s*[—–-]\s*(?:when(?:ever)?|at|as long as|if)\b/i;
const COMPANION_KEYWORD_COST = /^\s*(?:\{[^}]+\}(?:\{[^}]+\})*|\d+|X)\.?$/;
const COMPANION_KEYWORD_DASH_COST = /^\s*[—–-]\s*(?:\{[^}]+\}(?:\{[^}]+\})*|[Pp]ay\b.*)\.?$/;

function companionUnlistedKeywordItem(value) {
  if (!value || COMPANION_ROMAN_CHAPTER.test(value)) return false;
  const name = value.match(COMPANION_KEYWORD_NAME);
  if (!name) return false;
  // Try the one-word name first, so "Newkeyword X" keeps X as its cost rather
  // than reading it as a second name word.
  const rests = [value.slice(name[1].length)];
  if (name[2]) rests.push(value.slice(name[0].length));
  const keywordShape = rests.some((rest) => {
    if (COMPANION_ABILITY_WORD_DASH.test(rest)) return false;
    return COMPANION_KEYWORD_COST.test(rest) || COMPANION_KEYWORD_DASH_COST.test(rest);
  });
  if (!keywordShape) return false;
  // A listed non-activated keyword is a known "no", not an unlisted unknown.
  return !COMPANION_NONACTIVATED_KEYWORD_START.test(value);
}

function companionUnlistedKeywordLine(line) {
  return line.split(',').some((part) => companionUnlistedKeywordItem(part.trim()));
}

// "Equip {2}", "Crew 3", "Swampcycling {2}", "Equip—{2}" and "Cycling—Pay 2
// life." open a keyword ability. A keyword can also be one item in a comma
// list ("Flying, cycling {2}"). Anywhere else, the line only mentions it.
function companionActivatedKeywordLine(line) {
  const startsAsKeyword = (value) => {
    const match = value.match(COMPANION_ACTIVATED_KEYWORD_START);
    if (!match) return false;
    const rest = value.slice(match[0].length).trim();
    return /^(?:[—–-]|\d+\b|\{[^}]+\})/.test(rest);
  };
  return startsAsKeyword(line) || line.split(',').some((part) => startsAsKeyword(part.trim()));
}

function companionHasActivatedAbility(card) {
  const text = oracleText(card);
  if (text == null) return { status: 'unknown', reason: 'rules text is missing' };
  let ambiguous = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // Reminder text can carry a colon without the card itself having an
    // activated ability (a Food or Treasure token's reminder, for example).
    // Evaluate only the card's own wording.
    const printed = line.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!printed || /^(when|whenever|at)\b/i.test(printed)) continue;
    // The printed cost before a colon is the form of an activated ability.
    if (/^[^:]+:/.test(printed)) return { status: 'yes' };
    if (companionActivatedKeywordLine(printed)) return { status: 'yes' };
    // A keyword line the list does not know yet (a new set's mechanic, for
    // example) may still be an activated ability. Keep it unknown, never "no".
    if (companionUnlistedKeywordLine(printed) && ambiguous == null) {
      ambiguous = printed;
    }
    // A line that only mentions a keyword ("Cycling abilities you activate
    // cost less", "Equipment you control have equip {0}") does not prove the
    // card itself has an activated ability. Without another proof, the wording
    // stays unknown rather than passing or failing.
    if (
      (COMPANION_ACTIVATED_KEYWORD.test(printed) || /\bactivate only\b/i.test(printed)) &&
      ambiguous == null
    ) {
      ambiguous = printed;
    }
  }
  if (ambiguous != null) {
    return {
      status: 'unknown',
      reason: `cannot tell whether its wording "${ambiguous}" is an activated ability`,
    };
  }
  return { status: 'no' };
}

// Pure evaluator for the ten Commander-legal companions. It returns a status
// and detail; the caller keeps the ban, identity, count and outside-deck checks
// ahead of it. Unrecognised text and missing data stay unknown, never pass or
// fail.
export function companionCondition(card, deck, profile) {
  const condition = companionConditionText(card) ?? '';
  const quoted = `"${condition}"`;
  const key = condition.replace(/\s+/g, ' ').trim().replace(/\.$/, '').toLowerCase();
  const unknown = (reason) => ({
    status: 'unknown',
    detail: `${card.name}: cannot check its companion condition — ${quoted}; ${reason}`,
  });
  const fail = (reason) => ({
    status: 'fail',
    detail: `${card.name}: companion condition not met — ${quoted}; ${reason}`,
  });
  const pass = () => ({ status: 'pass', detail: `${card.name}: companion condition met — ${quoted}` });
  const nameList = (names) => [...new Set(names)].join(', ');

  const unresolved = deck.unknown ?? [];
  if (unresolved.length) {
    return unknown(`unresolved card(s) in the starting deck: ${unresolved.map((entry) => entry.name).join(', ')}`);
  }
  const entries = [...(deck.commanders ?? []), ...(deck.main ?? [])];
  const cards = entries.flatMap((entry) => Array.from({ length: entry.quantity }, () => entry.card));
  const isLand = (types) => types.has('land');
  const isPermanent = (types) => COMPANION_PERMANENT_TYPES.some((type) => types.has(type));

  if (key === 'your starting deck contains only cards with even mana values') {
    const missing = [];
    const odd = [];
    for (const entry of cards) {
      const value = companionManaValue(entry);
      if (value == null) missing.push(entry.name);
      else if (value % 2 !== 0) odd.push(entry.name);
    }
    if (missing.length) return unknown(`mana value is missing for ${nameList(missing)}`);
    if (odd.length) return fail(`odd mana value: ${nameList(odd)}`);
    return pass();
  }

  if (key === 'each creature card in your starting deck is a cat, elemental, nightmare, dinosaur, or beast card') {
    const missing = [];
    const offending = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (!types.has('creature')) continue;
      const everyType = companionHasEveryCreatureType(entry);
      if (everyType == null) {
        missing.push(entry.name);
        continue;
      }
      if (everyType) continue;
      const creatureTypes = companionCreatureTypes(entry);
      if (creatureTypes == null) {
        missing.push(entry.name);
        continue;
      }
      if (!creatureTypes.some((type) => COMPANION_CREATURE_TYPES.includes(type))) {
        offending.push(`${entry.name} (${creatureTypes.join(' ') || 'no creature type'})`);
      }
    }
    if (missing.length) return unknown(`card type is missing for ${nameList(missing)}`);
    if (offending.length) return fail(`creature type: ${nameList(offending)}`);
    return pass();
  }

  if (key === 'each permanent card in your starting deck has mana value 2 or less') {
    const missing = [];
    const offending = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (!isPermanent(types)) continue;
      const value = companionManaValue(entry);
      if (value == null) missing.push(entry.name);
      else if (value > 2) offending.push(`${entry.name} (mana value ${value})`);
    }
    if (missing.length) return unknown(`mana value is missing for ${nameList(missing)}`);
    if (offending.length) return fail(`permanent above mana value 2: ${nameList(offending)}`);
    return pass();
  }

  if (key === 'your starting deck contains only cards with odd mana values and land cards') {
    const missing = [];
    const even = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (isLand(types)) continue;
      const value = companionManaValue(entry);
      if (value == null) missing.push(entry.name);
      else if (value % 2 === 0) even.push(`${entry.name} (mana value ${value})`);
    }
    if (missing.length) return unknown(`card type or mana value is missing for ${nameList(missing)}`);
    if (even.length) return fail(`even mana value: ${nameList(even)}`);
    return pass();
  }

  if (key === 'each permanent card in your starting deck has an activated ability') {
    const missing = [];
    const unclassified = [];
    const offending = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (!isPermanent(types)) continue;
      const activated = companionHasActivatedAbility(entry);
      if (activated.status === 'unknown') {
        if (activated.reason === 'rules text is missing') missing.push(entry.name);
        else unclassified.push(`${entry.name} (${activated.reason})`);
      } else if (activated.status === 'no') {
        offending.push(entry.name);
      }
    }
    if (missing.length) return unknown(`rules text is missing for ${nameList(missing)}`);
    if (unclassified.length) return unknown(`cannot classify ${nameList(unclassified)}`);
    if (offending.length) return fail(`no activated ability: ${nameList(offending)}`);
    return pass();
  }

  if (key === 'each nonland card in your starting deck shares a card type') {
    const missing = [];
    const nonlands = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (!isLand(types)) nonlands.push({ name: entry.name, types });
    }
    if (missing.length) return unknown(`card type is missing for ${nameList(missing)}`);
    if (!nonlands.length) return pass();
    const shared = [...nonlands[0].types].filter((type) => nonlands.every((entry) => entry.types.has(type)));
    if (shared.length) return pass();
    const counts = new Map();
    for (const entry of nonlands) {
      for (const type of entry.types) counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    const [bestType] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null];
    const offending = nonlands.filter((entry) => !bestType || !entry.types.has(bestType)).map((entry) => entry.name);
    return fail(`no card type is shared by every nonland card: ${nameList(offending)}`);
  }

  if (key === 'your starting deck contains only cards with mana value 3 or greater and land cards') {
    const missing = [];
    const cheap = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (isLand(types)) continue;
      const value = companionManaValue(entry);
      if (value == null) missing.push(entry.name);
      else if (value < 3) cheap.push(`${entry.name} (mana value ${value})`);
    }
    if (missing.length) return unknown(`card type or mana value is missing for ${nameList(missing)}`);
    if (cheap.length) return fail(`mana value below 3: ${nameList(cheap)}`);
    return pass();
  }

  if (key === 'your starting deck contains at least twenty cards more than the minimum deck size') {
    const minimum = profile?.rules?.deck?.size?.min;
    if (minimum == null) return unknown('profile does not define a minimum deck size');
    const count = entries.reduce((total, entry) => total + entry.quantity, 0);
    const required = minimum + 20;
    if (count >= required) return pass();
    return fail(`starting deck has ${count} cards; it needs at least ${required}`);
  }

  if (key === 'no card in your starting deck has more than one of the same mana symbol in its mana cost') {
    const missing = [];
    const offending = [];
    for (const entry of cards) {
      const symbols = companionManaSymbols(entry);
      if (symbols == null) {
        missing.push(entry.name);
        continue;
      }
      const counts = new Map();
      for (const symbol of symbols) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      const repeated = [...counts.entries()].filter(([, count]) => count > 1);
      if (repeated.length) {
        offending.push(`${entry.name} (${repeated.map(([symbol, count]) => `${symbol} x${count}`).join(', ')})`);
      }
    }
    if (missing.length) return unknown(`mana cost is missing for ${nameList(missing)}`);
    if (offending.length) return fail(`repeated mana symbol: ${nameList(offending)}`);
    return pass();
  }

  if (key === 'each nonland card in your starting deck has a different name') {
    const missing = [];
    const names = [];
    for (const entry of cards) {
      const types = companionCardTypes(entry);
      if (types == null) {
        missing.push(entry.name);
        continue;
      }
      if (!isLand(types)) names.push(entry.name);
    }
    if (missing.length) return unknown(`card type is missing for ${nameList(missing)}`);
    const counts = new Map();
    for (const name of names) {
      const normalized = normalizeName(name);
      const existing = counts.get(normalized);
      if (existing) existing.quantity += 1;
      else counts.set(normalized, { name, quantity: 1 });
    }
    const duplicates = [...counts.values()].filter((entry) => entry.quantity > 1).map((entry) => entry.name);
    if (duplicates.length) return fail(`duplicate nonland name: ${nameList(duplicates)}`);
    return pass();
  }

  return {
    status: 'unknown',
    detail: `${card.name}: check its condition by hand — ${quoted}`,
  };
}

function checkCompanion(deck, profile) {
  const rule = profile.rules?.deck?.companion;
  const label = rule?.label ?? 'companion (outside the deck)';
  const companions = (deck.excluded ?? []).filter((entry) => entry.section === 'companion');
  const unknown = (deck.excludedUnknown ?? []).filter((entry) => entry.section === 'companion');
  if (!companions.length && !unknown.length) return null;
  if (!rule || rule.max == null) {
    return statusCheck('companion', label, 'unknown', 'profile does not define companion rules');
  }
  if (unknown.length) {
    return statusCheck('companion', label, 'unknown', `unresolved companion: ${unknown.map((entry) => entry.name).join(', ')}`);
  }
  const total = companions.reduce((sum, entry) => sum + entry.quantity, 0);
  if (total > rule.max) return statusCheck('companion', label, 'fail', `${total} companions; at most ${rule.max}`);
  const card = companions[0].card;
  const condition = companionConditionText(card);
  // Known text without the ability is a definite fail, so it comes before any unknown list.
  if (hasRulesText(card) && !condition) return statusCheck('companion', label, 'fail', `${card.name} has no Companion ability`);
  const legality = profile.rules?.deck?.legality;
  const bannedAsCompanion = legality?.curatedLists?.bannedAsCompanion;
  if (bannedAsCompanion == null) {
    return statusCheck('companion', label, 'unknown', `${card.name}: banned-as-companion list is unknown for this profile`);
  }
  if (bannedAsCompanion.some((name) => normalizeName(name) === normalizeName(card.name))) {
    return statusCheck('companion', label, 'fail', `${card.name} is banned as a companion`);
  }
  if (legality?.formatKey && card.legalities?.[legality.formatKey] === 'banned') {
    return statusCheck('companion', label, 'fail', `${card.name} is banned`);
  }
  if (rule.identity === 'commander') {
    const identity = new Set(deck.commanders.flatMap((entry) => entry.card.color_identity ?? []));
    const outside = (card.color_identity ?? []).filter((color) => !identity.has(color));
    if (deck.commanders.length && outside.length) {
      return statusCheck('companion', label, 'fail', `${card.name} is outside the commander identity (${outside.join('')})`);
    }
  }
  if (rule.mustBeOutsideDeck && [...deck.commanders, ...deck.main].some((entry) => entry.card === card)) {
    return statusCheck('companion', label, 'fail', `${card.name} is also in the 100`);
  }
  if (!hasRulesText(card)) {
    return statusCheck('companion', label, 'unknown', `rules text is missing for ${card.name}; companion condition cannot be checked`);
  }
  const result = companionCondition(card, deck, profile);
  return statusCheck('companion', label, result.status, result.detail);
}

function checkSideboard(deck, profile) {
  const rule = profile.rules?.deck?.sideboard;
  const allOutside = [...(deck.excluded ?? []), ...(deck.excludedUnknown ?? [])].filter(
    (entry) => entry.section !== 'companion',
  );
  if (!rule || !rule.mode) {
    if (!allOutside.length) return null;
    return statusCheck('sideboard', rule?.label ?? 'sideboard rules', 'unknown', 'profile does not define sideboard rules');
  }
  const label = rule.label ?? 'sideboard rules';
  if (rule.mode === 'ignored') {
    if (!allOutside.length) return null;
    const count = quantityOf(allOutside);
    return statusCheck(
      'sideboard',
      label,
      'pass',
      `${count} card(s) listed outside the deck and not counted in the 100`,
    );
  }
  if (rule.max == null) {
    return statusCheck('sideboard', label, 'unknown', 'profile does not define a sideboard maximum');
  }
  const count = quantityOf(entriesFor(deck, ['sideboard'])) + quantityOf(unknownEntriesFor(deck, ['sideboard']));
  if (count > rule.max) {
    return statusCheck('sideboard', label, 'fail', `${count} sideboard card(s); at most ${rule.max}`);
  }
  return statusCheck('sideboard', label, 'pass', `${count} sideboard card(s); at most ${rule.max}`);
}

// Build-request card limits. They reuse search's filters, so a printed date is
// the card's first release and a rarity passes when any printing has it.
// Supplied basics are exempt from every limit. Nonbasic lands are covered by the
// name and printed-date limits; mana-value, type and rarity limits stay nonland.
// Missing printing data never passes: the card is excluded and counted.
const REQUEST_LIMIT_KEYS = Object.freeze([
  'name', 'minManaValue', 'maxManaValue', 'manaValues', 'printedBefore', 'printedAfter',
  'excludeTypes', 'onlyTypes', 'rarities',
]);

export function activeRequestLimits(limits = {}) {
  return REQUEST_LIMIT_KEYS.filter((key) => {
    const value = limits[key];
    return value != null && (!Array.isArray(value) || value.length > 0);
  });
}

// The same syntax as `search --name`: a bare value is a case-insensitive prefix,
// and /pattern/ or /pattern/i is a regular expression. Both call
// parseNameLimit from format-profile.mjs so they cannot drift apart.
const nameLimitCache = new Map();
function parsedNameLimit(value) {
  if (nameLimitCache.has(value)) return nameLimitCache.get(value);
  const parsed = parseNameLimit(value);
  nameLimitCache.set(value, parsed);
  return parsed;
}

function requestNameFailure(card, limits) {
  if (limits.name == null) return null;
  if (typeof card.name !== 'string' || !card.name.trim()) return { code: 'name-unknown', reason: 'card name is unknown under a name limit' };
  const parsed = parsedNameLimit(limits.name);
  if (parsed.prefix != null) {
    if (!card.name.toLowerCase().startsWith(parsed.prefix.toLowerCase())) {
      return { code: 'name', reason: `name "${card.name}" does not start with ${parsed.prefix}` };
    }
    return null;
  }
  if (!parsed.pattern.test(card.name)) {
    return { code: 'name', reason: `name "${card.name}" does not match ${parsed.source}` };
  }
  return null;
}

function requestLimitReason(card, limits, { land = false } = {}) {
  const nameFailure = requestNameFailure(card, limits);
  if (nameFailure) return nameFailure;
  if (!land && limits.minManaValue != null) {
    if (typeof card.cmc !== 'number' || !Number.isFinite(card.cmc)) return { code: 'mana-value-unknown', reason: 'mana value is unknown under a minimum' };
    if (card.cmc < limits.minManaValue) return { code: 'mana-value', reason: `mana value ${card.cmc} is below ${limits.minManaValue}` };
  }
  if (!land && limits.maxManaValue != null) {
    if (typeof card.cmc !== 'number' || !Number.isFinite(card.cmc)) return { code: 'mana-value-unknown', reason: 'mana value is unknown under a hard cap' };
    if (card.cmc > limits.maxManaValue) return { code: 'mana-value', reason: `mana value ${card.cmc} exceeds ${limits.maxManaValue}` };
  }
  if (!land && Array.isArray(limits.manaValues) && limits.manaValues.length) {
    if (typeof card.cmc !== 'number' || !Number.isFinite(card.cmc)) {
      return { code: 'mana-value-unknown', reason: 'mana value is unknown under an allowed-mana-value limit' };
    }
    if (!limits.manaValues.some((value) => matchCard(card, { mv: value }).matched)) {
      return { code: 'mana-value', reason: `mana value ${card.cmc} is not one of ${limits.manaValues.join(', ')}` };
    }
  }
  if (limits.printedBefore != null || limits.printedAfter != null) {
    const released = typeof card.first_released === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(card.first_released) ? card.first_released : null;
    if (released == null) return { code: 'release-unknown', reason: 'first release date is unknown under a printed-date limit' };
    if (limits.printedBefore != null && !(released < limits.printedBefore)) {
      return { code: 'printed-before', reason: `first released ${released}, not before ${limits.printedBefore}` };
    }
    if (limits.printedAfter != null && !(released > limits.printedAfter)) {
      return { code: 'printed-after', reason: `first released ${released}, not after ${limits.printedAfter}` };
    }
  }
  if (!land && Array.isArray(limits.excludeTypes) && limits.excludeTypes.length) {
    if (typeof card.type_line !== 'string' || !card.type_line.trim()) {
      return { code: 'type-unknown', reason: 'type line is unknown under a type limit' };
    }
    if (!matchCard(card, { notTypes: limits.excludeTypes }).matched) {
      return { code: 'type-excluded', reason: `type "${card.type_line}" contains ${limits.excludeTypes.join(' or ')}` };
    }
  }
  if (!land && Array.isArray(limits.onlyTypes) && limits.onlyTypes.length) {
    if (typeof card.type_line !== 'string' || !card.type_line.trim()) {
      return { code: 'type-unknown', reason: 'type line is unknown under a type limit' };
    }
    if (!limits.onlyTypes.some((type) => matchCard(card, { type }).matched)) {
      return { code: 'type-not-allowed', reason: `type "${card.type_line}" is not one of ${limits.onlyTypes.join(', ')}` };
    }
  }
  if (!land && Array.isArray(limits.rarities) && limits.rarities.length) {
    if (!Array.isArray(card.rarities) || !card.rarities.length) {
      return { code: 'rarity-unknown', reason: 'printing rarity is unknown under a rarity limit' };
    }
    if (!limits.rarities.some((rarity) => matchCard(card, { rarity }).matched)) {
      return { code: 'rarity-not-allowed', reason: `printings are ${card.rarities.join(', ')}, none of ${limits.rarities.join(', ')}` };
    }
  }
  return null;
}

// Returns the first failing request limit, or null when the card passes.
// Supplied basics are exempt. A nonbasic land is checked by name and printed
// date but not by the nonland mana-value, type or rarity limits. Commanders are
// exempt from every request limit; the caller knows the entry's section and
// passes `commander`, because the card alone does not say it.
export function requestLimitFailure(card, limits = {}, { commander = false } = {}) {
  if (!card || commander || isSuppliedBasic(card)) return null;
  return requestLimitReason(card, limits, { land: isLand(card) });
}

function checkRequestLimits(deck, profile) {
  const limits = profile.request;
  if (limits == null) return null;
  // Keep the sections apart: a commander is exempt, but the same card in the 99
  // is not, and the report can name exactly which commander(s) were exempt.
  const commanderEntries = aggregate(entriesFor(deck, ['commanders']));
  const entries = aggregate(entriesFor(deck, ['main']));
  const unknownCards = unknownEntriesFor(deck, ['commanders', 'main']);
  const known = activeRequestLimits(limits);
  const failures = [];
  const unknowns = [];
  for (const entry of entries) {
    const failure = requestLimitFailure(entry.card, limits);
    if (!failure) continue;
    const line = `${entry.card.name} x${entry.quantity}: ${failure.reason}`;
    if (['mana-value-unknown', 'release-unknown', 'type-unknown', 'rarity-unknown', 'name-unknown'].includes(failure.code)) unknowns.push(line);
    else failures.push(line);
  }
  if (quantityOf(unknownCards) > 0) unknowns.push(`${quantityOf(unknownCards)} unresolved card(s) cannot be checked`);
  const exempt = commanderEntries.length
    ? `; ${commanderEntries.length === 1 ? 'commander' : 'commanders'} ${commanderEntries.map((entry) => entry.card.name).join(', ')} exempt`
    : '';
  const label = `request limits (${known.join(', ')})`;
  if (failures.length) return statusCheck('request_limits', label, 'fail', failures.join('; ') + exempt);
  if (unknowns.length) return statusCheck('request_limits', label, 'unknown', unknowns.join('; ') + exempt);
  return statusCheck('request_limits', label, 'pass', `every card in the 99 passes; supplied basics are exempt; mana-value, type and rarity limits cover only nonlands; rarity matches any printing${exempt}`);
}

// One evaluator for every profile. A profile field that is absent produces an
// unknown check for that rule; it never becomes a passing default. The optional
// `cards` catalog lets a legality failure name the playable card an art-series
// print pictures (#939); without it every other check and detail is unchanged.
export function validateDeck(deck, profile = COMMANDER_PROFILE, { cards = null } = {}) {
  // Compile any supplied profile at this public boundary. Built-ins are already
  // compiled; everything else is re-verified so a forged or mutated hash cannot
  // slip through and a raw object is pinned before its fields are trusted.
  let selected;
  if (typeof profile === 'string') selected = getFormatProfile(profile);
  else if (profile === COMMANDER_PROFILE || profile === MODERN_PROFILE) selected = profile;
  else selected = compileFormatProfile(profile);
  const checks = [
    checkCardNames(deck, selected),
    checkRulesText(deck),
    checkTotal(deck, selected),
    checkCopies(deck, selected),
    checkColorIdentity(deck, selected),
    checkBanned(deck, selected),
    checkLegal(deck, selected, cards),
    checkCommander(deck, selected),
    checkPartner(deck, selected),
    checkCompanion(deck, selected),
    checkSideboard(deck, selected),
    checkRequestLimits(deck, selected),
  ].filter(Boolean);
  return {
    checks,
    failed: checks.filter((entry) => entry.status === 'fail').length,
    unknown: checks.filter((entry) => entry.status === 'unknown').length,
    profile: formatProfileIdentity(selected),
  };
}

// The validate command's process status follows its report: zero only when every
// check it printed passed. A failure or an unknown, including the pool check,
// makes the run non-zero so a script cannot accept a deck the user cannot assemble
// (#915). Checks always carry one of those three statuses.
export function validationExitCode(validations, poolValidation = null) {
  const checks = [];
  for (const validation of validations) checks.push(...(validation.checks ?? []));
  if (poolValidation?.check) checks.push(poolValidation.check);
  return checks.some((check) => check.status !== 'pass') ? 1 : 0;
}

// A format with a bounded sideboard needs its sideboard copies from the same
// pool as the main deck (#956). Commander's ignored sideboard keeps its
// informational role: it is not demand and stays out of this check.
export function validatePool(decks, pool, { sideboard = false } = {}) {
  const poolCards = new Map();
  for (const entry of pool.matched) {
    poolCards.set(entry.card.oracle_id ?? entry.card.name, entry.quantity);
  }
  const use = new Map();
  const basics = new Map();
  let unknownCards = 0;
  for (const deck of decks) {
    unknownCards += deck.unknown.reduce((total, entry) => total + entry.quantity, 0);
    const sideboardEntries = sideboard ? (deck.excluded ?? []).filter((entry) => entry.section === 'sideboard') : [];
    if (sideboard) {
      unknownCards += (deck.excludedUnknown ?? [])
        .filter((entry) => entry.section === 'sideboard')
        .reduce((total, entry) => total + entry.quantity, 0);
    }
    for (const entry of [...deck.commanders, ...deck.main, ...sideboardEntries]) {
      if (isSuppliedBasic(entry.card)) {
        const name = entry.card.name;
        const key = entry.card.oracle_id ?? name;
        const allocation = allocateOwned(entry.quantity, poolCards.get(key) ?? 0);
        poolCards.set(key, (poolCards.get(key) ?? 0) - allocation.owned);
        const prior = basics.get(name) ?? { owned: 0, toSupply: 0 };
        prior.owned += allocation.owned;
        prior.toSupply += allocation.toSupply;
        basics.set(name, prior);
        continue;
      }
      const key = entry.card.oracle_id ?? entry.card.name;
      const existing = use.get(key);
      if (existing) existing.quantity += entry.quantity;
      else use.set(key, { name: entry.card.name, card: entry.card, quantity: entry.quantity });
    }
  }
  const shortfalls = [];
  for (const entry of use.values()) {
    const available = poolCards.get(entry.card.oracle_id ?? entry.card.name) ?? 0;
    if (entry.quantity > available) {
      shortfalls.push({
        name: entry.name,
        needed: entry.quantity,
        available,
        short: entry.quantity - available,
      });
    }
  }
  const basicsToSupply = [...basics.entries()]
    .filter(([, counts]) => counts.toSupply > 0)
    .map(([name, counts]) => ({ name, quantity: counts.toSupply }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const poolUnknown = pool.unmatched.length;
  let status = 'pass';
  let detail = 'all non-supplied needs fit the pool';
  if (shortfalls.length) {
    status = 'fail';
    detail = shortfalls
      .map((entry) => `${entry.name}: need ${entry.needed}, pool ${entry.available} (short ${entry.short})`)
      .join('; ');
  } else if (unknownCards > 0 || poolUnknown > 0) {
    status = 'unknown';
    detail = `${unknownCards} unresolved deck card(s), ${poolUnknown} unresolved pool name(s)`;
  }
  if (basics.size) detail += `; basics: ${[...basics].map(([name, counts]) => `${name} owned ${counts.owned}, to supply ${counts.toSupply}`).join(', ')}`;
  return {
    check: statusCheck('pool', 'pool has enough copies for exclusive allocation', status, detail),
    shortfalls,
    basicsToSupply,
    poolUnmatched: pool.unmatched,
    unknownCards,
  };
}
