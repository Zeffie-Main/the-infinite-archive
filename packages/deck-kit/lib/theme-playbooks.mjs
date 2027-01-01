import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { loadCards, indexByName } from './data.mjs';
import { parseDeckText, resolveDeck } from './deck.mjs';
import { cardFactsHash } from './card-properties.mjs';
import { isObject, parseOptions, splitCardNames, storeName, today, validDate, byName } from './role-store.mjs';
import { draftBucket, planReviewed, resolveTribeType, seedClassifier, textThemeConcept } from './theme-plan.mjs';
import { DATA_DIR, normalizeName } from './util.mjs';

// The one shared theme-playbook store (#1023): lib/theme-playbooks.json, checked into git.
// { schema_version: 1, conventions, playbooks: [{ id, kind: 'text'|'type', label, targets }],
//   cards: [{ playbook, oracle_id, name, facts_hash, roles, reason, reviewer, date }] }
// Text playbooks are the concepts in lib/theme-plan.mjs. A `type:<Type>` playbook needs no list entry.
export const PLAYBOOK_STORE_FILE = new URL('./theme-playbooks.json', import.meta.url);
export const THEME_ROLES = ['producer', 'payoff', 'enabler', 'wincon'];
const BUCKETS = THEME_ROLES.map((role) => `${role}s`);
export const DEFAULT_TARGETS = { producers_per_payoff: 1.5, wincons: [2, 4] };
const DEFAULT_CONVENTIONS = 'Roles are producer, payoff, enabler and wincon. An entry counts only while facts_hash matches the card\'s current text; empty roles means reviewed, no role.';
// A per-deck card list the plan used to carry. Playbooks replace them; analyze says they are ignored.
export const OLD_LIST_KEYS = ['theme', 'producers', 'payoffs', 'enablers', 'wincons', 'needs'];

const entryKey = (playbook, oracleId) => `${playbook}|${oracleId}`;

// A missing file is an empty store (no text playbooks, no entries). Anything else wrong throws: never a silent pass.
export function loadPlaybookStore(file = PLAYBOOK_STORE_FILE) {
  const name = storeName(file);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { file: name, conventions: DEFAULT_CONVENTIONS, playbooks: [], byId: new Map(), cards: [], entries: new Map() };
    throw new Error(`playbook store ${name} is unreadable: ${error.message}`);
  }
  let data;
  try { data = JSON.parse(text); } catch (error) { throw new Error(`playbook store ${name} is not valid JSON: ${error.message}`); }
  const bad = (why) => new Error(`malformed playbook store ${name}: ${why}`);
  if (!isObject(data) || data.schema_version !== 1) throw bad('schema_version must be 1');
  if (typeof data.conventions !== 'string') throw bad('conventions must be text');
  if (!Array.isArray(data.playbooks) || !Array.isArray(data.cards)) throw bad('"playbooks" and "cards" must be lists');
  const byId = new Map();
  data.playbooks.forEach((entry, index) => {
    const where = `playbooks[${index}]`;
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id.trim() || typeof entry.label !== 'string') throw bad(`${where} needs an id and a label`);
    if (entry.kind !== 'text') throw bad(`${where} (${entry.id}) must have kind "text"; type playbooks are written as type:<Type> and need no entry`);
    if (textThemeConcept(entry.id) !== entry.id) throw bad(`${where} (${entry.id}) is not a known text theme`);
    const wincons = entry.targets?.wincons;
    if (!isObject(entry.targets) || typeof entry.targets.producers_per_payoff !== 'number'
      || !Array.isArray(wincons) || wincons.length !== 2 || wincons.some((n) => !Number.isInteger(n) || n < 0) || wincons[0] > wincons[1]) {
      throw bad(`${where} (${entry.id}) needs targets {producers_per_payoff, wincons: [min, max]}`);
    }
    if (byId.has(entry.id)) throw bad(`duplicate playbook ${entry.id}`);
    byId.set(entry.id, entry);
  });
  const entries = new Map();
  data.cards.forEach((entry, index) => {
    const where = `cards[${index}]`;
    if (!isObject(entry)) throw bad(`${where} must be an object`);
    for (const key of ['playbook', 'oracle_id', 'name', 'facts_hash', 'reason', 'reviewer', 'date']) {
      if (typeof entry[key] !== 'string') throw bad(`${where} is missing "${key}"`);
    }
    if (!entry.oracle_id.trim() || !entry.name.trim() || !entry.facts_hash.trim()) throw bad(`${where} needs oracle_id, name and facts_hash`);
    if (!byId.has(entry.playbook) && !/^type:\S/.test(entry.playbook)) throw bad(`${where} (${entry.name}) names unknown playbook ${entry.playbook}`);
    if (!Array.isArray(entry.roles) || entry.roles.some((role) => !THEME_ROLES.includes(role))) throw bad(`${where} (${entry.name}) has an unknown role`);
    const key = entryKey(entry.playbook, entry.oracle_id);
    if (entries.has(key)) throw bad(`duplicate entry for ${entry.name} in ${entry.playbook}`);
    entries.set(key, entry);
  });
  return { file: name, conventions: data.conventions, playbooks: data.playbooks, byId, cards: data.cards, entries };
}

