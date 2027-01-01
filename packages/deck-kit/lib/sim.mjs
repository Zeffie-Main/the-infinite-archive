import { cardColors } from './data.mjs';
import { LAIR_TEXT, manaColors } from './mana-sources.mjs';
import { classifyLand, classifyRamp, rampRole } from './roles.mjs';
import { COMMANDER_PROFILE, isCommanderProfile, naturalDrawsOnTurn, resolvePlayProfile } from './format-profile.mjs';
import { isBasicLand, isLand, round, WUBRG } from './util.mjs';
import { CREATURE_TYPE_VOCABULARY, KNOWN_SUBTYPE_VOCABULARY, readSubtypeName, typeLineSubtypeNames } from './creature-types.mjs';

// #367: below this many games a card's opening-hand split is too small to describe.
export const OPENING_CARD_MIN_GAMES = 30;
const OPENING_CARD_CAVEAT = 'descriptive correlation from the goldfish test; not causal and not a strength ranking';

// mulberry32: small, seedable PRNG so a reported seed reproduces the same games.
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Seed for one game. Game 0 keeps the reported run seed, and later games mix it
// with the game index, so every sim mode starts game i from the same random
// draws and two decks under `sim --vs` pair up (common random numbers).
export function simulationGameSeed(seed, game) {
  return game === 0 ? seed >>> 0 : (seed ^ Math.imul(game, 0x9e3779b9)) >>> 0;
}

export function shuffle(array, rng) {
  for (let index = array.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [array[index], array[swap]] = [array[swap], array[index]];
  }
  return array;
}

export function parseManaCost(manaCost) {
  if (manaCost == null) return null;
  // A joined display field describes different choices, not one payable cost.
  if (String(manaCost).includes('//')) return null;
  const symbols = String(manaCost).match(/\{[^}]+\}/g);
  if (!symbols?.length) return null;
  const cost = { generic: 0, hard: [], hybrids: [] };
  for (const symbol of symbols) {
    const body = symbol.slice(1, -1).toUpperCase();
    if (/^\d+$/.test(body)) cost.generic += Number.parseInt(body, 10);
    else if (body === 'X') continue; // X is 0 for this goldfish.
    else if (body === 'C') cost.hard.push('C');
    else if (body === 'S') cost.hard.push('S'); // Snow is not generic; keep it unpayable and unknown.
    else if (body.includes('/')) {
      const parts = body.split('/');
      if (parts.includes('C')) { cost.hard.push(body); continue; } // Colourless hybrids are unsupported, not generic or one colour.
      const colours = parts.filter((part) => WUBRG.includes(part));
      const genericPart = parts.find((part) => /^\d+$/.test(part));
      if (colours.length) cost.hybrids.push({ colours, generic: genericPart ? Number.parseInt(genericPart, 10) : 0 });
      else cost.generic += genericPart ? Number.parseInt(genericPart, 10) : 1;
    } else if (WUBRG.includes(body)) cost.hard.push(body);
    else cost.generic += 1;
  }
  return cost;
}

const infoCache = new WeakMap();

// Closed, source-reviewed family; matching identity alone cannot override changed card facts.
const CHECKLAND_TYPES = new Map([
  ['9516c4c1-d72d-434f-97e1-6a862434a169', ['Mountain', 'Forest']],
  ['027dd013-baa7-4111-b3c9-f4d1414e9c45', ['Plains', 'Island']],
  ['6a6c5e17-6465-4a1f-9d63-8a3ce2edc522', ['Island', 'Mountain']],
  ['d7faa3c8-46cf-46b2-bfa4-89000307cf18', ['Mountain', 'Plains']],
  ['fb5a3403-7f0b-406c-8c4f-d693be010ca6', ['Forest', 'Island']],
  ['402ec768-76fb-474e-ae74-babc90d833c4', ['Forest', 'Plains']],
  ['c9fe1383-1331-4a58-a45a-3320250221a9', ['Swamp', 'Forest']],
  ['819fc966-434e-470f-91e9-a38df974ad17', ['Island', 'Swamp']],
  ['7e5d9efe-48a9-434b-bb09-056e0e09cc9a', ['Plains', 'Swamp']],
  ['63398c02-6fb1-481d-9d9f-81063532fbc0', ['Swamp', 'Mountain']],
]);
const LAND_TYPE_COLORS = { Plains: 'W', Island: 'U', Swamp: 'B', Mountain: 'R', Forest: 'G' };

// Only the complete tap-and-sacrifice search shape is modelled; other abilities stay unknown.
function twoTypeFetch(card) {
  if (card.type_line !== 'Land' || card.faces?.length) return null;
  const match = String(card.oracle_text ?? '').match(/^(?:(\{\d+\}), )?\{T\}, (?:Pay \d+ life, )?Sacrifice this land: Search your library for an? (Plains|Island|Swamp|Mountain|Forest) or (Plains|Island|Swamp|Mountain|Forest) card, put it onto the battlefield( tapped)?, then shuffle\.$/i);
  return match ? { cost: match[1] ? Number(match[1].slice(1, -1)) : 0, types: match.slice(2, 4).map(type => type.toLowerCase()), tapped: Boolean(match[4]) } : null;
}

function fetchTarget(card, fetch) {
  if (!isLand(card) || card.faces?.length || String(card.type_line).includes('//')) return false;
  const types = String(card.type_line).split('—')[1]?.trim().toLowerCase().split(/\s+/) ?? [];
  return fetch.types.some(type => types.includes(type));
}

function knownChecklandTypes(card) {
  const types = CHECKLAND_TYPES.get(card.oracle_id);
  if (!types || card.type_line !== 'Land' || (card.faces?.length ?? 0)) return null;
  const [a, b] = types, article = type => type === 'Island' ? 'an' : 'a';
  const text = `This land enters tapped unless you control ${article(a)} ${a} or ${article(b)} ${b}.\n{T}: Add {${LAND_TYPE_COLORS[a]}} or {${LAND_TYPE_COLORS[b]}}.`;
  return card.oracle_text === text ? types : null;
}

// Source-reviewed single card (#16): the exact text keeps a changed card on the old approximation.
const FABLED_PASSAGE_ID = '0c85b8f7-0bd0-4680-9ec5-d4b110460a54';
const FABLED_PASSAGE_TEXT = '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle. Then if you control four or more lands, untap that land.';

// Reviewed optional paid-search land (#106): exact facts keep a changed card on the old fallback.
const PAID_SEARCH_LANDS = new Map([
  ['619173f4-0403-49cd-9659-2fedd5028a90', {
    name: 'Shire Terrace',
    text: '{T}: Add {C}.\n{1}, {T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
  }],
]);

function paidSearchFor(card) {
  const entry = PAID_SEARCH_LANDS.get(card.oracle_id);
  if (!entry || card.type_line !== 'Land' || (card.faces?.length ?? 0) || card.oracle_text !== entry.text) return null;
  return entry;
}

const BOUNCE_LAND_TEXT = /^This land enters tapped\.\nWhen this land enters, return a land you control to its owner's hand\.\n\{T\}: Add \{([WUBRGC])\}\{([WUBRGC])\}\.$/;


