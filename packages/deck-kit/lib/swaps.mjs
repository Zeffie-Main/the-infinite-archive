import { pairedSimulationDifferences } from './sim.mjs';
import { FLOOR_ROLES, LOW_CURVE, roleFloorFor } from './analysis.mjs';
import { indexByName } from './data.mjs';
import { budgetPrice } from './prices.mjs';
import { formatPrice, formatProbability, normalizeName } from './util.mjs';
import { deckHeading } from './deck.mjs';

// Apply an ordered list of {out, in, reason} swaps to a resolved deck's main entries.
// The "in" card resolves through the same index resolveDeck uses; the "out" card must be
// in deck.main by normalized name. Never invents card data: either the card is in the
// index or the swap fails, naming the swap.
// #507: the name index over every card cost ~1 s per call, and a total-budget search applies thousands of swaps.
// Keyed on the card array itself plus its length; callers never edit a loaded card array in place.
const indexCache = new WeakMap();
function cachedIndex(cards) {
  const hit = indexCache.get(cards);
  if (hit?.length === cards.length) return hit.index;
  const index = indexByName(cards);
  indexCache.set(cards, { length: cards.length, index });
  return index;
}

export function applySwaps(deck, swaps, cards) {
  if (!Array.isArray(swaps)) throw new Error('swaps file must be a JSON array of {out, in, reason} objects');
  const index = cachedIndex(cards);
  const main = deck.main.map((entry) => ({ ...entry }));
  const applied = [];
  for (let swapIndex = 0; swapIndex < swaps.length; swapIndex += 1) {
    const swap = swaps[swapIndex];
    if (swap == null || typeof swap !== 'object' || Array.isArray(swap)) {
      throw new Error(`swap ${swapIndex + 1} must be an object with "out" and "in"`);
    }
    const outName = normalizeName(swap.out);
    const inName = normalizeName(swap.in);
    if (!outName) throw new Error(`swap ${swapIndex + 1} is missing "out"`);
    if (!inName) throw new Error(`swap ${swapIndex + 1} is missing "in"`);
    const inCard = index.get(inName);
    if (!inCard) throw new Error(`swap ${swapIndex + 1}: unknown card "${swap.in}"`);
    const entryIndex = main.findIndex((entry) => normalizeName(entry.card.name) === outName);
    if (entryIndex === -1) throw new Error(`swap ${swapIndex + 1}: "${swap.out}" is not in the deck`);
    const outCard = main[entryIndex].card;
    if (main[entryIndex].quantity > 1) {
      main[entryIndex] = { ...main[entryIndex], quantity: main[entryIndex].quantity - 1 };
    } else {
      main.splice(entryIndex, 1);
    }
    main.push({
      inputName: inCard.name,
      card: inCard,
      quantity: 1,
      section: 'main',
      setCode: null,
      collectorNumber: null,
      finish: null,
      raw: inCard.name,
    });
    const price = inCard.prices?.usd == null ? null : Number.parseFloat(inCard.prices.usd);
    applied.push({
      out: outCard.name,
      in: inCard.name,
      reason: typeof swap.reason === 'string' && swap.reason.trim() ? swap.reason : null,
      price: Number.isFinite(price) ? price : null,
    });
  }
  return { deck: { ...deck, main, entries: [...deck.commanders, ...main] }, applied };
}

// Write quantities and surviving printing lines, including excluded sections.
export function deckListText(deck, parsed = null) {
  const lines = [];
  const line = (entry) => {
    if (entry.raw && entry.raw !== entry.card?.name) {
      const match = entry.raw.match(/^(\s*)(\d+)(\s*[xX]?\s+)(.*)$/);
      if (match) return `${match[1]}${entry.quantity}${match[3]}${match[4]}`;
      if (entry.quantity === 1) return entry.raw;
    }
    return `${entry.quantity} ${entry.inputName ?? entry.card?.name ?? entry.name}`;
  };
  if (deck.commanders?.length) lines.push(deckHeading('commander'), ...deck.commanders.map(line));
  lines.push(deckHeading('main'), ...(deck.main ?? []).map(line));
  for (const entry of deck.unknown ?? []) lines.push(line(entry));
  const extra = parsed ? parsed.entries.filter((entry) => ['companion', 'sideboard', 'maybeboard'].includes(entry.section)) : [...(deck.excluded ?? []), ...(deck.excludedUnknown ?? [])];
  for (const section of ['companion', 'sideboard', 'maybeboard']) {
    const entries = extra.filter((entry) => entry.section === section);
    if (entries.length) lines.push(deckHeading(section), ...entries.map(line));
  }
  return `${lines.join('\n')}\n`;
}