// One playbook id to its rules: a store text playbook, or type:<Type> for any creature type the card data knows.
export function resolvePlaybook(store, cards, rawId) {
  const id = String(rawId ?? '').trim();
  const type = /^type:(.*)$/i.exec(id);
  if (type) {
    const name = resolveTribeType(cards, type[1]);
    return { id: `type:${name}`, kind: 'type', name, label: `${name} creatures`, targets: DEFAULT_TARGETS };
  }
  const found = [...store.byId.values()].find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (!found) {
    throw new Error(`unknown playbook "${id}"; known: ${[...store.byId.keys()].join(', ') || 'none in this store'}, or type:<Creature type>`);
  }
  return { id: found.id, kind: 'text', name: found.id, label: found.label, targets: found.targets };
}

// The playbook names a plan carries. A plan with only the old per-deck card lists names none (analyze says so).
export function planPlaybookIds(plan) {
  if (plan == null) return [];
  if (!isObject(plan)) throw new Error('plan must be a JSON object');
  if (plan.playbooks == null) return [];
  if (!Array.isArray(plan.playbooks) || plan.playbooks.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('plan "playbooks" must be a list of playbook names, for example ["lifegain", "type:Angel"]');
  }
  return plan.playbooks.map((id) => id.trim());
}

export const hasOldThemeLists = (plan) => isObject(plan) && OLD_LIST_KEYS.some((key) => key in plan);

export function resolvePlaybooks(store, cards, plan) {
  const found = new Map();
  for (const id of planPlaybookIds(plan)) {
    const playbook = resolvePlaybook(store, cards, id);
    found.set(playbook.id, playbook);
  }
  return [...found.values()];
}

// A card's entry in this playbook: none, current (signed and the text still matches) or stale.
function entryFor(store, playbook, card) {
  const entry = card.oracle_id ? store.entries.get(entryKey(playbook.id, card.oracle_id)) : null;
  if (!entry) return { entry: null, current: false };
  return { entry, current: Boolean(entry.reviewer.trim() && validDate(entry.date) && entry.facts_hash === cardFactsHash(card)) };
}

// What the theme check reads (checkThemePlan in lib/review.mjs): for each named playbook, the deck's cards that count.
// A flagged card (the playbook's seed rules match it) with a current entry uses the entry's roles; one without is
// listed as needing review. A deck card with a current entry counts even when no seed rule flagged it.
export function themeReviewDocument({ store, playbooks, deck, plan }) {
  if (!playbooks.length) return null;
  const quantities = new Map();
  for (const { card, quantity } of [...deck.commanders, ...deck.main]) {
    const key = normalizeName(card.name);
    quantities.set(key, { card, quantity: (quantities.get(key)?.quantity ?? 0) + quantity });
  }
  const supportCards = [...quantities.values()].map((item) => item.card);
  const supportUnknown = (deck.unknown?.length ?? 0) > 0;
  return {
    signed: planReviewed(plan),
    store: store.file,
    playbooks: playbooks.map((playbook) => {
      const classifier = seedClassifier({ kind: playbook.kind, name: playbook.name, supportCards, supportUnknown });
      const counted = [];
      const needsReview = [];
      for (const { card, quantity } of quantities.values()) {
        const { candidate } = classifier.classify(card);
        const { entry, current } = entryFor(store, playbook, card);
        const seed = draftBucket(candidate.roles)?.slice(0, -1) ?? null;
        if (current) counted.push({ name: card.name, quantity, seed, reviewed: entry.roles });
        else if (candidate.roles.length) {
          counted.push({ name: card.name, quantity, seed, reviewed: null });
          needsReview.push({ playbook: playbook.id, name: card.name, changed: Boolean(entry), seed_roles: candidate.roles });
        }
      }
      return { id: playbook.id, label: playbook.label, kind: playbook.kind, targets: playbook.targets, cards: counted, needs_review: needsReview };
    }),
  };
}

