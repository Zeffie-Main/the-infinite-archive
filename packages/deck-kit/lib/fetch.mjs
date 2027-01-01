import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createGunzip, gunzipSync } from 'node:zlib';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import path from 'node:path';
import { DATA_DIR, requestHeaders } from './util.mjs';
import { buildOracleTagData, CARD_FIELDS, CARD_SCHEMA_VERSION, mapBulkCard, ORACLE_TAG_SOURCE, parseOracleTagLines } from './data.mjs';
import { DEFAULT_FORGE_DIR } from './forge.mjs';
import { readForgeLists, writeForgeListsFile } from './forge-lists.mjs';
import {
  fetchForgeNetDecks,
  NET_DECKS_FILE,
  writeForgeRefs,
} from './forge-refs.mjs';
import { fetchRefs, REFS_FILE } from './refs.mjs';
import { printingPriceAccumulator, writePriceCache, PRICES_FILE } from './prices.mjs';

export const BULK_DATA_URL = 'https://api.scryfall.com/bulk-data';
export const ORACLE_TAGS_FILE = 'oracle-tags.json';
const FORGE_LISTS_FILE = 'forge-lists.json';

async function finishWritable(stream) {
  await new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.end(resolve);
  });
}

async function reduceBulk(rawPath, cardsPath, { gzipped = false, cardFacts = null, signal } = {}) {
  const source = createReadStream(rawPath);
  const input = gzipped ? source.pipe(createGunzip()) : source;
  const temporary = `${cardsPath}.tmp`;
  const output = createWriteStream(temporary, { encoding: 'utf8' });
  let lines;
  let count = 0;
  let lineNumber = 0;
  try {
    await new Promise((resolve, reject) => {
      output.once('open', resolve);
      output.once('error', reject);
    });
    // Create the reader only now: lines emitted before `for await` starts are lost.
    lines = readline.createInterface({ input, crlfDelay: Infinity });
    output.write('[\n');
    for await (const line of lines) {
      lineNumber += 1;
      let text = line.trim();
      if (lineNumber === 1) text = text.replace(/^\uFEFF/, '');
      if (!text || text === '[' || text === ']') continue;
      if (text.startsWith('[')) text = text.slice(1).trim();
      if (text.endsWith(']')) text = text.slice(0, -1).trim();
      if (text.endsWith(',')) text = text.slice(0, -1).trim();
      if (!text) continue;
      let raw;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Error(`could not parse Scryfall bulk JSON at line ${lineNumber}`);
      }
      const card = mapBulkCard(raw);
      const facts = cardFacts?.get(card.oracle_id);
      if (facts) Object.assign(card, facts);
      const chunk = `${count ? ',\n' : ''}${JSON.stringify(card)}`;
      count += 1;
      if (!output.write(chunk)) await once(output, 'drain');
    }
    output.end('\n]\n');
    await finished(output, { cleanup: true });
    signal?.throwIfAborted();
    await rename(temporary, cardsPath);
  } catch (error) {
    output.destroy();
    input.destroy();
    source.destroy();
    await rm(temporary, { force: true });
    throw error;
  } finally {
    lines?.close();
    input.destroy();
    source.destroy();
  }
  const { size } = await stat(cardsPath);
  return { count, bytes: size };
}

