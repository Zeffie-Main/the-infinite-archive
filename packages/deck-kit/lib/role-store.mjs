import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadCards, indexByName } from './data.mjs';
import { parseDeckText, resolveDeck } from './deck.mjs';
import { cardFactsHash } from './card-properties.mjs';
import { FLOOR_ROLES, ROLE_PATTERNS, roleCondition } from './analysis.mjs';
import { planReviewed } from './theme-plan.mjs';
import { DATA_DIR, isLand, normalizeName } from './util.mjs';

// The one shared card-role store (#1022): lib/reviewed-roles.json, checked into git.
// { schema_version: 1, conventions, source, cards: [{ oracle_id, name, facts_hash, roles, reason, reviewer, date }] }
export const ROLE_STORE_FILE = new URL('./reviewed-roles.json', import.meta.url);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_CONVENTIONS = 'Roles are ramp, draw, removal and wipes. An entry counts only while facts_hash matches the card\'s current text; empty roles means reviewed, no role.';
const DEFAULT_SOURCE = 'Reviewed from Oracle text through `node kit.mjs review set`.';

export const isObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);
export const storeName = (file) => (file instanceof URL ? fileURLToPath(file) : String(file));
export const validDate = (value) => {
  const time = DATE.test(String(value ?? '')) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};

// A missing file is an empty store (every nonland card unreviewed). Anything else wrong throws: never a silent pass.
export function loadRoleStore(file = ROLE_STORE_FILE) {
  const name = storeName(file);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { file: name, conventions: DEFAULT_CONVENTIONS, source: DEFAULT_SOURCE, cards: [], byId: new Map() };
    throw new Error(`role store ${name} is unreadable: ${error.message}`);
  }
  let data;
  try { data = JSON.parse(text); } catch (error) { throw new Error(`role store ${name} is not valid JSON: ${error.message}`); }
  const bad = (why) => new Error(`malformed role store ${name}: ${why}`);
  if (!isObject(data) || data.schema_version !== 1) throw bad('schema_version must be 1');
  if (typeof data.conventions !== 'string' || typeof data.source !== 'string') throw bad('conventions and source must be text');
  if (!Array.isArray(data.cards)) throw bad('"cards" must be a list');
  const byId = new Map();
  data.cards.forEach((entry, index) => {
    const where = `cards[${index}]`;
    if (!isObject(entry)) throw bad(`${where} must be an object`);
    for (const key of ['oracle_id', 'name', 'facts_hash', 'reason', 'reviewer', 'date']) {
      if (typeof entry[key] !== 'string') throw bad(`${where} is missing "${key}"`);
    }
    if (!entry.oracle_id.trim() || !entry.name.trim() || !entry.facts_hash.trim()) throw bad(`${where} needs oracle_id, name and facts_hash`);
    if (!Array.isArray(entry.roles) || entry.roles.some((role) => !FLOOR_ROLES.includes(role))) throw bad(`${where} (${entry.name}) has an unknown role`);
    if (byId.has(entry.oracle_id)) throw bad(`duplicate oracle_id ${entry.oracle_id} (${entry.name})`);
    byId.set(entry.oracle_id, entry);
  });
  return { file: name, conventions: data.conventions, source: data.source, cards: data.cards, byId };
}

