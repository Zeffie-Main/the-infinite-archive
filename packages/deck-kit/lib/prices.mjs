import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DATA_DIR, formatPrice, requestHeaders } from './util.mjs';

export const PRICES_FILE = 'prices.json';
export const HISTORY_FILE = 'price-history.json';
export const PRICE_CREDIT = 'Scryfall daily USD paper estimates';
export const HISTORY_CREDIT = 'MTGJSON; TCGplayer USD paper retail normal (nonfoil)';
export const MTGJSON_URL = 'https://mtgjson.com/api/v5/';
const MTGJSON_LICENSE = `MIT License. Copyright 2018-present Zach Halpern.
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const DAY = 86400000;
const finishes = { nonfoil: 'usd', foil: 'usd_foil', etched: 'usd_etched' };
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const dateOf = now => new Date(now).toISOString().slice(0, 10);
const daysAgo = (date, days) => new Date(Date.parse(date) - days * DAY).toISOString().slice(0, 10);

export function usdPrice(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(?:\.\d+)?$/.test(raw))) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function freshDate(value, now, maxDays = 7) {
  const date = typeof value === 'string' ? value.slice(0, 10) : null;
  if (!day(date) || date > dateOf(now) || date < daysAgo(dateOf(now), maxDays)) throw new Error('price snapshot date is missing, invalid or stale');
  return date;
}

// Schema 2 stores each finish candidate as [amount, scryfall_id, set,
// collector_number] and drops the duplicated any-finish minimum, which is
// rebuilt from the cheapest candidate here. Schema 1 (history, old prices) is
// read unchanged.
const storedCandidate = value => value && [value.amount, value.scryfall_id, value.set, value.collector_number];
const storedFinish = (value, finish) => value && {
  amount: value[0], currency: 'USD', scryfall_id: value[1], set: value[2], collector_number: value[3], finish,
};

function compactPriceData(data) {
  const cards = Object.create(null);
  for (const [oracleId, entry] of Object.entries(data.cards)) {
    cards[oracleId] = {
      eligible_finishes: entry.eligible_finishes,
      priced_finishes: entry.priced_finishes,
      nonfoil: storedCandidate(entry.nonfoil),
      foil: storedCandidate(entry.foil),
      etched: storedCandidate(entry.etched),
    };
  }
  return { ...data, cards };
}

function expandPriceData(data) {
  const cards = Object.create(null);
  for (const [oracleId, entry] of Object.entries(data.cards)) {
    const nonfoil = storedFinish(entry.nonfoil, 'nonfoil'), foil = storedFinish(entry.foil, 'foil'), etched = storedFinish(entry.etched, 'etched');
    cards[oracleId] = {
      minimum: [nonfoil, foil, etched].filter(Boolean).sort((a, b) => a.amount - b.amount)[0] ?? null,
      nonfoil, foil, etched,
      eligible_finishes: entry.eligible_finishes,
      priced_finishes: entry.priced_finishes,
    };
  }
  return { ...data, cards };
}

export async function writePriceCache(dataDir, file, data, maxBytes) {
  const compact = file === PRICES_FILE, stored = compact ? compactPriceData(data) : data;
  // Pin the bytes on disk, so rebuilding the derived minimum on load cannot
  // change the hash when two finishes tie for cheapest.
  const text = JSON.stringify({ schema: compact ? 2 : 1, sha256: hash(stored), data: stored });
  if (Buffer.byteLength(text) > maxBytes) throw new Error('price cache exceeds size budget');
  await mkdir(dataDir, { recursive: true });
  const target = path.join(dataDir, file), temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: 'wx' });
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
}

export async function loadPriceCache(dataDir = DATA_DIR, file = PRICES_FILE) {
  try {
    const wrapper = JSON.parse(await readFile(path.join(dataDir, file), 'utf8'));
    if ((wrapper.schema !== 1 && wrapper.schema !== 2) || !wrapper.data || wrapper.sha256 !== hash(wrapper.data)) return { state: 'invalid', data: null };
    const data = wrapper.schema === 2 ? expandPriceData(wrapper.data) : wrapper.data;
    return { state: 'known', data, sha256: wrapper.sha256 };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'invalid', data: null };
  }
}

// Called from the existing printing stream: retain only one minimum per Oracle ID.
export function printingPriceAccumulator(snapshot, now = Date.now()) {
  const snapshotDate = freshDate(snapshot, now);
  const cards = Object.create(null);
  let excluded = 0, seen = 0;
  return {
    add(raw) {
      seen++;
      if (!Array.isArray(raw.games) || !Array.isArray(raw.finishes) || !raw.oracle_id || !raw.id || !raw.set || !raw.collector_number || !day(raw.released_at)) { excluded++; return; }
      if (!raw.games.includes('paper') || raw.digital === true || raw.oversized === true || raw.released_at > snapshotDate || /Token|Emblem|Art Series/i.test(raw.type_line ?? '')) return;
      const entry = cards[raw.oracle_id] ??= { minimum: null, nonfoil: null, foil: null, etched: null, eligible_finishes: 0, priced_finishes: 0 };
      for (const finish of raw.finishes) {
        if (!Object.hasOwn(finishes, finish)) { excluded++; continue; }
        entry.eligible_finishes++;
        const amount = usdPrice(raw.prices?.[finishes[finish]]);
        if (amount == null) continue;
        entry.priced_finishes++;
        const candidate = { amount, currency: 'USD', scryfall_id: raw.id, set: raw.set, collector_number: raw.collector_number, finish };
        // `minimum` keeps the old any-finish meaning for caches and evidence; the
        // per-finish fields let a buy price use the cheapest nonfoil listing (#441).
        if (!entry.minimum || entry.minimum.amount > amount) entry.minimum = candidate;
        if (!entry[finish] || entry[finish].amount > amount) entry[finish] = candidate;
      }
    },
    finish() {
      if (!seen || !Object.values(cards).some(entry => entry.minimum)) throw new Error('printing prices are empty or have no valid paper prices');
      return { source: PRICE_CREDIT, snapshot: snapshotDate, fetched_at: new Date(now).toISOString(), scope: 'Scryfall default_cards; English or available fallback language', excluded, cards };
    },
  };
}

export function priceEvidence(card, prices = { state: 'missing', data: null }, history = { state: 'missing', data: null }, now = Date.now()) {
  const data = prices.data, entry = data?.cards?.[card.oracle_id];
  const clean = (value) => (value && usdPrice(value.amount) != null ? { ...value, amount: usdPrice(value.amount) } : null);
  const byFinish = (finish) => clean(entry?.[finish] ?? (entry?.minimum?.finish === finish ? entry.minimum : null));
  const nonfoil = byFinish('nonfoil'), foil = byFinish('foil'), etched = byFinish('etched');
  // #441: a buy price is the cheapest nonfoil listing. Foil/etched listings stay
  // visible, labelled with their finish, but never become the cheapest buy.
  const cheapest = nonfoil;
  const anyFinish = [nonfoil, foil, etched].filter(Boolean).sort((a, b) => a.amount - b.amount)[0] ?? null;
  const date = data?.snapshot;
  const freshness = !day(date) ? 'unknown' : date < daysAgo(dateOf(now), 7) ? 'stale' : 'current';
  const missing = entry ? entry.eligible_finishes - entry.priced_finishes : null;
  return {
    currency: 'USD', source: PRICE_CREDIT, snapshot: date ?? null, sha256: prices.sha256 ?? null,
    state: cheapest ? 'known' : 'unknown', cache_state: prices.state, freshness,
    cheapest, foil, etched, any_finish: anyFinish,
    // A cache written before #441 has no per-finish fields; its foil minimum cannot name a nonfoil buy.
    legacy_cache: Boolean(entry) && !Object.hasOwn(entry, 'nonfoil'),
    coverage: 'incomplete', scope: data?.scope ?? 'printing prices not captured',
    missing_finishes: missing, excluded_printings: data?.excluded ?? null,
    legacy_usd: usdPrice(card.prices?.usd),
    trend: priceTrend(cheapest?.scryfall_id, history, now),
  };
}

const money = (value) => Math.round(value * 100) / 100;
const copies = (count) => `${count} ${count === 1 ? 'copy' : 'copies'}`;

// Split an acquisitionSpend() result into what the owned copies are worth and
// what the unowned copies cost. Unknown prices make their side unknown, never $0.
export function priceSplit(spend, { hasCollection = false, basis = 'cheapest nonfoil printing' } = {}) {
  if (!spend || !Array.isArray(spend.cards)) throw new Error('price split needs an acquisition spend');
  let ownedKnown = 0, buyKnown = 0, ownedCopiesCount = 0, buyCopiesCount = 0, ownedUnknown = 0, buyUnknown = 0;
  const unowned = [];
  for (const row of spend.cards) {
    const free = row.free_copies ?? 0, paid = row.paid_copies ?? 0;
    const price = usdPrice(row.unit_price);
    if (free > 0) {
      ownedCopiesCount += free;
      if (price == null) ownedUnknown += free;
      else ownedKnown += money(price * free);
    }
    if (paid > 0) {
      buyCopiesCount += paid;
      if (price == null) buyUnknown += paid;
      else buyKnown += money(price * paid);
      unowned.push({ name: row.name, quantity: paid, unit_price: price, cost: price == null ? null : money(price * paid) });
    }
  }
  const unknown = ownedUnknown + buyUnknown;
  const knownSubtotal = money(ownedKnown + buyKnown);
  return {
    hasCollection, basis,
    ownedValue: hasCollection && !ownedUnknown ? money(ownedKnown) : null,
    buyCost: buyUnknown ? null : money(buyKnown),
    deckValue: unknown ? null : knownSubtotal,
    ownedCopies: ownedCopiesCount, buyCopies: buyCopiesCount,
    ownedUnknown, buyUnknown, unknown,
    ownedKnownSubtotal: money(ownedKnown), buyKnownSubtotal: money(buyKnown), knownSubtotal,
    unowned,
  };
}

// Convenience lines for the CLI; analysis/report use this shape when --pool is supplied.
export function formatPriceSplit(split, { basis = 'cheapest nonfoil printing' } = {}) {
  if (!split) return [];
  const label = basis ?? split.label ?? 'cheapest nonfoil printing';
  const lines = [];
  if (split.hasCollection) {
    lines.push(`Owned value (${label}): ${split.ownedValue == null
      ? `unknown (${copies(split.ownedUnknown ?? 0)} already owned have no usable price)`
      : `${formatPrice(split.ownedValue)} (${copies(split.ownedCopies ?? 0)} already owned)`}`);
    lines.push(`Buy cost from your collection (${label}): ${split.buyCost == null
      ? `unknown (${copies(split.buyUnknown ?? 0)} to buy have no usable price; known subtotal ${formatPrice(split.buyKnownSubtotal)} is not a total)`
      : `${formatPrice(split.buyCost)} (${copies(split.buyCopies ?? 0)} to buy)`}`);
    lines.push(`Unowned cards: ${split.unowned?.length
      ? split.unowned.map((entry) => `${entry.name}${entry.quantity > 1 ? ` x${entry.quantity}` : ''}${entry.unit_price == null ? ' (price unknown)' : ''}`).join(', ')
      : 'none'}`);
  } else {
    lines.push(`Deck value (${label}): ${split.deckValue == null
      ? `unknown (known subtotal ${formatPrice(split.knownSubtotal)} is not a total)`
      : formatPrice(split.deckValue)}`);
    lines.push('Owned value: unknown (no collection supplied; run price --deck <list> --pool <csv> to separate owned value from buy cost)');
    lines.push(split.buyUnknown > 0
      ? `Buy cost without your collection (${label}): unknown (${copies(split.buyUnknown)} to buy have no usable price; known subtotal ${formatPrice(split.buyKnownSubtotal)} is not a total)`
      : split.buyCost == null
        ? `Buy cost without your collection (${label}): unknown (no collection supplied; run price --deck <list> --pool <csv> to separate owned value from buy cost)`
        : `Buy cost without your collection (${label}): ${formatPrice(split.buyCost)} (assumes no owned copies; run price --deck <list> --pool <csv> to separate owned value from buy cost)`);
  }
  lines.push(`Unknown prices: ${split.unknown ?? 0} ${(split.unknown ?? 0) === 1 ? 'copy' : 'copies'} (never counted as $0)`);
  return lines;
}

export function priceTrend(printingId, cache, now = Date.now()) {
  const data = cache?.data, entry = data?.printings?.[printingId];
  const result = { source: HISTORY_CREDIT, provider: 'tcgplayer', currency: 'USD', market: 'paper', kind: 'retail', finish: 'normal', window_days: 30, scryfall_id: printingId ?? null, uuid: entry?.uuid ?? null, snapshot: data?.snapshot ?? null, sha256: cache?.sha256 ?? null, state: cache?.state === 'invalid' ? 'invalid' : 'missing', start_date: null, end_date: null, start_price: null, end_price: null, percent: null };
  const points = Object.entries(entry?.points ?? {}).filter(([date, value]) => day(date) && date <= dateOf(now) && usdPrice(value) != null).sort(([a], [b]) => a.localeCompare(b));
  if (!points.length) return result;
  const [endDate, endPrice] = points.at(-1), startDate = daysAgo(endDate, 30);
  const startPrice = usdPrice(entry.points[startDate]);
  Object.assign(result, { start_date: startDate, end_date: endDate, start_price: startPrice, end_price: endPrice });
  if (endDate < daysAgo(dateOf(now), 7)) result.state = 'stale';
  else if (startPrice == null) result.state = 'insufficient_history';
  else { result.state = 'known'; result.percent = Math.round((endPrice / startPrice - 1) * 10000) / 100; }
  return result;
}

export async function attachPriceEvidence(cards, dataDir = DATA_DIR, now = Date.now()) {
  const [prices, history] = await Promise.all([loadPriceCache(dataDir), loadPriceCache(dataDir, HISTORY_FILE)]);
  return cards.map(card => ({ ...card, price_evidence: priceEvidence(card, prices, history, now) }));
}

export function budgetPrice(card) {
  const evidence = card?.price_evidence;
  if (evidence?.cheapest) return usdPrice(evidence.cheapest.amount);
  // Pre-#441 cache with a foil/etched minimum: fall back to the default-printing estimate
  // (labelled "mixed or default printing") until the next fetch rebuilds per-finish prices.
  if (evidence?.legacy_cache) return usdPrice(card?.prices?.usd);
  // Old caches keep their one-printing estimate; it is never labelled a minimum.
  return evidence && evidence.cache_state === 'known' ? null : usdPrice(card?.prices?.usd);
}

async function boundedJson(url, compressedLimit, expandedLimit, fetchImpl, signal) {
  const response = await fetchImpl(url, { headers: requestHeaders(), signal });
  if (response.status !== 200 || !response.body) throw new Error(`price download failed or partial (HTTP ${response.status})`);
  const length = response.headers.get('content-length');
  if (length && Number(length) > compressedLimit) { await response.body.cancel(); throw new Error('price download exceeds size budget'); }
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > compressedLimit) throw new Error('price download exceeds size budget');
    chunks.push(Buffer.from(chunk));
  }
  if (length && Number(length) !== bytes) throw new Error('truncated price download');
  const raw = Buffer.concat(chunks);
  const expanded = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: expandedLimit }) : raw;
  if (expanded.length > expandedLimit) throw new Error('expanded prices exceed size budget');
  return JSON.parse(expanded.toString('utf8'));
}

// Explicit small official daily download; normal card/search calls never enter here.
export async function refreshPriceHistory({ sets, dataDir = DATA_DIR, fetchImpl = fetch, now = Date.now() } = {}) {
  const codes = [...new Set((sets ?? []).map(code => String(code).toUpperCase()))];
  if (!codes.length || codes.length > 5 || codes.some(code => !/^[A-Z0-9]{2,8}$/.test(code))) throw new Error('price refresh needs 1-5 set codes');
  const signal = AbortSignal.timeout(120000);
  const old = await loadPriceCache(dataDir, HISTORY_FILE);
  if (old.state === 'invalid') throw new Error('existing history cache is invalid; preserving it');
  const mappings = new Map();
  const sources = [];
  for (const code of codes) {
    const url = `${MTGJSON_URL}${code}.json.gz`;
    const set = await boundedJson(url, 4000000, 16000000, fetchImpl, signal);
    freshDate(set.meta?.date, now);
    if (set.data?.code !== code || !Array.isArray(set.data?.cards) || !set.data.cards.length) throw new Error('invalid or empty MTGJSON set');
    for (const card of set.data.cards) {
      const id = card.identifiers?.scryfallId;
      if (card.isOnlineOnly || !Array.isArray(card.availability) || !card.availability.includes('paper') || !id || typeof card.uuid !== 'string') continue;
      if (!mappings.has(id)) mappings.set(id, new Set());
      mappings.get(id).add(card.uuid);
    }
    sources.push({ url, snapshot: set.meta.date });
  }
  if (!mappings.size) throw new Error('no paper printing identities in requested sets');
  const url = `${MTGJSON_URL}AllPricesToday.json.gz`;
  const today = await boundedJson(url, 8000000, 80000000, fetchImpl, signal);
  const snapshot = freshDate(today.meta?.date, now);
  if (!today.data || typeof today.data !== 'object' || Array.isArray(today.data)) throw new Error('invalid MTGJSON price data');
  if (old.data?.snapshot > snapshot) throw new Error('history refresh would regress the snapshot');
  const cutoff = daysAgo(snapshot, 30), printings = Object.create(null);
  for (const [id, entry] of Object.entries(old.data?.printings ?? {})) {
    const points = Object.fromEntries(Object.entries(entry.points).filter(([date]) => date >= cutoff && date <= snapshot));
    if (Object.keys(points).length) printings[id] = { ...entry, points };
  }
  let captured = 0, missing = 0, ambiguous = 0;
  for (const [id, uuids] of mappings) {
    if (uuids.size !== 1) { ambiguous++; continue; }
    const uuid = [...uuids][0], provider = today.data[uuid]?.paper?.tcgplayer;
    const points = provider?.retail?.normal;
    if (provider?.currency !== 'USD' || points == null) { missing++; continue; }
    if (typeof points !== 'object' || Array.isArray(points)) throw new Error('invalid retail price points');
    for (const [date, value] of Object.entries(points)) {
      if (!day(date) || date > snapshot || usdPrice(value) == null) throw new Error('invalid dated retail price');
    }
    if (usdPrice(points[snapshot]) == null) { missing++; continue; }
    const prior = printings[id];
    const saved = prior?.uuid === uuid ? prior.points : {};
    printings[id] = { uuid, points: { ...saved, [snapshot]: points[snapshot] } };
    captured++;
  }
  if (!captured) throw new Error('no current USD paper retail normal prices; previous cache preserved');
  const data = { source: HISTORY_CREDIT, license: MTGJSON_LICENSE, snapshot, fetched_at: new Date(now).toISOString(), sources: [...sources, { url, snapshot }], coverage: { sets: codes, captured, missing, ambiguous }, printings };
  await writePriceCache(dataDir, HISTORY_FILE, data, 5000000);
  return { file: path.join(dataDir, HISTORY_FILE), snapshot, ...data.coverage, sha256: hash(data) };
}