function metricValueText(metric) {
  if (metric.key === 'tappedFirstThree') return formatProbability(metric.value);
  if (metric.key === 'nonlandAverageMv') return metric.value == null ? 'unknown' : metric.value.toFixed(2);
  if (metric.seed != null) return `seed ${metric.seed}`;
  return metric.value == null ? 'unknown' : String(metric.value);
}

function metricText(metric) {
  return `${metricValueText(metric)} (${metric.status})`;
}

function curveText(curve) {
  return Object.entries(curve).map(([bin, count]) => `${bin}:${count}`).join(' ');
}

function failuresText(validation) {
  const fails = validation.checks.filter((check) => check.status === 'fail');
  if (!fails.length) return 'none';
  return fails.map((check) => (check.detail ? `${check.label}: ${check.detail}` : check.label)).join('; ');
}

function shortfallsText(poolValidation) {
  if (!poolValidation.shortfalls.length) return 'none';
  return poolValidation.shortfalls.map((entry) => `${entry.name} short ${entry.short}`).join(', ');
}

// #949: a swap may not grow a per-card pool shortage after sibling decks have
// reserved their copies. A known existing shortage may stay, but not worsen.
export function poolShortfallWorsened(beforePool, afterPool) {
  const before = new Map((beforePool?.shortfalls ?? []).map((row) => [normalizeName(row.name), row.short]));
  return (afterPool?.shortfalls ?? [])
    .filter((row) => row.short > (before.get(normalizeName(row.name)) ?? 0))
    .map((row) => ({ ...row, before: before.get(normalizeName(row.name)) ?? 0 }));
}

function rateText(value) {
  return value == null ? 'unknown' : `${(value * 100).toFixed(1)}%`;
}

// Match the ledger's earliest demand per colour and pip count, preserving both turns.
export function colourAccessChanges(before, after) {
  const known = (ledger) => ledger && ledger.status !== 'unknown' && Array.isArray(ledger.checks);
  const key = (check) => `${check.color}-${check.need}`;
  const oldChecks = new Map((before?.checks ?? []).map((check) => [key(check), check]));
  const newChecks = new Map((after?.checks ?? []).map((check) => [key(check), check]));
  const changes = [];
  for (const id of new Set([...oldChecks.keys(), ...newChecks.keys()])) {
    const from = known(before) ? oldChecks.get(id) : null;
    const to = known(after) ? newChecks.get(id) : null;
    const check = oldChecks.get(id) ?? newChecks.get(id);
    const a = Number.isFinite(from?.probability) ? from.probability : null;
    const b = Number.isFinite(to?.probability) ? to.probability : null;
    if (a !== b || from?.turn !== to?.turn || a == null || b == null) {
      changes.push({ color: check.color, need: check.need, before: a, after: b, before_turn: from?.turn ?? null, after_turn: to?.turn ?? null,
        regression: a != null && b != null && b < after.target && b < a });
    }
  }
  return { status: !known(before) || !known(after) || changes.some((change) => change.before == null || change.after == null) ? 'unknown' : 'known', changes };
}

export function colourAccessText(change) {
  const value = (probability, turn) => `${formatProbability(probability)}${turn == null ? '' : ` by turn ${turn}`}`;
  return `${change.need} ${change.color} source${change.need === 2 ? 's' : ''}: ${value(change.before, change.before_turn)} → ${value(change.after, change.after_turn)}${change.regression ? ' (falls below or further below the 90% target)' : ''}`;
}

function ownedCardNames(pool) {
  if (!pool) return null;
  const names = new Set();
  if (Array.isArray(pool.matched)) {
    for (const entry of pool.matched) {
      if ((entry.quantity ?? 0) > 0) names.add(normalizeName(entry.name));
    }
  } else if (pool.available instanceof Map) {
    for (const [name, quantity] of pool.available) {
      if ((quantity ?? 0) > 0) names.add(normalizeName(name));
    }
  }
  return names;
}

