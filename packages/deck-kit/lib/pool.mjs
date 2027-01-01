import { createNameIndex, indexByName, isOrdinaryCard, resolveName } from './data.mjs';
import { parseDeckText } from './deck.mjs';
import { isBasicLand, normalizeName } from './util.mjs';

export function allocateOwned(requested, available) {
  const owned = Math.min(requested, available);
  return { owned, toSupply: requested - owned };
}

// #949: set aside owned copies already claimed by sibling decks. It keeps the
// build --reserve meaning: a quantity removed from the pool, not a ban, and an
// unknown or short reservation is reported instead of silently dropped.
export function reservePoolCopies(pool, reserved, cards) {
  const matched = pool.matched.map((entry) => ({
    ...entry,
    lots: (entry.lots ?? []).map((lot) => ({ ...lot })),
  }));
  const byKey = new Map(matched.map((entry) => [entry.card.oracle_id ?? normalizeName(entry.card.name), entry]));
  const rows = new Map();
  const rowFor = (key, name) => {
    let row = rows.get(key);
    if (!row) {
      row = { name, requested: 0, removed: 0, short: 0, status: 'ok' };
      rows.set(key, row);
    }
    return row;
  };
  const index = createNameIndex(cards);
  for (const request of reserved) {
    const quantity = request.quantity ?? 1;
    const resolved = resolveName(index, request.name);
    if (!resolved.card) {
      const row = rowFor(`unknown:${normalizeName(request.name)}`, request.name);
      row.requested += quantity;
      row.short += quantity;
      row.status = resolved.ambiguous?.length ? 'ambiguous-card' : 'unknown-card';
      if (resolved.ambiguous?.length) row.matches = resolved.ambiguous;
      continue;
    }
    const key = resolved.card.oracle_id ?? normalizeName(resolved.card.name);
    const row = rowFor(key, resolved.card.name);
    row.requested += quantity;
    const entry = byKey.get(key);
    const { owned, toSupply } = allocateOwned(quantity, entry?.quantity ?? 0);
    row.removed += owned;
    row.short += toSupply;
    if (toSupply > 0) row.status = 'short';
    if (!entry || owned === 0) continue;
    entry.quantity -= owned;
    let remaining = owned;
    for (const lot of entry.lots) {
      const available = lot.quantity ?? 0;
      const take = Math.min(remaining, available);
      if (take > 0) {
        lot.quantity = available - take;
        remaining -= take;
      }
      if (remaining <= 0) break;
    }
  }
  const reservedCards = [...rows.values()];
  const requested = reservedCards.reduce((sum, row) => sum + row.requested, 0);
  const removed = reservedCards.reduce((sum, row) => sum + row.removed, 0);
  const short = reservedCards.reduce((sum, row) => sum + row.short, 0);
  const status = reservedCards.some((row) => ['unknown-card', 'ambiguous-card'].includes(row.status)) ? 'unknown'
    : short > 0 ? 'short' : removed > 0 ? 'ok' : 'not-requested';
  return {
    pool: {
      ...pool,
      matched,
      basics: matched.filter((entry) => isBasicLand(entry.card)),
      matchedQuantity: matched.reduce((sum, entry) => sum + entry.quantity, 0),
    },
    report: {
      status,
      requested,
      removed,
      short,
      cards: reservedCards,
      note: 'Reserved copies are removed from the pool by quantity, as build --reserve does; the cards are not banned.',
    },
  };
}

export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (character !== '\r') field += character;
  }
  if (quoted) throw new Error('unterminated quoted field in CSV');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function collectionFromCsv(text) {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ''));
  if (!rows.length) return null;
  const header = rows[0].map((value) => value.trim().toLowerCase());
  const nameColumn = header.indexOf('name');
  if (nameColumn === -1) return null;
  const quantityColumn = header.indexOf('quantity');
  const scryfallColumn = header.indexOf('scryfall id');
  const setColumn = header.indexOf('set code');
  const collectorColumn = header.indexOf('collector number');
  const foilColumn = header.indexOf('foil');
  const languageColumn = header.indexOf('language');
  const value = (row, column) => (column === -1 ? '' : (row[column] ?? '').trim());
  const entries = [];
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row.some((value) => value.trim())) continue;
    const name = (row[nameColumn] ?? '').trim();
    if (!name) continue;
    const rawQuantity = quantityColumn === -1 ? '1' : (row[quantityColumn] ?? '').trim();
    const quantity = rawQuantity === '' ? 1 : /^\d+$/.test(rawQuantity) ? Number(rawQuantity) : Number.NaN;
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new Error(`invalid quantity "${rawQuantity}" on CSV row ${index + 1}`);
    }
    if (quantity === 0) continue;
    const foil = value(row, foilColumn).toLowerCase();
    entries.push({
      name,
      quantity,
      scryfall_id: value(row, scryfallColumn) || null,
      setCode: value(row, setColumn) || null,
      collectorNumber: value(row, collectorColumn) || null,
      finish: foil === 'foil' ? 'foil' : foil === 'etched' ? 'etched' : 'nonfoil',
      language: value(row, languageColumn) || null,
    });
  }
  return { format: 'csv', rows: entries };
}

