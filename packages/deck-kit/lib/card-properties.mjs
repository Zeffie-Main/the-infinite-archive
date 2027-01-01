import { createHash } from 'node:crypto';
import { normalizeName } from './util.mjs';
import { ROLE_PATTERNS, FLOOR_ROLES } from './analysis.mjs';

const FACTS = ['oracle_id','name','mana_cost','cmc','type_line','oracle_text','produced_mana','color_identity','layout','layouts','faces'];
const FACE_FACTS = ['name','mana_cost','type_line','oracle_text','produced_mana','power','toughness','loyalty','defense','colors'];
const ROLES = new Set([...FLOOR_ROLES, 'producer','payoff','enabler','wincon']);
export function cardFactsHash(card) {
  const facts = Object.fromEntries(FACTS.map((key) => [key, card?.[key] ?? null]));
  // Faces carry art, flavor and other non-rules fields that a data refresh can
  // change. Hash only rules fields, and give absent fields the same null value
  // as present-but-empty ones so a newly present empty field cannot move a hash.
  if (Array.isArray(facts.faces)) facts.faces = facts.faces.map((face) => Object.fromEntries(FACE_FACTS.map((key) => [key, face?.[key] ?? null])));
  return createHash('sha256').update(JSON.stringify(sortDeep(facts))).digest('hex');
}
function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, sortDeep(value[k])]));
  return value;
}
export function draftCardProperties(deck) {
  const cards = new Map();
  for (const { card } of [...deck.commanders, ...deck.main]) {
    if (cards.has(card.name)) continue;
    const roles = FLOOR_ROLES.filter(role => ROLE_PATTERNS[role](card));
    cards.set(card.name, { facts_hash: cardFactsHash(card), roles, conditions: [], notes: '' });
  }
  return { schema_version: 1, reviewer: '', date: '', cards: Object.fromEntries(cards) };
}

export function reviewCardProperties(deck, document) {
  if (!document || typeof document !== 'object' || Array.isArray(document) || document.schema_version !== 1 || typeof document.reviewer !== 'string' || typeof document.date !== 'string' || !document.cards || typeof document.cards !== 'object' || Array.isArray(document.cards)) throw new Error('invalid card properties document');
  if (document.date && (!/^\d{4}-\d{2}-\d{2}$/.test(document.date) || Number.isNaN(Date.parse(`${document.date}T00:00:00Z`)) || new Date(`${document.date}T00:00:00Z`).toISOString().slice(0,10) !== document.date)) throw new Error('invalid card properties date');
  const names = new Map();
  for (const [name,row] of Object.entries(document.cards)) {
    const norm = normalizeName(name);
    if (!norm || names.has(norm)) throw new Error(`empty or normalized-name duplicate: ${name}`);
    names.set(norm, { name, row });
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.facts_hash !== 'string' || !/^[a-f\d]{64}$/i.test(row.facts_hash) || !Array.isArray(row.roles) || row.roles.some(r => typeof r !== 'string' || !ROLES.has(r)) || new Set(row.roles).size !== row.roles.length || !Array.isArray(row.conditions) || row.conditions.some(x => typeof x !== 'string') || typeof row.notes !== 'string') throw new Error(`invalid card properties row: ${name}`);
  }
  const signed = Boolean(document.reviewer.trim() && document.date);
  const cards = new Map(), deckNames = new Set();
  const missing = new Set(), stale = new Set(), unknown = new Set();
  for (const [section, entries] of [['commander', deck.commanders], ['main', deck.main]]) {
    for (const { card, quantity } of entries) {
      const name = normalizeName(card.name), row = names.get(name)?.row;
      deckNames.add(name);
      let status = 'reviewed';
      if (!row) { status = 'missing'; missing.add(card.name); }
      else if (row.facts_hash.toLowerCase() !== cardFactsHash(card)) { status = 'stale'; stale.add(card.name); }
      else if (typeof card.oracle_text !== 'string' || typeof card.type_line !== 'string') { status = 'unknown_facts'; unknown.add(card.name); }
      else if (!signed) status = 'unsigned';
      const key = `${section}:${name}`;
      if (cards.has(key)) { cards.get(key).quantity += quantity; continue; }
      cards.set(key, { name: card.name, quantity, section, status,
        roles: status === 'reviewed' ? [...row.roles] : [],
        conditions: row ? [...row.conditions] : [], notes: row?.notes ?? '' });
    }
  }
  return {
    complete: signed && missing.size === 0 && stale.size === 0 && unknown.size === 0 && !(deck.unknown?.length),
    signed, reviewer: document.reviewer, date: document.date, cards: [...cards.values()],
    missing: [...missing].sort(), stale: [...stale].sort(), unknown: [...unknown].sort(),
    extra: [...names].filter(([name]) => !deckNames.has(name)).map(([, item]) => item.name).sort(),
  };
}