// Build the short text report: one line per applied swap, then only the metrics that changed.
export function buildSwapsReport({
  before,
  after,
  applied,
  beforeValidation = null,
  afterValidation = null,
  beforePool = null,
  afterPool = null,
  beforeSim = null,
  afterSim = null,
  pool = null,
  cards = null,
  reservation = null,
}) {
  const lines = [];
  const owned = ownedCardNames(pool);
  const byName = new Map((cards ?? []).map((card) => [normalizeName(card.name), card]));
  const purchase = applied.map((item) => {
    const card = byName.get(normalizeName(item.in));
    const market = card ? budgetPrice(card) : item.price;
    return { ...item, owned: owned?.has(normalizeName(item.in)) ?? false, market_price: market };
  });
  for (const item of purchase) {
    const priceText = item.owned ? `${formatPrice(0)} (owned)` : formatPrice(item.market_price);
    lines.push(`Out: ${item.out} → In: ${item.in} (${priceText})${item.reason ? ` — ${item.reason}` : ''}`);
  }
  // With a pool, only unowned additions are new spend. Owned additions stay $0
  // and an unknown price stays unknown instead of being summed as zero.
  if (owned) {
    let total = 0;
    let unknown = 0;
    let ownedCount = 0;
    for (const item of purchase) {
      if (item.owned) {
        ownedCount += 1;
        continue;
      }
      if (item.market_price == null) unknown += 1;
      else total += item.market_price;
    }
    total = Math.round(total * 100) / 100;
    const knownText = formatPrice(total);
    const unknownText = unknown ? ` + ${unknown} unknown` : '';
    const ownedText = ownedCount
      ? ` (${ownedCount} owned addition${ownedCount === 1 ? '' : 's'} at $0.00 to buy)`
      : '';
    lines.push(`Cost to buy: ${knownText}${unknownText}${ownedText}`);
  }

  const beforeMetrics = new Map(before.precon.metrics.map((metric) => [metric.key, metric]));
  const afterMetrics = new Map(after.precon.metrics.map((metric) => [metric.key, metric]));
  for (const key of beforeMetrics.keys()) {
    const from = beforeMetrics.get(key);
    const to = afterMetrics.get(key);
    const fromText = metricText(from);
    const toText = metricText(to);
    if (fromText !== toText) lines.push(`${from.label}: ${fromText} → ${toText}`);
  }

  const beforeCurve = curveText(before.curve);
  const afterCurve = curveText(after.curve);
  if (beforeCurve !== afterCurve) lines.push(`curve (nonland MV): ${beforeCurve} → ${afterCurve}`);

  const access = colourAccessChanges(before.manaSources, after.manaSources);
  for (const change of access.changes) lines.push(colourAccessText(change));
  if (access.status === 'unknown') lines.push('Colour access comparison: unknown');

  const beforePrice = formatPrice(before.price.totalKnown);
  const afterPrice = formatPrice(after.price.totalKnown);
  if (beforePrice !== afterPrice) lines.push(`total known price: ${beforePrice} → ${afterPrice}`);

  if (beforeValidation && afterValidation) {
    const fromText = failuresText(beforeValidation);
    const toText = failuresText(afterValidation);
    if (fromText !== toText) lines.push(`validation failures: ${fromText} → ${toText}`);
  }

  if (beforePool && afterPool) {
    const fromText = shortfallsText(beforePool);
    const toText = shortfallsText(afterPool);
    if (fromText !== toText) lines.push(`pool shortfalls: ${fromText} → ${toText}`);
  }
  if (reservation) {
    const shortText = reservation.short ? `, short ${reservation.short}` : '';
    lines.push(`Sibling reservations: ${reservation.removed} of ${reservation.requested} requested owned copy/copies set aside; status ${reservation.status}${shortText}.`);
  }

  let differences = null;
  if (beforeSim || afterSim) {
    if (!beforeSim?.perGame || !afterSim?.perGame) {
      lines.push('Goldfish comparison unavailable: a simulation could not run.');
    } else if (beforeSim.seed !== afterSim.seed || beforeSim.games !== afterSim.games || beforeSim.turns !== afterSim.turns ||
      JSON.stringify(beforeSim.play) !== JSON.stringify(afterSim.play) || JSON.stringify(beforeSim.profile) !== JSON.stringify(afterSim.profile) ||
      beforeSim.ramp?.source !== afterSim.ramp?.source || !beforeSim.ramp?.source || !afterSim.ramp?.source) {
      lines.push('Goldfish comparison unavailable: simulation settings or ramp evidence differ.');
    } else {
      differences = pairedSimulationDifferences(beforeSim, afterSim);
      const labels = { mulligan: 'Mulligan rate', screw: 'Screw rate', flood: 'Flood rate', colourScrew: 'Colour-screw rate', commanderNeverCast: (beforeSim.commanders || afterSim.commanders) ? 'Commander never cast (at least one)' : 'Commander never cast' };
      const points = (value) => value == null ? 'unknown' : `${(value * 100).toFixed(1)} pp`;
      for (const [key, label] of Object.entries(labels)) {
        const entry = differences[key];
        if (!entry) { lines.push(`${label}: not measurable`); continue; }
        lines.push(`${label}: ${rateText(entry.a)} → ${rateText(entry.b)}; change ${points(entry.difference)} (${points(entry.low)} to ${points(entry.high)}), ${entry.verdict}`);
      }
    }
  }

  return { lines, applied, differences };
}