// Exact reviewed texts keep changed or unknown lands on the existing fallback.
const RESTRICTED_LANDS = new Map([
  [
    "79ba18fd-f184-43c1-86df-56ee18ce806c",
    [
      "Secluded Courtyard",
      "As this land enters, choose a creature type.\n{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a creature spell of the chosen type or activate an ability of a creature source of the chosen type."
    ]
  ],
  [
    "584b15f2-6ae9-413a-8b8d-9244dbea4878",
    [
      "Unclaimed Territory",
      "As this land enters, choose a creature type.\n{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a creature spell of the chosen type."
    ]
  ],
  [
    "e3eb6f90-ccfc-41e7-bff6-0b378226bc7e",
    [
      "Abundant Countryside",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a creature spell.\n{6}, {T}: Create a 1/1 colorless Shapeshifter creature token with changeling. (It's every creature type.)"
    ]
  ],
  [
    "541744d9-449d-420a-a5a1-2fffba18450f",
    [
      "Primal Beyond",
      "As this land enters, you may reveal an Elemental card from your hand. If you don't, this land enters tapped.\n{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast an Elemental spell or activate an ability of an Elemental."
    ]
  ],
  [
    "0baabe39-72ae-47bd-a095-cbf7eb8a6361",
    [
      "Ancient Ziggurat",
      "{T}: Add one mana of any color. Spend this mana only to cast a creature spell."
    ]
  ],
  [
    "acc9c16a-5e72-43bd-87e1-56a16aa892f5",
    [
      "Haven of the Spirit Dragon",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a Dragon creature spell.\n{2}, {T}, Sacrifice this land: Return target Dragon creature card or Ugin planeswalker card from your graveyard to your hand."
    ]
  ],
  [
    "9c58d241-4d9f-4b46-b8ee-f4587f9acfd6",
    [
      "Plaza of Heroes",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a legendary spell.\n{T}: Add one mana of any color among legendary permanents you control.\n{3}, {T}, Exile this land: Target legendary creature gains hexproof and indestructible until end of turn."
    ]
  ],
  [
    "c5fc8e7c-a87e-4586-a13c-d30e0a3aafbf",
    [
      "Avengers Tower",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a Hero spell or to activate an ability of a Hero source.\n{4}, {T}: Look at the top three cards of your library. You may reveal a Hero card from among them and put it into your hand. Put the rest on the bottom of your library in any order."
    ]
  ],
  [
    "cd2888aa-71f3-47ee-ba33-7bb95d5bc836",
    [
      "Villainous Hideout",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a Villain spell or to activate an ability of a Villain source.\n{3}, {T}: Target Villain you control connives. Activate only as a sorcery. (Draw a card, then discard a card. If you discarded a nonland card, put a +1/+1 counter on that creature.)"
    ]
  ],
  [
    "eb002bbc-08df-4bf0-bea3-46494ad261b6",
    [
      "Turtle Lair",
      "{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a Ninja or Turtle spell.\n{3}, {T}: Target Ninja or Turtle can't be blocked this turn."
    ]
  ],
  [
    "26e4b49e-77e7-41d9-94c5-924669a82591",
    [
      "Gallifrey Council Chamber",
      "When Gallifrey Council Chamber enters, surveil 1. (Look at the top card of your library. You may put that card into your graveyard.)\n{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast a Time Lord or Alien spell or activate an ability of a Time Lord or Alien."
    ]
  ]
]);

const DEPENDENT_LANDS = new Map([
  [
    "67f43ac6-2a58-4b53-b5d7-0330e2a252e2",
    [
      "Reflecting Pool",
      "{T}: Add one mana of any type that a land you control could produce."
    ]
  ],
  [
    "8da29533-f389-4bc2-ab9b-b469f893a362",
    [
      "Cactus Preserve",
      "This land enters tapped.\n{T}: Add one mana of any type that a land you control could produce.\n{3}: Until end of turn, this land becomes an X/X green Plant creature with reach, where X is the greatest mana value among your commanders. It's still a land."
    ]
  ],
  [
    "4306938b-c0db-4e63-a4fb-61628e5ff41f",
    [
      "Gond Gate",
      "Gates you control enter untapped.\n{T}: Add {C}.\n{T}: Add one mana of any color that a Gate you control could produce."
    ]
  ],
  [
    "5ff1d6d8-8cea-4a25-90d9-b575f4c99bc8",
    [
      "Plaza of Harmony",
      "When this land enters, if you control two or more Gates, you gain 3 life.\n{T}: Add {C}.\n{T}: Add one mana of any type that a Gate you control could produce."
    ]
  ],
  [
    "3437d504-bf62-4c27-b15f-f6330182ff7e",
    [
      "The World Tree",
      "This land enters tapped.\n{T}: Add {G}.\nAs long as you control six or more lands, lands you control have \"{T}: Add one mana of any color.\"\n{W}{W}{U}{U}{B}{B}{R}{R}{G}{G}, {T}, Sacrifice this land: Search your library for any number of God cards, put them onto the battlefield, then shuffle."
    ]
  ]
]);
DEPENDENT_LANDS.set("fa6d05a1-3df4-4751-b1a0-8d9693faec73", ["Tainted Wood", "{T}: Add {C}.\n{T}: Add {B} or {G}. Activate only if you control a Swamp."]);
DEPENDENT_LANDS.set("439de49b-1091-4688-9ffb-80a025df31c2", ["Tainted Field", "{T}: Add {C}.\n{T}: Add {W} or {B}. Activate only if you control a Swamp."]);
DEPENDENT_LANDS.set("b2bae7fc-0668-4b34-9cd6-0d80aea52275", ["Tainted Peak", "{T}: Add {C}.\n{T}: Add {B} or {R}. Activate only if you control a Swamp."]);
DEPENDENT_LANDS.set("0222414f-98b5-458a-a0fd-831a66cd8b07", ["Tainted Isle", "{T}: Add {C}.\n{T}: Add {U} or {B}. Activate only if you control a Swamp."]);


function onlyRestrictedMana(card) {
  if (!isLand(card)) return false;
  const adds = String(card.oracle_text ?? '').split('\n').filter((line) => /\badd\b/i.test(line));
  return adds.length > 0 && adds.every((line) => /spend this mana only/i.test(line));
}

export function infoOf(card) {
  const cached = infoCache.get(card);
  if (cached) return cached;
  const land = isLand(card);
  const cmc = typeof card.cmc === 'number' ? card.cmc : null;
  // A supported board assumption projects a reduced generic cost onto a copy of the
  // card; the printed mana value and the original card facts stay unchanged.
  const cost = card.costOverride ?? parseManaCost(card.mana_cost);
  const uncastable = !land && (!cost || cmc == null);
  const text = card.oracle_text ?? '';
  const isRamp = !uncastable && !land && classifyRamp(card).isRamp;
  const isLandRamp =
    Boolean(card.type_line) &&
    /\bsearch your library for[^.]*\b(?:land|forest|island|swamp|mountain|plains)\b/i.test(text) &&
    /\bonto the battlefield\b/i.test(text);
  const mana = manaColors(card);
  const noAddLine = !/\badd\b/i.test(text);
  const producedColorless = mana.colorless || (noAddLine && !mana.reviewed && card.produced_mana?.includes('C'));
  const dependentLand = land && !(card.faces?.length) && DEPENDENT_LANDS.get(card.oracle_id)?.[1] === text ? DEPENDENT_LANDS.get(card.oracle_id)[0] : null;
  const restrictedLand = land && !(card.faces?.length) && RESTRICTED_LANDS.get(card.oracle_id)?.[1] === text ? RESTRICTED_LANDS.get(card.oracle_id)[0] : null;
  // A land whose every Add ability is limited by "Spend this mana only" supplies nothing the simulator can spend.
  const produced = onlyRestrictedMana(card) && !restrictedLand && !dependentLand ? [] : [...mana.colors,
    ...(producedColorless ? ['C'] : []),
    ...(!mana.colors.size && !producedColorless && card.produced_mana?.length ? ['generic'] : [])];
  const info = {
    card,
    name: card.name ?? 'unknown',
    land,
    landClass: twoTypeFetch(card) ? 'fetch' : classifyLand(card),
    twoTypeFetch: land ? twoTypeFetch(card) : null,
    paidSearch: land ? paidSearchFor(card) : null,
    checklandTypes: knownChecklandTypes(card),
    dependentLand,
    restrictedLand,
    // Explicit or no-Add produced_mana {C} stays colourless; other sources with no unaided colour pay only generic mana (#206).
    produced,
    bounceMana: land ? card.oracle_text?.match(BOUNCE_LAND_TEXT)?.slice(1) ?? null : null,
    lair: land && LAIR_TEXT.test(card.oracle_text ?? ''),
    isBasic: isBasicLand(card),
    cmc,
    cost,
    uncastable,
    isRamp,
    isLandRamp,
    isRock: Boolean(card.type_line) && !/\b(?:Instant|Sorcery)\b/i.test(card.type_line) && !isLandRamp,
  };
  infoCache.set(card, info);
  return info;
}

// Match as many mandatory pips as possible. A flexible source can move to a
// different pip, but it cannot satisfy two at once.
function missingPips(sources, info) {
  const colours = sources.map(source => source.colours);
  const assigned = [];
  const assign = (pip, seen) => {
    for (let i = 0; i < colours.length; i++) {
      if (seen.has(i) || !pip.some(colour => colours[i].includes(colour))) continue;
      seen.add(i);
      if (!assigned[i] || assign(assigned[i], seen)) {
        assigned[i] = pip;
        return true;
      }
    }
    return false;
  };
  let missing = 0;
  for (const colour of info.cost.hard) if (!assign([colour], new Set())) missing++;
  for (const hybrid of info.cost.hybrids) if (!hybrid.generic && !assign(hybrid.colours, new Set())) missing++;
  return missing;
}

export function payCost(sources, cost, spell = null) {
  if (!cost) return null;
  const conditional = sources.some(source => source.restrictedLand || source.dependentLand || source.worldTree);
  if (conditional) {
    sources = sources.map(source => resolveRestrictedSource(source, spell))
      .sort((a, b) => Number(Boolean(a.restrictedLand || a.dependentLand || a.worldTree)) - Number(Boolean(b.restrictedLand || b.dependentLand || b.worldTree)));
  }
  const pips = [...cost.hard.map((colour) => ({ colours: [colour], generic: 0 })), ...cost.hybrids];
  const used = new Set();
  // Backtrack over every coloured pip; a {2/W}-style hybrid may fall back to its generic part.
  const assign = (index, generic) => {
    if (index === pips.length) {
      const remaining = sources.filter((_, source) => !used.has(source));
      if ((conditional ? remaining.filter(source => source.colours.length).length : remaining.length) < generic) return null;
      // Spend the least flexible sources on generic costs first, keeping coloured sources for later spells.
      remaining.sort((a, b) => conditional ? Number(!a.colours.length) - Number(!b.colours.length) || Number(Boolean(a.restrictedLand || a.dependentLand || a.worldTree)) - Number(Boolean(b.restrictedLand || b.dependentLand || b.worldTree)) || a.colours.length - b.colours.length : a.colours.length - b.colours.length);
      return remaining.slice(generic);
    }
    for (let source = 0; source < sources.length; source += 1) {
      if (used.has(source) || !pips[index].colours.some((colour) => sources[source].colours.includes(colour))) continue;
      used.add(source);
      const paid = assign(index + 1, generic);
      if (paid) return paid;
      used.delete(source);
    }
    return pips[index].generic > 0 ? assign(index + 1, generic + pips[index].generic) : null;
  };
  return assign(0, cost.generic);
}

export function handFeatures(hand, size = hand.length, isRampCard = (info) => info.isRamp) {
  const landCards = hand.filter((card) => infoOf(card).land);
  const sources = landCards.map((card) => ({ colours: infoOf(card).produced }));
  const cheapRamp = hand.some((card) => {
    const info = infoOf(card);
    return isRampCard(info) && (info.isLandRamp || info.isRock) && info.cmc != null && info.cmc <= 2 && info.cost && payCost(sources, info.cost) != null;
  });
  return { size, lands: landCards.length, cheapRamp };
}

function keepHand(hand, isRampCard = (info) => info.isRamp) {
  const { lands, cheapRamp } = handFeatures(hand, hand.length, isRampCard);
  return (lands >= 3 && lands <= 5) || (lands === 2 && cheapRamp);
}

// Non-Commander profiles have no keep rule of their own here, so they use the
// generic land-count keep: the same 3-5 land range without the Commander
// two-land-plus-cheap-ramp exception.
function genericKeepHand(hand) {
  const { lands } = handFeatures(hand, hand.length);
  return lands >= 3 && lands <= 5;
}

function bottomCards(hand, count) {
  const kept = [...hand];
  const removed = [];
  for (let index = 0; index < count; index += 1) {
    const lands = kept.filter((card) => infoOf(card).land).length;
    let picked = -1;
    if (lands > 5) {
      picked = kept.findIndex((card) => infoOf(card).land);
    } else {
      for (let card = 0; card < kept.length; card += 1) {
        const info = infoOf(kept[card]);
        if (info.land) continue;
        if (picked < 0 || (info.cmc ?? 99) > (infoOf(kept[picked]).cmc ?? 99)) picked = card;
      }
      if (picked < 0) picked = kept.findIndex((card) => infoOf(card).land);
    }
    if (picked < 0) break;
    removed.push(kept.splice(picked, 1)[0]);
  }
  return { kept, removed };
}

// London mulligan: the profile's free mulligans bottom nothing, then bottom one
// more card each time. The stop at a five-card hand is a keep-policy heuristic,
// not a rule; it is kept for every format, including Modern.
export function openingHand(cards, rng, keep = (hand) => keepHand(hand), { startingHandSize = 7, freeMulligans = 1, minHandSize = 5 } = {}) {
  if (!Array.isArray(cards)) throw new TypeError('cards must be an array');
  if (!Number.isSafeInteger(startingHandSize) || startingHandSize < 1 || startingHandSize > 20) {
    throw new RangeError('startingHandSize must be an integer from 1 to 20');
  }
  if (!Number.isSafeInteger(freeMulligans) || freeMulligans < 0 || freeMulligans > 20) {
    throw new RangeError('freeMulligans must be an integer from 0 to 20');
  }
  if (!Number.isSafeInteger(minHandSize) || minHandSize < 1 || minHandSize > 20) {
    throw new RangeError('minHandSize must be an integer from 1 to 20');
  }
  if (cards.length < startingHandSize) {
    throw new RangeError(`the library needs at least ${startingHandSize} cards for an opening hand; it has ${cards.length}`);
  }
  const stopSize = Math.min(minHandSize, startingHandSize);
  const maxMulligans = freeMulligans + (startingHandSize - stopSize);
  const library = shuffle([...cards], rng);
  let hand = library.splice(0, Math.min(startingHandSize, library.length));
  let mulligans = 0;
  const bottoms = [];
  while (mulligans < maxMulligans && !keep(hand, mulligans)) {
    mulligans += 1;
    library.push(...hand);
    shuffle(library, rng);
    hand = library.splice(0, Math.min(startingHandSize, library.length));
    const bottom = Math.min(Math.max(0, mulligans - freeMulligans), Math.max(0, hand.length - 1));
    bottoms.push(bottom);
    if (bottom > 0) {
      const result = bottomCards(hand, bottom);
      hand = result.kept;
      library.unshift(...result.removed); // draws pop() the top (end), so the bottom is the start
    }
  }
  return { hand, library, mulligans, bottoms, handSize: hand.length };
}

function neededColours(hand) {
  const colours = new Set();
  for (const card of hand) {
    const info = infoOf(card);
    if (!info.cost) continue;
    for (const colour of info.cost.hard) colours.add(colour);
    for (const hybrid of info.cost.hybrids) for (const colour of hybrid.colours) colours.add(colour);
  }
  return colours;
}

function takeBasic(library, needed) {
  const basics = [];
  for (let index = 0; index < library.length; index += 1) {
    const info = infoOf(library[index]);
    if (info.isBasic) basics.push({ index, info });
  }
  const pick = basics.find(({ info }) => info.produced.some((colour) => needed.has(colour))) ?? basics[0];
  return pick ? library.splice(pick.index, 1)[0] : null;
}

export function landEntersTapped(card, turn, battlefield = []) {
  const info = infoOf(card);
  if (info.checklandTypes) {
    return !battlefield.some(entry => {
      const existing = entry.card;
      if (!isLand(existing) || (existing.faces?.length ?? 0) > 1 || String(existing.type_line).includes('//')) return false;
      const subtypes = String(existing.type_line).split('—')[1]?.trim().split(/\s+/) ?? [];
      return info.checklandTypes.some(type => subtypes.includes(type));
    });
  }
  // The fetched basic replaces the Passage, so it is the fourth land when three are already down.
  if (card.oracle_id === FABLED_PASSAGE_ID && card.oracle_text === FABLED_PASSAGE_TEXT) return battlefield.filter(entry => isLand(entry.card)).length < 3;
  if (info.landClass === 'always' || info.landClass === 'fetch') return true;
  if (info.landClass === 'conditional') return turn <= 2;
  return false;
}

// A Lair returns only a non-Lair land that is not already returning at end of turn.
function lairReturns(battlefield) {
  return battlefield.filter(entry => !entry.returnAtEndOfTurn && !infoOf(entry.card).lair);
}

function chooseLand(hand, library, needed, turn, battlefield, pending, rocks, permanents, chosenType, isRampCard) {
  const candidates = [];
  // A search can use remaining land identities, never the order of future draws.
  let targets;
  for (let index = 0; index < hand.length; index += 1) {
    const info = infoOf(hand[index]);
    if (!info.land) continue;
    if (info.lair && !lairReturns(battlefield).length) continue;
    if (info.landClass === 'fetch' || info.paidSearch) {
      targets ??= library.filter(card => infoOf(card).land).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    }
    const fetch = info.landClass === 'fetch';
    const addsNeeded = fetch
      ? targets.some((card) => {
          const basic = infoOf(card);
          return (info.twoTypeFetch ? fetchTarget(card, info.twoTypeFetch) : basic.isBasic) && basic.produced.some((colour) => needed.has(colour));
        })
      : info.produced.some((colour) => needed.has(colour));
    // A fetch with no basic left stays as a tapped land with no mana (#17).
    const target = fetch && targets.find(card => info.twoTypeFetch ? fetchTarget(card, info.twoTypeFetch) : infoOf(card).isBasic);
    const tapped = info.twoTypeFetch ? !target || info.twoTypeFetch.tapped || landEntersTapped(target, turn, battlefield) : landEntersTapped(hand[index], turn, battlefield) || (fetch && !target);
    candidates.push({ index, tapped, addsNeeded, ramp: false, cast: false, missing: 0, setup: false, selfBounce: !battlefield.length && !!info.bounceMana, lair: info.lair });
  }
  if (candidates.length < 2) return candidates[0]?.index ?? -1;
  if (pending.length) {
    const deficit = sources => pending.reduce((sum, spell) =>
      sum + missingPips(sources.map(source => resolveRestrictedSource(source, spell.card)), spell), 0);
    const before = deficit(potentialSources(battlefield, rocks, permanents, chosenType));
    const ramp = hand.flatMap(card => castFaces(card, 'hand')).map(infoOf)
      .filter(info => (info.isLandRamp || info.isRock) && !info.uncastable && info.cost && isRampCard(info));
    for (const candidate of candidates) {
      const card = hand[candidate.index];
      const info = infoOf(card);
      // Search and bounce effects can tap or return an existing source. Preview
      // those on copies only, without drawing or advancing the game RNG.
      const special = info.landClass === 'fetch' || info.paidSearch || info.bounceMana || info.lair;
      const board = special ? battlefield.map(entry => ({ ...entry })) : [...battlefield];
      const manaRocks = special ? rocks.map(rock => ({ ...rock, permanent: { ...rock.permanent } })) : rocks;
      playLand(card, turn, board, targets ? [...targets] : [], needed, { rocks: manaRocks, permanents, chosenType });
      const now = availableSources(board, manaRocks, turn, permanents, chosenType);
      const next = potentialSources(board.filter(entry => !entry.returnAtEndOfTurn), manaRocks, permanents, chosenType);
      candidate.ramp = ramp.some(spell => payCost(now, spell.cost, spell.card));
      candidate.cast = pending.some(spell => payCost(now, spell.cost, spell.card));
      candidate.missing = deficit(next);
      // Bank a needed tapped source while another pip is still missing.
      candidate.setup = candidate.tapped && candidate.missing > 0 && candidate.missing < before;
    }
  }
  candidates.sort((a, b) =>
    Number(a.selfBounce) - Number(b.selfBounce) ||
    Number(b.ramp) - Number(a.ramp) || Number(b.cast) - Number(a.cast) || a.missing - b.missing ||
    Number(b.setup) - Number(a.setup) || Number(a.tapped) - Number(b.tapped) || Number(b.addsNeeded) - Number(a.addsNeeded) || Number(a.lair) - Number(b.lair) || a.index - b.index);
  return candidates[0].index;
}

// The first basic that produces a colour a card in hand needs; no match declines the search.
function matchingBasic(library, needed) {
  for (let index = 0; index < library.length; index += 1) {
    const info = infoOf(library[index]);
    if (info.isBasic && info.produced.some((colour) => needed.has(colour))) return { index, card: library[index] };
  }
  return null;
}

// Declared payment order (#106): a source with no colour a card in hand needs first,
// then the fewest produced colours, then the last in battlefield order. The sacrificed
// land is never a candidate.
function paidSearchSource(battlefield, rocks, turn, permanents, chosenType, sacrificeIndex, needed) {
  const candidates = [];
  battlefield.forEach((entry, index) => {
    if (index === sacrificeIndex) return;
    if (entry.enteredTurn === turn && entry.tappedOnEntry) return;
    if (entry.tappedTurn === turn) return;
    for (const source of landSources(entry.card, battlefield, chosenType, permanents)) {
      // Restricted mana can only pay its printed spell restriction, not an activated ability's cost.
      if (source.colours.length && !source.restrictedLand) candidates.push({ entry, source, order: index });
    }
  });
  rocks.forEach((rock, index) => {
    if (rock.castTurn >= turn || rock.tappedTurn === turn || !rock.colours.length) return;
    candidates.push({ rock, source: { colours: rock.colours }, order: battlefield.length + index });
  });
  if (!candidates.length) return null;
  const flexible = (candidate) => candidate.source.colours.some((colour) => needed.has(colour)) ? 1 : 0;
  candidates.sort((a, b) => flexible(a) - flexible(b) || a.source.colours.length - b.source.colours.length || b.order - a.order);
  return candidates[0];
}

// One reviewed optional paid search (#106). Mutates the fixed state so the caller can
// test the taken and declined outcomes without running a whole game.
export function resolvePaidSearch({ card, turn, battlefield, library, needed = new Set(), rocks = [], permanents = [], chosenType = null, sacrificeIndex = battlefield.length - 1 }) {
  const info = infoOf(card);
  if (!info.paidSearch) return { taken: false, reason: 'not-a-paid-search-land' };
  if (!Number.isInteger(sacrificeIndex) || sacrificeIndex < 0 || sacrificeIndex >= battlefield.length || battlefield[sacrificeIndex].card !== card) {
    return { taken: false, reason: 'not-on-battlefield' };
  }
  const basic = matchingBasic(library, needed);
  if (!basic) return { taken: false, reason: 'no-matching-basic' };
  const payment = paidSearchSource(battlefield, rocks, turn, permanents, chosenType, sacrificeIndex, needed);
  if (!payment) return { taken: false, reason: 'no-other-source' };
  battlefield.splice(sacrificeIndex, 1);
  const [fetched] = library.splice(basic.index, 1);
  battlefield.push({ card: fetched, enteredTurn: turn, tappedOnEntry: true });
  if (payment.rock) {
    payment.rock.tappedTurn = turn;
    if (payment.rock.permanent) payment.rock.permanent.tappedTurn = turn;
  } else payment.entry.tappedTurn = turn;
  return { taken: true, basic: fetched, payingCard: payment.entry?.card ?? null };
}

function notePaidSearch(paidSearches, name, taken, retried = false) {
  if (!paidSearches) return;
  const stats = paidSearches.get(name) ?? { taken: 0, declined: 0, retried: 0 };
  if (taken) {
    stats.taken += 1;
    if (retried) stats.retried += 1;
  } else if (!retried) {
    stats.declined += 1;
  }
  paidSearches.set(name, stats);
}

// #564: a search declined on the turn the land was played is offered again at the
// start of each later turn, using resolvePaidSearch for the same payment order and
// decline rules. A taken search sacrifices the land, so it is never offered again.
export function retryPaidSearches({ turn, battlefield, library, needed = new Set(), rocks = [], permanents = [], chosenType = null, paidSearches = null }) {
  for (const entry of [...battlefield]) {
    const info = infoOf(entry.card);
    if (!info.paidSearch) continue;
    // The ability taps and sacrifices the land, so only an untapped Terrace is offered.
    if (entry.tappedTurn === turn || (entry.enteredTurn === turn && entry.tappedOnEntry)) continue;
    const sacrificeIndex = battlefield.indexOf(entry);
    if (sacrificeIndex < 0) continue;
    const result = resolvePaidSearch({ card: entry.card, turn, battlefield, library, needed, rocks, permanents, chosenType, sacrificeIndex });
    if (result.taken) notePaidSearch(paidSearches, info.paidSearch.name, true, true);
  }
}

export function playLand(card, turn, battlefield, library, needed, { rocks = [], permanents = [], chosenType = null, paidSearches = null } = {}) {
  const info = infoOf(card);
  if (info.twoTypeFetch) {
    const fetch = info.twoTypeFetch;
    const targets = library.map((target, index) => ({ target, index })).filter(({ target }) => fetchTarget(target, fetch));
    const choice = targets.find(({ target }) => infoOf(target).produced.some(colour => needed.has(colour))) ?? targets[0];
    const payments = [];
    for (let i = 0; choice && i < fetch.cost; i += 1) {
      const payment = paidSearchSource(battlefield, rocks, turn, permanents, chosenType, -1, needed);
      if (!payment) break;
      const entry = payment.rock ?? payment.entry;
      payments.push({ entry, oldTurn: entry.tappedTurn, permanent: payment.rock?.permanent, oldPermanentTurn: payment.rock?.permanent?.tappedTurn });
      entry.tappedTurn = turn;
      if (payment.rock?.permanent) payment.rock.permanent.tappedTurn = turn;
    }
    if (choice && payments.length === fetch.cost) {
      const [target] = library.splice(choice.index, 1);
      battlefield.push({ card: target, enteredTurn: turn, tappedOnEntry: fetch.tapped || landEntersTapped(target, turn, battlefield) });
    } else {
      for (const { entry, oldTurn, permanent, oldPermanentTurn } of payments) {
        entry.tappedTurn = oldTurn;
        if (permanent) permanent.tappedTurn = oldPermanentTurn;
      }
      battlefield.push({ card, enteredTurn: turn, tappedOnEntry: true });
    }
    return;
  }
  if (info.landClass === 'fetch') {
    const basic = takeBasic(library, needed);
    battlefield.push({ card: basic ?? card, enteredTurn: turn, tappedOnEntry: !basic || landEntersTapped(card, turn, battlefield) });
    return;
  }
  battlefield.push({ card, enteredTurn: turn, tappedOnEntry: landEntersTapped(card, turn, battlefield) });
  if (info.paidSearch) {
    const result = resolvePaidSearch({ card, turn, battlefield, library, needed, rocks, permanents, chosenType });
    notePaidSearch(paidSearches, info.paidSearch.name, result.taken);
  }
  if (info.bounceMana) {
    const others = battlefield.slice(0, -1);
    const chosen = others.find(entry => !landEntersTapped(entry.card, turn, battlefield.filter(e => e !== entry))) ?? others[0] ?? battlefield.at(-1);
    chosen.returnAtEndOfTurn = true;
  }
  if (info.lair) {
    const choices = lairReturns(battlefield);
    if (!choices.length) {
      battlefield.pop();
      return;
    }
    choices.sort((a, b) => infoOf(a.card).produced.length - infoOf(b.card).produced.length);
    const chosen = choices.find(entry => !landEntersTapped(entry.card, turn, battlefield.filter(e => e !== entry))) ?? choices[0];
    chosen.returnAtEndOfTurn = true;
  }
}

function hasSubtype(card, type) {
  return (card?.keywords ?? []).includes('Changeling') || (` ${(String(card?.type_line ?? '').split('—')[1] ?? '').trim()} `).includes(` ${type} `);
}

// Resolve the same source for every payment and castability check; unknown spell facts never grant restricted mana.
export function resolveRestrictedSource(source, spell) {
  const name = source.restrictedLand;
  if (name && source.battlefield?.length >= 6 && source.battlefield.some(entry => infoOf(entry.card).dependentLand === 'The World Tree')) return { ...source, colours: [...new Set([...source.colours, ...WUBRG])] };
  if (!name && !source.dependentLand && !source.worldTree) return source;
  if (source.dependentLand || source.worldTree) {
    const entries = source.battlefield ?? [];
    const tree = entries.length >= 6 && entries.some(entry => infoOf(entry.card).dependentLand === 'The World Tree');
    if (tree) return { ...source, colours: [...new Set([...source.colours, ...WUBRG])] };
    if (source.dependentLand?.startsWith('Tainted ')) {
      const swamp = entries.some(entry => isLand(entry.card) && hasSubtype(entry.card, 'Swamp'));
      return { ...source, colours: swamp ? ['C', ...(source.printedColours ?? [])] : ['C'] };
    }
    if (source.dependentLand) {
      const gatesOnly = ['Gond Gate', 'Plaza of Harmony'].includes(source.dependentLand);
      const types = new Set(gatesOnly ? ['C'] : []);
      for (const entry of entries) {
        if (gatesOnly && !/\bGate\b/.test(entry.card.type_line ?? '')) continue;
        const info = infoOf(entry.card);
        if (info.dependentLand?.startsWith('Tainted ')) {
          if (entries.some(e => isLand(e.card) && hasSubtype(e.card, 'Swamp'))) for (const colour of entry.card.produced_mana ?? []) types.add(colour);
          else types.add('C');
          continue;
        }
        if (info.dependentLand && info.dependentLand !== 'The World Tree') continue;
        if (info.restrictedLand !== 'Ancient Ziggurat') for (const colour of info.produced) if (colour !== 'generic') types.add(colour);
        if (info.restrictedLand) for (const colour of WUBRG) types.add(colour);
      }
      if (source.dependentLand === 'Gond Gate') types.delete('C');
      if (gatesOnly) types.add('C');
      return { ...source, colours: [...types] };
    }
    return source;
  }
  const type = String(spell?.type_line ?? '');
  const creature = /\bCreature\b/.test(type);
  const matches = (...types) => types.some(t => hasSubtype(spell, t));
  let permitted = false;
  if (name === 'Ancient Ziggurat' || name === 'Abundant Countryside') permitted = creature;
  else if (name === 'Secluded Courtyard' || name === 'Unclaimed Territory') permitted = creature && !!source.chosenType && matches(source.chosenType);
  else if (name === 'Haven of the Spirit Dragon') permitted = creature && matches('Dragon');
  else if (name === 'Primal Beyond') permitted = matches('Elemental');
  else if (name === 'Avengers Tower') permitted = matches('Hero');
  else if (name === 'Villainous Hideout') permitted = matches('Villain');
  else if (name === 'Turtle Lair') permitted = matches('Ninja', 'Turtle');
  else if (name === 'Gallifrey Council Chamber') permitted = matches('Time Lord', 'Alien');
  else if (name === 'Plaza of Heroes') permitted = /\bLegendary\b/.test(type);
  const battlefieldColours = name === 'Plaza of Heroes' ? [...(source.battlefield ?? []), ...(source.permanents ?? [])].filter(entry => /\bLegendary\b/.test(entry.card?.type_line ?? '')).flatMap(entry => entry.card.colors ?? []) : [];
  const colours = [...(name === 'Ancient Ziggurat' ? [] : ['C']), ...battlefieldColours, ...(permitted ? WUBRG.split('') : [])];
  return { ...source, colours: [...new Set(colours)] };
}

export function landSources(card, battlefield = [], chosenType = null, permanents = []) {
  const info = infoOf(card);
  if (info.restrictedLand) return [{ colours: info.produced, restrictedLand: info.restrictedLand, chosenType, battlefield, permanents }];
  if (info.dependentLand && info.dependentLand !== 'The World Tree') return [{ colours: info.produced, dependentLand: info.dependentLand, battlefield, printedColours: (card.produced_mana ?? []).filter(c => WUBRG.includes(c)) }];
  if (!info.bounceMana && battlefield.length >= 6 && battlefield.some(entry => infoOf(entry.card).dependentLand === 'The World Tree')) return [{ colours: info.produced, worldTree: true, battlefield }];
  return info.bounceMana ? info.bounceMana.map(colour => ({ colours: [colour] })) : info.produced.length ? [{ colours: info.produced }] : [];
}

function availableSources(battlefield, rocks, turn, permanents = [], chosenType = null, trackBoard = false) {
  const sources = [];
  for (const entry of battlefield) {
    if (entry.enteredTurn === turn && entry.tappedOnEntry) continue;
    if (entry.tappedTurn === turn) continue;
    const land = landSources(entry.card, battlefield, chosenType, permanents);
    sources.push(...(trackBoard ? land.map(source => ({ ...source, landEntry: entry })) : land));
  }
  for (const rock of rocks) if (rock.castTurn < turn && rock.tappedTurn !== turn) sources.push({ colours: rock.colours, rock });
  return sources;
}

function potentialSources(battlefield, rocks, permanents = [], chosenType = null) {
  return [
    ...battlefield.flatMap((entry) => landSources(entry.card, battlefield, chosenType, permanents)),
    ...rocks.map((rock) => ({ colours: rock.colours })),
  ];
}

// Printed halves a card may be cast as from one zone. Split-layout rules (#108): Aftermath only from the graveyard,
// Fuse adds the summed candidate, and a locked Room door ('room') is an unlock, not a cast.
function castFaces(card, zone) {
  const split = card.split;
  if (zone === 'room') return [card];
  if (!split) { const alternate = zone === 'hand' ? card.omen ?? card.adventure : null; return alternate ? [card, alternate] : [card]; }
  if (zone === 'graveyard') return split.kind === 'aftermath' ? [split.back] : [];
  if (zone !== 'hand') return [];
  return split.kind === 'aftermath' ? [card] : split.kind === 'fuse' ? [card, split.back, split.fuse] : [card, split.back];
}

function pickRamp(hand, exile, sources, isRampCard, graveyard = [], rooms = [], pay = (card, cost) => {
  const remaining = payCost(sources, cost, card);
  return remaining ? { remaining, taps: [] } : null;
}) {
  let picked = null;
  for (const [zone, cards] of [['hand', hand], ['exile', exile], ['graveyard', graveyard], ['room', rooms]]) {
    for (let index = 0; index < cards.length; index += 1) {
      const card = cards[index];
      for (const face of castFaces(card, zone)) {
        const info = infoOf(face);
        if (!isRampCard(info) || (!info.isLandRamp && !info.isRock) || info.uncastable || !info.cost) continue;
        if (!pay(face, info.cost)) continue;
        if (!picked || info.cmc < picked.info.cmc) picked = { zone, index, info, adventure: face !== card && Boolean(card.adventure), omen: face !== card && Boolean(card.omen) };
      }
    }
  }
  return picked;
}

function pickSpell(hand, sources, pay = (card, cost) => {
  const remaining = payCost(sources, cost, card);
  return remaining ? { remaining, taps: [] } : null;
}) {
  let picked = -1;
  for (let index = 0; index < hand.length; index += 1) {
    const info = infoOf(hand[index]);
    if (info.land || info.uncastable || !info.cost) continue;
    if (!pay(info.card, info.cost)) continue;
    if (picked < 0 || info.cmc > infoOf(hand[picked]).cmc) picked = index;
  }
  return picked;
}

function colourScrewed(hand, sources) {
  return hand.some((card) => {
    const info = infoOf(card);
    if (info.land || info.uncastable || !info.cost || info.cmc == null) return false;
    const resolved = sources.some(source => source.restrictedLand || source.dependentLand || source.worldTree) ? sources.map(source => resolveRestrictedSource(source, card)).filter(source => source.colours.length) : sources;
    if (info.cmc > resolved.length) return false; // total mana is the separate screw metric.
    return missingPips(resolved, info) > 0;
  });
}

function percentile(sorted, fraction) {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

function distribution(values) {
  if (!values.length) return { median: null, p10: null, p90: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: round(percentile(sorted, 0.5), 2),
    p10: round(percentile(sorted, 0.1), 2),
    p90: round(percentile(sorted, 0.9), 2),
  };
}

function omenBackFace(card) {
  const back = card.faces?.length === 2 ? card.faces[1] : null;
  return typeof back?.type_line === 'string' && /\bOmen\b/.test(back.type_line) ? back : null;
}

function verifiedOmen(card) {
  const back = omenBackFace(card);
  return Boolean(back && [card.faces[0], back].every(face => typeof face?.mana_cost === 'string' && face.mana_cost.trim()));
}

function verifiedAdventure(card) {
  return card.layout === 'adventure' && card.faces?.length === 2 && !omenBackFace(card)
    && typeof card.faces[1]?.type_line === 'string'
    && card.faces.every(face => typeof face.mana_cost === 'string' && face.mana_cost.trim());
}

// A reviewed prepare row needs a creature front and a complete printed spell back (#365, #560).
function prepareFaceFacts(card) {
  if (card.layout !== 'prepare' || card.faces?.length !== 2) return null;
  const [front, back] = card.faces;
  if (typeof front?.type_line !== 'string' || !/\bCreature\b/i.test(front.type_line)) return null;
  if (!parseManaCost(front.mana_cost) || !parseManaCost(back?.mana_cost)) return null;
  if (typeof back.type_line !== 'string' || !/\b(?:Instant|Sorcery)\b/i.test(back.type_line)) return null;
  return { front, back };
}

// The goldfish reaches only the prepare triggers it already performs: entering, a land
// entering, an upkeep, the first main phase and supported cast events (#560). Every other
// printed trigger keeps its prepared copy unmodelled with a named limit.
function preparedSentence(text) {
  return String(text ?? '').split('\n').map(line => line.replace(/\s*\([^)]*\)/g, '').trim()).find(line => /\bprepared\b/i.test(line)) ?? null;
}

function prepareTrigger(front) {
  const line = preparedSentence(front?.oracle_text);
  if (!line) return null;
  if (/\benters prepared\b/i.test(line)) return 'enters';
  // The enters clause must be unconditional: a later opponent or "if" clause stays unknown.
  if (/^When this creature enters\b/i.test(line) && /(?:this creature|it) becomes prepared\b/i.test(line)
    && !/\bopponent\b|\bif\b/i.test(line)) return 'enters';
  if (/^Landfall — Whenever a land you control enters, .*becomes prepared\b/i.test(line) && !/\bif\b|\bopponent\b/i.test(line)) return 'landfall';
  if (/^At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared\b/i.test(line) && !/\bopponent\b/i.test(line)) return 'upkeep';
  if (/^At the beginning of your first main phase, this creature becomes prepared\b/i.test(line) && !/\bif\b|\bopponent\b/i.test(line)) return 'first_main';
  if (/^Whenever you cast a creature spell, .*becomes prepared\b/i.test(line) && !/\bif\b|\bopponent\b/i.test(line)) return 'cast_creature';
  if (/^Whenever you cast your third spell each turn, this creature becomes prepared\b/i.test(line) && !/\bopponent\b/i.test(line)) return 'third_spell';
  if (/^Whenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared\b/i.test(line) && !/\bopponent\b/i.test(line)) return 'cast_instant_sorcery_mv5';
  return null;
}

// Name the clause a prepared line needs but the goldfish cannot reach (#560, #585).
function prepareClauseReason(sentence, { also = false } = {}) {
  const lead = `prepare trigger${also ? ' also' : ''}`;
  if (/\bcombat damage\b|\battack(?:s|ing)?\b/i.test(sentence)) return `${lead} needs combat, which the goldfish does not simulate: ${sentence}`;
  if (/\bopponent\b/i.test(sentence)) return `${lead} needs an opponent, which the goldfish does not simulate: ${sentence}`;
  if (/\ba player\b/i.test(sentence)) return `${lead} depends on another player's hidden state, which the goldfish does not simulate: ${sentence}`;
  if (/\bgain(?:ed|s)?\b[^.]*\blife\b/i.test(sentence)) return `${lead} needs life totals, which the goldfish does not track: ${sentence}`;
  if (/\bgraveyard\b|\bdied\b|\bfrom your library\b/i.test(sentence)) return `${lead} needs graveyard or library movement, which the goldfish does not track: ${sentence}`;
  if (/\btokens?\b/i.test(sentence)) return `${lead} needs tokens entering, which the goldfish does not simulate: ${sentence}`;
  if (/\bconjure\b/i.test(sentence)) return `${lead} needs conjuring, which the goldfish does not simulate: ${sentence}`;
  if (/^(?:\{[^}]*\}[^:]*|Sacrifice [^:]*):/im.test(sentence)) return `${lead} is an activated ability, which the goldfish does not simulate: ${sentence}`;
  if (/beginning of (?:each|your) end step/i.test(sentence)) return `${lead} needs end-step board state, which the goldfish does not simulate: ${sentence}`;
  return `${lead} is not modelled: ${sentence}`;
}