function isGzip(buffer) {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

// In-memory download: the raw tag file is never kept on disk, only the slim map.
async function fetchOracleTagFile({ dataDir, headers, list, log, signal }) {
  const bulk = list.data?.find((entry) => entry.type === 'oracle_tags');
  const downloadUrl = bulk?.jsonl_download_uri ?? bulk?.download_uri;
  if (!downloadUrl) throw new Error('Scryfall bulk-data response did not include oracle_tags');
  const response = await fetch(downloadUrl, { headers, signal });
  if (!response.ok) throw new Error(`Scryfall oracle_tags download failed (HTTP ${response.status})`);
  if (!response.body) throw new Error('Scryfall oracle_tags download had no body');

  const raw = Buffer.from(await response.arrayBuffer());
  const text = isGzip(raw) ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  const data = buildOracleTagData(parseOracleTagLines(text), { updatedAt: bulk.updated_at ?? null });
  const tagsPath = path.join(dataDir, ORACLE_TAGS_FILE);
  const temporary = `${tagsPath}.${randomUUID()}.tmp`;
  signal?.throwIfAborted();
  try {
    await writeFile(temporary, `${JSON.stringify(data)}\n`, 'utf8');
    await rename(temporary, tagsPath);
  } finally {
    await rm(temporary, { force: true });
  }
  const { size } = await stat(tagsPath);
  const counts = Object.fromEntries(Object.entries(data.tags).map(([slug, ids]) => [slug, ids.length]));
  log(`Reduced ${Object.keys(data.tags).length} oracle tag groups to ${size} bytes at ${tagsPath}`);
  return {
    file: tagsPath,
    source: downloadUrl,
    updated_at: bulk.updated_at ?? null,
    fetched_at: new Date().toISOString(),
    count: Object.keys(data.tags).length,
    oracle_ids: Object.values(data.tags).reduce((total, ids) => total + ids.length, 0),
    bytes: size,
    tags: counts,
  };
}

// Aggregate the paper-printing facts each card needs from the default_cards
// stream: every distinct rarity, the earliest release date, and whether any
// paper printing was out by the fetch date. A card with no paper printing gets
// null for all three, so an unknown never turns into a guessed rarity or date.
function printingFacts(now = Date.now()) {
  const fetchedOn = new Date(now).toISOString().slice(0, 10);
  const byOracle = new Map();
  return {
    add(raw) {
      const oracleId = raw?.oracle_id;
      if (typeof oracleId !== 'string' || !oracleId) return;
      let facts = byOracle.get(oracleId);
      if (!facts) {
        facts = { rarities: new Set(), first_released: null, released: false, paper: false };
        byOracle.set(oracleId, facts);
      }
      if (raw.digital === true) return;
      facts.paper = true;
      if (typeof raw.rarity === 'string' && raw.rarity) facts.rarities.add(raw.rarity);
      const releasedAt = typeof raw.released_at === 'string' && raw.released_at ? raw.released_at : null;
      if (releasedAt != null) {
        if (facts.first_released == null || releasedAt < facts.first_released) facts.first_released = releasedAt;
        if (releasedAt <= fetchedOn) facts.released = true;
      }
    },
    finish() {
      const cards = new Map();
      for (const [oracleId, facts] of byOracle) {
        cards.set(oracleId, facts.paper
          ? {
              rarities: facts.rarities.size ? [...facts.rarities].sort() : null,
              first_released: facts.first_released,
              unreleased: !facts.released,
            }
          : { rarities: null, first_released: null, unreleased: null });
      }
      return cards;
    },
  };
}

// Stream the compressed JSONL; retain only the compact index, never the bulk file.
export async function fetchPrintingIndex({ dataDir, headers, list, log, warn = log, priceMaxBytes = 15000000, now = Date.now() }) {
  const bulk = list.data?.find(entry => entry.type === 'default_cards');
  const url = bulk?.jsonl_download_uri;
  if (!url) throw new Error('Scryfall default_cards JSONL is unavailable');
  const prices = printingPriceAccumulator(bulk.updated_at, now);
  const facts = printingFacts(now);
  const response = await fetch(url, { headers });
  if (response.status !== 200 || !response.body) throw new Error(`Scryfall default_cards download failed (HTTP ${response.status})`);
  const source = Readable.fromWeb(response.body);
  const input = /\.gz(?:$|\?)/.test(url) ? source.pipe(createGunzip()) : source;
  if (input !== source) source.on('error', error => input.destroy(error));
  let lines;
  const file = path.join(dataDir, 'printings.json'), temporary = `${file}.tmp`;
  const output = createWriteStream(temporary, { encoding: 'utf8' });
  let count = 0, excluded = 0, bytes = 2;
  try {
    await new Promise((resolve, reject) => { output.once('open', resolve); output.once('error', reject); });
    // Start consuming only once the writer is ready; fast fixture streams can
    // otherwise finish while awaiting open and lose their readline events.
    lines = readline.createInterface({ input, crlfDelay: Infinity });
    output.write('[');
    for await (const line of lines) {
      if (!line.trim()) continue;
      const raw = JSON.parse(line);
      prices.add(raw);
      facts.add(raw);
      const row = [raw.id, raw.set, raw.collector_number, raw.oracle_id];
      if (row.some(value => typeof value !== 'string' || !value)) { excluded++; continue; }
      const chunk = `${count ? ',' : ''}${JSON.stringify(row)}`;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 15000000) throw new Error('printing index exceeds 15 MB');
      if (!output.write(chunk)) await once(output, 'drain');
      count++;
    }
    output.write(']');
    await finishWritable(output);
    // An empty stream is a failed download, not a price problem: keep the
    // previous printing index rather than replacing it with [].
    if (!count) throw new Error('printing index is empty');
    try {
      const priceData = prices.finish();
      await writePriceCache(dataDir, PRICES_FILE, priceData, priceMaxBytes);
    } catch (error) {
      // A price problem must not cost the printing index or the rarity/release
      // facts built from the same stream. Keep any previous cache unchanged.
      warn(`Warning: price cache unavailable (${error.message}); ${PRICES_FILE} was not refreshed and any previous cache is unchanged, so prices stay unknown where there is no previous cache.`);
    }
    await rename(temporary, file);
  } catch (error) {
    output.destroy();
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  } finally { lines?.close(); input.destroy(); source.destroy(); }
  log(`Printing index: ${count} entries, ${excluded} excluded, ${bytes} bytes at ${file}`);
  return { count, excluded, bytes, cards: facts.finish() };
}

