import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, isLand } from './util.mjs';

// A signal older than 180 days is not used; it must be rebuilt from current sources.
export async function loadCedhSignal(dir = DATA_DIR, now = Date.now()) {
  try {
    const s = JSON.parse(await readFile(path.join(dir, 'cedh-signal.json'), 'utf8'));
    const age = now - Date.parse(s.built_at);
    const sourceAge = now - Date.parse(s.training_dates?.topdeck);
    if (!Number.isFinite(sourceAge) || sourceAge < 0 || sourceAge > 180 * 86400000 || !Number.isFinite(age) || age < 0 || age > 180 * 86400000 || !Array.isArray(s.staples) || !s.staples.length || !Number.isFinite(s.threshold) || s.threshold < 0 || s.threshold > 1 || !s.source || !s.date) return null;
    return s;
  } catch { return null; }
}
export function scoreCedh(deck, signal) {
  const empty = { score: null, threshold: null, lean: null, source: null, date: null };
  if (!signal || deck.unknown?.length) return empty;
  const staples = new Set(signal.staples);
  let total = 0, hits = 0;
  for (const {card, quantity} of [...deck.commanders, ...deck.main]) {
    if (isLand(card)) continue;
    total += quantity;
    if (staples.has(card.oracle_id)) hits += quantity;
  }
  if (!total) return empty;
  const score = hits / total;
  return { score, threshold: signal.threshold, lean: score >= signal.threshold ? 'cEDH' : 'non-cEDH', source: signal.source, date: signal.date };
}