const THEME_BUCKETS = [
  ['producers', 'producer'],
  ['payoffs', 'payoff'],
  ['enablers', 'enabler'],
  ['wincons', 'wincon'],
];

function simulationStatus(sim) {
  if (sim == null) return 'not run';
  if (sim.error) return 'unavailable';
  const beforeSim = sim.before;
  const afterSim = sim.after;
  if (!beforeSim?.perGame || !afterSim?.perGame) return 'unavailable';
  if (beforeSim.seed !== afterSim.seed || beforeSim.games !== afterSim.games || beforeSim.turns !== afterSim.turns ||
    JSON.stringify(beforeSim.play) !== JSON.stringify(afterSim.play) || JSON.stringify(beforeSim.profile) !== JSON.stringify(afterSim.profile) ||
    beforeSim.ramp?.source !== afterSim.ramp?.source || !beforeSim.ramp?.source || !afterSim.ramp?.source) {
    return 'unavailable';
  }
  return 'compared';
}


function roleEvidence(part) {
  const key = normalizeName(part.card.name);
  const roles = [];
  for (const role of FLOOR_ROLES) {
    const withRole = part.with.analysis.role_counts?.[role];
    if (!withRole || !(withRole.cards ?? []).some((card) => normalizeName(card.name) === key)) continue;
    const withoutRole = part.without.analysis.role_counts?.[role];
    if (!withoutRole) continue;
    const differs = withRole.source !== withoutRole.source;
    const source = differs ? 'seed' : withRole.source;
    const withCount = differs ? withRole.seed : withRole.count;
    const withoutCount = differs ? withoutRole.seed : withoutRole.count;
    const floor = role === 'ramp' && part.with.analysis.precon?.lowCurve === true ? LOW_CURVE.ramp : roleFloorFor(role, part.with.analysis.colorIdentity);
    roles.push({ role, source, with: withCount, without: withoutCount, floor, helps: withCount > withoutCount && withoutCount < floor });
  }
  return roles;
}

function themeEvidence(part) {
  const withTheme = part.with.theme;
  if (withTheme == null) return null;
  const key = normalizeName(part.card.name);
  const withoutTheme = part.without.theme;
  const commanders = new Set((part.without.analysis.commanders ?? part.with.analysis.commanders ?? []).map(normalizeName));
  const items = [];
  for (const withPlaybook of withTheme.playbooks ?? []) {
    for (const [plural, bucket] of THEME_BUCKETS) {
      if (!(withPlaybook.buckets?.[plural]?.cards ?? []).some((name) => normalizeName(name) === key)) continue;
      const withoutPlaybook = (withoutTheme?.playbooks ?? []).find((playbook) => playbook.id === withPlaybook.id) ?? null;
      const notComparable = !withoutPlaybook || withoutPlaybook.state !== withPlaybook.state;
      const state = notComparable ? 'not comparable' : withPlaybook.state;
      const partner = plural === 'payoffs' ? 'producers' : plural === 'producers' ? 'payoffs' : null;
      const partnerSource = withoutPlaybook ?? withPlaybook;
      const worksWith = partner == null ? [] : [...new Set(
        (partnerSource.buckets?.[partner]?.cards ?? []).filter((name) => normalizeName(name) !== key),
      )];
      const commanderOnly = worksWith.length > 0 && worksWith.every((name) => commanders.has(normalizeName(name)));
      const withCount = withPlaybook.buckets?.[plural]?.count ?? null;
      const withoutCount = withoutPlaybook?.buckets?.[plural]?.count ?? null;
      let helps;
      if (notComparable) helps = null;
      else if (bucket === 'producer' || bucket === 'payoff') helps = worksWith.length > 0;
      else if (bucket === 'wincon') {
        const minimum = withPlaybook.targets?.wincons?.[0];
        helps = withoutCount != null && minimum != null ? withoutCount < minimum : null;
      } else helps = null;
      items.push({
        playbook: withPlaybook.id,
        bucket,
        state,
        with: notComparable ? null : withCount,
        without: notComparable ? null : withoutCount,
        works_with: worksWith,
        commander_only: commanderOnly,
        helps,
      });
    }
  }
  return items;
}