export function parseCollectionText(text) {
  const firstContent = String(text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .find((line) => line.trim());
  if (firstContent?.includes(',')) {
    const csv = collectionFromCsv(text);
    if (csv) return csv;
  }
  const parsed = parseDeckText(text);
  return {
    format: 'text',
    rows: parsed.entries.map((entry) => ({
      name: entry.inputName,
      quantity: entry.quantity,
      scryfall_id: null,
      setCode: entry.setCode ?? null,
      collectorNumber: entry.collectorNumber ?? null,
      finish: entry.finish ?? 'nonfoil',
      language: null,
    })),
  };
}

export function resolveCollection(rows, cards, printings = []) {
  // Token, emblem and placeholder printings stay on the name path, which files them under tokens.
  const byOracle = new Map(cards.filter(c => c?.oracle_id && isOrdinaryCard(c) && !/\bEmblem\b/i.test(c.type_line ?? '')).map(c => [c.oracle_id, c]));
  const byId = new Map(), bySetNumber = new Map();
  for (const [id, set, number, oracle] of printings) {
    if (!byOracle.has(oracle)) continue;
    if (id) byId.set(id.toLowerCase(), oracle);
    if (set && number) {
      const key = `${set.toLowerCase()}|${String(number).toLowerCase()}`;
      if (bySetNumber.has(key) && bySetNumber.get(key) !== oracle) bySetNumber.set(key, null);
      else if (!bySetNumber.has(key)) bySetNumber.set(key, oracle);
    }
  }
  const tiers = { printing: 0, name: 0, unresolved: 0 };
  const index = indexByName(cards);
  // Token/placeholder printings by full name and set: a CSV row for one is not the split card sharing its face name.
  const auxPrintings = new Set(cards.filter((c) => c && !isOrdinaryCard(c)).map((c) => `${normalizeName(c.name)}|${String(c.set ?? '').toLowerCase()}`));
  // Token and emblem rows can never fill a deck slot, so they are set aside instead of left unresolved.
  const tokenNames = new Set(cards.filter((c) => c && /\b(?:Token|Emblem)\b/i.test(c.type_line ?? '')).map((c) => normalizeName(c.name)));
  const matched = new Map();
  const unmatched = new Map();
  const tokens = new Map();
  let totalInput = 0;
  const lotFromRow = (row) => ({
    setCode: row.setCode ?? null,
    collectorNumber: row.collectorNumber ?? null,
    finish: row.finish ?? 'nonfoil',
    language: row.language ?? null,
    scryfall_id: row.scryfall_id ?? null,
    quantity: row.quantity,
  });
  for (const row of rows) {
    totalInput += row.quantity;
    const oracle = (row.scryfall_id && byId.get(row.scryfall_id.toLowerCase())) ||
      (row.setCode && row.collectorNumber && bySetNumber.get(`${row.setCode.toLowerCase()}|${String(row.collectorNumber).toLowerCase()}`));
    const exact = oracle && byOracle.get(oracle);
    const agrees = exact && [exact.name, ...(exact.faces ?? []).map(face => face.name)].some(name => normalizeName(name) === normalizeName(row.name));
    let card = exact ? (agrees ? exact : undefined) : index.get(normalizeName(row.name));
    if (!exact && card && normalizeName(card.name) !== normalizeName(row.name) && auxPrintings.has(`${normalizeName(row.name)}|${String(row.setCode ?? '').toLowerCase()}`)) card = undefined;
    if (!card) {
      const key = normalizeName(row.name);
      const bucket = !exact && tokenNames.has(key) ? tokens : unmatched;
      if (bucket === unmatched) tiers.unresolved += row.quantity;
      const existing = bucket.get(key);
      if (existing) existing.quantity += row.quantity;
      else bucket.set(key, { name: row.name, quantity: row.quantity });
      if (exact) {
        const entry = bucket.get(key);
        entry.conflicts ??= [];
        entry.conflicts.push({ printing: exact.name, scryfall_id: row.scryfall_id, set: row.setCode, collector_number: row.collectorNumber, quantity: row.quantity });
      }
      continue;
    }
    tiers[exact ? 'printing' : 'name'] += row.quantity;
    const key = card.oracle_id ?? card.name;
    const lot = lotFromRow(row);
    const existing = matched.get(key);
    if (existing) {
      existing.quantity += row.quantity;
      existing.lots.push(lot);
    } else {
      matched.set(key, { card, name: card.name, quantity: row.quantity, lots: [lot] });
    }
  }
  const matchedCards = [...matched.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    matched: matchedCards,
    basics: matchedCards.filter((entry) => isBasicLand(entry.card)),
    unmatched: [...unmatched.values()].sort((a, b) => a.name.localeCompare(b.name)),
    tokens: [...tokens.values()].sort((a, b) => a.name.localeCompare(b.name)),
    totalInput,
    tiers,
    matchedQuantity: matchedCards.reduce((total, entry) => total + entry.quantity, 0),
    unique: matchedCards.length,
  };
}