// A plan's deck-specific part: role_overrides and the wipes exception. Malformed throws; unsigned plans never count.
export function planRoleOverrides(plan) {
  const out = { signed: false, overrides: new Map(), wipes: null };
  if (plan == null) return out;
  const raw = plan.role_overrides;
  if (raw != null && !isObject(raw)) throw new Error('plan role_overrides must be an object of card name to {roles, reason}');
  for (const [name, entry] of Object.entries(raw ?? {})) {
    if (!isObject(entry) || !Array.isArray(entry.roles) || entry.roles.some((role) => !FLOOR_ROLES.includes(role))
      || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`plan role override for ${name} needs known roles and a non-empty reason`);
    }
    out.overrides.set(normalizeName(name), { name, roles: [...new Set(entry.roles)] });
  }
  const exceptions = plan.exceptions;
  if (exceptions != null && (!isObject(exceptions) || Object.keys(exceptions).some((role) => role !== 'wipes'))) {
    throw new Error('plan exceptions accepts only wipes');
  }
  if (exceptions?.wipes != null) {
    if (!isObject(exceptions.wipes) || typeof exceptions.wipes.reason !== 'string') throw new Error('plan wipes exception needs a reason');
    out.wipes = exceptions.wipes.reason.trim();
  }
  out.signed = planReviewed(plan);
  return out;
}

// The review object analyzeDeck already takes ({reviewer, date, cards, needs_review, exceptions}), built from the
// store for the given card objects. A card counts only with a signed entry whose facts_hash matches its text now
// (a changed one is listed in `changed`); a signed plan's override replaces the store's roles for that card.
export function roleReviewDocument(store, cards, plan = null) {
  const { signed, overrides, wipes } = planRoleOverrides(plan);
  const reviewed = {};
  const pending = [];
  const changed = [];
  const used = [];
  const seen = new Set();
  for (const card of cards) {
    const key = normalizeName(card.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const override = signed ? overrides.get(key) : null;
    if (override) {
      reviewed[card.name] = override.roles;
      used.push(plan);
      continue;
    }
    const entry = card.oracle_id ? store.byId.get(card.oracle_id) : null;
    if (!entry) continue;
    if (!entry.reviewer.trim() || !validDate(entry.date)) { pending.push(card.name); continue; }
    if (entry.facts_hash !== cardFactsHash(card)) { pending.push(card.name); changed.push(card.name); continue; }
    reviewed[card.name] = entry.roles;
    used.push(entry);
  }
  const reviewers = [...new Set(used.map((item) => String(item.reviewer).trim()))].sort();
  const date = used.map((item) => item.date).sort().at(-1) ?? '';
  return {
    reviewer: reviewers.join(', '),
    date,
    cards: reviewed,
    needs_review: pending,
    changed,
    ...(signed && wipes ? { exceptions: { wipes: { reviewer: String(plan.reviewer).trim(), date: plan.date, reason: wipes } } } : {}),
  };
}

export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.oracle_id < b.oracle_id ? -1 : 1);
const usage = 'review show <deck> [--commander <name>] [--store <file>]; review set "Card A,Card B" --roles ramp,draw|none --reviewer <name> --reason "<text>" [--store <file>]';

// Every option here takes one value. `allowed` names the option keys; `usage` rides along in the unknown-option error.
export function parseOptions(args, allowed, usage) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('--')) { out._.push(args[i]); continue; }
    const key = args[i].slice(2);
    if (!allowed.includes(key)) throw new Error(`unknown option ${args[i]}; Usage: ${usage}`);
    if (i + 1 >= args.length) throw new Error(`--${key} needs a value`);
    out[key] = args[i += 1];
  }
  return out;
}

// Names contain commas ("Atraxa, Praetors' Voice"), so take the longest run of comma pieces that names a card.
export function splitCardNames(text, index) {
  const pieces = text.split(',');
  const found = [];
  for (let start = 0; start < pieces.length;) {
    let end = pieces.length;
    let card = null;
    for (; end > start; end -= 1) {
      card = index.get(normalizeName(pieces.slice(start, end).join(',')));
      if (card) break;
    }
    if (!card) throw new Error(`unknown or empty card name near "${pieces.slice(start).join(',').trim()}"`);
    found.push(card);
    start = end;
  }
  return found;
}