// A complete face with a trigger the goldfish does not reach stays a named limit.
function unmodelledPrepareTrigger(card) {
  const facts = prepareFaceFacts(card);
  if (!facts || prepareTrigger(facts.front)) return null;
  const sentence = preparedSentence(facts.front.oracle_text);
  if (!sentence) return null;
  return prepareClauseReason(sentence);
}

// A modelled trigger line can also carry a second trigger the goldfish cannot reach
// (Inspired Skypainter's "enters and whenever ... combat damage" line). The modelled
// trigger still makes its copy; the extra clause stays a named limit.
function prepareExtraClause(front) {
  const sentence = preparedSentence(front?.oracle_text);
  const trigger = sentence && prepareTrigger(front);
  if (!trigger) return null;
  const subject = String(front.name ?? '').split(',')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const primary = {
    enters: new RegExp(`^(?:When this creature enters|(?:this creature${subject ? `|${subject}` : ''}) enters prepared)\\b`, 'i'),
    landfall: /^Landfall — Whenever a land you control enters\b/i,
    upkeep: /^At the beginning of your upkeep, if this creature isn't prepared, it becomes prepared\b/i,
    first_main: /^At the beginning of your first main phase, this creature becomes prepared\b/i,
    cast_creature: /^Whenever you cast a creature spell\b/i,
    third_spell: /^Whenever you cast your third spell each turn, this creature becomes prepared\b/i,
    cast_instant_sorcery_mv5: /^Whenever you cast an instant or sorcery spell with mana value 5 or greater from your hand, this creature becomes prepared\b/i,
  }[trigger];
  const consequence = new RegExp(`,?\\s*(?:this creature|it${subject ? `|${subject}` : ''}) becomes prepared\\b`, 'i');
  const rest = sentence.replace(primary, '').replace(consequence, '').replace(/^[\s,.;:]+|[\s,.;:]+$/g, '');
  return rest ? prepareClauseReason(rest, { also: true }) : null;
}

function prepareFaces(card) {
  const facts = prepareFaceFacts(card);
  const trigger = facts ? prepareTrigger(facts.front) : null;
  return trigger ? { ...facts, trigger } : null;
}

function verifiedPrepare(card) {
  return Boolean(prepareFaces(card));
}

// The exiled copy is a spell, not the physical card: it carries the back face's printed
// cost and text but never the prepared marker, so it cannot create another copy.
function prepareSpellCopy(card) {
  const { prepare, ...rest } = card;
  return { ...rest, mana_cost: prepare.mana_cost, cmc: prepare.cmc, type_line: prepare.type_line,
    oracle_text: prepare.oracle_text, produced_mana: prepare.produced_mana ?? null, face_name: prepare.face_name };
}

// Ordinary split, Fuse, Aftermath and Room share Scryfall layout 'split'; each face's own printed text tells them apart (#108).
// Anything incomplete or contradictory returns null, so the card stays unsupported with a named limit.
function splitKind(card) {
  if (card.layout !== 'split' || card.faces?.length !== 2) return null;
  const halves = card.faces;
  if (!halves.every(f => typeof f?.type_line === 'string' && typeof f.oracle_text === 'string' && parseManaCost(f.mana_cost))) return null;
  if (card.mana_cost !== `${halves[0].mana_cost} // ${halves[1].mana_cost}` || halves.some(f => /\b(?:Adventure|Omen)\b/.test(f.type_line))) return null;
  const marks = re => halves.map(f => re.test(f.oracle_text));
  const room = halves.map(f => /\bRoom\b/.test(f.type_line)), fuse = marks(/^Fuse\b/m), aftermath = marks(/^Aftermath\b/m);
  const one = list => list.filter(Boolean).length;
  if (one(room)) return one(room) === 2 && !one(fuse) && !one(aftermath) ? 'room' : null;
  if (one(fuse)) return one(fuse) === 2 && !one(aftermath) ? 'fuse' : null;
  if (one(aftermath)) return !aftermath[0] && aftermath[1] ? 'aftermath' : null;
  return 'split';
}

