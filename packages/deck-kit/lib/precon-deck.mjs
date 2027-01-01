import { normalizeName } from './util.mjs';

// Research eligibility is an input screen, not certification that every game mechanic is modelled.
// `speedFields` (#800) screens only the cards that can move commander cast turn or turn-4 mana; a report without
// `speedUnknownCards` (an unknown-status report) falls back to every unknown card.
export function preconSimulationExclusions(result, { speedFields = false } = {}) {
  const reasons = [], simulations = Array.isArray(result.simulations) ? result.simulations : [];
  const unknownOf = report => (speedFields && Array.isArray(report?.speedUnknownCards) ? report.speedUnknownCards : report?.unknownCards);
  if (result.total !== 100) reasons.push('card_count');
  if (!Array.isArray(result.commanders) || result.commanders.length !== 1) reasons.push('commander_count');
  if (!Array.isArray(result.unknown_names) || result.unknown_names.length) reasons.push('unknown_names');
  if (!simulations.length || simulations.some(report => !Array.isArray(unknownOf(report)) || unknownOf(report).length)) reasons.push('simulation_exceptions');
  if (!simulations.length || simulations.some(report => report?.modelCoverage?.schema_version !== 1 || report.modelCoverage.face_representation !== 'no_limits_detected' || !Array.isArray(report.modelCoverage.limits) || report.modelCoverage.limits.length)) reasons.push('face_limits');
  return reasons;
}

// Structured MTGJSON input retains identity that is lost when a precon is flattened into pasted deck text.
export function resolvePreconDeck(precon, cards) {
  if (!Array.isArray(precon.commander) || !Array.isArray(precon.mainBoard)) throw new Error('precon requires commander and mainBoard arrays');
  const byId = new Map();
  for (const card of cards) {
    if (!card?.oracle_id) continue;
    const matches = byId.get(card.oracle_id) ?? [];
    matches.push(card); byId.set(card.oracle_id, matches);
  }
  const commanders = [], main = [], unknown = [], joins = [];
  for (const [section, rows] of [['commander', precon.commander], ['main', precon.mainBoard]]) {
    for (const source of rows) {
      if (!Number.isSafeInteger(source.count) || source.count < 1) throw new Error('precon card quantity must be a positive integer');
      if (typeof source.name !== 'string' || !source.name.trim()) throw new Error('precon card name is missing');
      const id = source.identifiers?.scryfallOracleId;
      const candidates = id ? byId.get(id) ?? [] : [];
      let reason = !id ? 'missing Oracle ID' : candidates.length !== 1 ? 'Oracle ID absent or ambiguous in cache' : null;
      const card = candidates.length === 1 ? candidates[0] : null;
      if (card) {
        const canonical = normalizeName(card.name), name = normalizeName(source.name), face = normalizeName(source.faceName);
        const aliases = new Set([canonical, ...(card.faces ?? []).map(f => normalizeName(f.name))]);
        const parts = source.name.split(/\s*\/\/\s*/).map(normalizeName);
        const special = parts.length === 2 && face === canonical && (
          (source.layout === 'reversible_card' && parts.every(part => part === canonical)) ||
          (source.layout === 'meld' && parts[0] === canonical));
        if ((!aliases.has(name) && !special) || (face && !aliases.has(face))) reason = 'Oracle ID and name/face metadata disagree';
      }
      const join = { section, row: joins.length, input_name: source.name, quantity: source.count,
        source_oracle_id: id ?? null, source_face_name: source.faceName ?? null, source_layout: source.layout ?? null,
        status: reason ? 'unknown' : 'resolved', method: reason ? null : 'oracle_id_verified_name', reason,
        resolved_name: reason ? null : card.name, resolved_oracle_id: reason ? null : card.oracle_id };
      joins.push(join);
      if (reason) { unknown.push({ name: source.name, quantity: source.count, reason }); continue; }
      const entry = { inputName: source.name, section, quantity: source.count, source_oracle_id: id, source_layout: source.layout ?? null, card };
      (section === 'commander' ? commanders : main).push(entry);
    }
  }
  return { commanders, main, unknown, entries: [...commanders, ...main], joins };
}