// The reference and Forge inputs are independent extras: a failure warns, removes
// that step's stale file(s) so nothing looks current, and leaves card data usable.
async function fetchReferenceData({ dataDir, headers, log, warn }) {
  try {
    return await fetchRefs({ dataDir, headers, log, warn });
  } catch (error) {
    await rm(path.join(dataDir, REFS_FILE), { force: true }).catch(() => {});
    warn(`Warning: reference deck fetch failed (${error.message}); ${REFS_FILE} is absent, so refs and analyze show no reference decks until a later fetch succeeds.`);
    return null;
  }
}

function forgeDirectory() {
  return process.env.FORGE_HOME ?? DEFAULT_FORGE_DIR;
}

async function copyForgeLists({ dataDir, log }) {
  const file = path.join(dataDir, FORGE_LISTS_FILE);
  const lists = readForgeLists(forgeDirectory());
  writeForgeListsFile(dataDir, lists);
  const summary = {
    file,
    build: lists.forge_build,
    game_changers: lists.game_changers.length,
    mass_land_denial: lists.mass_land_denial.length,
    extra_turns: lists.extra_turns.length,
    chained_extra_turns: lists.chained_extra_turns.length,
    combos: lists.combos.length,
  };
  log(`Forge bracket lists: build ${summary.build}, ${summary.game_changers} Game Changers, ${summary.extra_turns} extra-turn cards, ${summary.combos} combos`);
  return summary;
}

async function fetchForgeListData({ dataDir, log, warn }) {
  try {
    return await copyForgeLists({ dataDir, log });
  } catch (error) {
    await rm(path.join(dataDir, FORGE_LISTS_FILE), { force: true }).catch(() => {});
    warn(`Warning: Forge bracket lists could not be copied from ${forgeDirectory()} (${error.message}); ${FORGE_LISTS_FILE} is absent and analyze falls back to card data only.`);
    return null;
  }
}

async function fetchForgeRefData({ dataDir, log, warn }) {
  const forgeDir = forgeDirectory();
  try {
    const netDecks = await fetchForgeNetDecks({ forgeDir, headers: requestHeaders('*/*'), log });
    const summary = await writeForgeRefs(dataDir, { netDecks });
    log(
      `Forge reference data: ${summary.net_decks.decks} net decks in ${summary.net_decks.groups} groups (${summary.net_decks.bytes} bytes, ${summary.net_decks.failed_archives} failed archives)`,
    );
    return summary;
  } catch (error) {
    await rm(path.join(dataDir, NET_DECKS_FILE), { force: true }).catch(() => {});
    warn(`Warning: Forge reference data could not be read from ${forgeDir} (${error.message}); ${NET_DECKS_FILE} is absent.`);
    return null;
  }
}

async function fetchBulkList(headers, signal) {
  const response = await fetch(BULK_DATA_URL, { headers, signal });
  if (!response.ok) throw new Error(`Scryfall bulk-data request failed (HTTP ${response.status})`);
  return response.json();
}