export function prepareSimulationDeck(deck) {
  const applied = [], skipped = [], adventures = [], omens = [], splits = [], prepares = [], prepareLimits = [];
  const project = (entries, section) => entries.map(entry => {
    const card = entry.card, faces = card.faces ?? [];
    const layouts = [card.layout, entry.source_layout === 'reversible_card' ? null : entry.source_layout].filter(Boolean);
    if (faces.length < 2 && !layouts.includes('transform') && !layouts.includes('split') && !layouts.includes('prepare')) return entry;
    const record = { oracle_id: card.oracle_id ?? null, name: card.name ?? 'unknown', quantity: entry.quantity, section,
      source_layout: entry.source_layout ?? null, canonical_layout: card.layout ?? null };
    const manaValue = face => {
      const cost = parseManaCost(face.mana_cost);
      return cost ? cost.generic + cost.hard.length + cost.hybrids.reduce((sum, hybrid) => sum + (hybrid.generic || 1), 0) : null;
    };
    const kind = layouts.every(layout => layout === 'split') ? splitKind(card) : null;
    if (kind) {
      const [front, back] = faces;
      const half = face => ({ ...card, mana_cost: face.mana_cost, cmc: manaValue(face), type_line: face.type_line, oracle_text: face.oracle_text,
        produced_mana: face.produced_mana ?? null, face_name: face.name });
      // Fuse is its own candidate at the deliberate sum of both printed costs, never the joined `//` string.
      const fuse = kind === 'fuse' ? { ...half(front), mana_cost: `${front.mana_cost}${back.mana_cost}`, cmc: manaValue(front) + manaValue(back),
        oracle_text: `${front.oracle_text}\n${back.oracle_text}`, face_name: `${front.name} + ${back.name}` } : null;
      splits.push({ ...record, kind, front_name: front.name ?? null, back_name: back.name ?? null });
      return { ...entry, card: { ...half(front), split: { kind, back: half(back), ...(fuse ? { fuse } : {}) } } };
    }
    if (verifiedOmen(card)) {
      const [front, back] = faces;
      const view = { ...card, cmc: typeof card.cmc === 'number' ? card.cmc : manaValue(front), mana_cost: front.mana_cost, type_line: front.type_line, oracle_text: front.oracle_text,
        produced_mana: front.produced_mana ?? null, face_name: front.name,
        omen: { ...card, mana_cost: back.mana_cost, cmc: manaValue(back), type_line: back.type_line, oracle_text: back.oracle_text,
          produced_mana: back.produced_mana ?? null, face_name: back.name } };
      omens.push({ ...record, front_name: front.name ?? null, omen_name: back.name ?? null });
      return { ...entry, card: view };
    }
    if (verifiedAdventure(card)) {
      const [front, back] = faces;
      const view = { ...card, cmc: typeof card.cmc === 'number' ? card.cmc : manaValue(front), mana_cost: front.mana_cost, type_line: front.type_line, oracle_text: front.oracle_text,
        produced_mana: front.produced_mana ?? null, face_name: front.name,
        adventure: { ...card, mana_cost: back.mana_cost, cmc: manaValue(back), type_line: back.type_line, oracle_text: back.oracle_text,
          produced_mana: back.produced_mana ?? null, face_name: back.name } };
      adventures.push({ ...record, front_name: front.name ?? null, adventure_name: back.name ?? null });
      return { ...entry, card: view };
    }
    const prepare = prepareFaces(card);
    if (prepare) {
      const { front, back, trigger } = prepare;
      const view = { ...card, cmc: typeof card.cmc === 'number' ? card.cmc : manaValue(front), mana_cost: front.mana_cost, type_line: front.type_line, oracle_text: front.oracle_text,
        produced_mana: front.produced_mana ?? null, face_name: front.name,
        prepare: { mana_cost: back.mana_cost, cmc: manaValue(back), type_line: back.type_line, oracle_text: back.oracle_text,
          produced_mana: back.produced_mana ?? null, face_name: back.name, trigger } };
      prepares.push({ ...record, front_name: front.name ?? null, spell_name: back.name ?? null, spell_mana_cost: back.mana_cost, trigger });
      const extraLimit = prepareExtraClause(front);
      if (extraLimit) prepareLimits.push({ ...record, reason: extraLimit });
      return { ...entry, card: view };
    }
    let reason = null, triggerLimit = null;
    if (omenBackFace(card)) reason = 'omen_face_unverified';
    else if (layouts.includes('split')) reason = 'split_face_unverified';
    else if (layouts.includes('prepare')) {
      triggerLimit = unmodelledPrepareTrigger(card);
      reason = triggerLimit ? 'prepare_trigger_unverified' : 'prepare_face_unverified';
    }
    else if (!layouts.length) reason = 'layout_unknown';
    else if (!layouts.includes('transform')) reason = 'outside_scope';
    else if (layouts.some(layout => layout !== 'transform')) reason = 'layout_conflict';
    else if (faces.length !== 2) reason = 'incomplete_faces';
    else if (isLand(faces[0])) reason = 'front_is_land';
    else if (!/\b(?:Creature|Artifact|Enchantment|Planeswalker|Instant|Sorcery|Battle)\b/i.test(faces[0]?.type_line ?? '')) reason = 'unknown_front_type';
    if (reason) { skipped.push({ ...record, reason, ...(triggerLimit ? { detail: triggerLimit } : {}) }); return entry; }
    const front = faces[0];
    const view = { ...card, mana_cost: front.mana_cost ?? null, type_line: front.type_line, oracle_text: front.oracle_text ?? null,
      produced_mana: Array.isArray(front.produced_mana) ? front.produced_mana : null };
    applied.push({ ...record, front_name: front.name ?? null, front_mana_cost: view.mana_cost, front_type_line: view.type_line });
    return { ...entry, card: view };
  });
  const commanders = project(deck.commanders, 'commander'), main = project(deck.main, 'main');
  return { deck: { ...deck, commanders, main, entries: [...commanders, ...main] },
    modelProjection: { schema_version: 1, policy: 'known_transform_nonland_front_initial_play',
      scope: 'initial front only; later transformations and other face choices remain limited', applied, skipped, adventures,
      adventure_policy: 'verified Adventure faces can be cast separately',
      ...(omens.length ? { omens, omen_policy: 'verified Omen faces can be cast separately; the Omen half shuffles the card into its owner\'s library' } : {}),
      ...(splits.length ? { splits, split_policy: 'verified split-layout halves can be cast separately; Fuse adds a summed-cost candidate, an Aftermath half is castable only from the graveyard and exiles the card, and a Room door cast leaves the other door as an unlock' } : {}),
      ...(prepares.length ? { prepares, prepare_policy: 'a reviewed prepare creature becomes prepared when the goldfish reaches its reviewed trigger (entering, a land entering, an upkeep, the first main phase, or a supported cast event), creating one ephemeral copy of its printed spell in exile at its printed cost; casting that copy unprepares it and the copy ceases to exist while the physical card stays on the battlefield' } : {}),
      ...(prepareLimits.length ? { prepare_limits: prepareLimits } : {}) } };
}

export function assessSimulationFaces(deck) {
  const mechanical = new Set(['adventure', 'aftermath', 'split', 'transform', 'modal_dfc', 'meld', 'prepare', 'flip']);
  const single = new Set(['normal', 'class', 'saga', 'leveler', 'case', 'mutate', 'reversible_card']);
  const limits = [];
  for (const [section, entries] of [['commander', deck.commanders], ['main', deck.main]]) for (const entry of entries) {
    const card = entry.card, layouts = [entry.source_layout, card.layout].filter(Boolean);
    const splitLayout = layouts.includes('split');
    if (verifiedOmen(card) || verifiedAdventure(card) || (splitLayout && layouts.every(layout => layout === 'split') && splitKind(card))) continue;
    if (verifiedPrepare(card)) {
      const extra = prepareExtraClause(card.faces[0]);
      if (extra) limits.push({ oracle_id: card.oracle_id ?? null, name: card.name ?? 'unknown', quantity: entry.quantity, section,
        source_layout: entry.source_layout ?? null, canonical_layout: card.layout ?? null, kind: 'prepare_clause_unverified', reason: extra });
      continue;
    }
    let kind = null, reason = null;
    if (splitLayout) { kind = 'split_face_unverified'; reason = 'split-layout faces are incomplete or contradict the printed rules text'; }
    else if (omenBackFace(card)) { kind = 'omen_face_unverified'; reason = 'back face is an Omen but its face facts are incomplete'; }
    else if (layouts.includes('prepare')) {
      const triggerLimit = unmodelledPrepareTrigger(card);
      kind = triggerLimit ? 'prepare_trigger_unverified' : 'prepare_face_unverified';
      reason = triggerLimit ?? 'prepare-layout faces are incomplete or contradict the printed rules text';
    }
    else if ((card.faces?.length ?? 0) > 1) { kind = 'multiple_faces_not_modelled'; reason = 'multiple faces are not modelled separately'; }
    else if (layouts.includes('meld') || /\bmeld\b/i.test(card.oracle_text ?? '')) { kind = 'meld_not_modelled'; reason = 'meld transitions are not modelled'; }
    else if (String(card.type_line ?? '').includes('//') || String(card.mana_cost ?? '').includes('//') || layouts.some(layout => mechanical.has(layout))) {
      kind = 'incomplete_face_metadata'; reason = 'compound or mechanical layout lacks a supported face model';
    } else if (layouts.some(layout => !single.has(layout))) { kind = 'unrecognised_layout'; reason = 'unrecognised layout; face coverage is unknown'; }
    if (kind) limits.push({ oracle_id: card.oracle_id ?? null, name: card.name ?? 'unknown', quantity: entry.quantity, section,
      source_layout: entry.source_layout ?? null, canonical_layout: card.layout ?? null, kind, reason });
  }
  return { schema_version: 1, scope: 'face representation only; no detected limits is not full model support',
    face_representation: limits.length ? 'limited' : 'no_limits_detected', limits };
}

function exceptions(deck) {
  const found = new Map();
  const add = (name, quantity, reason) => {
    const key = `${name}\u0000${reason}`;
    const existing = found.get(key);
    if (existing) existing.quantity += quantity;
    else found.set(key, { name, quantity, reason });
  };
  for (const entry of deck.unknown) add(entry.name, entry.quantity, 'unresolved name');
  for (const entry of [...deck.commanders, ...deck.main]) {
    if (isLand(entry.card)) {
      const info = infoOf(entry.card);
      if (!info.produced.length && info.landClass !== 'fetch') {
        const restricted = onlyRestrictedMana(entry.card) && !info.restrictedLand && !info.dependentLand;
        add(info.name, entry.quantity, restricted ? 'land whose mana has a spending limit the simulator does not model' : 'land with no known mana');
      }
      continue;
    }
    const missing = [];
    if (String(entry.card.mana_cost ?? '').includes('//')) add(entry.card.name ?? 'unknown', entry.quantity, 'unsupported compound mana_cost; choose a supported face or mode');
    if (entry.card.mana_cost == null) missing.push('mana_cost');
    if (typeof entry.card.cmc !== 'number') missing.push('cmc');
    if (missing.length) add(entry.card.name ?? 'unknown', entry.quantity, `missing ${missing.join(' and ')}`);
  }
  return [...found.values()];
}

// Keep the per-card prepare-clause limits in the same shape as the other unknownCards.
const prepareLimitCards = (projection) => (projection.prepare_limits ?? []).map(({ name, quantity, reason }) => ({ name, quantity, reason }));

// Conservative card-castability contract: colourless {C} still reports unsupported unless explicitly allowed.
function hasSupportedManaCost(card, allowColorless = false) {
  const symbols = String(card.mana_cost ?? '').match(/\{([^}]+)\}/g) ?? [];
  return Boolean(symbols.length && symbols.join('') === card.mana_cost
    && symbols.every(symbol => (allowColorless && symbol === '{C}')
      || /^\{(?:\d+|X|[WUBRG]|[WUBRG]\/[WUBRG]|2\/[WUBRG]|[WUBRG](?:\/[WUBRG])?\/P)\}$/.test(symbol)));
}

// Snow and colourless hybrid symbols are parsed as unpayable hard pips and named as unknown limits.
function hasUnmodelledCostSymbol(card) {
  const symbols = String(card.mana_cost ?? '').match(/\{[^}]+\}/g) ?? [];
  return symbols.some(symbol => {
    const body = symbol.slice(1, -1).toUpperCase();
    return body === 'S' || (body.includes('/') && body.split('/').includes('C'));
  });
}

const UNSUPPORTED_COST_REASON = 'unsupported mana symbols (snow and colourless hybrid requirements)';

function unsupportedCostLimits(deck) {
  const found = new Map();
  for (const entry of [...deck.commanders, ...deck.main]) {
    if (!hasUnmodelledCostSymbol(entry.card)) continue;
    const name = entry.card.name ?? 'unknown';
    const existing = found.get(name);
    if (existing) existing.quantity += entry.quantity;
    else found.set(name, { name, quantity: entry.quantity, reason: UNSUPPORTED_COST_REASON });
  }
  return [...found.values()];
}

// Board-dependent cost text is deliberately narrow: only a reduction whose exact
// count is supplied by the caller is modelled. Everything else stays a named limit.
const BOARD_COST_ASSUMPTIONS = new Set(['creatures', 'creaturesOnBattlefield', 'artifacts', 'enchantments', 'lands', 'permanents']);

const BOARD_COST_SUBJECTS = new Map([
  ['creature on the battlefield', 'creaturesOnBattlefield'],
  ['creatures on the battlefield', 'creaturesOnBattlefield'],
  ['creature you control', 'creatures'],
  ['creatures you control', 'creatures'],
  ['artifact you control', 'artifacts'],
  ['artifacts you control', 'artifacts'],
  ['enchantment you control', 'enchantments'],
  ['enchantments you control', 'enchantments'],
  ['land you control', 'lands'],
  ['lands you control', 'lands'],
  ['permanent you control', 'permanents'],
  ['permanents you control', 'permanents'],
]);

const AFFINITY_SUBJECTS = new Map([
  ['artifact', 'artifacts'],
  ['artifacts', 'artifacts'],
  ['creature', 'creatures'],
  ['creatures', 'creatures'],
  ['enchantment', 'enchantments'],
  ['enchantments', 'enchantments'],
  ['land', 'lands'],
  ['lands', 'lands'],
  ['permanent', 'permanents'],
  ['permanents', 'permanents'],
]);