export async function commandReview(argv, { dataDir = DATA_DIR } = {}) {
  if (argv.includes('--help')) {
    console.log(`Usage: ${usage}`);
    console.log('Roles live in one shared store, lib/reviewed-roles.json. review show lists the deck cards with no current entry (missing, or text changed since review). review set writes entries from the current Oracle text. A deck-specific change goes in the plan: plan override / plan exception.');
    return;
  }
  const [action, ...rest] = argv;
  if (!['show', 'set'].includes(action)) {
    throw new Error(`Usage: ${usage}${['sign', 'exception'].includes(action) ? ' (review sign is gone; for the wipe exception use plan exception <deck> wipes --reason "<text>")' : ''}`);
  }
  const options = parseOptions(rest, action === 'show' ? ['store', 'commander'] : ['store', 'roles', 'reviewer', 'reason'], usage);
  const store = loadRoleStore(options.store ?? ROLE_STORE_FILE);
  const cards = await loadCards(dataDir);
  if (action === 'show') {
    if (options._.length !== 1) throw new Error(`Usage: ${usage}`);
    const deck = resolveDeck(parseDeckText(await readFile(options._[0], 'utf8').catch((error) => {
      throw new Error(error.code === 'ENOENT' ? `deck file not found: ${options._[0]}` : error.message);
    }), { commanders: options.commander ? [options.commander] : [] }), cards);
    if (deck.unknown?.length) throw new Error(`deck contains unknown cards: ${deck.unknown.map(({ name }) => name).join(', ')}`);
    const seen = new Set();
    const need = [];
    for (const { card } of deck.entries) {
      if (seen.has(card.oracle_id)) continue;
      seen.add(card.oracle_id);
      const entry = store.byId.get(card.oracle_id);
      const current = entry && entry.reviewer.trim() && validDate(entry.date) && entry.facts_hash === cardFactsHash(card);
      if (current || (!entry && isLand(card))) continue;
      need.push({ card, changed: Boolean(entry) });
    }
    console.log(`${need.length} card(s) need a role entry in ${store.file} (roles: ${FLOOR_ROLES.join(', ')}).`);
    for (const { card, changed } of need) {
      const seeds = FLOOR_ROLES.filter((role) => ROLE_PATTERNS[role](card));
      console.log(`\n${card.name} | ${card.mana_cost || 'no cost'} | ${card.type_line ?? 'unknown type'} | seed: ${seeds.join(', ') || 'none'}${changed ? ' | text changed since review' : ''}${FLOOR_ROLES.map((role) => [roleCondition(card, role), role]).filter(([c]) => c).map(([c, role]) => ` | ${c} ${role}?`).join('')}`);
      console.log(`  ${(card.oracle_text ?? 'unknown text').replace(/\n/g, '\n  ')}`);
    }
    if (need.length) console.log('\nNext: node kit.mjs review set "A,B" --roles <list|none> --reviewer <name> --reason "<text>"');
    return;
  }
  if (options._.length !== 1 || options.roles == null || !String(options.reviewer ?? '').trim() || !String(options.reason ?? '').trim()) {
    throw new Error(`Usage: ${usage}`);
  }
  const roles = options.roles.trim() === 'none' ? [] : options.roles.split(',').map((role) => role.trim());
  if (roles.some((role) => !FLOOR_ROLES.includes(role))) throw new Error(`unknown role in "${options.roles}"; roles are ${FLOOR_ROLES.join(', ')} or none`);
  const picked = splitCardNames(options._[0], indexByName(cards));
  const byId = new Map(store.byId);
  for (const card of picked) {
    byId.set(card.oracle_id, {
      oracle_id: card.oracle_id,
      name: card.name,
      facts_hash: cardFactsHash(card),
      roles: FLOOR_ROLES.filter((role) => roles.includes(role)),
      reason: options.reason.trim(),
      reviewer: options.reviewer.trim(),
      date: today(),
    });
  }
  const document = { schema_version: 1, conventions: store.conventions, source: store.source, cards: [...byId.values()].sort(byName) };
  await writeFile(store.file, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${picked.length} role entr${picked.length === 1 ? 'y' : 'ies'} to ${store.file}`);
}
