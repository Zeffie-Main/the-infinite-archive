import { conceptText } from './theme-plan.mjs';

function stripReminderLines(text) {
  // The line-based mechanic rules need newlines kept, so this does not reuse stripReminderText's whitespace collapse.
  let out = '';
  let depth = 0;
  for (const ch of String(text ?? '')) {
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { if (depth > 0) depth -= 1; else out += ch; continue; }
    if (depth === 0) out += ch;
  }
  return out.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
}

export function mechanicCommanderText(commander) {
  const faces = Array.isArray(commander?.faces) ? commander.faces.filter(Boolean) : [];
  const sources = faces.length
    ? faces.map((face) => ({ name: face.name ?? commander?.name ?? '', oracle_text: face.oracle_text ?? '' }))
    : String(commander?.oracle_text ?? '').split(/\n\/\/\n/).map((text) => ({ name: commander?.name ?? '', oracle_text: text }));
  return stripReminderLines(sources.map((face) => conceptText(face)).join('\n')
    .replace(/"[^"]*"/g, ' ')
    .replace(/“[^”]*”/g, ' '))
    .toLowerCase().replace(/[’‘]/g, "'");
}

function ownTypeWording(type, plural) {
  return [
    new RegExp(`\\bwhenever you cast (?:an?|one or more) ${type} spells?\\b`),
    new RegExp(`\\bwhenever (?:a|an|another|one or more) (?:nontoken )?${type}s? (?:you control (?:enters?|enter)(?: the battlefield)?|(?:enters?|enter)(?: the battlefield)? under your control)\\b`),
    new RegExp(`\\b${plural} you control\\b`),
    new RegExp(`\\bfor each ${type} you control\\b`),
    new RegExp(`\\b${type} spells? you cast\\b`),
    new RegExp(`\\baffinity for ${plural}\\b`),
    // #2082: one card of the type; "creature or artifact" and an alternative cost ask for no more of them, a copier does.
    new RegExp(`(?<!\\bcreature or )\\b${type} you control\\b(?! rather than\\b)`),
    new RegExp(`\\bcopy of (?:another )?target creature or ${type} you control\\b`),
  ];
}

function sacrificeCostWording(text, noun) {
  const sacrifice = new RegExp(`\\bsacrifice (?:a|an|another) ${noun}\\b`);
  for (const line of text.split('\n')) {
    const match = sacrifice.exec(line);
    if (!match) continue;
    const before = line.slice(0, match.index);
    if (/\b(?:whenever|when|at the beginning)\b/.test(before)) continue;
    if (line.slice(match.index).includes(':') && !line.slice(match.index).split(':')[0].includes('.')) return true;
  }
  return new RegExp(`\\bas an additional cost to (?:cast|activate)[^.\\n]*\\bsacrifice (?:a|an|another) ${noun}\\b`).test(text)
    || new RegExp(`\\byou may sacrifice (?:a|an|another) ${noun} rather than pay\\b`).test(text);
}

