import { cardColors } from './data.mjs';
import { isBasicLand, isLand, normalizeName } from './util.mjs';

// #413: leaf module for what sim.mjs needs from analysis.mjs, so analysis -> speed -> sim no longer cycles.
export const BLOOD_MOON_ORACLE_ID = '94fac5fe-97d5-4c12-a80c-8efff9d853ae';

// Reviewed against Oracle text; these identities supplement the community tags.
export const REVIEWED_LAND_DENIAL = {
  [BLOOD_MOON_ORACLE_ID]: ['Blood Moon', 'nonbasic lands become Mountains'],
  'b0967525-554b-41eb-b639-75fe36e0fe57': ['Destructive Force', 'each player sacrifices five lands'],
  '3e229329-65e4-4240-959a-b97b26908c0e': ['From the Ashes', 'disputed: destroyed nonbasic lands may be replaced with basics'],
  '5b8b1f03-9e2e-40f2-97e0-c9fb8d780d56': ['Wave of Vitriol', 'disputed: sacrificed nonbasic lands may be replaced with tapped basics'],
  '7cafc972-a6f5-4cac-a3d3-8a3ae36ffb1e': ['Upheaval', 'returns all permanents to hand'],
  'fddc93a2-912e-402a-9d0e-34f778e659ea': ['Sunder', 'returns all lands to hand'],
  '285ecbd5-ff7c-4919-ab0b-7fc05e5a0a0a': ['Worldpurge', 'returns all permanents to hand'],
  '5935e9b3-b9b9-413c-ba17-103f5792131a': ['Omen of Fire', 'returns all Islands to hand'],
  '6800d01c-345d-4932-a2a4-8df0fb1902f2': ['Magus of the Moon', 'nonbasic lands become Mountains'],
  '84910453-e5dc-4bff-8554-86a5f4ab2746': ['Harbinger of the Seas', 'nonbasic lands become Islands'],
  '1dcbd583-3388-4b34-a7cd-131648aa6abd': ['Winter Orb', 'players untap at most one land'],
  'a8cf1379-0195-4e11-b994-481ef1284245': ['Stasis', 'players skip untap steps'],
  // #1009 review: untagged mass bounce the text patterns miss (bounce is in a second sentence).
  'a7be1624-04cc-4ed5-8b05-63b633893dee': ['Planar Overlay', 'each player returns a land of each basic type'],
};