// plan + store + card pool -> the document analyzeDeck takes as `plan`, or null when the plan names no playbook.
export function deckThemeReview(deck, plan, cards, storeFile) {
  const store = loadPlaybookStore(storeFile);
  return themeReviewDocument({ store, playbooks: resolvePlaybooks(store, cards, plan), deck, plan });
}

// What the builder, allocation and suggestions read in place of the plan's old card lists: the resolved playbooks,
// the store, and bucketOf(card) -> 'producers'|'payoffs'|'enablers'|'wincons'|null (a current entry's roles, else
// the seed rules). `supportCards` is the pool that can supply an alternate win's named resource.
export function themeContext(plan, cards, storeFile, supportCards = cards) {
  const store = loadPlaybookStore(storeFile);
  const playbooks = resolvePlaybooks(store, cards, plan);
  if (!playbooks.length) return null;
  const classifiers = playbooks.map((playbook) => ({ playbook, classifier: seedClassifier({ kind: playbook.kind, name: playbook.name, supportCards }) }));
  const memo = new Map();
  return {
    store,
    playbooks,
    plan,
    // analyzeDeck takes a theme context as its `plan` and builds this deck's document itself.
    document(deck) { return themeReviewDocument({ store, playbooks, deck, plan }); },
    bucketOf(card) {
      if (memo.has(card)) return memo.get(card);
      const roles = new Set();
      for (const { playbook, classifier } of classifiers) {
        const { entry, current } = entryFor(store, playbook, card);
        for (const role of current ? entry.roles : classifier.classify(card).candidate.roles) roles.add(role);
      }
      const bucket = draftBucket([...roles]);
      memo.set(card, bucket);
      return bucket;
    },
  };
}

// themeContext for a plan read from a sidecar: the old per-deck card lists fail here, naming "playbooks".
export function themeFromPlan(plan, cards, storeFile) {
  if (plan == null) return null;
  const lists = OLD_LIST_KEYS.filter((key) => isObject(plan) && key in plan);
  if (lists.length) {
    const error = new Error(`theme plan card lists (${lists.join(', ')}) are no longer read: name the theme's "playbooks" instead, for example {"playbooks": ["tokens"]} (node kit.mjs playbook list shows them)`);
    error.code = 'invalid-plan';
    throw error;
  }
  return themeContext(plan, cards, storeFile);
}

// The document analyzeDeck takes as `plan` for one deck, from a themeContext (or null when the plan names no playbook).
export function deckThemeDocument(theme, deck) {
  return theme ? theme.document(deck) : null;
}

// For plan suggest: (card, playbookId) -> the roles a current entry gives the card in that playbook, or null.
export function reviewedRolesFor(store) {
  return (card, playbookId) => {
    if (!playbookId) return null;
    const { entry, current } = entryFor(store, { id: playbookId }, card);
    return current ? entry.roles : null;
  };
}

const usage = 'playbook list; playbook show <id> [<deck>] [--commander <name>] [--store <file>]; playbook set <id> "Card A,Card B" --roles producer,payoff|none --reviewer <name> --reason "<text>" [--store <file>]';

