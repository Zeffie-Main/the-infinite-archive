// Forge's net decks listed in res/lists/net-decks-commander.txt (zips on Card-Forge/forge-extras, GPL-3.0).
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { mapLimit, parseForgeDck } from './forge.mjs';
import { DATA_DIR, requestHeaders } from './util.mjs';

export const NET_DECKS_FILE = 'forge-net-decks.json';
// #51: exact per-group counts are a supplement for the cards slimGroupCards
// removes. They live in one small file per trimmed commander group and are read
// only for groups refs matched. Budget: under 16 MiB total and 250 ms to load
// the matched groups' files on a local SSD; the measured 2026-11 cache falls
// well inside both. The trimmed forge-net-decks.json stays the fallback.
export const EXACT_NET_DECKS_DIR = 'forge-net-decks-exact';
export const EXACT_NET_DECKS_SIZE_BUDGET = 16 * 1024 * 1024;
export const EXACT_NET_DECKS_LOAD_BUDGET_MS = 250;

// ---- 1. Net decks (zips fetched into memory only) ----

export function parseNetDeckList(text) {
  const lists = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const bar = line.lastIndexOf('|');
    const name = line.slice(0, bar).trim();
    const url = line.slice(bar + 1).trim();
    if (bar < 0 || !name || !/^https:\/\//.test(url)) throw new Error(`Bad net deck list line: ${line}`);
    lists.push({ name, url });
  }
  return lists;
}

