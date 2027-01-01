import { mechanicCommanderText } from './commander-mechanics.mjs';
import { isLand, normalizeName } from './util.mjs';

// Six commander ability groups measured in #2110: commander wording and the supporting nonland cards it rewards.

function collect(text, patterns) {
  const out = [];
  for (const re of patterns) {
    const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
    const r = new RegExp(re.source, flags);
    let m;
    while ((m = r.exec(text))) {
      out.push(m[0].replace(/\s+/g, ' ').trim());
      if (m.index === r.lastIndex) r.lastIndex += 1;
    }
  }
  return [...new Set(out)];
}

const REAL_BAD_LAYOUTS = new Set(['token', 'double_faced_token', 'art_series', 'emblem', 'planar', 'scheme', 'vanguard']);
function cardOracleText(card) {
  if (typeof card?.oracle_text === 'string' && card.oracle_text) return card.oracle_text;
  return (card?.faces ?? []).map((f) => f?.oracle_text ?? '').filter(Boolean).join('\n');
}

const infoCache = new WeakMap();
function supportInfo(card) {
  if (infoCache.has(card)) return infoCache.get(card);
  const faces = Array.isArray(card?.faces) ? card.faces.filter(Boolean) : [];
  const typeSources = faces.length
    ? faces.map((f) => String(f.type_line ?? ''))
    : String(card?.type_line ?? '').split(/\s*\/\/\s*/);
  const costSources = faces.length
    ? faces.map((f) => String(f.mana_cost ?? ''))
    : String(card?.mana_cost ?? '').split(/\s*\/\/\s*/);
  const types = typeSources.map((t) => t.toLowerCase()).filter(Boolean);
  const typeLine = types.join(' // ');
  const costs = costSources.map((c) => c.toLowerCase()).filter(Boolean).join(' // ');
  const text = mechanicCommanderText(card);
  const colors = Array.isArray(card?.colors)
    ? card.colors
    : [...new Set((card?.faces ?? []).filter(Boolean).flatMap((f) => (Array.isArray(f.colors) ? f.colors : [])))];
  const mv = typeof card?.cmc === 'number' ? card.cmc : NaN;
  const info = { card, types, typeLine, costs, text, colors, mv };
  infoCache.set(card, info);
  return info;
}

function supportSmallArtifacts(info) {
  const text = info.text;
  const out = [];
  const makes = collect(text, [
    /\binvestigate\b/,
    /\bcreate\b[^.\n]{0,160}\b(?:clue|food|treasure|blood|map)s?\b/,
  ]);
  for (const x of makes) out.push('make: ' + x);
  const rewards = collect(text, [
    /\b(?:whenever|when|if|for each|as long as)\b[^.\n]{0,140}\b(?:clue|food|treasure|blood|map)s?\b/,
    /\bsacrifice (?:a|an|another|one or more|\d+|x|\w+)? ?(?:clue|food|treasure|blood|map)s?\b/,
    /\b(?:clue|food|treasure|blood|map)s? tokens? you control\b/,
    /\b(?:clue|food|treasure|blood|map)s? you control\b/,
    /\b(?:tap|taps|sacrifices) (?:a|an|another|one or more|\d+|x|\w+)? ?(?:clue|food|treasure|blood|map)s?\b/,
  ]);
  for (const x of rewards) out.push('reward: ' + x);
  return [...new Set(out)];
}

function supportLegendary(info) {
  const out = [];
  if (/\blegendary\b/.test(info.typeLine)) out.push('type:Legendary');
  out.push(...collect(info.text, [
    /\b(?:whenever|when|if|for each|as long as)\b[^.\n]{0,140}\b(?:legendary|historic)\b/,
    /\b(?:legendary|historic) (?:spells?|creatures?|permanents?|cards?) you (?:cast|control|own)\b/,
    /\b(?:legendary|historic) spells? you cast cost\b/,
    /\b(?:legendary|historic) (?:spells?|cards?)\b[^.\n]{0,80}\b(?:from your graveyard|without paying|less to cast|cost)\b/,
    /\b(?:spells? you cast|permanents? you control|creatures? you control)\b[^.\n]{0,60}\b(?:legendary|historic)\b/,
    /\b(?:return|search|put)[^.\n]{0,80}\b(?:legendary|historic)\b[^.\n]{0,80}\b(?:to the battlefield|onto the battlefield|to your hand|into your hand|from your graveyard|from your library)\b/,
  ]));
  return [...new Set(out)];
}

