import { isBasicLand, isLand, isSpellLand, WUBRG } from './util.mjs';
import { hypergeometricAtLeast } from './odds.mjs';
import { REVIEWED_MANA } from './reviewed-mana.mjs';
import { CREATURE_TYPE_VOCABULARY } from './creature-types.mjs';

export const LAIR_TEXT = /^When this land enters, sacrifice it unless you return a non-Lair land you control to its owner's hand\.\n\{T\}: Add \{([WUBRG])\}, \{(?!\1)([WUBRG])\}, or \{(?!\1|\2)([WUBRG])\}\.$/;

// Frank Karsten's usual consistency target for casting a spell on curve.
export const SOURCE_TARGET = 0.9;
const BASIC_TYPES = { plains: 'W', island: 'U', swamp: 'B', mountain: 'R', forest: 'G' };
const REVIEWED_MANA_BY_ID = new Map(REVIEWED_MANA.map((row) => [row.oracle_id, row]));

// Local copies of deck-builder's frontFaceFacts and search's stripReminderText:
// importing either would make a cycle (search -> analysis -> mana-sources).
function frontFace(card) {
  const faces = Array.isArray(card?.faces) ? card.faces.filter(Boolean) : [];
  if (faces.length) return {
    type_line: faces[0].type_line ?? '',
    oracle_text: faces[0].oracle_text ?? '',
    mana_cost: faces[0].mana_cost ?? card?.mana_cost ?? '',
  };
  const typeLine = String(card?.type_line ?? '');
  const oracleText = String(card?.oracle_text ?? '');
  return {
    type_line: typeLine.includes('//') ? typeLine.split(/\s*\/\/\s*/)[0] : typeLine,
    oracle_text: oracleText.includes('\n//\n') ? oracleText.split('\n//\n')[0] : oracleText,
    mana_cost: String(card?.mana_cost ?? ''),
  };
}