const splitSentences = (card) =>
  String(card.oracle_text ?? '')
    .toLowerCase()
    .split(/[.\n]/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

export const ROLE_PATTERNS = {
  ramp: (card) =>
    !isLand(card) &&
    (/\badd(?:s|ed)?\b[^.]*\bmana\b|\badd\s+\{[^}]+\}/i.test(card.oracle_text ?? '') ||
      (/\bsearch your library for[^.]*\b(?:land|forest|island|swamp|mountain|plains) cards?\b/i.test(
        card.oracle_text ?? '',
      ) &&
        /\bonto the battlefield\b/i.test(card.oracle_text ?? ''))),
  draw: (card) =>
    !isLand(card) && !/\bchoose one\b/i.test(card.oracle_text ?? '') &&
    (card.oracle_text ?? '').split(/[.\n]/).some((sentence) =>
      !/\bif\b(?! you do\b)[^.]*\bdraw/i.test(sentence) &&
      /\bdraw(?:s)? (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x|that many) cards?\b|\bdraw cards equal to\b/i.test(sentence)),
  removal: (card) => {
    const text = String(card.oracle_text ?? '').toLowerCase();
    if (!text) return false;
    const sentences = splitSentences(card);
    const blink = /exile target[^.]*you control/.test(text) && /return (?:it|that card) to the battlefield/.test(text);
    const spell = /^(?:instant|sorcery)\b/.test(String(card.type_line ?? '').split('//')[0].trim().toLowerCase());
    const noncreatureArtifact =
      /artifact/.test(String(card.type_line ?? '').toLowerCase()) && !/creature/.test(String(card.type_line ?? '').toLowerCase());
    for (const sentence of sentences) {
      // A sentence whose removal is conditional stays uncounted until reviewed.
      if (/^if\b/.test(sentence)) continue;
      const activated = /\{[^}]+\}[^:]*:/.test(sentence);
      if (
        /\b(?:destroy|exile) (?:up to )?(?:one |two |three |four |five |any number of )?target\b[^.]*\b(?:creature|artifact|enchantment|planeswalker|permanent)s?\b(?! cards?\b)/.test(sentence)
      ) {
        if (blink && /exile target[^.]*you control/.test(sentence)) continue;
        return true;
      }
      if (/\bcounter target\b[^.]*\bspell\b/.test(sentence)) return true;
      if (
        /\bdeals? (?:\d+|x) damage to (?:target|each of up to (?:one|two|three|four|\d+) target|each of (?:those|the chosen)) (?:creature|planeswalker)s?\b/.test(sentence)
      ) {
        // A late activated damage sink on a noncreature artifact is not its removal role.
        if (activated && noncreatureArtifact) continue;
        return true;
      }
      if (/\bdeals? damage equal to\b[^.]*\bto target (?:creature|planeswalker)\b/.test(sentence)) return true;
      // #681: a burn spell that deals numeric damage to any target is targeted removal.
      // X-damage drains (Consume Spirit) and damage engines on creatures/artifacts/
      // enchantments stay out: Alibou and Consume Spirit show reviewers do not count
      // "any target" damage on a permanent or a drain as removal. A quoted token or
      // granted ability (Burn Down the House, Flame Fusillade) is not the spell's own
      // removal either.
      if (spell && !sentence.includes('"') && /\bdeals? \d+ damage to any target\b/.test(sentence)) return true;
      if (/\bfights? (?:another )?target creature\b/.test(sentence) || /\bthose creatures fight each other\b/.test(sentence)) return true;
      if (/\btarget creature gets? (?:-\d+|-\w+)\/(?:-\d+|-\w+)/.test(sentence)) return true;
      if (/\btarget (?:player|opponent) sacrifices? (?:a|an|one|two|three|four|five|\d+) [^.]*?creatures?\b/.test(sentence)) return true;
      if (
        spell &&
        /\breturn (?:up to )?(?:one|two|three|four|five|six|\d+)? ?target\b[^.]*\b(?:nonland permanent|permanent|creature|artifact|enchantment|planeswalker)\b[^.]*\bto (?:its|their) owner'?s hand\b/.test(sentence) &&
        !/you control/.test(sentence)
      ) {
        return true;
      }
      if (/\bowner of target permanent shuffles it into their library\b/.test(sentence)) return true;
      if (/\bdestroy each creature chosen this way\b/.test(sentence)) return true;
      if (/\bdestroy each creature you don't control that was dealt damage\b/.test(sentence)) return true;
      if (/\bdestroy the chosen creatures?\b/.test(sentence)) return true;
    }
    return false;
  },
  wipes: (card) => {
    const text = String(card.oracle_text ?? '').toLowerCase();
    if (!text) return false;
    for (const sentence of splitSentences(card)) {
      // "If..." and "whenever ... dies" wipe clauses are conditional; they stay uncounted.
      if (/^if\b/.test(sentence)) continue;
      if (/\bwhenever\b[^,]*\bdies\b/.test(sentence)) continue;
      // Only the wording after the matched phrase, up to the next comma or sentence
      // end, can exclude it. Text before the match (Time Wipe's return) or after a
      // comma (Calamitous Cave-In's "where X is ... you control") does not.
      const tailAfter = (match) => sentence.slice(match.index + match[0].length).split(/[,.]/)[0];
      const destroyAll = /\b(?:destroy|exile) all (?:other )?(?:nonland |nonartifact |nontoken |tapped )*(?:creatures?|permanents?)\b(?! cards?\b)/.exec(sentence);
      if (destroyAll) {
        const tail = tailAfter(destroyAll);
        const except = /\bexcept\b[^,.]*/.exec(tail);
        const allowedExcept = except != null && /^except for (?:commanders|artifacts and lands)\b/.test(except[0]);
        const narrowWith = /\bwith(?:out)?\b/.test(tail) && !/\bwith mana value\b/.test(tail);
        if (!/\byou control\b/.test(tail) && (except == null || allowedExcept) && !narrowWith) return true;
      }
      const damageEach = /\bdeals? (?:[2-9]|\d{2,}|x) damage to each (?:other )?(?:non-[a-z-]+ )?creature\b(?! with\b)/.exec(sentence);
      if (damageEach) {
        const tail = tailAfter(damageEach);
        if (!/\byou control\b/.test(tail)) return true;
      }
      if (/\bdeals? damage equal to\b[^.]*\bto each (?:other )?creature\b/.test(sentence)) return true;
      // #681: repeatable or modal 1-damage sweeps are wipes, even though a one-shot 1-damage
      // ping is not. One-sided wording (Cosmotronic Wave), "with/without flying" (Take Down,
      // Hurly-Burly) and a self-sacrifice activation (Gangrenous Zombies) stay out.
      const pingEach =
        /\bdeals? 1 damage to each (?:other )?(?:non-[a-z-]+ )?creature\b(?! (?:with|without)\b)/.exec(sentence);
      if (pingEach) {
        const tail = tailAfter(pingEach);
        const oneSided =
          /\b(?:you don't control|opponents? control|target (?:player|opponent) controls|defending player controls)\b/.test(
            tail,
          );
        const repeatable = /\{[^}]+\}[^:]*:/.test(sentence) && !/\bsacrifice this\b/.test(sentence);
        const modal = /\bchoose (?:one|two|three|one or more)\b|\btiered\b/.test(text);
        if (!oneSided && !/\byou control\b/.test(tail) && (repeatable || modal)) return true;
      }
      if (/\b(?:all|each) creatures? get -\w+\/-(?:[1-9]\d*|x)\b/.test(sentence)) return true;
      if (/\bcreatures? (?:your opponents? control|you don't control) get -\w+\/-(?:[1-9]\d*|x)\b/.test(sentence)) return true;
      if (/\bput [^.]*?-\d+\/-\d+ counters? on each creature\b/.test(sentence)) return true;
    }
    return false;
  },
  counters: (card) => /\bcounter target (?:spell|ability)\b/i.test(card.oracle_text ?? ''),
  tutors: (card) => {
    const text = card.oracle_text ?? '';
    if (!/\bsearch your library for (?:a|an|one|two|three|up to [a-z0-9]+|\d+) [^.]*\bcard\b/i.test(text)) return false;
    return !/\bsearch your library for[^.]*\b(?:basic )?(?:land|forest|island|swamp|mountain|plains) cards?\b/i.test(
      text,
    );
  },
  extraTurns: (card) => /\btakes? [^.]*\bextra turns?\b|\bextra turns? after this one\b/i.test(card.oracle_text ?? ''),
  // #285: a repeat-sacrifice upkeep is a stax seed, not a tag hit. The wording
  // follows Braids, Cabal Minion and similar "each player's upkeep" effects.
  stax: (card) =>
    /\b(?:at the beginning of )?(?:each|every) (?:player's|opponent's) upkeep\b[^.]*\bsacrifices?\b/i.test(card.oracle_text ?? ''),
  massLandDenial: (card) =>
    Boolean(REVIEWED_LAND_DENIAL[card.oracle_id]) ||
    /\b(?:destroy|exile) all (?:other )?(?:(?:artifacts|creatures|enchantments|planeswalkers),? (?:and )?)*lands\b(?! you control)|\blands? (?:don't|do not) untap\b|\buntap (?:no|zero) lands\b/i.test(
      card.oracle_text ?? '',
    ),
};

// #438: what the deck can actually support for an enters-tapped-unless clause.
// Presence is enough: a conditional land stays conditional even when the deck has
// the support, because the support still has to be drawn or played.
export function landSupport(entries = [], { unknownCards = 0, commanders = 0, players = null } = {}) {
  const typeLines = [], oracleTexts = [], colors = new Set();
  let lands = 0, basicLands = 0, nonlandPermanents = 0, partial = false, colorsUnknown = false;
  for (const { card, quantity = 1 } of entries) {
    if (typeof card?.type_line !== 'string') {
      partial = true;
      continue;
    }
    typeLines.push(card.type_line.toLowerCase());
    if (card.oracle_text) oracleTexts.push(card.oracle_text.toLowerCase());
    // A spell face's colour cannot satisfy a coloured-permanent condition.
    for (const face of card.faces?.length ? card.faces : [card]) {
      if (/\b(?:instant|sorcery)\b/i.test(face.type_line ?? '')) continue;
      const faceColors = cardColors(face);
      if (!face.type_line || !faceColors) colorsUnknown = true;
      else for (const color of faceColors) colors.add(color);
    }
    if (isLand(card)) {
      lands += quantity;
      if (isBasicLand(card)) basicLands += quantity;
    } else if (!/\b(?:instant|sorcery)\b/i.test(card.type_line)) {
      nonlandPermanents += quantity;
    }
  }
  return { unknownCards, commanders, players, lands, basicLands, nonlandPermanents, typeLines, oracleTexts, colors, colorsUnknown, partial };
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const COLOR_NAMES = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
const numberWord = (word) => NUMBER_WORDS[word] ?? Number.parseInt(word, 10);

function splitAlternatives(text) {
  return text
    .replace(/\b(or more|or fewer)\b/g, (phrase) => phrase.replace(' ', '\u0000'))
    .split(/\s+or\s+/)
    .map((part) => part.replace(/\u0000/g, ' ').trim())
    .filter(Boolean);
}

function typeLineWordsMatch(facts, words) {
  return facts.typeLines.some((line) =>
    words.every((word) => new RegExp(`\\b${word.replace(/s$/, '')}s?\\b`).test(line)));
}

function createsType(facts, word) {
  const singular = word.replace(/s$/, '');
  return facts.oracleTexts.some((text) =>
    text.includes('token') && new RegExp(`\\b${singular}s?\\b`).test(text));
}

function typeRequirement(requirement, facts) {
  let req = requirement.trim().toLowerCase()
    .replace(/^you (?:control|have)\s+/, '')
    .replace(/^(?:a|an|the|any|another|other)\s+/, '')
    .replace(/\s+you control$/, '');
  if (!req) return 'unknown';
  // A shortfall is only known when no unresolved card could have supplied the support.
  const verdict = (supported) => supported ? 'supported' : facts.unknownCards > 0 || facts.partial ? 'unknown' : 'unsupported';
  const basicCount = /^(one|two|three|four|five|\d+) or more basic lands?\b/.exec(req);
  if (basicCount) return verdict(facts.basicLands >= numberWord(basicCount[1]));
  if (/^basic lands?\b/.test(req)) return verdict(facts.basicLands > 0);
  const landCount = /^(one|two|three|four|five|\d+) or more (other )?lands?\b/.exec(req);
  if (landCount) {
    const need = numberWord(landCount[1]) + (landCount[2] ? 1 : 0);
    return verdict(facts.lands >= need);
  }
  // #960: fast lands enter untapped while you control N or fewer other lands,
  // which any deck can have early, so they are conditional rather than always tapped.
  if (/^(one|two|three|four|five|\d+) or fewer (other )?lands?\b/.test(req)) return verdict(true);
  if (/^lands?\b/.test(req)) return verdict(facts.lands > 0);
  if (/^commanders?\b/.test(req)) return verdict(facts.commanders > 0);
  // A qualifier we do not model is unknown, never a silent pass.
  if (/\b(?:with|without|named|that|attached|equipped|enchanted|tapped|untapped|nontoken|token|modified|historic)\b/.test(req)) return 'unknown';
  const words = req.split(/[\s,]+/).filter(Boolean);
  const color = words.find((word) => ['white', 'blue', 'black', 'red', 'green', 'colorless'].includes(word));
  const permanent = words.includes('permanent') || words.includes('permanents');
  const typeWords = words.filter((word) => !['white', 'blue', 'black', 'red', 'green', 'colorless', 'permanent', 'permanents'].includes(word));
  // Colour plus a specific type needs a joined lookup, which this support model does not keep.
  if (color && typeWords.length) return 'unknown';
  if (permanent && !typeWords.length) {
    // A card whose colours are unknown could be the coloured permanent, so the absence is unknown.
    if (color) return facts.colors.has(COLOR_NAMES[color]) ? 'supported' : facts.colorsUnknown ? 'unknown' : verdict(false);
    return verdict(facts.nonlandPermanents > 0);
  }
  if (!typeWords.length) return 'unknown';
  if (typeLineWordsMatch(facts, typeWords)) return 'supported';
  if (typeWords.length === 1 && createsType(facts, typeWords[0])) return 'supported';
  return verdict(false);
}

function combineAlternatives(statuses) {
  if (statuses.includes('supported')) return 'supported';
  if (statuses.includes('unknown')) return 'unknown';
  return 'unsupported';
}

function conditionVerdict(text, facts) {
  const lower = String(text ?? '').toLowerCase();
  const opponents = /\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+) or more opponents\b/.exec(lower);
  if (opponents) {
    // The player count gives the opponents; without a count the table size is unknown.
    if (!Number.isInteger(facts.players) || facts.players < 2) return 'unknown';
    return facts.players - 1 >= numberWord(opponents[1]) ? 'supported' : 'unsupported';
  }
  // A comparative "more opponents" needs the other player's count, which this model does not have.
  if (/\bmore opponents\b/.test(lower)) return 'unknown';
  const reveal = /\breveal(?:ed)?\s+(?:a|an)\s+([^.;]+?)\s+cards?\b/.exec(lower);
  if (reveal) return combineAlternatives(splitAlternatives(reveal[1]).map((req) => typeRequirement(req, facts)));
  const control = /(?:unless|if) you control\s+([^.;]+)/.exec(lower);
  if (control) return combineAlternatives(splitAlternatives(control[1]).map((req) => typeRequirement(req, facts)));
  if (/\byou (?:control|have)\b/.test(lower)) return 'unknown';
  // Paying, sacrificing and similar costs are not a deck-support question.
  if (/\b(?:pay|sacrifice|discard|exile|return|tap|untap|remove)\b/.test(lower)) return 'supported';
  return 'unknown';
}

function conditionText(sentence, sentences) {
  const index = sentences.indexOf(sentence);
  if (index > 0 && /^\s*(?:if you don't|otherwise)\b/.test(sentence)) return `${sentences[index - 1]} ${sentence}`;
  return sentence;
}

export function classifyLandEntry(card, support = null) {
  if (!isLand(card)) return { tapped: 'none', support: null, condition: null };
  // Its optional paid search is not an immediate fetch; retain normal land entry/production.
  if (card.oracle_id === '619173f4-0403-49cd-9659-2fedd5028a90' && card.type_line === 'Land' && !(card.faces?.length ?? 0) &&
      card.oracle_text === '{T}: Add {C}.\n{1}, {T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.') return { tapped: 'none', support: null, condition: null };
  const landFace = card.faces?.find((face) => /\bLand\b/i.test(face.type_line ?? ''));
  const text = (landFace ? landFace.oracle_text ?? '' : card.oracle_text ?? '').toLowerCase();
  if (!text) return { tapped: 'none', support: null, condition: null };
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
  const entersTapped = sentences.filter((sentence) => /\benters (?:the battlefield )?tapped\b/.test(sentence));
  if (entersTapped.some((sentence) => !/(\bunless\b|\bif\b)/.test(sentence))) return { tapped: 'always', support: null, condition: null };
  if (entersTapped.length) {
    if (!support) return { tapped: 'conditional', support: null, condition: null };
    const conditions = entersTapped.map((sentence) => conditionText(sentence, sentences));
    const verdicts = conditions.map((condition) => conditionVerdict(condition, support));
    const status = verdicts.includes('unsupported') ? 'unsupported' : verdicts.includes('unknown') ? 'unknown' : 'supported';
    return { tapped: status === 'unsupported' ? 'always' : 'conditional', support: status, condition: conditions.join(' / ') };
  }
  if (
    /\bsearch your library for[^.]*\b(?:land|forest|island|swamp|mountain|plains)\b[^.]*\bcards?\b[^.]*\bonto the battlefield tapped\b/.test(text) ||
    /\bsearch your library for[^.]*\b(?:land|forest|island|swamp|mountain|plains)\b[^.]*\bcards?\b[^.]*enters (?:the battlefield )?tapped\b/.test(text)
  ) {
    return { tapped: 'fetch', support: null, condition: null };
  }
  return { tapped: 'none', support: null, condition: null };
}

export function classifyLand(card, support = null) {
  return classifyLandEntry(card, support).tapped;
}

export const RAMP_SOURCES = {
  review: 'signed review',
  tag: 'Scryfall Tagger mana-producer + text pattern',
  pattern: 'text pattern (no tag data)',
};

// #207/#643: one ramp decision for analyze and sim: a signed review wins for the cards it
// covers, then Scryfall's mana-producer tag unioned with the text pattern when that tag is
// in the file, then the text pattern alone. The broader `ramp` root is not used: it fails
// the 95% precision bar on the #383 corpus (docs/ANALYZE_CONTRACT.md).
export function classifyRamp(card, { tags = null, review = null } = {}) {
  const reviewed = rampReviewLookup(review);
  if (reviewed) {
    const name = normalizeName(card.name ?? '');
    const covered = reviewed.covered ? reviewed.covered.has(name) : !reviewed.missing.has(name);
    if (covered) return { isRamp: reviewed.ramp.has(name), source: RAMP_SOURCES.review };
  }
  const producerIds = tags?.tags?.get?.('mana-producer');
  const byPattern = ROLE_PATTERNS.ramp(card);
  if (producerIds?.size) {
    const byTag = !isLand(card) && Boolean(card.oracle_id) && producerIds.has(card.oracle_id);
    return { isRamp: byTag || byPattern, source: RAMP_SOURCES.tag, byTag, byPattern };
  }
  return { isRamp: byPattern, source: RAMP_SOURCES.pattern, byTag: false, byPattern };
}

function rampReviewLookup(review) {
  if (review == null || typeof review !== 'object' || Array.isArray(review)) return null;
  const signed =
    typeof review.signed === 'boolean'
      ? review.signed
      : Boolean(String(review.reviewer ?? '').trim()) && /^\d{4}-\d{2}-\d{2}$/.test(String(review.date ?? ''));
  if (!signed) return null;
  // applyRoleReview's result: counts has the reviewed ramp cards and missing names
  // the cards the review did not cover, so those keep the tag-or-seed fallback.
  if (review.counts?.ramp?.cards) {
    return {
      ramp: new Set(review.counts.ramp.cards.map(({ name }) => normalizeName(name))),
      missing: new Set((review.missing ?? []).map((name) => normalizeName(name))),
    };
  }
  // A raw review: only the named cards are covered.
  if (review.cards && typeof review.cards === 'object' && !Array.isArray(review.cards)) {
    const ramp = new Set();
    for (const [name, roles] of Object.entries(review.cards)) {
      if (Array.isArray(roles) && roles.includes('ramp')) ramp.add(normalizeName(name));
    }
    return { ramp, covered: new Set(Object.keys(review.cards).map((name) => normalizeName(name))) };
  }
  return null;
}

export function rampRole(entries, options = {}) {
  const byKey = new Map();
  for (const entry of entries) {
    const key = entry.card.oracle_id ?? entry.card.name;
    const existing = byKey.get(key);
    if (existing) existing.quantity += entry.quantity;
    else byKey.set(key, { card: entry.card, quantity: entry.quantity });
  }
  const cards = [...byKey.values()]
    .filter((entry) => classifyRamp(entry.card, options).isRamp)
    .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const source = rampReviewLookup(options.review) ? RAMP_SOURCES.review
    : options.tags?.tags?.get?.('mana-producer')?.size ? RAMP_SOURCES.tag
      : RAMP_SOURCES.pattern;
  return { count: cards.reduce((total, card) => total + card.quantity, 0), cards, source };
}