const AFFINITY_COST = /\bAffinity for ([a-z]+)(?: \([^)\n]*\))?/gi;
// Affinity is the card's own keyword line. A grantor ("Artifact creature spells
// you cast have affinity for artifacts") mentions the same phrase mid-line and
// must not discount its own cost. The line-start check is the narrow rule: every
// card with Affinity has its own clause there, while no real grantor clause is.
function hasOwnAffinity(text, match) {
  return match.index === 0 || text[match.index - 1] === '\n';
}
const SELF_COST_REDUCTION = /\bThis spell costs \{[^}\n]+\} less to cast[^.\n]*\./gi;
// A continuous cost reducer (medallions, tribal reducers): whether or not its
// clause names a count, the sim does not apply it, so it gets its own label.
const STATIC_COST_REDUCTION = /\b[^.;\n]*\b(?:spells?|cards?)\s+you cast\b[^.;\n]*\bcosts?\s+\{[^}\n]+\}\s+less to cast[^.;\n]*\./gi;
// "Creature spells of the chosen type cost ..." has no "you cast"; it is still a static reducer, so it gets its
// own detection pass instead of passing silently as a card with no cost clause (#821).
const CHOSEN_STATIC_COST_REDUCTION = /\b[^.;\n]*\b(?:spells?|cards?)\s+of the chosen type\b[^.;\n]*\bcosts?\s+\{[^}\n]+\}\s+less to cast[^.;\n]*\./gi;
// #814: a plain generic discount on spells the sim can test from card data. The whole clause must be one line of
// the card's text, so a condition, a count, a zone ("from your graveyard") or an Eminence prefix never matches.
const GENERIC_STATIC_REDUCTION = /^(?:(.+?) )?spells? you cast cost \{(\d+)\} less to cast\.$/i;
// #821: the same reducer with a chosen type (Herald's Horn, Cloud Key, Urza's Incubator). The choose line says
// whether the choice is a creature type or a card type; without it the clause stays unsupported.
const CHOSEN_STATIC_REDUCTION = /^(?:(.+?) )?spells? (?:you cast )?of the chosen type cost \{(\d+)\} less to cast\.$/i;
const SPELL_COLOURS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
const SPELL_TYPES = new Set(['creature', 'artifact', 'enchantment', 'instant', 'sorcery', 'planeswalker', 'battle', 'legendary']);
const CARD_TYPE_WORDS = ['Artifact', 'Battle', 'Creature', 'Enchantment', 'Instant', 'Planeswalker', 'Sorcery'];
// #852: a subject term is a complete subtype name from the pinned vocabulary, a colour/card-type word, or nothing.
// The longest subtype name wins, so "Time Lord" stays one term, and punctuation stays inside the name
// ("Assembly-Worker", "Urza's"). A word outside the vocabulary leaves the whole clause unsupported.
function subjectWord(words, index) {
  const known = readSubtypeName(words, index);
  if (known) return { word: known.name, subtype: true, length: known.length };
  const lower = words[index].toLowerCase();
  if (SPELL_COLOURS[lower] || lower === 'colorless' || SPELL_TYPES.has(lower)) return { word: lower, subtype: false, length: 1 };
  if (lower.startsWith('non') && SPELL_TYPES.has(lower.slice(3))) return { word: lower, subtype: false, length: 1 };
  return null;
}
function subjectWords(group) {
  const words = group.split(/\s+/).filter(Boolean), terms = [];
  for (let index = 0; index < words.length;) {
    const term = subjectWord(words, index);
    if (!term) return null;
    terms.push({ word: term.word, subtype: term.subtype });
    index += term.length;
  }
  return terms;
}
function chosenKind(text) {
  const line = text.split('\n').find(candidate => /^As .+ enters, choose /i.test(candidate));
  if (!line) return null;
  if (/\bchoose a creature type\b/i.test(line)) return { chosen: 'creatureType' };
  if (/\bchoose a card type\b/i.test(line)) {
    const excluded = line.match(/other than ([^.\n]+)/i)?.[1] ?? '';
    const allowed = CARD_TYPE_WORDS.filter(type => !new RegExp(`\\b${type}\\b`, 'i').test(excluded));
    return allowed.length ? { chosen: 'cardType', allowed } : null;
  }
  const allowed = CARD_TYPE_WORDS.filter(type => new RegExp(`\\b${type}\\b`, 'i').test(line));
  return allowed.length ? { chosen: 'cardType', allowed } : null;
}
function staticReducerClause(clause, text, card) {
  const generic = clause.match(GENERIC_STATIC_REDUCTION);
  const chosen = generic ? null : clause.match(CHOSEN_STATIC_REDUCTION);
  const match = generic ?? chosen;
  if (!match || !text.split('\n').includes(clause)) return null;
  if (!/\b(?:Artifact|Creature|Enchantment|Planeswalker|Battle)\b/.test(card.type_line ?? '') || card.faces?.length || card.adventure || card.omen || card.split || card.prepare) return null;
  const groups = match[1] ? match[1].replace(/ spells\b/gi, '').split(/ and /i).map(group => subjectWords(group.trim())) : [[]];
  if (groups.some(group => !group)) return null;
  const choice = chosen ? chosenKind(text) : null;
  if (chosen && !choice) return null;
  return { text: clause, kind: 'static', boardDependent: false, generic: Number.parseInt(match[2], 10),
    groups: groups.map(group => group.map(term => term.word)),
    subtypeWords: [...new Set(groups.flat().filter(term => term.subtype).map(term => term.word))], ...(choice ?? {}) };
}
// #839: a changeling is every creature type, so it matches any real creature-type name and nothing else: not Equipment,
// not a made-up name. Only the card's own keyword line counts, never text that grants changeling to other cards.
function isChangeling(card) {
  return /^Changeling\b/m.test(String(card.oracle_text ?? '')) && /\b(?:Creature|Kindred)\b/.test(String(card.type_line ?? ''));
}
const isColourWord = (word) => Boolean(SPELL_COLOURS[word]) || word === 'colorless';
function spellHasWord(word, card) {
  const type = String(card.type_line ?? '');
  // #857: a missing colour list (including a legacy multi-face row) is unknown, so no colour word matches it.
  // The mana cost's pips are not a colour list: a spell with missing colours must never take a discount.
  if (isColourWord(word)) {
    const colours = cardColors(card);
    if (!colours) return false;
    return word === 'colorless' ? colours.length === 0 : colours.includes(SPELL_COLOURS[word]);
  }
  if (word.startsWith('non') && SPELL_TYPES.has(word.slice(3))) return !new RegExp(`\\b${word.slice(3)}\\b`, 'i').test(type);
  // #852: a subtype matches the complete name on the type line, never a piece of a longer name. Only a complete
  // creature-type name is also within a changeling's reach.
  if (KNOWN_SUBTYPE_VOCABULARY.has(word)) {
    return typeLineSubtypeNames(type).includes(word) || (CREATURE_TYPE_VOCABULARY.has(word) && isChangeling(card));
  }
  return new RegExp(`\\b${word}\\b`, 'i').test(type);
}
const staticReducerCache = new WeakMap();
function staticReducersOf(card) {
  let found = staticReducerCache.get(card);
  if (!found) staticReducerCache.set(card, found = boardCostClauses(card).filter(clause => clause.kind === 'static'));
  return found;
}
// #839: a subtype name is real when it is in the known-subtypes vocabulary (creature or not). A real name no deck spell
// has just matches nothing, so the clause stays modelled. One unknown name anywhere in the clause leaves the whole clause
// unsupported, so "Universes Beyond", "Historic" or a made-up name stays unsupported even beside a real name.
function staticClauseLive(clause) {
  return clause.subtypeWords.every(word => KNOWN_SUBTYPE_VOCABULARY.has(word));
}
function mostCommon(counts, order = null) {
  const sorted = [...counts].sort((left, right) => right[1] - left[1]
    || (order ? order.indexOf(left[0]) - order.indexOf(right[0]) : left[0].localeCompare(right[0])));
  return sorted[0]?.[0]?.toLowerCase() ?? null;
}
// #821: the chosen type is the deck's most common creature subtype (Herald's Horn) or nonland card type
// (Cloud Key), limited to the types that card's choose line allows. The report states this assumption.
function deckChosenTypes(deck, clauses) {
  const creatureSubtypes = new Map(), cardTypes = new Map();
  let changelings = 0;
  for (const entry of [...deck.commanders, ...deck.main]) {
    const typeLine = String(entry.card.type_line ?? '');
    // #839: a changeling counts once toward every real creature type, so its printed type is not counted a second time.
    if (isChangeling(entry.card)) changelings += 1;
    else if (/\bCreature\b/.test(typeLine)) {
      for (const name of typeLineSubtypeNames(typeLine)) {
        if (CREATURE_TYPE_VOCABULARY.has(name)) creatureSubtypes.set(name, (creatureSubtypes.get(name) ?? 0) + 1);
      }
    }
    if (/\bLand\b/.test(typeLine)) continue;
    for (const type of CARD_TYPE_WORDS) if (new RegExp(`\\b${type}\\b`, 'i').test(typeLine)) cardTypes.set(type, (cardTypes.get(type) ?? 0) + 1);
  }
  let allowed = null;
  for (const clause of clauses) {
    if (clause.chosen !== 'cardType') continue;
    const list = clause.allowed ?? CARD_TYPE_WORDS;
    allowed = allowed ? allowed.filter(type => list.includes(type)) : [...list];
  }
  if (changelings) for (const word of CREATURE_TYPE_VOCABULARY) creatureSubtypes.set(word, (creatureSubtypes.get(word) ?? 0) + changelings);
  return {
    creatureType: mostCommon(creatureSubtypes),
    cardType: mostCommon(new Map([...cardTypes].filter(([type]) => !allowed || allowed.includes(type))), CARD_TYPE_WORDS),
  };
}
// The generic discount the permanents already on the battlefield give this spell; coloured pips never change.
// #863: a colour/colorless subject cannot be checked against a spell with no known colour list. The clause
// matches nothing (conservative), but the caller can count the meeting so the report shows the unknown.
function unknownColourMeeting(clause, spell) {
  if (cardColors(spell)) return false;
  if (clause.groups.some(group => group.every(word => spellHasWord(word, spell)))) return false;
  return clause.groups.some(group => group.some(isColourWord)
    && group.every(word => isColourWord(word) || spellHasWord(word, spell)));
}
function staticDiscount(spell, permanents, chosenTypes, onUnknownColour = null) {
  let discount = 0;
  for (const permanent of permanents) {
    for (const clause of staticReducersOf(permanent.card)) {
      if (clause.chosen && !(chosenTypes?.[clause.chosen] && spellHasWord(chosenTypes[clause.chosen], spell))) continue;
      if (!staticClauseLive(clause)) continue;
      if (onUnknownColour && unknownColourMeeting(clause, spell)) onUnknownColour(permanent, clause, spell);
      if (clause.groups.some(group => group.every(word => spellHasWord(word, spell)))) discount += clause.generic;
    }
  }
  return discount;
}

// An effect that grants convoke, improvise, delve or affinity to other spells.
// "a spell that has convoke" is a payoff that watches the mechanic, not a grant,
// so a "that" immediately before the verb is excluded.
const COST_GRANTOR = /[^.\n]*\b(?:spells?|cards?)\b[^.\n]*\b(?<!that )(?:have|has|gains?)\s+(?:convoke|improvise|delve|affinity)\b[^.\n]*\./gi;
// A card's own alternative-cost keyword is a keyword line, not prose. The
// keyword may follow another keyword on the same line ("Flash; convoke"), so a
// line start or a "; " / ", " separator before it counts.
const ALTERNATIVE_COST_KEYWORD = /(?:^|[;,]\s*)((Convoke|Improvise|Delve)\b(?: \([^)\n]*\))?)/gim;

function normalizeBoardAssumptions(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('boardAssumptions must be an object');
  for (const [key, count] of Object.entries(value)) {
    if (!BOARD_COST_ASSUMPTIONS.has(key)) throw new TypeError(`unknown board assumption: ${key}`);
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`board assumption ${key} must be a non-negative integer`);
  }
  return value;
}

function boardCostClauses(card) {
  const text = String(card.oracle_text ?? '');
  if (!text) return [];
  const clauses = [], affinitySpans = [];
  for (const match of text.matchAll(AFFINITY_COST)) {
    affinitySpans.push([match.index, match.index + match[0].length]);
    if (!hasOwnAffinity(text, match)) continue;
    const key = AFFINITY_SUBJECTS.get(match[1].toLowerCase());
    clauses.push({ text: match[0].trim(), kind: key ? 'reduction' : 'unsupported', key, per: 1, boardDependent: true,
      reason: 'board-dependent cost reduction not modelled' });
  }
  const insideAffinity = (index) => affinitySpans.some(([start, end]) => index >= start && index < end);
  for (const match of text.matchAll(SELF_COST_REDUCTION)) {
    if (insideAffinity(match.index)) continue;
    const clause = match[0].trim();
    const perEach = clause.match(/^This spell costs \{(\d+)\} less to cast for each ([^.;\n]+?)\.$/i);
    const subject = perEach?.[2].toLowerCase().replace(/\s+/g, ' ').trim();
    const key = subject ? BOARD_COST_SUBJECTS.get(subject) : null;
    if (perEach && key) clauses.push({ text: clause, kind: 'reduction', key, per: Number.parseInt(perEach[1], 10), boardDependent: true });
    else {
      const boardDependent = /\b(?:you control|on the battlefield)\b/i.test(clause);
      clauses.push({ text: clause, kind: 'unsupported', boardDependent,
        reason: boardDependent ? 'board-dependent cost reduction not modelled' : 'cost reduction not modelled' });
    }
  }
  for (const match of text.matchAll(STATIC_COST_REDUCTION)) {
    const clause = match[0].trim();
    clauses.push(staticReducerClause(clause, text, card) ?? { text: clause, kind: 'unsupported', boardDependent: false, reason: 'static cost reduction not modelled' });
  }
  for (const match of text.matchAll(CHOSEN_STATIC_COST_REDUCTION)) {
    const clause = match[0].trim();
    clauses.push(staticReducerClause(clause, text, card) ?? { text: clause, kind: 'unsupported', boardDependent: false, reason: 'static cost reduction not modelled' });
  }
  const grantorSpans = [...text.matchAll(COST_GRANTOR)];
  const insideGrantor = (index) => grantorSpans.some((match) => index >= match.index && index < match.index + match[0].length);
  for (const match of grantorSpans) {
    clauses.push({ text: match[0].trim(), kind: 'unsupported', boardDependent: false, reason: 'cost grantor not modelled' });
  }
  for (const match of text.matchAll(ALTERNATIVE_COST_KEYWORD)) {
    if (insideGrantor(match.index)) continue;
    const mechanic = match[2].toLowerCase();
    const delve = mechanic === 'delve';
    clauses.push({ text: match[1].trim(), kind: 'unsupported', boardDependent: !delve, mechanic,
      reason: delve ? 'graveyard-dependent alternative cost not modelled' : 'board-dependent alternative cost not modelled' });
  }
  const unique = new Map();
  for (const clause of clauses) if (!unique.has(clause.text)) unique.set(clause.text, clause);
  return [...unique.values()];
}

// A card's own cost-modifier limits (not static reducers or grantors, which change other spells).
// The clause text inside a tracked-mode own-cost exception reason.
export const TRACKED_OWN_COST_REASON = /^(?:board-dependent |graveyard-dependent )?(?:cost reduction|alternative cost) not modelled: "(.*)"$/;
const OWN_COST_LIMIT = /^(?:board-dependent |graveyard-dependent )?(?:cost reduction|alternative cost) not modelled/;

function assessBoardCosts(deck, boardAssumptions, { trackBoard = false } = {}) {
  const limits = new Map(), reductions = new Map(), modelled = new Map(), tracked = new Map(), statics = new Map();
  const allClauses = [...deck.commanders, ...deck.main].flatMap(entry => boardCostClauses(entry.card));
  const chosenTypes = deckChosenTypes(deck, allClauses), chosenKinds = new Set();
  const addLimit = (name, quantity, reason) => {
    const key = `${name}\u0000${reason}`;
    const existing = limits.get(key);
    if (existing) existing.quantity += quantity;
    else limits.set(key, { name, quantity, reason });
  };
  for (const entry of [...deck.commanders, ...deck.main]) {
    const clauses = boardCostClauses(entry.card);
    if (!clauses.length) continue;
    const name = entry.card.name ?? 'unknown';
    let reduction = 0, applied = 0, trackedApplied = 0;
    for (const clause of clauses) {
      // #814: applied at cast time from the permanents the sim cast, whatever the board mode.
      if (clause.kind === 'static') {
        // #821: a subtype word must be on a real type line, and a chosen type must resolve for this deck.
        if (!staticClauseLive(clause) || (clause.chosen && !chosenTypes[clause.chosen])) {
          addLimit(name, entry.quantity, `static cost reduction not modelled: "${clause.text}"`);
          continue;
        }
        statics.set(name, (statics.get(name) ?? 0) + entry.quantity);
        if (clause.chosen) chosenKinds.add(clause.chosen);
        continue;
      }
      // The tracked board pays convoke and improvise at cast time from tapped permanents.
      if (trackBoard && (clause.mechanic === 'convoke' || clause.mechanic === 'improvise')) {
        trackedApplied += 1;
        continue;
      }
      if (clause.kind !== 'reduction') {
        const reason = `${clause.reason}: "${clause.text}"`;
        addLimit(name, entry.quantity, reason);
        continue;
      }
      if (trackBoard) {
        // Cast-time counts are game state, not a pre-game assumption.
        trackedApplied += 1;
        continue;
      }
      const assumed = boardAssumptions ? boardAssumptions[clause.key] : null;
      if (assumed != null) {
        reduction += clause.per * assumed;
        applied += 1;
        continue;
      }
      addLimit(name, entry.quantity, `board-dependent cost reduction not modelled: "${clause.text}"`);
    }
    if (trackBoard) {
      if (trackedApplied) tracked.set(name, (tracked.get(name) ?? 0) + entry.quantity);
      continue;
    }
    if (!applied || !reduction) continue;
    reductions.set(entry.card, reduction);
    const key = `${name}\u0000${reduction}`;
    const model = modelled.get(key);
    if (model) model.quantity += entry.quantity;
    else modelled.set(key, { name, quantity: entry.quantity, reduction });
  }
  return { limits: [...limits.values()], reductions, modelled: [...modelled.values()], tracked: [...tracked].map(([name, quantity]) => ({ name, quantity })),
    statics: [...statics].map(([name, quantity]) => ({ name, quantity })), chosenTypes, chosenKinds: [...chosenKinds] };
}

function applyBoardCostReductions(deck, reductions) {
  const project = (entries) => entries.map((entry) => {
    const reduction = reductions.get(entry.card);
    if (!reduction) return entry;
    const cost = infoOf(entry.card).cost;
    if (!cost) return entry;
    return { ...entry, card: { ...entry.card, costOverride: {
      generic: Math.max(0, cost.generic - reduction),
      hard: [...cost.hard],
      hybrids: cost.hybrids.map((hybrid) => ({ colours: [...hybrid.colours], generic: hybrid.generic })),
    } } };
  });
  const commanders = project(deck.commanders), main = project(deck.main);
  return { ...deck, commanders, main, entries: [...commanders, ...main] };
}

// Count the board the sim actually built: lands it played or ramped in, plus
// permanents it cast. Tokens, removal, temporary effects and opponents do not
// exist in the goldfish, so they never enter these counts.
function trackedBoardCounts(battlefield, permanents) {
  const cards = [...battlefield.map((entry) => entry.card), ...permanents.map((entry) => entry.card)];
  const count = (type) => cards.filter((card) => new RegExp(`\\b${type}\\b`, 'i').test(String(card?.type_line ?? ''))).length;
  const creatures = count('Creature');
  return {
    creatures,
    creaturesOnBattlefield: creatures,
    artifacts: count('Artifact'),
    enchantments: count('Enchantment'),
    lands: count('Land'),
    permanents: cards.length,
  };
}

// The generic half of a board-cost clause is reduced by the counts at this cast;
// coloured and hybrid pips never change and the generic floor is zero.
export function trackedBoardCost(card, cost, counts) {
  if (!cost || !counts) return cost;
  let reduction = 0;
  for (const clause of boardCostClauses(card)) {
    if (clause.kind === 'reduction') reduction += clause.per * (counts[clause.key] ?? 0);
  }
  if (reduction <= 0) return cost;
  return { ...cost, generic: Math.max(0, cost.generic - reduction) };
}