// Minimal zip reader: stored (0) and deflated (8) entries only; anything else, encryption or zip64 throws.
export function readZipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip: end of central directory not found');
  const count = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw new Error('zip64 archives are not supported');
  const entries = [];
  let p = dirOffset;
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip: bad central directory entry');
    const flags = buffer.readUInt16LE(p + 8);
    const method = buffer.readUInt16LE(p + 10);
    const compressed = buffer.readUInt32LE(p + 20);
    const size = buffer.readUInt32LE(p + 24);
    const nameLength = buffer.readUInt16LE(p + 28);
    const extraLength = buffer.readUInt16LE(p + 30);
    const commentLength = buffer.readUInt16LE(p + 32);
    const local = buffer.readUInt32LE(p + 42);
    const name = buffer.toString('utf8', p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error(`zip64 entry not supported: ${name}`);
    if (flags & 1) throw new Error(`Encrypted zip entry not supported: ${name}`);
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`Corrupt zip: bad local header for ${name}`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressed);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`Unsupported zip compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`Corrupt zip: size mismatch for ${name}`);
    entries.push({ name, data });
  }
  return entries;
}

const cardName = (value) => value.split('|', 1)[0].trim(); // drops Forge's "|SET|art" suffix

export function parseNetDeck(text, file, listName) {
  const metadata = String(text).match(/^\s*Name=(.*)$/im);
  const commanders = [];
  const cards = [];
  for (const { inputName, section, quantity } of parseForgeDck(text).entries) {
    const name = cardName(inputName);
    if (section === 'commander') commanders.push(name);
    else cards.push({ name, quantity });
  }
  const base = path.posix.basename(file).replace(/\.dck$/i, '');
  return { source: `forge-extras/${listName}`, name: metadata?.[1].trim() || base, file, commanders, cards };
}

export async function fetchForgeNetDecks({ forgeDir, headers = requestHeaders('*/*'), log = () => {}, fetchImpl = fetch } = {}) {
  const lists = parseNetDeckList(await readFile(path.join(forgeDir, 'res', 'lists', 'net-decks-commander.txt'), 'utf8'));
  const decks = [];
  const archives = [];
  for (const { name, url } of lists) {
    try {
      const response = await fetchImpl(url, { headers });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const zip = Buffer.from(await response.arrayBuffer());
      const found = readZipEntries(zip).filter((entry) => /\.dck$/i.test(entry.name));
      for (const entry of found) decks.push(parseNetDeck(entry.data.toString('utf8'), entry.name, name));
      archives.push({ name, url, bytes: zip.length, decks: found.length });
      log(`${name}: ${found.length} decks`);
    } catch (error) {
      archives.push({ name, url, error: error.message });
      log(`${name}: FAILED ${error.message}`);
    }
  }
  return {
    decks,
    archives,
    counts: {
      archives: lists.length,
      failed_archives: archives.filter((a) => a.error).length,
      decks: decks.length,
      decks_without_commander: decks.filter((d) => !d.commanders.length).length,
    },
  };
}

// ---- 2. Data files ----

async function atomicWrite(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value) + '\n', { flag: 'wx' });
  await rename(tmp, file);
}

// A full deck list per net deck is ~45 MB and is loaded on every refs call. Keep
// one aggregate per commander set instead; each card records how many of the
// group's decks run it. Decks with no commander cannot be matched and are only
// counted.
export function aggregateForgeNetDecks(decks) {
  const groups = {};
  let withoutCommander = 0;
  for (const deck of decks ?? []) {
    const commanders = [...new Set((deck.commanders ?? []).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (!commanders.length) {
      withoutCommander += 1;
      continue;
    }
    const key = commanders.join(' + ');
    const group = (groups[key] ??= { commanders, decks: 0, sources: {}, cards: {} });
    group.decks += 1;
    const source = deck.source ?? 'forge-extras';
    group.sources[source] = (group.sources[source] ?? 0) + 1;
    const seen = new Set();
    for (const card of deck.cards ?? []) {
      if (!card?.name || seen.has(card.name)) continue;
      seen.add(card.name);
      group.cards[card.name] = (group.cards[card.name] ?? 0) + 1;
    }
  }
  return { groups, withoutCommander };
}

// The trimmed map keeps every group, but a low-count card in a multi-deck group
// is removed from it. Write those removed counts to one small exact supplement
// per group so refs can restore them only when that group is matched.
export function forgeGroupKey(commanders) {
  return [...new Set((commanders ?? []).filter(Boolean))].sort((a, b) => a.localeCompare(b)).join(' + ');
}

function trimMinimum(group) {
  const decks = Number.isFinite(group?.decks) ? group.decks : 1;
  return decks === 1 ? 1 : decks < 5 ? 2 : 5;
}

export function exactNetDeckFile(dataDir, commanders) {
  const digest = createHash('sha1').update(forgeGroupKey(commanders)).digest('hex').slice(0, 16);
  return path.join(dataDir, EXACT_NET_DECKS_DIR, `${digest}.json`);
}

export function loadForgeNetDeckExact(dataDir = DATA_DIR, commanders) {
  return loadJson(exactNetDeckFile(dataDir, commanders));
}

// Keep the trimmed map as the fallback: a missing or unreadable exact file adds
// the group unchanged and sets `fallback`, which keeps refs' trim note.
export async function mergeForgeNetDeckExact(dataDir = DATA_DIR, groups) {
  let fallback = false;
  const merged = await Promise.all((groups ?? []).map(async (group) => {
    if (group?.source === 'topdeck' || (Number.isFinite(group?.decks) ? group.decks : 1) <= 1) return group;
    if (group.trimmed_cards === 0) return group;
    let exact = null;
    try {
      exact = await loadForgeNetDeckExact(dataDir, group.commanders);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      exact = null;
    }
    if (
      !exact
      || typeof exact.cards !== 'object'
      || exact.cards == null
      || forgeGroupKey(exact.commanders) !== forgeGroupKey(group.commanders)
    ) {
      fallback = true;
      return group;
    }
    return { ...group, cards: { ...group.cards, ...exact.cards } };
  }));
  return { groups: merged, fallback };
}

// The 45 MB full list cannot be loaded on every refs call. Keep every commander
// group, but trim each group's card map to the cards that matter across its decks:
// a single-deck group keeps its whole list; a 2-4 deck group keeps cards in at
// least 2 decks; larger groups keep cards in at least 5 decks. Inclusion counts
// shortcut: merged "k of n" counts undercount trimmed cards (refs prints a note); keep
// full maps if a lower-count card ever matters.
function slimGroupCards(groups) {
  for (const group of Object.values(groups)) {
    const minimum = trimMinimum(group);
    for (const [card, count] of Object.entries(group.cards)) {
      if (count < minimum) delete group.cards[card];
    }
  }
}

export async function writeForgeRefs(dataDir = DATA_DIR, { netDecks }) {
  await mkdir(dataDir, { recursive: true });
  const fetched_at = new Date().toISOString();

  const { groups, withoutCommander } = aggregateForgeNetDecks(netDecks?.decks);
  const groupedDecks = Object.values(groups).reduce((total, group) => total + group.decks, 0);
  const exactDir = path.join(dataDir, EXACT_NET_DECKS_DIR);
  await rm(exactDir, { recursive: true, force: true });
  await mkdir(exactDir, { recursive: true });
  const exactEntries = [];
  for (const group of Object.values(groups)) {
    const minimum = trimMinimum(group);
    const cards = {};
    for (const [card, count] of Object.entries(group.cards)) {
      if (count < minimum) cards[card] = count;
    }
    group.trimmed_cards = Object.keys(cards).length;
    if (group.trimmed_cards) exactEntries.push({ group, cards });
  }
  const exactBytes = (await mapLimit(exactEntries, 16, async ({ group, cards }) => {
    const text = `${JSON.stringify({ commanders: group.commanders, cards })}\n`;
    await atomicWrite(exactNetDeckFile(dataDir, group.commanders), { commanders: group.commanders, cards });
    return Buffer.byteLength(text);
  })).reduce((total, bytes) => total + bytes, 0);
  slimGroupCards(groups);
  const netDecksPath = path.join(dataDir, NET_DECKS_FILE);
  await atomicWrite(netDecksPath, {
    fetched_at,
    source: netDecks?.source ?? 'Card-Forge/forge-extras via Forge res/lists/net-decks-commander.txt (GPL-3.0)',
    archives: netDecks?.archives ?? [],
    counts: {
      ...(netDecks?.counts ?? {}),
      decks: groupedDecks,
      decks_without_commander: withoutCommander,
      groups: Object.keys(groups).length,
    },
    groups,
  });

  const netDecksStat = await stat(netDecksPath);
  return {
    net_decks_file: netDecksPath,
    net_decks: {
      archives: netDecks?.archives?.length ?? 0,
      failed_archives: (netDecks?.archives ?? []).filter((archive) => archive.error).length,
      decks: groupedDecks,
      decks_without_commander: withoutCommander,
      groups: Object.keys(groups).length,
      bytes: netDecksStat.size,
      exact: { files: exactEntries.length, bytes: exactBytes, dir: exactDir },
    },
  };
}

async function loadJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export const loadForgeNetDecks = (dataDir = DATA_DIR) => loadJson(path.join(dataDir, NET_DECKS_FILE));
