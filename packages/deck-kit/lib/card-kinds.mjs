import { CREATURE_TYPE_VOCABULARY } from './creature-types.mjs';

const CREATURE_TYPES = new Set([...CREATURE_TYPE_VOCABULARY].map((name) => name.toLowerCase()));
const REMINDER_TEXT = /\([^)]*\)/g;
const SACRIFICE_COST = /^[^:."]*\bsacrifice (?:a|an|another|two|three|x|one or more|any number of) (?:other |nontoken |untapped )*[^:.]*?(?:creature|permanent|artifact|token|enchantment)[^:."]*:/i;
const SACRIFICE_NAMED_COST = /^[^:."]*\bsacrifice (?:a|an|another|two|three|x|one or more|any number of) (?:other |nontoken |untapped )*([^:."]+?):/i;

function text(card) {
  return (card.oracle_text || (card.faces ?? card.card_faces ?? []).map((face) => face.oracle_text).join('\n')).replace(REMINDER_TEXT, '');
}

function front(card) {
  return (card.faces?.[0]?.type_line ?? card.type_line ?? '').split('//')[0].split(/[—–]/)[0];
}

function sacrificesNamedType(line) {
  const match = SACRIFICE_NAMED_COST.exec(line);
  if (!match) return false;
  return match[1].toLowerCase().replace(/[^a-z' -]+/g, ' ').split(/\s+/)
    .some((word) => word && CREATURE_TYPES.has(word));
}

// Counterspell: Counterspell, Fierce Guardianship, Mana Drain.
export const CARD_KINDS = Object.freeze({
  counterspells: (card) => !/Land/.test(front(card)) && /\bcounter (?:up to \w+ )?target [^.]*\bspells?\b/i.test(text(card)),
  // Mana rock: Sol Ring, Arcane Signet, Mind Stone.
  'mana-rocks': (card) => /Artifact/.test(front(card)) && !/Land|Creature/.test(front(card))
    && text(card).split('\n').some((line) => /^[^:"]*\{T\}[^:"]*: (?:.*\. )?add\b/i.test(line) && !/^[^:]*sacrifice/i.test(line)),
  // Sac outlet: Ashnod's Altar, Viscera Seer, Goblin Sledder.
  'sac-outlets': (card) => !/Land/.test(front(card))
    && text(card).split('\n').some((line) => SACRIFICE_COST.test(line) || sacrificesNamedType(line)),
});