export async function commandPlaybook(argv, { dataDir = DATA_DIR } = {}) {
  if (argv.includes('--help') || argv.length === 0) {
    console.log(`Usage: ${usage}`);
    console.log('Playbooks live in one shared store, lib/theme-playbooks.json. A deck names them in its plan: plan playbooks <deck> <id,id>. show lists the deck cards whose seed rules match but that have no current entry; set writes entries from the current Oracle text. Roles are producer, payoff, enabler, wincon or none.');
    return;
  }
  const [action, ...rest] = argv;
  if (!['list', 'show', 'set'].includes(action)) throw new Error(`Usage: ${usage}`);
  const options = parseOptions(rest, action === 'show' ? ['store', 'commander'] : action === 'set' ? ['store', 'roles', 'reviewer', 'reason'] : ['store'], usage);
  const store = loadPlaybookStore(options.store ?? PLAYBOOK_STORE_FILE);
  if (action === 'list') {
    if (options._.length) throw new Error(`Usage: ${usage}`);
    const counts = new Map();
    for (const entry of store.cards) counts.set(entry.playbook, (counts.get(entry.playbook) ?? 0) + 1);
    for (const playbook of store.playbooks) console.log(`${playbook.id} | ${playbook.label} | ${counts.get(playbook.id) ?? 0} reviewed card(s)`);
    console.log('type:<Creature type> | any creature type in the card data, for example type:Angel');
    return;
  }
  const cards = await loadCards(dataDir);
  const [id, ...tail] = options._;
  if (!id) throw new Error(`Usage: ${usage}`);
  const playbook = resolvePlaybook(store, cards, id);
  if (action === 'show') {
    if (tail.length > 1) throw new Error(`Usage: ${usage}`);
    if (!tail.length) {
      console.log(`${playbook.id} | ${playbook.label} | ${store.cards.filter((entry) => entry.playbook === playbook.id).length} reviewed card(s) in ${store.file}`);
      return;
    }
    const deck = resolveDeck(parseDeckText(await readFile(tail[0], 'utf8').catch((error) => {
      throw new Error(error.code === 'ENOENT' ? `deck file not found: ${tail[0]}` : error.message);
    }), { commanders: options.commander ? [options.commander] : [] }), cards);
    if (deck.unknown?.length) throw new Error(`deck contains unknown cards: ${deck.unknown.map(({ name }) => name).join(', ')}`);
    const { needs_review: need } = themeReviewDocument({ store, playbooks: [playbook], deck, plan: null }).playbooks[0];
    const byCard = new Map([...deck.commanders, ...deck.main].map(({ card }) => [normalizeName(card.name), card]));
    console.log(`${need.length} card(s) need a ${playbook.id} entry in ${store.file} (roles: ${THEME_ROLES.join(', ')}).`);
    for (const item of need) {
      const card = byCard.get(normalizeName(item.name));
      console.log(`\n${card.name} | ${card.mana_cost || 'no cost'} | ${card.type_line ?? 'unknown type'} | seed: ${item.seed_roles.join(', ')}${item.changed ? ' | text changed since review' : ''}`);
      console.log(`  ${(card.oracle_text ?? 'unknown text').replace(/\n/g, '\n  ')}`);
    }
    if (need.length) console.log(`\nNext: node kit.mjs playbook set ${playbook.id} "A,B" --roles <list|none> --reviewer <name> --reason "<text>"`);
    return;
  }
  if (tail.length !== 1 || options.roles == null || !String(options.reviewer ?? '').trim() || !String(options.reason ?? '').trim()) {
    throw new Error(`Usage: ${usage}`);
  }
  const roles = options.roles.trim() === 'none' ? [] : options.roles.split(',').map((role) => role.trim());
  if (roles.some((role) => !THEME_ROLES.includes(role))) throw new Error(`unknown role in "${options.roles}"; roles are ${THEME_ROLES.join(', ')} or none`);
  const picked = splitCardNames(tail[0], indexByName(cards));
  const written = new Map(store.entries);
  for (const card of picked) {
    written.set(entryKey(playbook.id, card.oracle_id), {
      playbook: playbook.id,
      oracle_id: card.oracle_id,
      name: card.name,
      facts_hash: cardFactsHash(card),
      roles: THEME_ROLES.filter((role) => roles.includes(role)),
      reason: options.reason.trim(),
      reviewer: options.reviewer.trim(),
      date: today(),
    });
  }
  const sorted = [...written.values()].sort((a, b) => (a.playbook < b.playbook ? -1 : a.playbook > b.playbook ? 1 : byName(a, b)));
  await writeFile(store.file, `${JSON.stringify({ schema_version: 1, conventions: store.conventions, playbooks: store.playbooks, cards: sorted }, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${picked.length} playbook entr${picked.length === 1 ? 'y' : 'ies'} for ${playbook.id} to ${store.file}`);
}