const CREATES_CREATURE_TOKENS = /\bcreate\b[^.\n]{0,160}\bcreature tokens?\b/;
const CREATES_TOKEN_COPY_CREATURE = /\bcreate a token that(?:'s| is) a copy of (?:target|another|a|an|up to one target) creature\b/;

function createsCreatureTokens(text) {
  return CREATES_CREATURE_TOKENS.test(text) || CREATES_TOKEN_COPY_CREATURE.test(text);
}

function hasRepeatableCreatureTokenAbility(text) {
  for (const line of text.split('\n')) {
    const withoutAbilityName = line.replace(/^[^—:\n]{0,40}—\s*/, '');
    if (/^(?:whenever|at the beginning of)\b/.test(withoutAbilityName) && createsCreatureTokens(line)) return true;
    const colon = line.indexOf(':');
    if (colon > 0) {
      const costPart = line.slice(0, colon);
      const effectPart = line.slice(colon + 1);
      if (!/\b(?:whenever|when|at the beginning)\b/.test(costPart) && createsCreatureTokens(effectPart)) return true;
    }
  }
  return false;
}

const MECHANIC_CONCEPT_RULES = [
  ['artifacts', (text) => ownTypeWording('artifact', 'artifacts').some((rule) => rule.test(text))
    || sacrificeCostWording(text, 'artifacts?')],
  ['enchantments', (text) => ownTypeWording('enchantment', 'enchantments').some((rule) => rule.test(text))
    || /\benchantment cards? (?:from|in) your (?:graveyard|hand)\b/.test(text)
    || sacrificeCostWording(text, 'enchantments?')],
  ['graveyard', (text) => {
    const cleaned = text
      .replace(/\bshuffle\b[^.]*\bfrom your graveyard\b/g, ' ')
      .replace(/\bshuffle your graveyard\b/g, ' ')
      .replace(/\bexile your graveyard\b/g, ' ')
      .replace(/\bfrom your graveyard instead\b/g, ' ');
    return /\b(?:from|in) your graveyard\b/.test(cleaned) || /\byou mill\b/.test(cleaned);
  }],
  ['spells', (text) => /\bwhenever you (?:cast|copy)(?: or (?:cast|copy))? (?:an?|one or more) (?:instant (?:or|and) sorcery|noncreature) spells?\b/.test(text)
    || /\binstant (?:and|or) sorcery spells? you(?:'ve)? cast\b/.test(text)
    || /\byou've cast an instant or sorcery spell\b/.test(text)
    || /\bcast (?:a )?noncreature spells? from\b/.test(text)
    || /\beach [^.\n]*\binstant and sorcery card in your graveyard\b/.test(text)
    || /\b(?:magecraft|prowess)\b/.test(text)],
  ['creature spells', (text) => /\bwhenever you cast (?:a|one or more) creature spells?\b/.test(text)
    || /\bcreature spells you cast cost\b/.test(text)
    || /\beach creature spell you cast\b/.test(text)
    || /\bcast (?:a )?creature spells? from\b/.test(text)],
  ['counters', (text) => /\bproliferate\b/.test(text)
    || /\bwhenever (?:one or more )?\+1\/\+1 counters? (?:is|are) put on (?:a|an|another|one or more)? ?(?:creatures?|permanents?) you control\b/.test(text)
    || /\bwhenever you put (?:one or more )?\+1\/\+1 counters? on (?:a|an|another|target|one or more)? ?(?:creatures?|permanents?) you control\b/.test(text)
    || /\bput (?:a|an|one or more|two|three|four|five|six|seven|eight|nine|ten|x|\w+) \+1\/\+1 counters? on (?:target |another target |each |up to \w+ target )?(?:creatures?|permanents?) you control\b/.test(text)
    || /\bcreatures you control[^.\n]{0,80}(?:with|for each) (?:a |one or more |another |\d+ )?\+1\/\+1 counters? on (?:it|them|that creature)\b/.test(text)
    || /\bcreatures you control get [^.\n]{0,40}for each \+1\/\+1 counter\b/.test(text)
    || /\b(?:each|a|an|another|target) creatures? you control (?:enters?|enter) with (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) \+1\/\+1 counters? on (?:it|them)\b/.test(text)],
  ['tokens', (text) => /\bwhenever you create (?:one or more )?tokens?\b/.test(text)
    || /\btokens? you control\b/.test(text)
    || hasRepeatableCreatureTokenAbility(text)],
  ['sacrifice', (text) => /\bwhenever you sacrifice\b/.test(text)
    || /\bwhenever (?:a|an|another) (?:nontoken )?creatures? you control\b[^.\n]{0,80}\b(?:dies|die)\b/.test(text)
    || /\bwhenever (?:one or more )?(?:another )?creatures you control die\b/.test(text)
    || sacrificeCostWording(text, '(?:nontoken )?(?:creatures?|permanents?)')],
  ['lifegain', (text) => /\bwhenever you gain life\b/.test(text)
    || /\bif you(?:'|’)ve? gained life this turn\b/.test(text)],
  ['landfall', (text) => /\blandfall\b/.test(text)
    || /\bwhenever (?:a|an|one or more) lands? (?:you control (?:enters?|enter)(?: the battlefield)?|(?:enters?|enter)(?: the battlefield)? under your control)\b/.test(text)
    || /\bplay (?:an? |one |two |three )?additional lands?\b/.test(text)],
  ['discard', (text) => /\bwhenever you discard\b/.test(text)
    || /\bwhenever (?:an?|each|any) opponent discards?\b/.test(text)],
  ['big creatures', (text) => /\b(?:a|an|another|one or more|each) creatures? you control with power (?:4|[5-9]|\d{2,}) or (?:greater|more)\b/.test(text)
    || /\byou control (?:a|an|another|one or more|each) creatures? with power (?:4|[5-9]|\d{2,}) or (?:greater|more)\b/.test(text)
    || /\bcreatures you control with power (?:4|[5-9]|\d{2,}) or (?:greater|more)\b/.test(text)
    || /\bgreatest power among creatures you control\b/.test(text)],
];

// #1956: positive, own-side mechanic rewards read from the commander's own text.
export function commanderMechanicTerms(commanders) {
  const concepts = [];
  for (const commander of commanders ?? []) {
    if (!commander) continue;
    const hasText = (typeof commander.oracle_text === 'string' && commander.oracle_text)
      || (Array.isArray(commander.faces) && commander.faces.some((face) => typeof face?.oracle_text === 'string' && face.oracle_text));
    if (!hasText) continue;
    const text = mechanicCommanderText(commander);
    if (!text) continue;
    for (const [concept, test] of MECHANIC_CONCEPT_RULES) {
      if (!concepts.includes(concept) && test(text)) concepts.push(concept);
    }
  }
  return concepts;
}