// A non-Equipment/Vehicle card that only destroys, exiles, counters, sacrifices,
// bounces or steals Equipment/Vehicles is not support.
function positiveSupportText(text, nounPattern) {
  const sentences = text.split('\n').flatMap((line) => line.split(/(?<=[.!?])\s+/)).filter(Boolean)
    .map((line) => line.replace(/\bnon-(?:equipment|vehicle)s?\b/g, ' '));
  const theft = /\bgain(?:s|ed)? control of\b/;
  const stealsRelevant = theft.test(text)
    && /\btarget (?:noncreature )?(?:artifact|creature or vehicle|vehicle|equipment)\b/.test(text);
  if (stealsRelevant) return '';
  const harmful = /\b(?:destroy|destroys|destroyed|exile|exiles|counter|counters|sacrifices?|return(?:s|ed)?\b[^.\n]{0,60}\bto (?:its owner's|their|your) hand)\b/;
  return sentences
    .filter((sentence) => !(harmful.test(sentence) && nounPattern.test(sentence)))
    .join('\n');
}

const ABILITY_GROUPS_BASE = [
  {
    id: 'mill', label: 'mill',
    commander: (text) => [...new Set(collect(text, [
      /\b(?:target|each|that|defending|an?|any|every) (?:player|opponent)\b[^.\n]{0,40}\bmills?\b/,
      /\b(?:target|each|that|defending|an?|any|every) (?:player|opponent) mills?\b/,
      /\b(?:an? opponent|each opponent|target player|each player|defending player|that player)\b[^.\n]{0,30}\bmill\b/,
    ]))],
    support: (info) => {
      const text = info.text;
      const out = [];
      const rules = [
        /\b(?:you|target player|target opponent|each player|each opponent|that player|defending player|an? opponent|any player|they) (?:may )?mills?\b/g,
        /\bmill (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) cards?\b/g,
        /\bmills? half (?:their|your|his or her) library\b/g,
      ];
      for (const re of rules) {
        let m;
        while ((m = re.exec(text))) {
          const startPunct = Math.max(...[',', '.', ';', ':', '\n'].map((c) => text.lastIndexOf(c, m.index - 1))) + 1;
          const before = text.slice(startPunct, m.index);
          if (/\b(?:whenever|when|if|first time|each time)\b/.test(before)) continue;
          out.push(m[0].replace(/\s+/g, ' ').trim());
          if (m.index === re.lastIndex) re.lastIndex += 1;
        }
      }
      for (const line of text.split('\n')) {
        if (/\bopponents?' graveyards?\b/.test(line) && /\b(?:whenever|when|if|for each|as long as|where x|you may (?:cast|play)|cast|play)\b/.test(line)
          && !/\b(?:exile|remove|destroy|shuffle) (?:target |all )?(?:cards? from )?(?:an? )?opponents?' graveyard\b/.test(line)) {
          out.push('opponent-graveyard: ' + line.slice(0, 90));
        }
      }
      return [...new Set(out)];
    },
  },
  {
    id: 'vehicles', label: 'vehicles',
    commander: (text) => [...new Set(collect(text, [/\bvehicles?\b/]))],
    support: (info) => {
      const out = [];
      if (/\bvehicle\b/.test(info.typeLine)) out.push('type:Vehicle');
      const positive = positiveSupportText(info.text, /\bvehicles?\b|\bcrew\b/);
      for (const x of collect(positive, [/\bvehicles?\b/, /\bcrew\b/])) out.push('text: ' + x);
      return [...new Set(out)];
    },
  },
  {
    id: 'equipment', label: 'equipment',
    commander: (text) => [...new Set(collect(text, [/\bequipment\b/, /\bequipped creatures?\b/]))],
    support: (info) => {
      const out = [];
      if (/\bequipment\b/.test(info.typeLine)) out.push('type:Equipment');
      const positive = positiveSupportText(info.text, /\bequipment\b/);
      for (const x of collect(positive, [/\bequipment\b/])) out.push('text: ' + x);
      return [...new Set(out)];
    },
  },
  {
    id: 'goad', label: 'goad',
    commander: (text) => [...new Set(collect(text, [/\bgoad(?:s|ed)?\b/]))],
    support: (info) => [...new Set(collect(info.text, [/\bgoad(?:s|ed)?\b/]))],
  },
  {
    id: 'small artifact tokens', label: 'small artifact tokens',
    commander: (text) => [...new Set(collect(text, [/\b(?:clue|food|treasure|blood|map)s?\b/, /\binvestigate\b/]))],
    support: supportSmallArtifacts,
  },
  {
    id: 'legendary', label: 'legendary',
    commander: (text) => {
      const stripped = text
        .replace(/\bthis (?:card|creature|permanent) (?:is|isn't|is not) (?:a |an )?(?:no longer )?(?:legendary|historic)\b/g, ' ');
      const out = [];
      const re = /\b(?:legendary|historic)\b/g;
      let m;
      while ((m = re.exec(stripped))) {
        const before = stripped.slice(Math.max(0, m.index - 40), m.index);
        if (/\b(?:he's|she's)\s+(?:a\s+|an\s+)?$/.test(before)) continue;
        if (/\bthis (?:card|creature|permanent) (?:is|isn't|is not)\s+(?:a\s+|an\s+)?(?:no longer\s+)?$/.test(before)) continue;
        if (/(?:\bisn't|\bis not|\baren't|\bare not|\bnot|\bno longer)\s+(?:a\s+|an\s+)?$/.test(before)) continue;
        out.push(m[0]);
      }
      return [...new Set(out)];
    },
    support: supportLegendary,
  },
];

const ABILITY_GROUPS = ABILITY_GROUPS_BASE;
export const ABILITY_GROUP_IDS = new Set(ABILITY_GROUPS.map((group) => group.id));

const OWN_SIDE_GROUPS = new Set(['legendary', 'equipment', 'vehicles']);

function cleanAbilityCommanderText(text) {
  const all = text.replace(/\bcreate\b[^.!?\n]*?\blegendary\b[^.!?\n]*?\btoken\b/gi, ' ');
  const ownSide = all
    .split('\n')
    .map((line) => line.split(/(?<=[.!?])\s+/)
      .filter((sentence) => !/^(?:(?:whenever|when) an opponent|each opponent|target opponent)\b/i.test(sentence.trim()))
      .join(' '))
    .join('\n');
  return { all, ownSide };
}

export function abilityConcepts(commanders) {
  const out = [];
  for (const commander of commanders ?? []) {
    if (!commander) continue;
    const hasText = (typeof commander.oracle_text === 'string' && commander.oracle_text)
      || (Array.isArray(commander.faces) && commander.faces.some((face) => typeof face?.oracle_text === 'string' && face.oracle_text));
    if (!hasText) continue;
    const text = mechanicCommanderText(commander);
    if (!text) continue;
    const cleaned = cleanAbilityCommanderText(text);
    for (const group of ABILITY_GROUPS) {
      const source = OWN_SIDE_GROUPS.has(group.id) ? cleaned.ownSide : cleaned.all;
      if (!out.includes(group.id) && group.commander(source).length) out.push(group.id);
    }
  }
  return out;
}

const matchesByCards = new WeakMap();
function groupMatches(cards, group) {
  if (!cards || typeof cards !== 'object' || !Array.isArray(cards)) return new Set();
  let byGroup = matchesByCards.get(cards);
  if (!byGroup) { byGroup = new Map(); matchesByCards.set(cards, byGroup); }
  if (byGroup.has(group.id)) return byGroup.get(group.id);
  const names = new Set();
  const seen = new Set();
  for (const card of cards) {
    if (!card || REAL_BAD_LAYOUTS.has(card.layout)) continue;
    if (!card.type_line || card.type_line === 'Card') continue;
    if (card.legalities?.commander !== 'legal') continue;
    if (isLand(card)) continue;
    const base = String(card.name ?? '').split(' //')[0].trim();
    const key = normalizeName(base);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!cardOracleText(card).trim()) continue;
    if (group.support(supportInfo(card)).length) names.add(normalizeName(card.name));
  }
  byGroup.set(group.id, names);
  return names;
}

export function abilityMatchNames(cards, concept) {
  const group = ABILITY_GROUPS.find((entry) => entry.id === concept);
  if (!group) return [];
  return groupMatches(cards, group);
}