// Convoke and improvise are payment-time choices. This is pure: the castability
// probe and the actual cast both call it, and the caller marks the returned taps.
// A chosen tapper that is also a mana rock loses its source before payCost, so a
// rock can never pay both its mana and improvise for the same spell.
export function trackedPayment(sources, card, cost, { permanents = [], battlefield = [], turn = 0 } = {}) {
  if (!cost) return null;
  const clauses = boardCostClauses(card);
  const convoke = clauses.some(clause => clause.mechanic === 'convoke');
  const improvise = clauses.some(clause => clause.mechanic === 'improvise');
  const noMana = /\bYou can't spend mana to cast this spell\./i.test(card.oracle_text ?? '');
  const direct = noMana ? null : payCost(sources, cost, card);
  if (direct) return { remaining: direct, taps: [] };
  if (!convoke && !improvise) return null;
  const untapped = (permanent) => permanent && permanent.tappedTurn !== turn && !(permanent.enteredTurn === turn && permanent.tappedOnEntry);
  const convokeTaps = convoke
    ? [...permanents, ...battlefield].filter(permanent => untapped(permanent) && /\bCreature\b/i.test(String(permanent.card?.type_line ?? '')))
    : [];
  const improviseTaps = improvise
    ? [...permanents, ...battlefield].filter(permanent => untapped(permanent) && /\bArtifact\b/i.test(String(permanent.card?.type_line ?? '')))
    : [];
  const sourceOf = (source, permanent) => source.rock?.permanent === permanent || source.landEntry === permanent;
  const hasRockSource = (permanent) => sources.some(source => sourceOf(source, permanent));
  // Prefer taps that do not compete with the mana pool: creatures, then plain
  // artifacts, then artifacts that are also mana rocks.
  const rank = (permanent) => (convokeTaps.includes(permanent) && !hasRockSource(permanent) ? 0 : hasRockSource(permanent) ? 2 : 1);
  const genericTaps = [...new Set([...convokeTaps, ...improviseTaps])].sort((a, b) => rank(a) - rank(b));
  let best = null;
  const used = [];
  const pips = [...cost.hard.map(colour => ({ colours: [colour], generic: 0 })), ...cost.hybrids];
  const considerColours = (index, remainingPips, generic) => {
    if (index === pips.length) {
      const available = genericTaps.filter(permanent => !used.includes(permanent));
      for (let count = 0; count <= Math.min(generic, available.length); count += 1) {
        const chosen = available.slice(0, count);
        const remainingSources = sources.filter(source => ![...used, ...chosen].some(permanent => sourceOf(source, permanent)));
        const paid = noMana
          ? (generic === count && remainingPips.length === 0 ? remainingSources : null)
          : payCost(remainingSources, { generic: generic - count, hard: [], hybrids: remainingPips }, card);
        if (paid) {
          const candidate = { remaining: paid, taps: [...used, ...chosen] };
          if (!best || candidate.taps.length < best.taps.length) best = candidate;
          break;
        }
      }
      return;
    }
    const pip = pips[index];
    // Mana may pay this pip; convoke may pay it with a matching creature instead.
    if (!noMana) considerColours(index + 1, [...remainingPips, pip], generic);
    if (pip.generic) considerColours(index + 1, remainingPips, generic + pip.generic);
    const seen = new Set();
    for (const tap of convokeTaps.filter(permanent => !used.includes(permanent) && pip.colours.some(colour => (permanent.card?.colors ?? []).includes(colour)))) {
      // Sources with different mana options are not interchangeable.
      const mana = sources.filter(source => sourceOf(source, tap)).map(source => [
        [...source.colours].sort(), source.restrictedLand, source.dependentLand, source.worldTree, source.printedColours,
      ]);
      const key = JSON.stringify([[...(tap.card?.colors ?? [])].sort(), hasRockSource(tap), mana]);
      if (seen.has(key)) continue;
      seen.add(key);
      used.push(tap);
      considerColours(index + 1, remainingPips, generic);
      used.pop();
    }
  };
  considerColours(0, [], cost.generic);
  return best;
}

// What the deployment-total metric cannot count, using the existing limit
// mechanisms. Any entry means the run's total is a floor, not a complete sum.
function deploymentLimits(deck, modelCoverage, unknownCards) {
  const limits = [];
  const seen = new Set();
  const add = (name, quantity, reason) => {
    if (seen.has(name)) return;
    seen.add(name);
    limits.push({ name, quantity, reason });
  };
  for (const entry of unknownCards) add(entry.name, entry.quantity, entry.reason);
  for (const entry of modelCoverage.limits) add(entry.name, entry.quantity, entry.reason);
  if (deck.commanders.length > 2) add('Commanders', deck.commanders.length, 'three or more commanders are not modelled');
  for (const entry of [...deck.commanders, ...deck.main]) {
    const info = infoOf(entry.card);
    if (info.land) continue;
    if (info.uncastable) add(info.name, entry.quantity, 'no modelled mana cost or mana value');
    else if (!hasSupportedManaCost(entry.card, true)) add(info.name, entry.quantity, 'unsupported mana symbols');
  }
  return limits;
}

export const SIM_APPROXIMATIONS = [
  'verified checklands use printed battlefield land subtypes; other conditional lands are tapped on turns 1-2 and untapped from turn 3; land-type-changing effects are not modelled',
  'a fetch land is replaced by a basic of a needed colour entering tapped (verified Fabled Passage: untapped when it arrives as the fourth land or later); two-type searches find an eligible land and follow its entry and search text; life payments are assumed payable because life is not tracked; a fetch with no eligible target is not activated and adds no mana; land ramp puts one basic onto the battlefield tapped (extra lands to hand are ignored)',
  'verified Shire Terrace enters untapped and taps for {C}; its optional {1} paid search is taken when another untapped source can pay and a basic of a needed colour remains, otherwise declined',
  'ramp permanents, including treasure makers and other permanents that add mana only once, are treated as permanent one-mana sources starting the turn after casting; one-shot mana from instants and sorceries is not modelled',
  "verified bounce lands (exact Karoo text, e.g. Azorius Chancery and Guildless Commons) add one mana per symbol and return a land (another land that would enter untapped first, tapped for mana before it leaves; itself if none); other multi-mana lands are not modelled",
  'the first commander is simulated and cast once; it is never recast, so commander tax never applies',
  'spells do nothing except ramp; there is no opponent, interaction or spell-based card draw',
  'hybrid pips use either colour, X is 0, and Phyrexian pips are paid with their colour',
  'colour checks are per source; {C} must be paid by a colourless source; snow and colourless hybrid symbols are unsupported with unknown timing and are never paid as generic',
  'missing mana_cost or cmc is checked on nonland cards; a land with no known mana is reported and adds none; a mana source with no unaided colour adds one generic-only mana',
  'joined costs remaining after supported face projection are unsupported and not cast; this cost guard selects no face or mode, and later permissions remain unmodelled',
  'land policy v2: after avoiding self-bounce, prefer printed-cost ramp in hand, a printed-cost commander cast, then fewer missing mandatory commander pips; play a needed tapped source early if another pip remains, otherwise prefer untapped entry and colours in hand; searches estimated in name order without future draws',
  'mulligan bottoms keep lands first, then bottom the highest-mana-value nonland',
  'verified Adventure cards offer either half at its own cost; the Adventure half exiles the card and permits only its creature half later from exile; only ramp halves have an effect',
];
const OMEN_APPROXIMATION = 'verified Omen cards offer either half at its own cost; the Omen half shuffles the card into its owner\'s library with no exile permission and no later creature half; only ramp halves have an effect';
const SPLIT_APPROXIMATION = 'verified split-layout cards offer either half at its own printed cost from hand; Fuse also offers both halves at the sum of their costs, with legal targets not checked; an Aftermath half is offered only from the graveyard after the front half was cast, and exiles the card; a Room door cast leaves the other door as an unlock at its own cost without a second cast, and an unlock is not counted as a cast; only ramp halves have an effect';
const PREPARE_APPROXIMATION = 'verified prepare cards become prepared when the goldfish reaches their reviewed trigger (entering, a land entering, an upkeep, the first main phase, or a supported cast event), creating one ephemeral copy of their printed spell in exile at its printed cost; casting the copy unprepares that creature and the copy ceases to exist without going to a graveyard or hand, while the physical card stays on the battlefield; copies use the per-game copy budget of 100 and the run fails explicitly if it is exceeded; only ramp spell copies have an effect';
const MAX_PREPARE_COPIES = 100;
const withFaceLines = (lines, projection) => {
  const extra = [];
  if (projection.prepares?.length) extra.push(PREPARE_APPROXIMATION);
  if (projection.omens?.length) extra.push(OMEN_APPROXIMATION);
  if (projection.splits?.length) extra.push(SPLIT_APPROXIMATION);
  return extra.length ? [...lines, ...extra] : lines;
};
const SHIRE_APPROXIMATION = SIM_APPROXIMATIONS.find(line => /verified Shire Terrace/.test(line));
const withPaidSearchLines = (lines, names, stats, games) => names.length
  ? lines.flatMap(line => line === SHIRE_APPROXIMATION ? names.map(name => {
      const { taken = 0, declined = 0, retried = 0 } = stats.get(name) ?? {};
      return `verified ${name} enters untapped and taps for {C}; its optional paid search is modelled: pay {1} with the least flexible other untapped source (no colour a card in hand needs first, then the fewest produced colours, then the last in battlefield order), tapping that source for the turn and sacrificing ${name} for a basic of a needed colour entering tapped; no needed basic or no other source declines the search and ${name} stays, with the same offer repeated at the start of each later turn while it is untapped and unsearched; this run: ${taken} taken (${retried} retried on a later turn), ${declined} declined when played over ${games} games`;
    }) : [line])
  : lines;
const approximationsFor = (modelProjection) => withFaceLines(SIM_APPROXIMATIONS, modelProjection);

// stats.mjs imports mulberry32 from this module, so keep the Wilson formula here rather than import back.
function wilsonInterval(wins, games) {
  if (!games) return null;
  const z = 1.959963984540054;
  const rate = wins / games;
  const z2 = z ** 2;
  const denominator = 1 + z2 / games;
  const centre = (rate + z2 / (2 * games)) / denominator;
  const margin = z * Math.sqrt(rate * (1 - rate) / games + z2 / (4 * games ** 2)) / denominator;
  return { low: wins === 0 ? 0 : centre - margin, high: wins === games ? 1 : centre + margin };
}

// Observe the existing policy without consuming RNG or changing its choices.
function trackCardCastability(deck, turns) {
  const rows = new Map();
  const hasOmen = [...deck.main, ...deck.commanders].some(entry => Boolean(entry.card.omen));
  const hasSplit = [...deck.main, ...deck.commanders].some(entry => Boolean(entry.card.split));
  const hasPrepare = [...deck.main, ...deck.commanders].some(entry => Boolean(entry.card.prepare));
  for (const [section, entries] of [['main', deck.main], ['commander', deck.commanders]]) {
    for (const { card, quantity } of entries) {
      const info = infoOf(card);
      if (info.land && !String(card.type_line).includes('//')) continue;
      const key = `${section}:${card.name}`;
      if (rows.has(key)) { rows.get(key).quantity += quantity; continue; }
      const supportedCost = hasSupportedManaCost(card);
      const reason = section === 'commander' && deck.commanders.length > 2 ? 'three or more commanders are not modelled'
        : info.uncastable || info.land || String(card.type_line).includes('//') ? 'unsupported spell representation or missing cost'
        : !supportedCost ? 'unsupported mana symbols (including colourless and snow requirements)' : null;
      rows.set(key, { name: card.name, section, quantity, mana_cost: card.mana_cost ?? null,
        status: reason ? 'unsupported' : 'estimate', reason,
        counts: Array.from({ length: turns }, () => ({ seen: 0, payable: 0, cast: 0, ...(card.adventure || card.omen || card.split || card.prepare ? { faces: new Set() } : {}) })) });
    }
  }
  let first = new Map();
  const note = (card, section, metric, turn) => {
    const key = `${section}:${card.name}`;
    if (!rows.has(key)) return;
    if (!first.has(key)) first.set(key, {});
    first.get(key)[metric] ??= turn;
  };
  return {
    observe(hand, exile, sources, commanderInZone, turn, graveyard = [], payment = payCost) {
      for (const [zone, cards] of [['hand', hand], ['exile', exile], ['graveyard', graveyard]]) for (const card of cards) {
        if (infoOf(card).land) continue;
        note(card, 'main', 'seen', turn);
        for (const face of castFaces(card, zone)) if (payment(sources, infoOf(face).cost, face) != null) {
          note(card, 'main', 'payable', turn);
          rows.get(`main:${card.name}`)?.counts[turn - 1].faces?.add(face.face_name);
        }
      }
      for (const card of commanderInZone) {
        note(card, 'commander', 'seen', turn);
        if (payment(sources, infoOf(card).cost, card) != null) note(card, 'commander', 'payable', turn);
      }
    },
    cast(card, section, turn) { note(card, section, 'cast', turn); },
    endGame() {
      for (const [key, events] of first) for (let turn = 1; turn <= turns; turn++) {
        for (const metric of ['seen', 'payable', 'cast']) {
          if (events[metric] != null && events[metric] <= turn) rows.get(key).counts[turn - 1][metric]++;
        }
      }
      first = new Map();
    },
    report(games) {
      const estimate = (count, trials) => ({ count, trials, rate: trials ? count / trials : null, interval: wilsonInterval(count, trials) });
      return {
        schema_version: 1,
        model: 'goldfish estimate under the existing land/ramp/commander/spell policy; no opponent or spell-based draw',
        limits: [
          'mana spending restrictions, non-mana additional costs, cost reductions and alternative costs are not enforced',
          'each opportunity is tested separately against the full pre-spend pool; several spells can compete for that same mana',
          'payable describes mana availability, not legal targets, timing permissions or a recommendation to cast',
          ...(hasOmen ? ['Adventure and Omen face names are the union of faces payable on that turn across games'] : ['Adventure face names are the union of faces payable on that turn across games']),
          ...(hasSplit ? ['split-layout face names are the union of faces payable on that turn across games; an Aftermath half counts only from the graveyard and a Room door unlock is not counted'] : []),
          ...(hasPrepare ? ['prepare spell copies are payable only while the creature is prepared; a cast copy is not returned to a graveyard or hand'] : []),
        ],
        opportunity: hasPrepare
          ? 'at least one card was in hand or a prepare spell copy was in exile and a permitted face was payable after a land drop, before spending mana that turn; cumulative by turn'
          : 'at least one copy was in hand or an Adventure was in exile and a permitted face was payable after a land drop, before spending mana that turn; cumulative by turn',
        denominator: 'seen, payable and cast use all games; payableGivenSeen uses games where a copy had been seen by that turn; commander is available from the command zone',
        cards: [...rows.values()].map(({ counts, ...row }) => ({ ...row,
          byTurn: row.reason ? null : Object.fromEntries(counts.map(({ seen, payable, cast, faces }, index) => [index + 1, {
            ...(faces ? { faces: [...faces] } : {}),
            seen: estimate(seen, games), payable: estimate(payable, games),
            payableGivenSeen: estimate(payable, seen), cast: estimate(cast, games),
          }])),
        })),
      };
    },
  };
}

// Commander cast tables run from turn 2 through the requested simulation length.
function commanderCastTurns(turns) {
  return Array.from({ length: Math.max(0, turns - 1) }, (_, index) => index + 2);
}

function boardApproximation(assumptions, costs, trackBoard = false) {
  const chosen = costs.chosenKinds?.length
    ? `; "of the chosen type" reducers assume the deck's most common ${[
      costs.chosenKinds.includes('creatureType') ? `creature subtype (${costs.chosenTypes.creatureType})` : null,
      costs.chosenKinds.includes('cardType') ? `nonland card type (${costs.chosenTypes.cardType})` : null,
    ].filter(Boolean).join(' and ')}`
    : '';
  const reducerLine = costs.statics.length
    ? [`static cost reducers (plain generic discounts on spells a type, colour or subtype can name: ${costs.statics.map(entry => `${entry.name} x${entry.quantity}`).join('; ')}) take effect once the sim has cast them (ramp first, then the commander, then other spells, so a non-ramp reducer helps from the next turn) and lower only the generic part of later casts, commander tax included${chosen}; coloured, conditional, counted and zone-based reducers are not modelled`]
    : [];
  return [...boardCostLines(assumptions, costs, trackBoard), ...reducerLine];
}

function boardCostLines(assumptions, costs, trackBoard) {
  if (trackBoard) {
    const applied = costs.tracked.length ? costs.tracked.map((entry) => `${entry.name} x${entry.quantity}`).join('; ') : 'no card used it';
    return [`board costs tracked at cast time: affinity and board-keyed "for each" reductions use only permanents the sim itself put onto the battlefield (the lands it played or ramped in and the permanents and mana rocks it cast, counted by type); no tokens, removal, temporary effects or opponents are simulated; ${applied}; convoke and improvise tap only untapped permanents the sim cast at cast time (creatures for convoke, artifacts for improvise); a rock tapped for mana cannot also pay improvise; delve, "where X", conditional reductions and cost grantors are not modelled`];
  }
  if (!assumptions || !Object.keys(assumptions).length) return [];
  const declared = Object.entries(assumptions).map(([key, value]) => `${key}=${value}`).join(', ');
  const applied = costs.modelled.length ? costs.modelled.map((entry) => `${entry.name} x${entry.quantity} (${entry.reduction} generic less)`).join('; ') : 'no card used them';
  return [`board cost assumptions (fixed counts): ${declared}; ${applied}; board growth and opponents are not simulated`];
}

