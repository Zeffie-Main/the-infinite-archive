import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ROLE_PATTERNS, classifyRamp } from './roles.mjs';
import { CREATURE_TYPE_VOCABULARY } from './creature-types.mjs';
import { cardFactsHash } from './card-properties.mjs';
import { isObject, validDate } from './role-store.mjs';

// Counters affect a spell on the stack, including soft and conditional counters.
// Ward, redirects, spell copies, and effects that only counter abilities are excluded.
const COUNTER_SPELL = /\bcounter (?:(?:up to (?:one|two|three|four) )?target (?:(?:activated ability, triggered ability, or|triggered ability or) )?(?:(?!(?:ability|if|unless|when|whenever)\b)[\w'-]+,? )*spells?\b|(?:the(?: chosen| next)?|all(?: other)?) spells?\b)(?! you control\b)|\b(?:an? opponent|a player) casts? [^.,\n]*\bspell[^.,\n]*, (?:if [^.,\n]+, |sacrifice this [^.,\n]*? and )?(?:you may )?counter that spell\b(?! or ability\b)|\bwhenever [^.,\n]*\bspell[^.,\n]* is cast, counter that spell\b(?! or ability\b)/i;
const COUNTER_REFERENCE = /\b(?:(?:an? opponent|a player|its controller) casts? [^.,\n]*\bspell|for each spell and ability [^.,\n]+), (?:you may )?counter it\b|\btarget spell\b(?! or ability)[^.]*\.(?:[^.]*\.)?[^.]*\bcounter that spell\b|\b(?:an? opponent|a player) casts? a spell\b[^.]*\.[^.]*\bcounter that spell if it has\b/i;
const REMOVE_SPELL = /\bexile (?:any number of )?target spells?\b|\bexile all (?:other )?spells\b(?![^()]*\))|\bthe owner of target spell\b[^.\n]*\bputs it on their choice of the top or bottom of their library\b/i;

const CARD_COUNT = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const DRAW_ACTION = /(?:(?:^|[,—:•]\s*|\band you |\binstead )(?:then )?(?:you (?:may )?)?draw(?: up to)?|(?:^|:\s*|at the beginning of your (?:upkeep|end step),\s*)each player (?:may )?draws?) (?:cards equal to\b|(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x|that many)(?: additional)? cards?\b)/;
// Shuffling your hand into your library is the discard half of a wheel.
const DISCARD_ACTION = /\b(?:(?:discard|(?<=, then )discards) (?:(any number of|a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x|that many) (?:[\w-]+ ){0,3}?cards?|your hand|all the cards in (?:your|their) hand)|shuffle (?:the cards from )?your hand into your library)\b/i;

function drawCount(value) {
  if (value === 'a' || value === 'an') return 1;
  const index = CARD_COUNT.indexOf(value);
  return index >= 0 ? index : Number(value);
}

function grantsDraw(card) {
  const lines = (card.oracle_text ?? '').toLowerCase().split(/\n/);
  return lines.some((line) => {
    // A cantrip granted to a conjured or perpetual card replaces itself; it is not extra draw.
    const text = line.replace(/\([^()]*\)/g, '').replace(/perpetually gains? "[^"]*"/g, '');
    if (/(?:^|[.,—:•]\s*|\band )(?:then |you (?:may )?)?(?:investigate\b|discover \d+\b|create (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+|x|that many|a number of) (?:tapped )?clue tokens?\b)/.test(text.trim())) return true;
    if (/\b(?:look at|reveal) (?:the top|the cards|cards from the top)\b/.test(text) && /\bput [^.]*\binto your hand\b/.test(text)) return true;
    if (/\bif you don't, put that card into your hand\b/.test(text)) return true;
    if (/\bat the beginning of each player's draw step, that player draws (?:one|two|three|four|five|\d+) additional cards?\b/.test(text)) return true;
    const sentences = text.split('.');
    return sentences.some((part, index) => {
      const sentence = part.trim();
      if (/(?:^|[,:—]\s*)you and target opponent each draw\b/.test(sentence)) return true;
      if (/\beach player discards their hand, then draws (?:[2-9]|\d{2,}|two|three|four|five|six|seven|eight|nine|ten) cards\b/.test(sentence)) return true;
      const action = sentence.replace(/((?:^|[,—:]\s*)you [^.]+?) and draw\b/, '$1 and you draw')
        .replace(/(^(?:.*,\s*)?(?:put|create|scry|surveil|sacrifice) [^.]+?) and draw\b/, '$1, draw');
      const draw = DRAW_ACTION.exec(action);
      if (!draw) return false;
      const previous = sentences[index - 1] ?? '';
      const next = sentences[index + 1] ?? '';
      const before = action.slice(0, draw.index);
      const after = action.slice(draw.index + draw[0].length);
      const discard = DISCARD_ACTION.exec(
        before.split(':').at(-1) + after +
        (/^\s*(?:if you do|when you do)\b/.test(sentence) ? previous : '') +
        (/^\s*(?:if you do, |then )?discard\b/.test(next) ? next : ''),
      );
      if (!discard || (/^ plus\b/.test(after) && /^discard all\b/.test(discard[0]))) return true; // "discard all, draw that many plus one" nets a card
      return drawCount(draw[1]) > drawCount(discard[1]) ||
        (draw[1] === 'x' && Number.isFinite(drawCount(discard[1])));
    });
  });
}

// Bouncing, exiling or destroying your own permanent (or the creature that crewed your Vehicle) is not removal.
const OWN_TARGET = /\b(?:exile|return|destroy) (?:up to \w+ )?(?:(?:another|other) )?target (?:[\w-]+ ){0,2}?(?:creature|artifact|enchantment|planeswalker|permanent|land)s?(?: you control| that crewed it)\b/;

function targetedRemoval(card) {
  const text = (card.oracle_text ?? '').toLowerCase();
  if (COUNTER_SPELL.test(text) || COUNTER_REFERENCE.test(text) || REMOVE_SPELL.test(text)) return true;
  if (/\btap target (?:creature|nonland permanent)\.\s*(?:[\w ]+ — )?if [^.,\n]+, exile that (?:creature|permanent)\b/.test(text)) return true;
  // An Aura whose -X/-X can kill the enchanted creature (Pacifism-type Auras stay out).
  if (/\benchant creature\b(?! you control)/.test(text) && /\benchanted creature gets -\w+\/-(?:[1-9]\d*|x)\b/.test(text)) return true;
  return text.split(/[.\n]/).some((sentence) => {
    if (/\btarget\b[^.]*\b(?:creature|artifact|enchantment|planeswalker|permanent) cards?\b/.test(sentence) &&
        !/\btarget\b[^.]*\bfrom the battlefield\b/.test(sentence)) return false;
    if (/\bexile (?:up to )?(?:one |two )?target\b/.test(sentence) &&
        /\b(?:then |if you do, )?return (?:it|that card|them|those cards) to the battlefield\b/.test(text)) return false;
    if (/\btarget creature gets? -\w+\/-0\b/.test(sentence) || OWN_TARGET.test(sentence)) return false;
    // A coin-flip win clause is the effect itself, not a conditional.
    if (ROLE_PATTERNS.removal({ ...card, oracle_text: sentence.replace(/^\s*(?:if you win the flip|if you control an? (?:plains|island|swamp|mountain|forest)), /, '').replace(/^[ivx]+(?:, [ivx]+)* — (destroy|exile) (up to \w+) other target\b/, '$1 $2 target') })) return true;
    if (/\btarget creature an opponent controls gets? -\w+\/-(?:[1-9]\d*|x)\b/.test(sentence)) return true;
    if (/\bdeals? (?:[1-9]\d*|x) damage to each of (?:up to )?(?:one|two|three|four|\d+) (?:other )?target(?: (?:creatures?|planeswalkers?)|s)\b/.test(sentence) ||
        /\btarget creature gets? \+\w+\/\+\w+ or -\w+\/-\w+\b/.test(sentence)) return true;
    if (/\breturn (?:up to )?(?:(?:one|two|three|four|five) )?(?:other )?target\b[^.]*\b(?:creatures?|artifacts?|enchantments?|planeswalkers?|permanents?)\b[^.]*\bto (?:its owner's hand|their owners' hands)\b/.test(sentence) &&
        !/\byou control\b[^.]*\bto (?:its|their) owner/.test(sentence)) return true;
    if (/\bdestroy target (?:nonbasic |non-\w+ )?land\b|\bexile up to one other target [\w ]+ that player controls\b|\btarget creature's controller sacrifices it\b|\bput target nonland permanent into its owner's library\b|\btarget nonland permanent, then it phases out\b|\bexile (?:up to x other target creatures|another target nonland permanent)\b/.test(sentence)) return true;
    if (!sentence.includes('"') && (
      /\bfights? up to (?:one|two|three|\d+) target creatures? (?:an opponent controls|you don't control|defending player controls)\b/.test(sentence) ||
      // A targeted edict of noncreature permanents, alone or paired with a land ("an artifact and a land"); a land alone is land destruction.
      /\btarget (?:player|opponent) sacrifices? (?:an?|one) (?:[\w-]+ )?(?:artifact|enchantment|planeswalker|permanent)\b/.test(sentence) ||
      /\btarget (?:player|opponent) sacrifices? (?:an?|one) (?:[\w-]+ )?(?:artifact|enchantment|planeswalker|permanent|land) and (?:an?|one) (?:[\w-]+ )?(?:artifact|enchantment|planeswalker|permanent|land)\b/.test(sentence))) return true;
    return !sentence.includes('"') && (
      /\bdeals? (?:[1-9]\d*|x|that much) damage (?:divided as you choose among any number of targets|to any target|to (?:up to one )?target (?:[\w-]+ |attacking or blocking )?(?:creature|planeswalker))\b/.test(sentence) ||
      /\bdeals? damage (?:equal to [^.]*\bto (?:any (?:other )?target|up to one target creature)|to any target equal to\b|to target (?:creature|planeswalker)(?! you control) equal to\b)/.test(sentence)
    );
  });
}

// A modifier word run that cannot reach a target ("each of up to one target creature").
const MODS = '(?:(?!of\\b|target\\b)[\\w-]+ )*?';
// Only the creatures blocked by one named blocker: narrower than a wipe.
const BLOCKED_BY = /[^.\n]*\b(?:(?:destroy|exile) all|each) (?:[\w-]+ )*?creatures? (?:[\w-]+ )*?(?:blocked by|blocking)\b[^.\n]*/gi;

// A targeted effect extended to same-named creatures, and sentences about dice or pieces that touch something, are not wipes.
const SAME_NAME = /\band (?:all|each) other creatures? with the same name(?: as that creature)?/g;
// Exiling only the tokens this creature made is not a wipe.
const OWN_TOKENS = /\bexile all other tokens created with this [\w ]+/g;
// Stripping Auras off one creature is not a wipe.
const ATTACHED_AURAS = /\b(?:destroy|exile) all (?:auras|equipment) attached to (?:(?:that|target|enchanted) creature|them|both permanents)\b/g;
const TOUCHING = /[^.\n]*\b(?:touch(?:es|ing)|lands on)\b[^.\n]*/g;

// "destroy all Djinns and Efreets": a plural creature type from the checked-in vocabulary. A type the card is or makes
// (its own type line, tokens it creates or turns something into) is self-cleanup, not a sweep, and so are leave/dies and delayed triggers.
const CREATURE_TYPES = new Set([...CREATURE_TYPE_VOCABULARY].map((type) => type.toLowerCase()));
function destroysCreatureType(sentence, text, typeLine) {
  const word = /\b(?:destroy|exile) all (?:(?:other|non[a-z-]+|attacking|blocking) )*([a-z'-]+)\b(?! cards?\b)(?! (?:tapped|[^,]*\b(?:you control|with the most votes)\b))/.exec(sentence)?.[1];
  const name = word && [word, word.replace(/s$/, ''), word.replace(/ves$/, 'f'), word.replace(/ies$/, 'y'), word.replace(/es$/, '')].find((candidate) => CREATURE_TYPES.has(candidate));
  return Boolean(name) && !/\b(?:leaves the battlefield|dies|at the beginning of)\b/.test(sentence) &&
    !new RegExp('\\b' + name + '\\b').test(typeLine) &&
    !new RegExp('\\b(?:creates?|becomes?)\\b[^.]*\\b' + name + '\\b').test(text.replace(sentence, ''));
}

function massRemoval(card) {
  const text = (card.oracle_text ?? '').toLowerCase().replace(BLOCKED_BY, '').replace(SAME_NAME, '').replace(TOUCHING, '').replace(OWN_TOKENS, '').replace(ATTACHED_AURAS, '');
  if (ROLE_PATTERNS.wipes({ ...card, oracle_text: text })) return true;
  if (/\boverload\b/.test(text) && /\b(?:destroy|exile|return) target (?:artifact|creature|enchantment|nonland permanent)\b/.test(text)) return true;
  if (/\bchoose up to one creature\. destroy the rest\b/.test(text)) return true;
  return text.split(/[.\n]/).some((sentence) =>
    /\b(?:destroy|exile) (?:all|each) (?:[\w-]+ )*?(?:creatures?|artifacts?|enchantments?|auras?|planeswalkers?|permanents?)\b(?! cards?\b)(?! [^,]*\b(?:you control|with the most votes)\b)(?! chosen this way\b)/.test(sentence) ||
    /\bexile this [\w ]+, all creatures\b/.test(sentence) ||
    /\beach creature that isn't [^.]*? gets? -[1-9x]\/-[1-9x] until end of turn for each\b/.test(sentence) ||
    /\beach creature deals damage to itself equal to its power\b/.test(sentence) ||
    // Conditional ("instead") 1-damage sweep of everything, and 1+ damage to each other creature of one controller.
    /\binstead\b[^.]*\bdeals? [1-9]\d* damage to each creature and each player\b/.test(sentence) ||
    /\b(?:[1-9]\d*|x) damage to each other creature (?:with the same controller|that player controls)\b/.test(sentence) ||
    // An untargeted edict of three or more is a sweep; one or two creatures is not.
    /\beach (?:player|opponent) sacrifices (?:three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|[3-9]|\d{2,}|x) (?:other )?(?:[\w-]+ )?(?:creatures|permanents)\b/.test(sentence) ||
    destroysCreatureType(sentence, text, String(card.type_line).toLowerCase()) ||
    /\beach player chooses [^.]*\bpermanents\b[^.]*, then sacrifices the rest\b/.test(sentence) ||
    /\buntap all creatures, then those creatures phase out\b/.test(sentence) ||
    /\breturn (?:(?:all|each) (?:[\w-]+ )*?creatures?(?! you control to\b)|six target nonland permanents)\b[^.]*\bto (?:its owner's hand|their owners' hands)\b/.test(sentence) ||
    new RegExp('\\bdeals? (?:[2-9]|\\d{2,}|x) damage to each ' + MODS + 'creature\\b(?! [^,]*\\byou control\\b)').test(sentence) ||
    new RegExp('\\bdeals? damage equal to\\b[^.]*\\bto each ' + MODS + 'creature\\b(?! [^,]*\\byou control\\b)').test(sentence) ||
    // One-sided mass damage ("... and each creature they control") and repeatable or modal 1-damage sweeps by keyword.
    (/\bdeals? (?:[1-9]\d*|x) damage to (?:each opponent|target (?:player|opponent)(?: or planeswalker)?) and each creature\b[^.]*\bcontrols?\b/.test(sentence) && !/\byou control\b/.test(sentence)) ||
    (/\bdeals? 1 damage to each creature that (?:doesn't have|has) \w+/.test(sentence) && !/\byou control\b/.test(sentence)) ||
    (/\bdeals? 1 damage to each creature (?:with|without) \w+\b/.test(sentence) && !/\byou control\b/.test(sentence) &&
      ((/\{[^}]+\}[^:]*:|\bsacrifice an? [\w ]+:/.test(sentence) && !/\bsacrifice this\b/.test(sentence)) || /\bchoose (?:one|two|three|one or more)\b/.test(text))) ||
    /\beach player sacrifices all (?:other |non[a-z-]+ |tapped )*(?:creatures?|permanents?|artifacts?|enchantments?|planeswalkers?)\b/.test(sentence) ||
    /\bdeals? 1 damage to each (?:creature and each planeswalker|creature your opponents control|creature (?:with|without) \w+ and each player)\b/.test(sentence) ||
    // A 1-damage sweep of every creature but a negated, colour or type class (Kaervek's Hex).
    /\bdeals? 1 damage to each (?:non-?[a-z]+|white|blue|black|red|green|colorless|multicolored) creature\b(?! [^,]*\byou control\b)/.test(sentence) && !/\bwhenever\b/.test(sentence) ||
    /\bdeals? (?:[1-9]\d*|x|that much) damage to each creature (?:target opponent|an opponent|that (?:player|opponent)|defending player) controls\b/.test(sentence) ||
    /\bdeals? (?:[1-9]\d*|x) damage to each creature (?:you don't control|your opponents control)\b/.test(sentence) ||
    // Destroying every nonland permanent card of some sets (Crux of Mirrodin); graveyard, hand and library cards are not on the battlefield.
    (/\b(?:destroy|exile) all nonland permanent cards\b/.test(sentence) && !/\b(?:graveyards?|hands?|librar(?:y|ies)|exile)\b/.test(sentence.replace(/\b(?:destroy|exile) all/, ''))) ||
    new RegExp('\\b(?:all|each) ' + MODS + 'creatures? gets? -\\w+\\/-(?:[1-9]\\d*|x) until end of turn\\b').test(sentence) ||
    /\bfor each attacking creature, its owner puts it on their choice of the top or bottom of their library\b/.test(sentence));
}

// A transformed back face (a land, a damage trigger) is not what the card does as cast.
function frontFace(card) {
  if (card.layout !== 'transform') return card;
  return { ...card, oracle_text: card.faces?.[0]?.oracle_text ?? String(card.oracle_text ?? '').split(/\n\/\/\n/)[0] };
}

const RITUAL = /\badd (?:two|three|four|five|six|seven|eight|nine|ten|x|\d+) \{[^}]+\}|\bwhenever [^.\n]*, add (?:twice )?that much \{[^}]+\}/i;

const MANA = '(?:\\{(?:\\d+|[wubrgcxs]|[2wubrg]\\/[wubrgp])\\})+';
const COST = '(?:\\{[^}]+\\}|, |sacrifice [^,:{]+)+';
const manaCount = (symbols) => [...symbols.matchAll(/\{([^}]+)\}/g)].reduce((sum, [, value]) => sum + (/^\d+$/.test(value) ? Number(value) : /^[tq]$/i.test(value) ? 0 : 1), 0);

// A mana filter pays at least as much mana as it adds ("{1}: Add one mana of any color"), tapping or sacrificing too; it is no net mana.
function isManaFilter(line) {
  const match = new RegExp('^\\s*(' + COST + '):\\s*add (one|two|three|(' + MANA + '))', 'i').exec(line);
  return Boolean(match) && (match[3] ? manaCount(match[3]) : CARD_COUNT.indexOf(match[2].toLowerCase())) <= manaCount(match[1]);
}

const LAND_CARDS_ONTO_BATTLEFIELD = /\bput up to (?:x|one|two|three|four|\d+) land cards from your hand(?: and\/or graveyard)? onto the battlefield\b/i;

// Reminder text, one-shot loyalty mana, discard-trigger mana and mana filters are not the card's ramp; a removal spell with a bonus mana is not ramp.
function rampPattern(card) {
  const front = frontFace(card);
  const lines = (front.oracle_text ?? '').replace(/\([^()]*\)/g, '').split('\n')
    .filter((line) => !/^\s*(?:whenever you discard\b|[−-](?:\d+|x):)/i.test(line) && !isManaFilter(line));
  const text = { ...front, oracle_text: lines.join('\n') };
  // A removal spell with a bonus mana is not ramp, unless it also makes Spawn or Scion tokens (not as a mode); a split or aftermath card's other half is not its removal.
  const makesSpawn = /\beldrazi (?:spawn|scion)\b/i.test(text.oracle_text) && !/\bchoose\b/i.test(text.oracle_text);
  const putsLands = LAND_CARDS_ONTO_BATTLEFIELD.test(text.oracle_text);
  if (/\b(?:instant|sorcery)\b/i.test(String(text.type_line).split('//')[0]) && !String(text.type_line).includes('//') && !makesSpawn && !putsLands && targetedRemoval(text)) return false;
  return classifyRamp(text).isRamp || RITUAL.test(text.oracle_text);
}

const TREASURE = /\bcreates? (?:a food token or )?(a|an|one|two|three|x|that many|a number of) (?:tapped )?(?:treasure|powerstone) tokens?\b/;

// Treasure or Powerstone for you or every player; not granted by an aura, rolled for, a "choose one" option, a fixed amount
// behind a condition, or for opponents only.
function createsTreasure(card) {
  // An aura's granted Treasure maker stays when it triggers on combat damage to a player (Sticky Fingers), like the equipment (Goldvein Pick).
  const text0 = (card.oracle_text ?? '').toLowerCase();
  const text = text0.replace(/\([^()]*\)/g, '').replace(/"[^"]*"/g, (quote) => /\benchant creature\b/.test(text0) && /\bdeals combat damage to a player, create a treasure token\b/.test(quote) ? quote.slice(1, -1) : '');
  const chooseOne = /\bchoose (?:one|two|three|four|five|any number|up to \w+)\b/.test(text);
  return text.split('\n')
    .filter((line) => !/^\d+(?:—\d+)? \|/.test(line) && !(chooseOne && line.startsWith('•')))
    .some((line) => line.split('.').some((part) => {
      const sentence = part.trim();
      const match = TREASURE.exec(sentence);
      const fixed = /^(?:a|an|one|two|three)$/.test(match?.[1]);
      return match && !(fixed && (/^(?:then )?if\b(?! you do\b)(?! a land card is milled this way\b)/.test(sentence) || /\bif\b/.test(sentence.slice(match.index)))) &&
        !/\b(?:each|target) opponent creates?\b|\btarget player creates?\b/.test(sentence.slice(0, match.index + match[0].length));
    }));
}

// A token you create whose rules text (reminder text included) taps for mana, or a Lander (it fetches a basic land).
// Not for opponents or every player, a condition, or one mode of a "choose N"; Treasure and Powerstone have their own rule.
function createsManaToken(card) {
  const text = (card.oracle_text ?? '').toLowerCase();
  const chooseN = /\bchoose (?:one|two|three|four|five|any number|up to \w+)\b/.test(text);
  return text.split('\n').some((line) => {
    if (chooseN && line.startsWith('•')) return false;
    // A land token that replaces a land you sacrifice or destroy is a swap, not extra mana.
    if (/\bland tokens?\b/.test(line) && /\bsacrifice this land\b|\bdestroy target land you control\b/.test(line)) return false;
    for (const create of line.matchAll(/\bcreates? [^.\n]*/g)) {
      const clause = create[0];
      const before = line.slice(0, create.index);
      const sentence = before.slice(before.lastIndexOf('. ') + 1) + clause;
      const after = line.slice(create.index + clause.length);
      const makesMana = /\blander tokens?\b/.test(clause) ||
        (!/\b(?:treasure|powerstone)\b/.test(clause) && /\btokens?\b/.test(clause) &&
          (/\{t\}: add\b/.test(clause) || /^\.? ?\([^)]*?\{t\}: add\b/.test(after)));
      if (makesMana && !/\bif\b(?! you do\b)/.test(sentence) &&
          !/\b(?:(?:each|target|an?) (?:opponent|player)|each other player|that player|(?:'s|its|their) (?:controller|owner)|may have you) $/.test(before)) return true;
    }
    return false;
  });
}

const ROLE_RULES = {
  ramp: [
    { id: 'ramp-pattern', matches: rampPattern },
    { id: 'untap-land-mana', matches: (card) => !/\bland\b/i.test(String(card.type_line).split('//')[0]) && /\buntap target land(?! an opponent controls)\b|\bwhenever you tap an? [\w ]+? for (?:mana|\{c\}), add an additional\b|\bwhenever (?:an?|enchanted) (?:(?!opponent)[\w ])+? is tapped for mana, (?:its controller|you) (?:may )?adds? an additional\b/i.test(card.oracle_text ?? '') },
    { id: 'spell-cost-reduction', matches: (card) => /\bspells you cast cost \{[^}]+\} less to cast\b/i.test(card.oracle_text ?? '') },
    { id: 'create-treasure', matches: createsTreasure },
    { id: 'create-mana-token', matches: createsManaToken },
    { id: 'extra-land-from-hand', matches: (card) => /\bput (?:a|an|one|up to one) (?:basic )?land card from your hand onto the battlefield\b|\beach player may put a land card from their hand onto the battlefield\b/i.test(card.oracle_text ?? '') || LAND_CARDS_ONTO_BATTLEFIELD.test(card.oracle_text ?? '') },
    { id: 'land-from-top', matches: (card) => /(?:\b(?:look at|reveal) (?:the top|(?:that many )?cards from the top)\b[^\n]*?|\bmill (?:that many|\w+) cards?\b[^\n]*?)\bput [^.\n]*?\bland cards?\b[^.\n]*?\bonto the battlefield\b/i.test(card.oracle_text ?? '') && !/\bsacrifice (?:any number of|an?|x|up to \w+) (?:[\w-]+ )?lands?\b/i.test((card.oracle_text ?? '').replace(/\([^()]*\)/g, '')) && !(/\bchoose (?:one|two|three)\b/i.test(card.oracle_text ?? '') && /\bmill\b/i.test(card.oracle_text ?? '')) },
    { id: 'variable-mana', matches: (card) => /\badd an amount of \{[^}]+\} equal to\b/i.test(card.oracle_text ?? '') },
  ],
  draw: [{ id: 'draw-action', matches: grantsDraw }],
  removal: [{ id: 'targeted-removal', matches: (card) => targetedRemoval(frontFace(card)) }],
  wipes: [{ id: 'mass-removal', matches: massRemoval }],
  counters: [
    { id: 'counter-spell', matches: (card) => COUNTER_SPELL.test(card.oracle_text ?? '') },
    { id: 'counter-referenced-spell', matches: (card) => COUNTER_REFERENCE.test(card.oracle_text ?? '') },
    { id: 'remove-target-spell', matches: (card) => REMOVE_SPELL.test(card.oracle_text ?? '') },
  ],
};

export const CLASSIFIED_ROLES = Object.freeze(Object.keys(ROLE_RULES));

export const NON_DECK_LAYOUTS = new Set([
  'art_series', 'token', 'double_faced_token', 'emblem', 'planar', 'scheme', 'vanguard',
]);

export function isDeckCard(card) {
  return !NON_DECK_LAYOUTS.has(card.layout) && !/^Dungeon\b/.test(card.type_line ?? '');
}

export function roleOracleText(card) {
  return card.oracle_text ?? (card.faces?.map((face) => face.oracle_text).filter(Boolean).join('\n') || null);
}

export function classifyCardRoles(card, signedStore) {
  const entry = signedStore?.byId.get(card.oracle_id);
  const signed = entry?.reviewer.trim() && validDate(entry.date) && entry.facts_hash === cardFactsHash(card);
  const oracleText = roleOracleText(card);
  const ruleCard = oracleText === card.oracle_text ? card : { ...card, oracle_text: oracleText };
  const provenance = {};
  for (const role of CLASSIFIED_ROLES) {
    if (entry && role !== 'counters') {
      // Invalid or stale reviews stay pending in the role store.
      if (signed && entry.roles.includes(role)) provenance[role] = { source: 'signed' };
      continue;
    }
    const rule = ROLE_RULES[role].find(({ matches }) => matches(ruleCard));
    if (rule) provenance[role] = { source: 'rule', rule: rule.id };
  }
  return { roles: Object.keys(provenance), provenance };
}

export const ROLE_REVIEW_SAMPLE_SIZE = 40;
export const validReviewSeed = (seed) => Number.isSafeInteger(seed)
  && seed >= -0x80000000 && seed <= 0xffffffff;

export function rulesHash(rules = ROLE_RULES) {
  const source = (definition) => String(definition).replaceAll('\r\n', '\n');
  const definitions = Object.entries(rules)
    .map(([role, rules]) => [role, rules.map(({ id, matches }) => [id, source(matches)])]);
  // Include helpers called indirectly by the reused rules, such as card-face handling.
  const dependencies = ['./roles.mjs', './util.mjs', './role-classify.mjs', './creature-types.mjs']
    .map((file) => source(readFileSync(new URL(file, import.meta.url), 'utf8')));
  return createHash('sha256').update(JSON.stringify([definitions, dependencies.map(source)])).digest('hex');
}

export function firmRoles(reviewFile, expectedHash) {
  if (!isObject(reviewFile) || reviewFile.version !== 1 || !isObject(reviewFile.roles)) return [];
  const hash = rulesHash();
  if (expectedHash !== undefined && expectedHash !== hash) return [];
  return CLASSIFIED_ROLES.filter((role) => {
    const review = reviewFile.roles[role];
    return isObject(review) && review.rulesHash === hash
      && review.missKind === 'near-miss'
      && review.reviewer === 'owner'
      && typeof review.date === 'string' && validDate(review.date)
      && validReviewSeed(review.seed)
      && review.hitSample === ROLE_REVIEW_SAMPLE_SIZE
      && review.missSample === ROLE_REVIEW_SAMPLE_SIZE
      && review.hitErrors === 0 && review.missErrors === 0;
  });
}