function sideEvidence(part, fallbackName) {
  if (part == null) return { name: fallbackName, status: 'not in list' };
  const name = part.card.name;
  const roles = roleEvidence(part);
  const reviewedEntry = part.reviewed_entry === true;
  const theme = themeEvidence(part);
  const helps = roles.some((entry) => entry.helps === true) || (theme ?? []).some((entry) => entry.helps === true);
  // 'none' needs reviewed counts on both sides: seed rules can miss a role, and an enabler's effect has no count.
  const reviewedCounts = reviewedEntry && [part.with, part.without].every(({ analysis }) => FLOOR_ROLES.every((role) => analysis.role_counts?.[role]?.source === 'reviewed'))
    && (theme ?? []).every((entry) => entry.state === 'reviewed' && entry.helps !== null);
  const measuredGain = helps ? 'yes' : reviewedCounts ? 'none' : 'unknown';
  return {
    name,
    status: 'in list',
    roles,
    reviewed_entry: reviewedEntry,
    theme,
    cost: {
      mana_value: typeof part.card.cmc === 'number' ? part.card.cmc : null,
      price: budgetPrice(part.card) ?? null,
    },
    measured_gain: measuredGain,
  };
}

export function buildSwapEvidence({ applied = [], beforeParts = [], afterParts = [], validation = null, reservation = null, sim = null } = {}) {
  const rules = (validation?.after?.checks ?? []).filter((check) => check.status === 'fail').map((check) => check.label);
  return {
    rules,
    locks: reservation ? { removed: reservation.removed, requested: reservation.requested, status: reservation.status } : null,
    simulation: simulationStatus(sim),
    swaps: applied.map((item, index) => ({
      out: item.out,
      in: item.in,
      preference: typeof item.reason === 'string' && item.reason.trim() ? item.reason : null,
      before: sideEvidence(beforeParts[index] ?? null, item.out),
      after: sideEvidence(afterParts[index] ?? null, item.in),
    })),
  };
}

function sourceText(source) {
  return source === 'seed' ? 'seed rule' : 'reviewed';
}

function namesText(names) {
  if (names.length <= 3) {
    if (names.length <= 1) return names.join('');
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names[0]}, ${names[1]} and ${names[2]}`;
  }
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

function themeLine(side, item, verb) {
  const head = `${verb} ${side.name}: ${item.playbook} ${item.bucket}`;
  if (item.state === 'not comparable') return `${head}, not comparable`;
  const state = sourceText(item.state);
  if (item.works_with.length) {
    const count = item.works_with.length;
    const line = `${head}, works with ${count} card${count === 1 ? '' : 's'}: ${namesText(item.works_with)} (${state})`;
    return `${line}${item.commander_only ? '; only the commander makes it work' : ''}`;
  }
  if (item.bucket === 'producer') return `${head}, no payoff in the list (${state})`;
  if (item.bucket === 'payoff') return `${head}, no producer in the list (${state})`;
  if (item.bucket === 'wincon') return `${head}, ${verb === 'Lost' ? `${item.with} → ${item.without}` : `${item.without} → ${item.with}`} (${item.helps === true ? (verb === 'Lost' ? 'helped' : 'helps') : item.helps === false ? 'minimum already met' : 'no minimum known'}; ${state})`;
  return `${head}, effect not measured (${state})`;
}

function sideLines(side, verb) {
  if (side == null) return [];
  if (side.status === 'not in list') return [`${verb} ${side.name}: not in list`];
  const lines = [];
  for (const role of side.roles ?? []) {
    const state = sourceText(role.source);
    const lost = verb === 'Lost';
    const [from, to] = lost ? [role.with, role.without] : [role.without, role.with];
    const status = !role.helps ? 'floor already met' : lost ? 'helped' : 'helps';
    lines.push(`${verb} ${side.name}: ${role.role} ${from} → ${to} of ${role.floor} (${status}; ${state})`);
  }
  for (const item of side.theme ?? []) lines.push(themeLine(side, item, verb));
  if (lines.length === 0) {
    return [side.measured_gain === 'none'
      ? `${verb} ${side.name}: no measured gain in this list (reviewed)`
      : side.reviewed_entry
      ? `${verb} ${side.name}: unknown, some cards in this list have no reviewed role entry`
      : `${verb} ${side.name}: unknown, no reviewed role entry and no seed rule matched`];
  }
  if (side.measured_gain === 'none') return lines.map((line) => `${line} — no measured gain`);
  return lines;
}

export function swapEvidenceLines(evidence) {
  const lines = [];
  for (const swap of evidence.swaps ?? []) {
    lines.push(...sideLines(swap.after, 'Why'));
    lines.push(...sideLines(swap.before, 'Lost'));
  }
  lines.push(evidence.rules?.length ? `Hard rules failing: ${evidence.rules.join(', ')}` : 'Hard rules: all pass');
  if (evidence.simulation === 'not run') lines.push('Simulation: not run');
  return lines;
}