async function downloadOracleCards({ dataDir, headers, list, log, signal, getPrintings }) {
  const bulk = list.data?.find((entry) => entry.type === 'oracle_cards');
  const downloadUrl = bulk?.download_uri ?? bulk?.jsonl_download_uri;
  if (!downloadUrl) throw new Error('Scryfall bulk-data response did not include oracle_cards');
  const gzipped = !bulk.download_uri && /\.gz(?:$|\?)/.test(downloadUrl);

  const rawPath = path.join(dataDir, 'oracle-raw.json');
  const cardsPath = path.join(dataDir, 'cards.json');
  try {
    const download = await fetch(downloadUrl, { headers, signal });
    if (!download.ok) throw new Error(`Scryfall oracle_cards download failed (HTTP ${download.status})`);
    if (!download.body) throw new Error('Scryfall oracle_cards download had no body');

    await pipeline(Readable.fromWeb(download.body), createWriteStream(rawPath), { signal });
    const { size: rawBytes } = await stat(rawPath);
    log(`Downloaded ${rawBytes}${gzipped ? ' compressed' : ''} bytes to ${rawPath}`);

    const printings = (await getPrintings?.()) ?? null;
    const reduced = await reduceBulk(rawPath, cardsPath, {
      gzipped,
      cardFacts: printings?.cards ?? null,
      signal,
    }).catch((error) => {
      throw new Error(`oracle_cards reduce failed: ${error.message}`, { cause: error });
    });
    log(`Reduced ${reduced.count} cards to ${reduced.bytes} bytes at ${cardsPath}`);
    return { bulk, downloadUrl, cardsPath, rawBytes, reduced, printings };
  } finally {
    await rm(rawPath, { force: true });
  }
}

function oracleTagEntry(oracleTags) {
  return oracleTags
    ? {
        source: ORACLE_TAG_SOURCE,
        updated_at: oracleTags.updated_at,
        fetched_at: oracleTags.fetched_at,
        count: oracleTags.count,
      }
    : null;
}

async function writeMeta(dataDir, meta) {
  const metaPath = path.join(dataDir, 'meta.json');
  const metaTemporary = `${metaPath}.tmp`;
  try {
    await writeFile(metaTemporary, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    await rename(metaTemporary, metaPath);
  } finally {
    await rm(metaTemporary, { force: true });
  }
  return metaPath;
}

async function writeOracleMeta(dataDir, { bulk, downloadUrl, reduced, printings }, log, {
  oracleTags = null, refs = null, forgeLists = null, forgeRefs = null,
} = {}) {
  const fetchedAt = new Date().toISOString();
  const meta = {
    schemaVersion: CARD_SCHEMA_VERSION,
    fields: CARD_FIELDS,
    source: downloadUrl,
    updated_at: bulk.updated_at ?? null,
    fetched_at: fetchedAt,
    count: reduced.count,
    printings: printings && { count: printings.count, excluded: printings.excluded, bytes: printings.bytes },
    oracle_tags: oracleTagEntry(oracleTags),
    refs,
    forge_lists: forgeLists,
    forge_refs: forgeRefs,
  };
  const metaPath = await writeMeta(dataDir, meta);
  log(`Wrote ${metaPath}`);

  return meta;
}

export async function fetchOracleCardData({
  dataDir,
  headers,
  signal,
  log = () => {},
  warn = console.warn,
  only,
}) {
  const allSources = ['cards', 'tags', 'refs', 'forge-lists'];
  const wanted = new Set(only ?? allSources);
  for (const source of wanted) {
    if (!allSources.includes(source)) throw new Error(`unknown deck-kit data source: ${source}`);
  }
  await mkdir(dataDir, { recursive: true });
  let previous = null;
  try {
    previous = JSON.parse(await readFile(path.join(dataDir, 'meta.json'), 'utf8'));
  } catch {
    previous = null;
  }

  const rows = [];
  const step = async (source, fileName, limitMs, run) => {
    const limited = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limitMs)]);
    try {
      limited.throwIfAborted();
      const value = await run(limited);
      rows.push({ source, status: 'updated' });
      return value;
    } catch (error) {
      warn(`Deck builder data: ${source} was not updated (${error.message})`);
      rows.push({ source, status: existsSync(path.join(dataDir, fileName)) ? 'kept' : 'missing' });
      return null;
    }
  };
  const updated = (source) => rows.some((row) => row.source === source && row.status === 'updated');

  let list = null;
  let cards = null;
  if (wanted.has('cards')) {
    cards = await step('cards', 'cards.json', 600000, async (limited) => {
      list = await fetchBulkList(headers, limited);
      return downloadOracleCards({ dataDir, headers, list, log, signal: limited });
    });
  }

  let tags = null;
  if (wanted.has('tags')) {
    tags = await step('tags', ORACLE_TAGS_FILE, 120000, async (limited) => {
      if (!list) list = await fetchBulkList(headers, limited);
      return fetchOracleTagFile({ dataDir, headers, list, log, signal: limited });
    });
  }

  const refs = wanted.has('refs')
    ? await step('refs', REFS_FILE, 300000, (limited) =>
        fetchRefs({ dataDir, log, warn, signal: limited, latestPrecons: true }))
    : null;

  let forgeLists = null;
  if (wanted.has('forge-lists')) {
    if (!existsSync(forgeDirectory())) {
      if (signal?.aborted) {
        rows.push({
          source: 'forge-lists',
          status: existsSync(path.join(dataDir, FORGE_LISTS_FILE)) ? 'kept' : 'missing',
        });
      } else {
        rows.push({ source: 'forge-lists', status: 'not-installed' });
      }
    } else {
      forgeLists = await step('forge-lists', FORGE_LISTS_FILE, 30000, () =>
        copyForgeLists({ dataDir, log }));
    }
  }

  const tagsEntry = updated('tags') ? oracleTagEntry(tags) : (previous?.oracle_tags ?? null);
  const refsEntry = updated('refs') ? refs : (previous?.refs ?? null);
  const forgeEntry = updated('forge-lists') ? forgeLists : (previous?.forge_lists ?? null);

  if (updated('cards')) {
    await writeOracleMeta(dataDir, cards, log, {
      oracleTags: tagsEntry,
      refs: refsEntry,
      forgeLists: forgeEntry,
    });
  } else if (previous && (updated('tags') || updated('refs') || updated('forge-lists'))) {
    const metaPath = await writeMeta(dataDir, {
      ...previous,
      oracle_tags: tagsEntry,
      refs: refsEntry,
      forge_lists: forgeEntry,
    });
    log(`Wrote ${metaPath}`);
  }

  return rows;
}