function unknownSimulationReport({ deck, originalDeck, prepared, seed, games, turns, removals, resolved, deployThreshold, boardAssumptions, trackBoard, openingCards }) {
  const nullTurns = (from, to) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, index) => [from + index, null]));
  const boardCosts = assessBoardCosts(deck, boardAssumptions, { trackBoard });
  return {
    status: 'unknown',
    label: `goldfish estimate: not run; ${resolved.reasons.join('; ')}`,
    seed,
    games,
    turns,
    profile: resolved.profile,
    play: resolved.play,
    reasons: resolved.reasons,
    ...(removals > 0 ? { removal: { removals, medianBackTurn: null, neverBackRate: null, medianTax: null } } : {}),
    commander: resolved.allowsCommanders === false ? null : deck.commanders[0]?.card.name ?? null,
    mulligan: { rate: null, averageHandSize: null },
    landDropEveryTurn: nullTurns(2, 5),
    commanderCast: { byTurn: Object.fromEntries(commanderCastTurns(turns).map((turn) => [turn, null])), medianTurn: null, neverCastRate: null },
    manaAvailable: nullTurns(1, 8),
    screwRate: null,
    floodRate: null,
    colourScrewRate: null,
    intervals: { mulligan: null, screw: null, flood: null, colourScrew: null, commanderNeverCast: null },
    deploy8: { medianTurn: null, neverRate: null },
    ...(deployThreshold != null ? { deployThreshold: {
      threshold: deployThreshold,
      horizon: turns,
      model: 'goldfish estimate',
      complete: false,
      limits: resolved.reasons.map(reason => ({ name: 'simulation profile', quantity: 1, reason })),
      medianTurn: null,
      byTurn: nullTurns(1, turns),
      neverRate: null,
    } } : {}),
    unknownCards: [...exceptions(deck), ...unsupportedCostLimits(deck), ...boardCosts.limits, ...prepareLimitCards(prepared.modelProjection)],
    modelCoverage: assessSimulationFaces(originalDeck),
    modelProjection: prepared.modelProjection,
    approximations: [...approximationsFor(prepared.modelProjection), ...boardApproximation(boardAssumptions, boardCosts, trackBoard)],
    ...(openingCards ? { openingCards: {
      kind: 'opening-card-correlation',
      status: 'unknown',
      model: 'goldfish estimate',
      caveat: OPENING_CARD_CAVEAT,
      reasons: resolved.reasons,
      minimumGames: OPENING_CARD_MIN_GAMES,
      settings: {
        seed,
        games,
        turns,
        startingHandSize: resolved.play?.startingHandSize ?? null,
        freeMulligans: resolved.play?.freeMulligans ?? null,
        minHandSize: resolved.play?.minHandSize ?? null,
        profile: resolved.profile?.id ?? null,
      },
      commanderCastGames: null,
      cards: [],
    } } : {}),
  };
}

// #367: one group per card, with every kept game in exactly one group. An
// uncast game sorts past the horizon, so a group whose median falls there stays
// visible as "not cast by T<turns>" instead of being dropped from the comparison.
function openingCardGroup(castTurns, horizon) {
  const games = castTurns.length;
  const castGames = castTurns.filter((turn) => turn != null).length;
  if (!games) return { games, castGames, medianTurn: null, medianNote: null };
  const median = distribution(castTurns.map((turn) => turn ?? horizon + 1)).median;
  if (median > horizon) {
    return { games, castGames, medianTurn: null, medianNote: `not cast by T${horizon}` };
  }
  return { games, castGames, medianTurn: median, medianNote: null };
}

// #367: describe each nonland card's commander-cast timing by whether it was in
// the kept opening hand. Small group sizes stay "too few games"; nothing is ranked.
function openingCardEvidence(stats, { seed, games, turns, resolved, commanderCastable, commanderCastGames }) {
  const settings = {
    seed,
    games,
    turns,
    startingHandSize: resolved.play?.startingHandSize ?? null,
    freeMulligans: resolved.play?.freeMulligans ?? null,
    minHandSize: resolved.play?.minHandSize ?? null,
    profile: resolved.profile?.id ?? null,
  };
  if (!commanderCastable) {
    return {
      kind: 'opening-card-correlation', status: 'unknown', model: 'goldfish estimate', caveat: OPENING_CARD_CAVEAT,
      reasons: ['no castable commander for commander-cast timing'], minimumGames: OPENING_CARD_MIN_GAMES,
      settings, commanderCastGames: null, cards: [],
    };
  }
  if (commanderCastGames === 0) {
    return {
      kind: 'opening-card-correlation', status: 'unknown', model: 'goldfish estimate', caveat: OPENING_CARD_CAVEAT,
      reasons: [`the commander was cast in 0 of ${games} games; no timing comparison`], minimumGames: OPENING_CARD_MIN_GAMES,
      settings, commanderCastGames: 0, cards: [],
    };
  }
  const cards = [...stats.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, stat]) => {
      const withCard = openingCardGroup(stat.withTurns, turns);
      const withoutCard = openingCardGroup(stat.withoutTurns, turns);
      const tooFewGames = withCard.games < OPENING_CARD_MIN_GAMES || withoutCard.games < OPENING_CARD_MIN_GAMES;
      return {
        name,
        openingGames: withCard.games,
        withCard,
        withoutCard,
        tooFewGames,
        note: tooFewGames ? 'too few games' : null,
      };
    });
  return {
    kind: 'opening-card-correlation', status: 'known', model: 'goldfish estimate', caveat: OPENING_CARD_CAVEAT,
    reasons: [], minimumGames: OPENING_CARD_MIN_GAMES, settings, commanderCastGames, cards,
  };
}