function stripReminders(text) {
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

function frontLines(front) {
  return String(front.oracle_text ?? '').split(/\n+/).map((line) => stripReminders(line)).filter(Boolean);
}

const COMMANDER_IDENTITY = /in your commander(?:'|’)s color identity/i;
const ENTERS_TAPPED = /^[^.]*\benters (?:the battlefield )?tapped\.?$/i;
const MANA_ADD = /\badds?\b/i;
const SPEND_ONLY = /spend this mana only/i;
const RESTRICTED_BROAD = [
  /\bcreatures?\b/, /\bcommanders?\b/, /\bartifacts?\b/, /\binstants?\b/, /\bsorcer(?:y|ies)\b/,
  /\bnoncreature\b/, /\blegendary\b/, /\bmulticolou?red\b/, /\bhistoric\b/, /\bpermanents?\b/,
  /chosen type/, /chosen colou?r/,
];
const RESTRICTION_DROP = new Set([
  'spend', 'this', 'mana', 'only', 'to', 'cast', 'spell', 'spells', 'with', 'from',
  'a', 'an', 'your', 'or', 'and', 'of', 'the', 'activate', 'abilities', 'ability',
]);
const BASIC_TYPE_WORDS = /^(?:plains|islands?|swamps?|mountains?|forests?|basic)$/;

// #2105: a short reason when the card cannot produce useful mana in this deck, else null.
export function deadManaReason(card, { identity = new Set(), commanders = [], theme = '' } = {}) {
  if (!card || isBasicLand(card)) return null;
  const id = identity instanceof Set ? identity : new Set(identity ?? []);
  const front = frontFace(card);
  const lines = frontLines(front);
  const themeText = String(theme ?? '').toLowerCase();
  const commanderFacts = commanders.map((entry) => {
    const facts = frontFace(entry);
    return {
      mana_cost: String(facts.mana_cost ?? ''),
      type_line: String(facts.type_line ?? ''),
      text: stripReminders(facts.oracle_text),
      name: String(entry?.name ?? ''),
    };
  });
  if (id.size > 0 && /\{C\}/.test(front.mana_cost)) {
    const exempt = commanderFacts.some((facts) => /\{C\}/.test(facts.mana_cost) || /\{C\}/.test(facts.text)
      || /\bcolorless\b/i.test(facts.text) || /\beldrazi\b/i.test(facts.text)
      || /\bcolorless\b/i.test(facts.type_line) || /\beldrazi\b/i.test(facts.type_line))
      || /\bcolorless\b/i.test(themeText) || /\beldrazi\b/i.test(themeText);
    if (!exempt) return 'needs colorless mana this deck does not plan for';
  }
  if (id.size === 0) {
    const mana = lines.filter((line) => MANA_ADD.test(line));
    if (mana.length && mana.every((line) => {
      if (!COMMANDER_IDENTITY.test(line)) return false;
      const output = line.slice(line.search(MANA_ADD)).replace(new RegExp(COMMANDER_IDENTITY.source, 'gi'), '');
      return !/\{[^}]+\}/.test(output);
    })) return 'makes no mana under a colorless commander';
  }
  // #2189, #2392: a Medallion's or Familiar's discount cannot help a deck without any of its colours.
  const discount = (lines.length === 1 ? /^(white|blue|black|red|green) spells you cast cost \{1\} less to cast\.?$/i.exec(lines[0]) : null)
    ?? lines.map((line) => /^(white|blue|black|red|green) spells and (white|blue|black|red|green) spells you cast cost \{1\} less to cast\.?$/i.exec(line)).find(Boolean);
  if (discount) {
    const colours = discount.slice(1).map((colour) => colour.toLowerCase());
    const letters = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
    if (!colours.some((colour) => id.has(letters[colour]))) return `only makes ${colours.join(' and ')} spells cheaper, and this deck can't play any`;
  }
  const nonland = !isLand(card) && !/\bLand\b/i.test(front.type_line);
  if (!nonland || /\bCreature\b/i.test(front.type_line)) return null;
  if (/\b(?:Artifact|Enchantment)\b/i.test(front.type_line)) {
    const haystack = [...commanderFacts.map((facts) => `${facts.name}\n${facts.type_line}\n${facts.text}`), themeText]
      .join('\n').toLowerCase();
    const gatedLines = lines.filter((line) => !ENTERS_TAPPED.test(line));
    // #2308: a mana card gated on controlling a named creature type is dead unless the deck names it.
    const gatedTypes = gatedLines.map((line) => {
      const addAt = line.search(MANA_ADD);
      const colonAt = line.indexOf(':');
      const gate = /\bactivate only if you control an? ([a-z'-]+)/i.exec(line);
      const type = gate?.[1]?.toLowerCase();
      return addAt >= 0 && colonAt >= 0 && colonAt < addAt && type && CREATURE_TYPE_VOCABULARY.has(type) ? gate[1] : null;
    });
    if (gatedTypes.length && gatedTypes.every(Boolean)
      && !gatedTypes.some((type) => new RegExp(`\\b${type.toLowerCase()}s?\\b`).test(haystack))) {
      return `only makes mana with a ${gatedTypes[0]}, and this deck isn't about them`;
    }
    let manaCount = 0;
    let onlyManaAndTapped = true;
    const manaAbilities = [];
    for (const line of lines) {
      if (ENTERS_TAPPED.test(line)) continue;
      const addAt = line.search(MANA_ADD);
      const colonAt = line.indexOf(':');
      if (addAt >= 0 && colonAt >= 0 && colonAt < addAt) {
        manaCount += 1;
        manaAbilities.push(line);
        if (!SPEND_ONLY.test(line)) {
          onlyManaAndTapped = false;
          break;
        }
        continue;
      }
      onlyManaAndTapped = false;
      break;
    }
    if (onlyManaAndTapped && manaCount > 0) {
      const restrictions = manaAbilities.map((line) => line.slice(line.search(SPEND_ONLY)).toLowerCase());
      const narrow = restrictions.every((restriction) => {
        if (RESTRICTED_BROAD.some((pattern) => pattern.test(restriction))) return false;
        for (const word of restriction.match(/[a-z]+(?:'[a-z]+)?/g) ?? []) {
          if (RESTRICTION_DROP.has(word)) continue;
          const pattern = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
          if (pattern.test(haystack)) return false;
        }
        return true;
      });
      if (narrow) return 'its mana can only be spent on something this deck is not about';
    }
  }
  const searchLines = lines.filter((line) => /search your library for/i.test(line));
  if (searchLines.length) {
    let onlyBasicTypes = true;
    const types = new Set();
    for (const line of searchLines) {
      const clauses = [...line.matchAll(/search your library for\s+([^.]*?)\bcards?\b/gi)];
      if (!clauses.length) {
        onlyBasicTypes = false;
        break;
      }
      for (const clause of clauses) {
        const wanted = clause[1].toLowerCase();
        if (/\blands?\b/.test(wanted)) {
          onlyBasicTypes = false;
          break;
        }
        const found = Object.keys(BASIC_TYPES).filter((type) => new RegExp(`\\b${type}s?\\b`).test(wanted));
        if (!found.length) {
          onlyBasicTypes = false;
          break;
        }
        const words = wanted.match(/[a-z]+/g) ?? [];
        const leftover = words.some((word) => !BASIC_TYPE_WORDS.test(word)
          && !/^(?:a|an|or|and|up|one|two|three|four|five|any|number|different|names?)$/.test(word));
        if (leftover) {
          onlyBasicTypes = false;
          break;
        }
        for (const type of found) types.add(type);
      }
      if (!onlyBasicTypes) break;
    }
    if (onlyBasicTypes && types.size && ![...types].some((type) => id.has(BASIC_TYPES[type]))) {
      return 'searches for basic land types this deck cannot run';
    }
  }
  return null;
}

// Only mana an ability can produce without spending mana or relying on another permanent.
export function manaColors(card) {
  // #1144: a reviewed row replaces the text pattern for this exact Oracle text only.
  const reviewed = card?.oracle_id ? REVIEWED_MANA_BY_ID.get(card.oracle_id) : null;
  if (reviewed && reviewed.oracle_text === card.oracle_text) {
    return {
      colors: new Set(reviewed.colors),
      restricted: new Set(),
      conditional: false,
      colorless: Boolean(reviewed.colorless),
      reviewed: true,
    };
  }
  const colors = new Set(), restricted = new Set();
  let conditional = false, colorless = false, sawAdd = false;
  for (const line of String(card.oracle_text ?? '').split('\n')) {
    const pos = line.search(/\badd\b/i);
    if (pos < 0) continue;
    sawAdd = true;
    const cost = line.slice(0, pos), output = line.slice(pos);
    if (/\{(?!T\}|Q\})[^}]+\}/i.test(cost) || /\b(if|unless|for each|could produce|that .* controls|among lands|of a type .*produce|activate only|exiled cards|a permanent you control)\b/i.test(line)) {
      conditional = true;
      continue;
    }
    const found = /any (?:one )?colou?r|any combination of colou?rs|mana of any type|(?:chosen|circled) colou?rs?/i.test(output)
      ? WUBRG.split('') : WUBRG.split('').filter(c => new RegExp(`\\{${c}\\}`, 'i').test(output));
    const target = /spend this mana only/i.test(line) ? restricted : colors;
    for (const color of found) target.add(color);
    if (/\{C\}/i.test(output) && target === colors) colorless = true;
  }
  // No "add" line (Urborg, Yavimaya: intrinsic land-type mana) falls back to Scryfall's produced_mana.
  if (!sawAdd) for (const color of card.produced_mana ?? []) if (WUBRG.includes(color)) colors.add(color);
  for (const color of colors) restricted.delete(color);
  return { colors, restricted, conditional, colorless, reviewed: false };
}

// #1907: colours a land can make turn after turn with a plain tap (paying life is fine).
// Colours behind a sacrifice/return/removal cost, a draft choice, another permanent, a
// self-tap or depletion drawback, a triggered add, hand-over, 2+ self damage or an
// entry/stay land sacrifice do not count.
const DEPENDABLE_COST = /\b(sacrifice|remove|discard|exile|return|tap an? |tap (?:two|three)|reveal)\b/i;
const DEPENDABLE_OUT = /\b(among|as you draft|chosen as you drafted|other [A-Z]\w+ you control have|you control have)\b/i;
const DEPENDABLE_DRAW = /(sacrifice (?:it|this land)(?! unless you (?:pay|return|tap))|this land doesn.t untap during|return this land to its owner|put a depletion counter|cumulative upkeep)/i;
const DEPENDABLE_ENTRY_SACRIFICE = /\bsacrifice (?:a|an|one|two|three|four|five|\d+)\s+(?:(?:un)?tapped\s+|other\s+)*(?:lands?|plains|island|swamp|mountain|forest|wastes)\b/i;
const DEPENDABLE_ADD_LINE = /\badd\b/i;
const DEPENDABLE_ADD_DRAW = /put a depletion|this land doesn.t untap during|return this land/i;
const DEPENDABLE_TRIGGERED_ADD = /^\s*(?:when|whenever|at)\b/i;
const DEPENDABLE_HANDS_OVER = /\bgains? control of (?:this land|it)\b/i;
const DEPENDABLE_DAMAGE = /\bdeals? (\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?: or more)? damage to you\b/i;
const DAMAGE_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
function dealsAtLeastTwoDamageToYou(line) {
  const match = DEPENDABLE_DAMAGE.exec(line);
  if (!match) return false;
  const word = match[1].toLowerCase();
  return (/^\d+$/.test(word) ? Number(word) : DAMAGE_WORDS[word] ?? 0) >= 2;
}
export function dependableColors(card) {
  // #1144: a reviewed row keeps its reviewed colours for this exact Oracle text only.
  const reviewed = card?.oracle_id ? REVIEWED_MANA_BY_ID.get(card.oracle_id) : null;
  if (reviewed && reviewed.oracle_text === card.oracle_text) return new Set(reviewed.colors);
  const text = String(card.oracle_text ?? '');
  const all = manaColors(card).colors;
  if (!all.size) return new Set();
  if (DEPENDABLE_HANDS_OVER.test(text)) return new Set();
  const lines = text.split('\n');
  // Whole-land drawback outside an activated cost.
  if (lines.some((line) => !/^[^:]*:/.test(line) && (DEPENDABLE_DRAW.test(line) || DEPENDABLE_ENTRY_SACRIFICE.test(line)))) return new Set();
  if (!lines.some((line) => DEPENDABLE_ADD_LINE.test(line))) return new Set(all);
  const kept = lines.filter((line) => {
    const pos = line.search(/\badd\b/i);
    if (pos < 0) return true;
    if (DEPENDABLE_TRIGGERED_ADD.test(line) && !line.slice(0, pos).includes(':')) return false;
    if (dealsAtLeastTwoDamageToYou(line)) return false;
    return !DEPENDABLE_COST.test(line.slice(0, pos)) && !DEPENDABLE_OUT.test(line) && !/drafted/i.test(line) && !DEPENDABLE_ADD_DRAW.test(line);
  });
  return manaColors({
    ...card,
    oracle_id: null,
    oracle_text: kept.join('\n'),
    produced_mana: kept.some((line) => DEPENDABLE_ADD_LINE.test(line)) ? card.produced_mana : [],
  }).colors;
}

// #1113: the cards the ledger cannot place. The API's mana view and the gap log
// both read this one classification instead of each testing the cards again.
export function manaClassification(entries, { commanders = [] } = {}) {
  const conditionalSources = [], unclassifiedSources = [], unclassifiedDemand = [];
  for (const { card } of entries) {
    const land = isLand(card);
    if (
      isSpellLand(card) ||
      (!land && !card.faces?.some((face) => face.mana_cost?.trim()) && (!card.mana_cost || card.cmc == null))
    ) {
      unclassifiedDemand.push(card.name);
    }
    if (commanders.includes(card)) continue;
    const { colors: made, conditional, restricted, colorless, reviewed } = manaColors(card);
    if (conditional) conditionalSources.push(card.name);
    if (
      !reviewed &&
      (!card.type_line ||
        (!land && card.cmc == null && made.size > 0) ||
        (!conditional &&
          !colorless &&
          !made.size &&
          !restricted.size &&
          (card.produced_mana?.some((color) => color !== 'C') || /\badd\b[^\n]*\bmana\b/i.test(card.oracle_text ?? ''))))
    ) {
      unclassifiedSources.push(card.name);
    }
  }
  return { conditionalSources, unclassifiedSources, unclassifiedDemand };
}

// Mana value of one face's cost: generic numbers add their value, each other symbol counts one, and X counts zero.
function faceManaValue(manaCost) {
  let value = 0;
  for (const symbol of String(manaCost).match(/\{[^}]+\}/g) ?? []) {
    const body = symbol.slice(1, -1).toUpperCase();
    if (body === 'X') continue;
    const generic = /^\d+$/.test(body) ? body : body.split('/').find((part) => /^\d+$/.test(part));
    value += generic == null ? 1 : Number.parseInt(generic, 10);
  }
  return value;
}

// A card's demand is per castable face: each face's pips at its own mana value. A card with no faces keeps its old demand.
function cardDemands(card, pipsOf) {
  const faces = (card.faces ?? []).filter((face) => typeof face.mana_cost === 'string' && face.mana_cost.trim());
  if (!faces.length) return [{ pips: pipsOf(card), mv: typeof card.cmc === 'number' ? card.cmc : null }];
  return faces.map((face) => ({ pips: pipsOf(face), mv: faceManaValue(face.mana_cost) }));
}

// Colours a land search can find: named basic types, or the deck's basics for "basic land card".
// With targets (the library's land cards, #1679) a named type counts only if a matching land can make the colour.
export function fetchColors(card, basicColors, targets) {
  const colors = new Set();
  const text = String(card.oracle_text ?? '');
  for (const match of text.matchAll(/search your library for ([^.]*?)\bcards?\b/gi)) {
    const wanted = match[1].toLowerCase();
    if (targets === undefined) {
      for (const [type, color] of Object.entries(BASIC_TYPES)) if (new RegExp(`\\b${type}\\b`).test(wanted)) colors.add(color);
    } else {
      const types = Object.keys(BASIC_TYPES).filter((type) => new RegExp(`\\b${type}\\b`).test(wanted));
      for (const type of types) {
        for (const target of targets) {
          if (!isLand(target) || !new RegExp(`\\b${type}\\b`).test(String(target.type_line ?? '').toLowerCase())) continue;
          if (/\bbasic\b/.test(wanted) && !isBasicLand(target)) continue;
          for (const color of manaColors(target).colors) colors.add(color);
        }
      }
      if (types.length) continue;
    }
    if (/\bbasic land\b|\bland\b/.test(wanted) && !Object.keys(BASIC_TYPES).some((type) => wanted.includes(type))) {
      for (const color of basicColors) colors.add(color);
    }
  }
  return /onto the battlefield/i.test(text) ? colors : new Set();
}

export function manaSourceLedger(entries, { identity = null, commanders = [], pipsOf } = {}) {
  const allowed = new Set(identity ?? WUBRG.split(''));
  const basicColors = new Set();
  for (const { card } of entries) if (isBasicLand(card)) for (const color of manaColors(card).colors) basicColors.add(color);
  const targets = entries
    .filter(({ card, quantity }) => quantity > 0 && isLand(card) && !commanders.includes(card))
    .map(({ card }) => card);
  const colors = Object.fromEntries(WUBRG.split('').filter((color) => allowed.has(color)).map((color) => [color, { lands: [], fetches: [], early: [], restricted: [] }]));
  const lairLands = {};
  for (const { card, quantity } of entries) {
    if (commanders.includes(card)) continue;
    const { colors: made, restricted } = manaColors(card);
    const fetched = fetchColors(card, basicColors, targets.filter((target) => target !== card));
    const item = { name: card.name, quantity, mv: typeof card.cmc === 'number' ? card.cmc : null };
    const landLair = isLand(card) && LAIR_TEXT.test(card.oracle_text ?? '');
    for (const color of Object.keys(colors)) {
      const bucket = colors[color];
      if (isLand(card)) {
        if (made.has(color)) {
          bucket.lands.push(item);
          if (landLair) lairLands[color] = (lairLands[color] ?? 0) + quantity;
        }
        else if (fetched.has(color)) bucket.fetches.push(item);
        else if (restricted.has(color)) bucket.restricted.push(item);
      } else if (item.mv != null && (made.has(color) || fetched.has(color))) bucket.early.push(item);
      else if (restricted.has(color)) bucket.restricted.push(item);
    }
  }
  const count = (items, filter = () => true) => items.filter(filter).reduce((total, item) => total + item.quantity, 0);
  for (const bucket of Object.values(colors)) bucket.landSources = count(bucket.lands) + count(bucket.fetches);

  const library = entries.filter(({ card }) => !commanders.includes(card)).reduce((total, entry) => total + entry.quantity, 0);
  const demand = entries
    .filter(({ card }) => !isLand(card))
    .map(({ card, quantity }) => ({
      card,
      quantity,
      faces: cardDemands(card, pipsOf).filter((face) => face.pips && typeof face.mv === 'number'),
    }))
    .filter(({ faces }) => faces.length);
  const checks = [];
  const byCastTurn = {};
  for (const [color, bucket] of Object.entries(colors)) {
    for (const need of [1, 2]) {
      const needing = demand.flatMap(({ card, faces }) => {
        // A card needs the colour only at the cheapest face that has it.
        const face = faces
          .filter((entry) => (entry.pips?.[color] ?? 0) > 0)
          .sort((left, right) => left.mv - right.mv)[0];
        return face && face.pips[color] >= need ? [{ card, mv: face.mv }] : [];
      });
      if (!needing.length) continue;
      // A rock, dork or land-search spell helps only if it was cast on an earlier turn.
      // A Lair needs a return, so it cannot be a source on turn 1; it counts from turn 2.
      const sourcesAt = (turn) => bucket.landSources - (turn <= 1 ? (lairLands[color] ?? 0) : 0) + count(bucket.early, (item) => item.mv <= turn - 1);
      const probabilityAt = (turn) =>
        library ? hypergeometricAtLeast(library, Math.min(sourcesAt(turn), library), Math.min(library, 7 + turn - 1), need) : null;
      const turn = Math.max(1, Math.min(...needing.map(({ mv }) => mv)));
      const sources = sourcesAt(turn);
      const probability = probabilityAt(turn);
      checks.push({
        color,
        need,
        turn,
        sources,
        probability,
        short: probability != null && probability < SOURCE_TARGET,
        cards: needing.filter(({ mv }) => mv === turn).map(({ card }) => card.name).sort(),
      });
      // #253: the earliest-turn check above can miss every later card, so check each card at its own turn too.
      const perCard = needing.map(({ card, mv }) => ({
        name: card.name,
        mv,
        turn: Math.max(1, mv),
        probability: probabilityAt(Math.max(1, mv)),
      }));
      const onTime = perCard.filter((card) => card.probability != null && card.probability >= SOURCE_TARGET).length;
      byCastTurn[color] ??= {};
      byCastTurn[color][need] = {
        cards: perCard,
        checked: perCard.length,
        on_time: onTime,
        share: onTime / perCard.length,
        weakest: [...perCard].sort((left, right) => (left.probability ?? -1) - (right.probability ?? -1)).slice(0, 3),
      };
    }
  }
  return {
    colors,
    checks,
    library,
    target: SOURCE_TARGET,
    label: 'colour check (not a floor)',
    model: `on the play, no mulligan; lands and land-fetches count from turn 1${Object.keys(lairLands).length ? ' (Lairs only from turn 2)' : ''}, rocks, dorks and land-search spells only on later turns; "spend this mana only" sources are not counted`,
    by_cast_turn: byCastTurn,
  };
}