export async function fetchOracleCards({ dataDir = DATA_DIR, log = console.log, warn = console.warn } = {}) {
  const started = Date.now();
  await mkdir(dataDir, { recursive: true });
  const headers = requestHeaders();
  const list = await fetchBulkList(headers);
  const cards = await downloadOracleCards({
    dataDir, headers, list, log,
    async getPrintings() {
      try {
        return await fetchPrintingIndex({ dataDir, headers, list, log, warn });
      } catch (error) {
        await rm(path.join(dataDir, 'printings.json'), { force: true }).catch(() => {});
        warn(`Warning: printing index unavailable (${error.message}); collection matching falls back to names and card rarity/release facts stay unknown.`);
        return null;
      }
    },
  });
  const { rawBytes, reduced, cardsPath } = cards;

  let oracleTags = null;
  try {
    oracleTags = await fetchOracleTagFile({ dataDir, headers, list, log });
  } catch (error) {
    // Do not leave an older tag file as if it were current: the warning and the
    // absence of data/oracle-tags.json force bracket checks back to text seeds.
    await rm(path.join(dataDir, ORACLE_TAGS_FILE), { force: true }).catch(() => {});
    warn(`Warning: Scryfall oracle_tags download failed (${error.message}); card data is still updated, but ${ORACLE_TAGS_FILE} is absent and bracket checks fall back to text seeds.`);
  }

  const refs = await fetchReferenceData({ dataDir, headers, log, warn });
  const forgeLists = await fetchForgeListData({ dataDir, log, warn });
  const forgeRefs = await fetchForgeRefData({ dataDir, log, warn });

  const meta = await writeOracleMeta(dataDir, cards, log, { oracleTags, refs, forgeLists, forgeRefs });

  return {
    bytes: rawBytes,
    reduced_bytes: reduced.bytes,
    count: reduced.count,
    oracle_tags: oracleTags,
    refs,
    forge_lists: forgeLists,
    forge_refs: forgeRefs,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    cards_path: cardsPath,
    meta,
  };
}