export function simulateDeck(deck, { games = 2000, seed = 0, turns = 10, perGame = false, cardCastability = false, deployThreshold = null, review = null, tags = null, removals = 0, keepRule = null, profile = COMMANDER_PROFILE, players = null, onTheDraw = false, boardAssumptions = null, trackBoard = false, openingCards = false, screenedOwnCost = [] } = {}) {
  if (deployThreshold != null && (!Number.isSafeInteger(deployThreshold) || deployThreshold <= 0)) {
    throw new RangeError('deployThreshold must be a positive integer');
  }
  if (trackBoard && boardAssumptions != null) {
    throw new TypeError('boardAssumptions and trackBoard cannot be combined; use one or the other');
  }
  boardAssumptions = normalizeBoardAssumptions(boardAssumptions);
  const resolved = resolvePlayProfile(profile, { players, onTheDraw });
  for (const entry of deck.main) {
    if (!entry?.card || typeof entry.card !== 'object') throw new TypeError('each main entry needs a card');
    if (!Number.isSafeInteger(entry.quantity) || entry.quantity < 1) throw new RangeError('card quantities must be positive integers');
  }
  // A profile with no commanders keeps a listed Commander heading out of the
  // library and reports no command-zone metrics.
  const simDeck = resolved.allowsCommanders === false
    ? { ...deck, commanders: [], entries: deck.main }
    : deck;
  const originalDeck = simDeck, prepared = prepareSimulationDeck(simDeck);
  const paidSearchNames = [...new Set([...originalDeck.commanders, ...originalDeck.main].map((entry) => infoOf(entry.card).paidSearch?.name).filter(Boolean))];
  deck = prepared.deck;
  const boardCosts = assessBoardCosts(deck, boardAssumptions, { trackBoard });
  if (boardCosts.reductions.size) deck = applyBoardCostReductions(deck, boardCosts.reductions);
  if (resolved.status !== 'known') {
    return unknownSimulationReport({ deck, originalDeck, prepared, seed, games, turns, removals, resolved, deployThreshold, boardAssumptions, trackBoard, openingCards });
  }
  // #207/#643: a signed review decides the cards it covers; a card it misses (a swapped-in
  // card) falls back to the mana-producer tag plus the text pattern, then the pattern alone,
  // exactly as analyze does.
  const isRampCard = (info) => classifyRamp(info.card, { tags, review }).isRamp;
  // The Commander keep rule is Commander guidance, selected by profile identity.
  // Other profiles use the generic land-count keep and their own resolved hand and
  // mulligan rules; an explicit user keep rule still overrides both.
  const profileKeep = isCommanderProfile(resolved.profile) ? (hand) => keepHand(hand, isRampCard) : genericKeepHand;
  const ramp = rampRole([...deck.commanders, ...deck.main], { tags, review });
  // Every mode seeds each game separately, so plain sim, swaps --sim and
  // sim --vs share the shuffles for game i even when one deck mulligans more.
  const libraryTemplate = [];
  for (const entry of deck.main) {
    for (let copy = 0; copy < entry.quantity; copy += 1) libraryTemplate.push(entry.card);
  }
  libraryTemplate.sort((a, b) => (a.name ?? '') < (b.name ?? '') ? -1 : (a.name ?? '') > (b.name ?? '') ? 1 : 0);
  // games: 0 inspects model coverage without sampling a hand.
  if (games > 0 && libraryTemplate.length < resolved.play.startingHandSize) {
    throw new RangeError(`the library needs at least ${resolved.play.startingHandSize} cards for an opening hand; it has ${libraryTemplate.length}`);
  }
  const multi = deck.commanders.length > 1;
  const commanders = deck.commanders.map(entry => infoOf(entry.card));
  const modeled = commanders.length <= 2;
  const commander = commanders[0] ?? null;
  const commanderTypes = String(commander?.card.type_line ?? '').split('—')[1]?.trim() ?? '';
  const chosenType = commanderTypes.startsWith('Time Lord') ? 'Time Lord' : commanderTypes.split(/\s+/)[0] || null;
  const restrictedNames = [...new Set(deck.main.map(entry => (infoOf(entry.card).restrictedLand ?? infoOf(entry.card).dependentLand)).filter(Boolean))];
  const partnerStats = multi ? commanders.map(info => ({ info, castable: modeled && !info.land && !info.uncastable && Boolean(info.cost), turns: [], byTurn: Object.fromEntries(commanderCastTurns(turns).map(turn => [turn, 0])) })) : null;
  // With partners, the combined commanderCast line counts a game once every commander is cast.
  const commanderCastable = multi ? modeled && partnerStats.some(p => p.castable) : Boolean(commander && !commander.land && !commander.uncastable && commander.cost);
  // #903: tracked mode leaves out an own-cost clause a caller screened for this exact deck (exact card name and clause text).
  const screenedClauses = new Set(trackBoard ? screenedOwnCost.map(({ name, clause }) => JSON.stringify([name, clause])) : []);
  const isScreened = entry => screenedClauses.has(JSON.stringify([entry.name, String(entry.reason ?? '').match(TRACKED_OWN_COST_REASON)?.[1]]));
  // #922: a commander's unmodelled own-cost clause leaves its cast timing unknown, unless #903 screened that exact clause.
  const costLimits = unsupportedCostLimits(deck);
  const uncertainCommander = new Set([
    ...boardCosts.limits.filter(limit => OWN_COST_LIMIT.test(limit.reason) && !isScreened(limit)).map(limit => limit.name),
    ...costLimits.map(limit => limit.name),
  ]);
  const commanderTimingKnown = commanderCastable && !costLimits.length && !commanders.some(info => uncertainCommander.has(info.name));
  const unknownCards = [...exceptions(deck), ...costLimits, ...boardCosts.limits, ...prepareLimitCards(prepared.modelProjection)];
  // #800: the speed reference reads commander cast turn and turn-4 mana. Each turn casts ramp, then the commander, then other
  // spells, and those add no mana, so a non-ramp card's own cost clause cannot move either. Everything else stays a limit.
  const commanderNames = new Set(deck.commanders.map(entry => entry.card.name));
  const cardsByName = new Map([...deck.commanders, ...deck.main].map(entry => [entry.card.name, entry.card]));
  // A prepare card can turn ready on a creature or third-spell cast, so a cheaper spell could move its ramp: stay strict.
  const hasPrepare = [...deck.commanders, ...deck.main].some(entry => entry.card.prepare);
  const speedUnknownCards = unknownCards.filter(entry => {
    if (isScreened(entry)) return false;
    const card = cardsByName.get(entry.name), info = card && infoOf(card);
    return trackBoard || restrictedNames.length || hasPrepare || !info || commanderNames.has(entry.name) || !OWN_COST_LIMIT.test(entry.reason)
      || info.land || card.adventure || card.omen || card.split || (isRampCard(info) && (info.isLandRamp || info.isRock));
  });
  const modelCoverage = assessSimulationFaces(originalDeck);
  const deployLimits = deployThreshold == null ? null : deploymentLimits(deck, modelCoverage, unknownCards);
  const castability = cardCastability ? trackCardCastability(deck, turns) : null;
  // #367: one row per nonland card in the library, counted from the kept hand.
  const openingCardStats = openingCards
    ? new Map([...new Set(deck.main.filter((entry) => !infoOf(entry.card).land).map((entry) => infoOf(entry.card).name))]
      .sort((left, right) => left.localeCompare(right))
      .map((name) => [name, { withTurns: [], withoutTurns: [] }]))
    : null;

  let mulliganGames = 0;
  let handTotal = 0;
  let screw = 0;
  let flood = 0;
  let colourScrew = 0;
  const landDrop = { 2: 0, 3: 0, 4: 0, 5: 0 };
  const commanderByTurn = Object.fromEntries(commanderCastTurns(turns).map((turn) => [turn, 0]));
  const commanderTurns = [];
  const manaAvailable = Object.fromEntries(Array.from({ length: turns }, (_, index) => [index + 1, []]));
  const deployTurns = [];
  const thresholdDeployTurns = [];
  const outcomes = [];
  const removalTurns = [], removalTaxes = [];
  const paidSearches = new Map();
  let unknownColourMeetings = 0;

  for (let game = 0; game < games; game += 1) {
    const gameRng = mulberry32(simulationGameSeed(seed, game));
    const opening = openingHand(libraryTemplate, gameRng, (hand) => keepRule?.(handFeatures(hand, hand.length, isRampCard)) ?? profileKeep(hand), {
      startingHandSize: resolved.play.startingHandSize,
      freeMulligans: resolved.play.freeMulligans,
      minHandSize: resolved.play.minHandSize,
    });
    const hand = opening.hand;
    const library = opening.library;
    const openingHandNames = openingCardStats
      ? new Set(hand.filter((card) => !infoOf(card).land).map((card) => infoOf(card).name))
      : null;
    const battlefield = [];
    const rocks = [];
    const permanents = [];
    const exile = [];
    const graveyard = [], rooms = [];
    // #863: each reducer card and spell card meeting is counted once per game, so repeated price checks do not inflate it.
    const gameUnknownColourMeetings = new Set();
    const noteUnknownColour = (permanent, clause, spell) => {
      gameUnknownColourMeetings.add(`${permanent.card.name}\0${clause.text}\0${spell.name}`);
    };
    // Cast-time cost hook. It reads only the board this game built, so it adds
    // no draw and leaves the cast order untouched.
    const costFor = (card, cost) => {
      const priced = trackBoard ? trackedBoardCost(card, cost, trackedBoardCounts(battlefield, permanents)) : cost;
      const discount = priced && boardCosts.statics.length ? staticDiscount(card, permanents, boardCosts.chosenTypes, noteUnknownColour) : 0;
      return discount ? { ...priced, generic: Math.max(0, priced.generic - discount) } : priced;
    };
    // Where a split-layout card goes after a half is cast from hand: an Aftermath front waits in the graveyard,
    // a Room's other door becomes an unlock; other splits are spent. Non-split cards are untouched.
    const settleSplit = (card, face) => {
      if (card.split?.kind === 'aftermath') graveyard.push(card);
      else if (card.split?.kind === 'room') rooms.push(face === card ? card.split.back : card);
    };
    let prepareCopies = 0, spellsCast = 0;
    // A prepared creature stays on the battlefield and leaves one ephemeral spell copy in exile.
    // Casting that copy unprepares it by spending the copy; the creature is never replaced.
    const prepareSources = new Map();
    const becomePrepared = (permanent) => {
      if (!permanent || permanent.prepared || !permanent.card.prepare) return;
      permanent.prepared = true;
      prepareCopies += 1;
      if (prepareCopies > MAX_PREPARE_COPIES) throw new Error('goldfish copy budget exceeded');
      const copy = prepareSpellCopy(permanent.card);
      prepareSources.set(copy, permanent);
      exile.push(copy);
    };
    const spendPrepareCopy = (card) => {
      const permanent = prepareSources.get(card);
      if (!permanent) return;
      permanent.prepared = false;
      prepareSources.delete(card);
    };
    const triggerPrepared = (trigger) => {
      for (const permanent of permanents) if (permanent.card.prepare?.trigger === trigger) becomePrepared(permanent);
    };
    const enterPermanent = (card) => {
      const permanent = { card, prepared: false };
      permanents.push(permanent);
      if (card.prepare?.trigger === 'enters') becomePrepared(permanent);
      return permanent;
    };
    // A cast trigger sees the battlefield before the new spell's permanent enters (#560).
    const noteSpellCast = (card, { fromHand = false } = {}) => {
      spellsCast += 1;
      const type = String(card?.type_line ?? '');
      if (/\bCreature\b/i.test(type)) triggerPrepared('cast_creature');
      const info = infoOf(card);
      if (fromHand && /\b(?:Instant|Sorcery)\b/i.test(type) && info.cmc != null && info.cmc >= 5) triggerPrepared('cast_instant_sorcery_mv5');
      if (spellsCast === 3) triggerPrepared('third_spell');
    };
    const landPlayed = {};
    let commanderInZone = Boolean(commanderCastable);
    let commanderTurn = null;
    const partnerTurns = multi ? commanders.map(() => null) : null;
    const castCounts = commanders.map(() => 0), backTurns = commanders.map(() => null);
    let taxPaid = 0;
    let cumulativeMv = 0;
    let firstDeploy = null;
    let firstThresholdDeploy = null;
    let gameScrew = false;
    let gameFlood = false;
    let gameColourScrew = false;

    const noteDeploy = (turn, manaValue) => {
      cumulativeMv += manaValue;
      if (firstDeploy == null && cumulativeMv >= 8) firstDeploy = turn;
      if (deployThreshold != null && firstThresholdDeploy == null && cumulativeMv >= deployThreshold) firstThresholdDeploy = turn;
    };

    for (let turn = 1; turn <= turns; turn += 1) {
      spellsCast = 0;
      triggerPrepared('upkeep');
      const naturalDraws = naturalDrawsOnTurn(resolved.play, turn);
      for (let draw = 0; draw < naturalDraws && library.length; draw += 1) hand.push(library.pop());

      const needed = neededColours(hand);
      // A paid search declined on an earlier turn is offered again before this turn's
      // land drop and casts, so a source that was missing then can pay now (#564).
      retryPaidSearches({ turn, battlefield, library, needed, rocks, permanents, chosenType, paidSearches });
      const pending = multi ? partnerStats.filter((p, i) => p.castable && partnerTurns[i] == null).map(p => p.info)
        : commanderInZone ? [commander] : [];
      const landIndex = chooseLand(hand, library, needed, turn, battlefield, pending, rocks, permanents, chosenType, isRampCard);
      if (landIndex >= 0) {
        const land = hand.splice(landIndex, 1)[0];
        playLand(land, turn, battlefield, library, needed, { rocks, permanents, chosenType, paidSearches });
        landPlayed[turn] = true;
        triggerPrepared('landfall');
      } else {
        landPlayed[turn] = false;
      }
      triggerPrepared('first_main');

      const sources = availableSources(battlefield, rocks, turn, permanents, chosenType, trackBoard);
      castability?.observe(hand, exile, sources, pending.map(info => info.card), turn, graveyard,
        trackBoard ? (available, cost, card) => trackedPayment(available, card, costFor(card, cost), { permanents, battlefield, turn })
          : boardCosts.statics.length ? (available, cost, card) => payCost(available, costFor(card, cost), card) : payCost);
      manaAvailable[turn].push(sources.some(source => source.restrictedLand || source.dependentLand || source.worldTree) ? sources.filter(source => source.restrictedLand === 'Ancient Ziggurat' || resolveRestrictedSource(source, null).colours.length).length : sources.length);
      let spent = sources;
      const pay = (card, cost) => {
        const adjusted = costFor(card, cost);
        if (trackBoard) return trackedPayment(spent, card, adjusted, { permanents, battlefield, turn });
        const remaining = payCost(spent, adjusted, card);
        return remaining ? { remaining, taps: [] } : null;
      };
      // A payment returned by `pay` is applied once the cast is real: mark the
      // convoke/improvise taps and the rocks whose mana this cast spent.
      const spend = (payment) => {
        if (!payment) return null;
        if (trackBoard) {
          const remains = source => payment.remaining.some(left => left === source || (source.rock && left.rock === source.rock) || (source.landEntry && left.landEntry === source.landEntry));
          for (const source of spent) if (!remains(source) && source.rock) {
            source.rock.tappedTurn = turn;
            if (source.rock.permanent) source.rock.permanent.tappedTurn = turn;
          }
          for (const source of spent) if (!remains(source) && source.landEntry) source.landEntry.tappedTurn = turn;
          for (const tap of payment.taps) tap.tappedTurn = turn;
        }
        return payment.remaining;
      };

      for (;;) {
        const picked = pickRamp(hand, exile, spent, isRampCard, graveyard, rooms, pay);
        if (!picked) break;
        const card = { hand, exile, graveyard, room: rooms }[picked.zone].splice(picked.index, 1)[0];
        const info = picked.info;
        if (picked.adventure) exile.push(card);
        else if (picked.omen) library.splice(Math.floor(gameRng() * (library.length + 1)), 0, card);
        else if (picked.zone === 'hand') settleSplit(card, info.card);
        spent = spend(pay(info.card, info.cost));
        if (picked.zone !== 'room') {
          castability?.cast(card, 'main', turn);
          noteSpellCast(info.card, { fromHand: picked.zone === 'hand' });
          if (picked.zone === 'exile') spendPrepareCopy(card);
        }
        // An unlock puts nothing new on the battlefield: the Room permanent came with its first door.
        let entered = null;
        if (picked.zone !== 'room' && /\b(?:Artifact|Creature|Enchantment|Planeswalker|Battle)\b/.test(info.card.type_line ?? '')) entered = enterPermanent(info.card);
        noteDeploy(turn, info.cmc);
        if (info.isLandRamp) {
          const basic = takeBasic(library, neededColours(hand));
          if (basic) {
            battlefield.push({ card: basic, enteredTurn: turn, tappedOnEntry: true });
            triggerPrepared('landfall');
          }
        } else if (info.isRock) {
          rocks.push({ colours: info.produced, castTurn: turn, permanent: entered });
        }
      }

      if (removals > 0) {
        const order = commanders.map((_, i) => i).sort((a, b) => (commanders[a].cmc ?? Infinity) - (commanders[b].cmc ?? Infinity) || a - b);
        for (const i of order) {
          const info = commanders[i];
          if (!modeled || info.land || info.uncastable || !info.cost || backTurns[i] != null) continue;
          const tax = 2 * castCounts[i];
          const payment = pay(info.card, { ...info.cost, generic: info.cost.generic + tax });
          if (!payment) continue;
          spent = spend(payment);
          taxPaid += tax;
          castCounts[i]++;
          if (castCounts[i] > removals) backTurns[i] = turn;
          if (multi) partnerTurns[i] = backTurns[i];
          castability?.cast(info.card, 'commander', turn);
          noteSpellCast(info.card);
          if (castCounts[i] > removals) enterPermanent(info.card);
          noteDeploy(turn, info.cmc);
        }
        commanderTurn = backTurns.length && backTurns.every(t => t != null) ? Math.max(...backTurns) : null;
        commanderInZone = commanderCastable && commanderTurn == null;
      } else if (multi) {
        const order = partnerStats.map((p, i) => i).sort((a, b) => partnerStats[a].info.cmc - partnerStats[b].info.cmc || a - b);
        for (const i of order) {
          const p = partnerStats[i];
          if (!p.castable || partnerTurns[i] != null) continue;
          const payment = pay(p.info.card, p.info.cost);
          if (payment) { spent = spend(payment); partnerTurns[i] = turn; castability?.cast(p.info.card, 'commander', turn); noteSpellCast(p.info.card); enterPermanent(p.info.card); noteDeploy(turn, p.info.cmc); }
        }
        commanderTurn = partnerTurns.some(t => t == null) ? null : Math.max(...partnerTurns);
        commanderInZone = commanderCastable && commanderTurn == null;
      } else if (commanderInZone) {
        const payment = pay(commander.card, commander.cost);
        if (payment) {
          spent = spend(payment);
          commanderInZone = false;
          commanderTurn = turn;
          castability?.cast(commander.card, 'commander', turn);
          noteSpellCast(commander.card);
          enterPermanent(commander.card);
          noteDeploy(turn, commander.cmc);
        }
      }

      for (;;) {
        const index = pickSpell(hand, spent, pay);
        if (index < 0) break;
        const card = hand.splice(index, 1)[0];
        const info = infoOf(card);
        settleSplit(card, card);
        spent = spend(pay(info.card, info.cost));
        castability?.cast(card, 'main', turn);
        noteSpellCast(info.card, { fromHand: true });
        if (/\b(?:Artifact|Creature|Enchantment|Planeswalker|Battle)\b/.test(info.card.type_line ?? '')) enterPermanent(info.card);
        noteDeploy(turn, info.cmc);
      }

      if (turn === 3 && battlefield.length <= 2) {
        screw += 1;
        gameScrew = true;
      }
      if (turn === 4 && colourScrewed(multi ? [...hand, ...partnerStats.filter((p, i) => p.castable && partnerTurns[i] == null).map(p => p.info.card)] : commanderInZone ? [...hand, commander.card] : hand, potentialSources(battlefield, rocks, permanents, chosenType))) {
        colourScrew += 1;
        gameColourScrew = true;
      }
      if (
        turn === 6 &&
        battlefield.length + hand.filter((card) => infoOf(card).land).length >= 7 &&
        hand.filter((card) => !infoOf(card).land).length <= 1
      ) {
        flood += 1;
        gameFlood = true;
      }
      for (let i = battlefield.length - 1; i >= 0; i--) {
        if (battlefield[i].returnAtEndOfTurn) hand.push(battlefield.splice(i, 1)[0].card);
      }
    }

    if (openingCardStats) {
      for (const [name, stat] of openingCardStats) {
        (openingHandNames.has(name) ? stat.withTurns : stat.withoutTurns).push(commanderTurn);
      }
    }

    if (removals > 0 && commanderTurn != null) { removalTurns.push(commanderTurn); removalTaxes.push(taxPaid); }
    castability?.endGame();
    if (perGame) outcomes.push([opening.mulligans > 0, gameScrew, gameFlood, gameColourScrew, commanderTurn]);
    if (opening.mulligans > 0) mulliganGames += 1;
    handTotal += opening.handSize;
    for (const n of [2, 3, 4, 5]) {
      if (n > turns) continue;
      let everyTurn = true;
      for (let turn = 1; turn <= n; turn += 1) {
        if (!landPlayed[turn]) {
          everyTurn = false;
          break;
        }
      }
      if (everyTurn) landDrop[n] += 1;
    }
    if (multi) partnerStats.forEach((p, i) => {
      const t = partnerTurns[i];
      if (t != null) { p.turns.push(t); for (const n of Object.keys(p.byTurn)) if (Number(n) <= turns && t <= Number(n)) p.byTurn[n]++; }
    });
    if (commanderCastable) {
      if (commanderTurn != null) {
        commanderTurns.push(commanderTurn);
        for (const n of Object.keys(commanderByTurn)) {
          if (n <= turns && commanderTurn <= Number(n)) commanderByTurn[n] += 1;
        }
      }
    }
    if (firstDeploy != null) deployTurns.push(firstDeploy);
    if (firstThresholdDeploy != null) thresholdDeployTurns.push(firstThresholdDeploy);
    unknownColourMeetings += gameUnknownColourMeetings.size;
  }

  const rate = (count) => (games ? round(count / games, 4) : null);
  const openingCardReport = openingCards
    ? openingCardEvidence(openingCardStats, {
      seed, games, turns, resolved, commanderCastable: commanderTimingKnown, commanderCastGames: commanderTurns.length,
    })
    : null;
  const thresholdByTurn = deployThreshold == null ? null : Object.fromEntries(
    Array.from({ length: turns }, (_, index) => [index + 1, rate(thresholdDeployTurns.filter(turn => turn <= index + 1).length)]),
  );
  const baseApproximations = removals > 0 ? SIM_APPROXIMATIONS.map((line, i) => i === 5 ? (modeled ? 'after ramp, commanders are cast in ascending mana value order; each is removed immediately after each cast until the requested removals are exhausted, then recast with 2 generic mana tax per earlier cast; missed theme payoffs are not modelled' : 'three or more commanders are not modelled and none are cast') : line) : multi ? SIM_APPROXIMATIONS.map((line, i) => i === 5 ? (modeled ? 'after ramp, commanders are cast once in ascending mana value order, with ties in list order; neither is recast, so commander tax never applies; the combined commander line and paired commander never cast count a game once every commander is cast' : 'three or more commanders are not modelled and none are cast') : line) : SIM_APPROXIMATIONS;
  const withLairs = deck.main.some(({ card }) => infoOf(card).lair)
    ? [...baseApproximations, 'a Lair is played only with a non-Lair land to return; that land can tap for mana this turn and returns to hand at end of turn']
    : baseApproximations;
  const withOmen = withFaceLines(withLairs, prepared.modelProjection);
  const boardCostApproximation = boardApproximation(boardAssumptions, boardCosts, trackBoard);
  const withBoard = boardCostApproximation.length ? [...withOmen, ...boardCostApproximation] : withOmen;
  const withPaidSearch = withPaidSearchLines(withBoard, paidSearchNames, paidSearches, games);
  const withUnknownColour = unknownColourMeetings
    ? [...withPaidSearch, `colour and colorless static reducers met spells with missing colours: ${unknownColourMeetings} reducer/spell meetings (each reducer card and spell card counted once per game); no discount was applied and those spells stayed at full cost`]
    : withPaidSearch;
  const label = `goldfish estimate: no opponent, simplified play, seed ${seed}, ${games} games`;
  return {
    ...(removals > 0 ? { removal: {
      removals,
      medianBackTurn: removalTurns.length ? distribution(removalTurns).median : null,
      neverBackRate: commanderCastable ? rate(games - removalTurns.length) : null,
      medianTax: removalTaxes.length ? distribution(removalTaxes).median : null,
    } } : {}),
    label,
    status: 'known',
    profile: resolved.profile,
    play: resolved.play,
    seed,
    games,
    turns,
    ramp,
    commander: commander?.name ?? null,
    mulligan: {
      rate: rate(mulliganGames),
      averageHandSize: games ? round(handTotal / games, 2) : null,
    },
    landDropEveryTurn: Object.fromEntries([2, 3, 4, 5].map((n) => [n, n <= turns ? rate(landDrop[n]) : null])),
    ...(multi ? { commanders: partnerStats.map(p => ({ name: p.info.name, status: !modeled ? 'not modelled' : uncertainCommander.has(p.info.name) ? 'unknown cost' : p.castable ? 'castable' : 'not castable', byTurn: Object.fromEntries(Object.entries(p.byTurn).map(([n, count]) => [n, p.castable && !uncertainCommander.has(p.info.name) && Number(n) <= turns ? rate(count) : null])), medianTurn: !uncertainCommander.has(p.info.name) && p.turns.length ? distribution(p.turns).median : null, neverCastRate: p.castable && !uncertainCommander.has(p.info.name) ? rate(games - p.turns.length) : null })) } : {}),
    commanderCast: {
      byTurn: Object.fromEntries(
        Object.keys(commanderByTurn).map((n) => [n, commanderTimingKnown && Number(n) <= turns ? rate(commanderByTurn[n]) : null]),
      ),
      medianTurn: commanderTimingKnown && commanderTurns.length ? distribution(commanderTurns).median : null,
      neverCastRate: commanderTimingKnown ? rate(games - commanderTurns.length) : null,
    },
    manaAvailable: Object.fromEntries(
      [...Array(8).keys()].map((index) => [index + 1, index + 1 <= turns ? distribution(manaAvailable[index + 1]) : null]),
    ),
    screwRate: turns >= 3 ? rate(screw) : null,
    floodRate: turns >= 6 ? rate(flood) : null,
    colourScrewRate: turns >= 4 ? rate(colourScrew) : null,
    intervals: {
      mulligan: wilsonInterval(mulliganGames, games),
      screw: turns >= 3 ? wilsonInterval(screw, games) : null,
      flood: turns >= 6 ? wilsonInterval(flood, games) : null,
      colourScrew: turns >= 4 ? wilsonInterval(colourScrew, games) : null,
      commanderNeverCast: commanderTimingKnown ? wilsonInterval(games - commanderTurns.length, games) : null,
    },
    deploy8: {
      medianTurn: deployTurns.length ? distribution(deployTurns).median : null,
      neverRate: rate(games - deployTurns.length),
    },
    ...(deployThreshold != null ? { deployThreshold: {
      threshold: deployThreshold,
      horizon: turns,
      model: 'goldfish estimate',
      complete: deployLimits.length === 0,
      limits: deployLimits,
      medianTurn: thresholdDeployTurns.length ? distribution(thresholdDeployTurns).median : null,
      byTurn: thresholdByTurn,
      neverRate: rate(games - thresholdDeployTurns.length),
    } } : {}),
    unknownCards,
    speedUnknownCards,
    modelCoverage,
    modelProjection: prepared.modelProjection,
    approximations: restrictedNames.length ? [...withUnknownColour, `restricted mana: ${restrictedNames.join(', ')}; spell restrictions, controlled land types and Plaza legendary colours are modelled; creature type chosen from the first commander; land entry effects, activated abilities, mulligan mana restrictions, other effects and World Tree on multi-mana lands are not modelled; unconditional sources are spent first`] : withUnknownColour,
    ...(castability ? { cardCastability: castability.report(games) } : {}),
    ...(openingCardReport ? { openingCards: openingCardReport } : {}),
    ...(perGame ? { perGame: outcomes } : {}),
  };
}

const PAIRED_METRICS = [
  ['mulligan', (game) => game[0], () => true],
  ['screw', (game) => game[1], (report) => report.turns >= 3],
  ['flood', (game) => game[2], (report) => report.turns >= 6],
  ['colourScrew', (game) => game[3], (report) => report.turns >= 4],
  ['commanderNeverCast', (game) => (game[4] == null ? 1 : 0), (report) => report.commanderCast.neverCastRate != null],
];

// B minus A over paired games: mean of the per-game differences, with a normal 95% interval.
export function pairedSimulationDifferences(first, second) {
  if (!first.perGame || !second.perGame) throw new Error('paired comparison needs perGame outcomes from both runs');
  if (first.games !== second.games || first.perGame.length !== second.perGame.length) {
    throw new Error('paired comparison needs the same number of games');
  }
  const games = first.perGame.length;
  const result = {};
  if (!games) {
    for (const [key] of PAIRED_METRICS) result[key] = null;
    return result;
  }
  for (const [key, outcome, applies] of PAIRED_METRICS) {
    if (!applies(first) || !applies(second)) {
      result[key] = null;
      continue;
    }
    const rateA = first.perGame.reduce((sum, game) => sum + outcome(game), 0) / games;
    const rateB = second.perGame.reduce((sum, game) => sum + outcome(game), 0) / games;
    const differences = first.perGame.map((game, index) => outcome(second.perGame[index]) - outcome(game));
    const difference = differences.reduce((sum, value) => sum + value, 0) / games;
    if (games < 2) {
      result[key] = { a: rateA, b: rateB, difference, low: null, high: null, verdict: 'unclear' };
      continue;
    }
    const variance = differences.reduce((sum, value) => sum + (value - difference) ** 2, 0) / (games - 1);
    const margin = 1.96 * Math.sqrt(variance / games);
    const low = difference - margin, high = difference + margin;
    result[key] = { a: rateA, b: rateB, difference, low, high, verdict: low > 0 ? 'higher' : high < 0 ? 'lower' : 'unclear' };
  }
  return result;
}
