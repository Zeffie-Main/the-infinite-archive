import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { COMMANDER_PROFILE, resolvePlayProfile } from './format-profile.mjs';
import { simulateDeck } from './sim.mjs';

const referenceFile = new URL('../fixtures/research/speed-precon-goldfish-20261115.json', import.meta.url);
const ratingsFile = new URL('../fixtures/research/ladder-ratings-20261115.json', import.meta.url);
const sha = value => createHash('sha256').update(value).digest('hex');
export const simHash = () => {
  const hash = createHash('sha256');
  for (const file of ['sim.mjs', 'analysis.mjs', 'roles.mjs', 'util.mjs', 'creature-types.mjs']) hash.update(file).update('\0').update(readFileSync(new URL(`./${file}`, import.meta.url)));
  return hash.digest('hex');
};
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

// The deck report's 20% screw/flood guide; above it a goldfish pace is unclear.
const CASTING_RATE_LIMIT = 0.2;
// The committed precon reference uses 200 games; a smaller sample cannot support a lean.
export const MIN_SPEED_GAMES = 200;
export const SPEED_SEEDS = [1, 2, 3, 4, 5];
export function agreeSpeedSeeds(seedLeans) {
  if (seedLeans.some(row => row.lean == null)) return { lean: null };
  if (seedLeans.every(row => row.lean === seedLeans[0].lean)) return { lean: seedLeans[0].lean };
  return { lean: 'unclear', seedSensitive: true, seedLeans,
    basis: `seed-sensitive: ${seedLeans.map(row => `seed ${row.seed}: ${row.lean}`).join('; ')}` };
}
// Twenty eligible precons give every quartile band the p25/p50/p75 cuts read at least five decks (#782).
export const MIN_SPEED_REFERENCE_DECKS = 20;

const rateText = value => (value == null ? 'unavailable' : `${Math.round(value * 100)}%`);

// Name every casting check, so an unclear line says which one failed instead of just
// repeating the rates. A missing rate is unavailable, never a pass.
function castingChecks({ screwRate, floodRate, colourScrewRate } = {}) {
  const checks = [];
  const curveMissing = screwRate == null || floodRate == null;
  checks.push({
    name: 'simulated curve',
    status: curveMissing ? 'unavailable' : screwRate > CASTING_RATE_LIMIT || floodRate > CASTING_RATE_LIMIT ? 'failed' : 'passed',
    detail: curveMissing
      ? 'screw or flood simulation rate missing'
      : `simulated flood ${rateText(floodRate)}, simulated screw ${rateText(screwRate)} (goldfish model; report guide: at most 20%)`,
  });
  // A missing simulated rate is unavailable, never a pass; the check is named for
  // the simulation so it cannot be confused with a mana-source shortfall (#928).
  if (colourScrewRate !== undefined) {
    checks.push({
      name: 'simulated colour screw',
      status: colourScrewRate == null ? 'unavailable' : colourScrewRate > CASTING_RATE_LIMIT ? 'failed' : 'passed',
      detail: colourScrewRate == null
        ? 'simulated colour-screw rate missing'
        : `simulated colour screw ${rateText(colourScrewRate)} (goldfish model; report guide: at most 20%)`,
    });
  }
  return checks;
}

const castingBasis = checks => `cannot cast spells reliably; ${checks.map(check => `${check.name} check ${check.status}: ${check.detail}`).join('; ')}`;

// This is the exact serialization hashed as list_hash by ladder-campaign's field builder.
export function ladderListHash(deck) {
  if (deck.unknown?.length) return null;
  const lines = entries => entries.map(e => `${e.quantity} ${e.card.name}`);
  return sha(['Commander', ...lines(deck.commanders), '', 'Deck', ...lines(deck.main), ''].join('\n'));
}
export function forgeSpeed(deck, ratings = readJson(ratingsFile)) {
  const hash = ladderListHash(deck);
  const match = hash && ratings?.decks?.find(d => d.list_hash === hash);
  if (!match) return { sentence: 'No Forge games for this exact list.', games: 0 };
  return { rating: match.theta, interval: match.interval, games: match.games,
    sentence: `Forge AI-play estimate: rating ${match.theta.toFixed(2)} (interval ${match.interval.low.toFixed(2)} to ${match.interval.high.toFixed(2)}), ${match.games} games; #150 found higher-labelled decks rated lower by Forge, so this is not a bracket.` };
}
export function classifySpeed(commanderTurn, mana4, reference, { screwRate, floodRate, colourScrewRate } = {}) {
  if (castingChecks({ screwRate, floodRate, colourScrewRate }).some(check => check.status !== 'passed')) return 'unclear';
  const q = reference.quantiles;
  if (commanderTurn <= q.commander_p25 && mana4 >= q.mana_p75) return 'much faster';
  if (commanderTurn <= q.commander_p50 && mana4 >= q.mana_p50 && (commanderTurn < q.commander_p50 || mana4 > q.mana_p50)) return 'faster';
  return 'precon pace';
}
// #507: the goldfish run dominates repeated analyses of one list. A caller-owned memo (one card universe) skips repeats;
// the key keeps entry order because the seeded shuffle depends on it.
export function memoSpeedAxis(memo, deck, { profile = COMMANDER_PROFILE, players = null } = {}) {
  const part = entry => [entry.card.id ?? entry.card.oracle_id ?? entry.card.name, entry.quantity];
  const key = JSON.stringify([deck.commanders.map(part), deck.main.map(part), (deck.unknown ?? []).map(entry => entry.name), profile, players]);
  if (!memo.has(key)) memo.set(key, speedAxis(deck, { profile, players }));
  return structuredClone(memo.get(key));
}
export function speedAxis(deck, options = {}) {
  const reference = options.reference === undefined ? readJson(referenceFile) : options.reference;
  const results = [];
  for (const seed of SPEED_SEEDS) {
    const result = speedAxisSeed(deck, { ...options, reference, seed });
    results.push(result);
    if (result.lean == null) return { ...result, seeds: SPEED_SEEDS.slice(0, results.length) };
  }
  const seedLeans = results.map((result, index) => ({ seed: SPEED_SEEDS[index], lean: result.lean, commanderTurn: result.commanderTurn, mana4: result.mana4 }));
  // Top-level measured values and casting basis describe seed 1.
  return { ...results[0], seeds: [...SPEED_SEEDS], ...agreeSpeedSeeds(seedLeans) };
}
export function speedAxisSeed(deck, { reference, seed, ratings = readJson(ratingsFile), hash = simHash(), profile = COMMANDER_PROFILE, players = null, simulate = simulateDeck } = {}) {
  const forge = forgeSpeed(deck, ratings);
  const trackBoard = reference?.mode === 'tracked';
  const withMode = basis => trackBoard ? `${basis}; tracked-mode reference` : basis;
  const unknown = (reason, games = 0) => ({ lean: null, basis: withMode(reason), games, calibrated: false, confidence: 'unknown', forge });
  if (!reference || reference.sim_sha256 !== hash || !reference.quantiles || !Number.isInteger(reference.games) || reference.games < 1) return unknown('precon goldfish reference missing, invalid or stale');
  if (deck.unknown?.length || !deck.commanders?.length) return unknown('unresolved cards or missing commander');
  const population = (deck.main ?? []).reduce((sum, entry) => sum + entry.quantity, 0);
  const resolved = resolvePlayProfile(profile, { players });
  if (resolved.status !== 'known') return unknown(`simulation profile unsupported: ${resolved.reasons.join('; ')}`);
  const startingHandSize = resolved.play.startingHandSize;
  if (!Number.isSafeInteger(population) || population < startingHandSize) {
    return unknown(`library has ${population} resolved cards; at least ${startingHandSize} are needed for an opening hand`);
  }
  if (!Array.isArray(reference.precons)) return unknown('speed reference unavailable: eligible precon count not recorded');
  const eligiblePrecons = reference.precons.filter(precon =>
    (Object.hasOwn(precon, 'eligible') ? precon.eligible === true : !precon.exclusions?.length)
    && precon.commanderTurn != null && precon.mana4 != null).length;
  if (eligiblePrecons < MIN_SPEED_REFERENCE_DECKS) {
    return unknown(`speed reference unavailable: ${eligiblePrecons} of ${reference.precons.length} precons eligible (needs ${MIN_SPEED_REFERENCE_DECKS})`);
  }
  if (reference.games < MIN_SPEED_GAMES) {
    return unknown(`sample size check failed: ${reference.games} games; at least ${MIN_SPEED_GAMES} games are needed for a speed lean`, reference.games);
  }
  const sim = simulate(deck, { seed, games: reference.games, trackBoard, profile, players });
  const sample = { games: sim.games, seed: sim.seed, profile: sim.profile, play: sim.play };
  if (sim.status !== 'known' || sim.unknownCards.length || sim.commanderCast.medianTurn == null || sim.manaAvailable[4]?.median == null) return { ...unknown('goldfish inputs or model coverage incomplete', sim.games), ...sample };
  // #928: a missing simulated rate is not evidence of a passing pace.
  const missingRates = ['screwRate', 'floodRate', 'colourScrewRate'].filter(key => sim[key] == null);
  if (missingRates.length) return { ...unknown(`goldfish simulation rate(s) missing: ${missingRates.join(', ')}; no simulated pace pass`, sim.games), ...sample };
  const commanderTurn = sim.commanderCast.medianTurn, mana4 = sim.manaAvailable[4].median;
  if (resolved.profile.hash !== COMMANDER_PROFILE.hash || resolved.play.players !== 4) {
    return { ...unknown('no speed reference for the selected play profile', sim.games), ...sample, commanderTurn, mana4 };
  }
  const checks = castingChecks(sim);
  const lean = checks.some(check => check.status !== 'passed') ? 'unclear' : classifySpeed(commanderTurn, mana4, reference, sim);
  const basis = lean === 'unclear'
    ? castingBasis(checks)
    : 'goldfish estimate against 2023+ precons; simplified play, no opponent';
  return { lean, basis: withMode(basis), mode: reference.mode,
    ...sample, calibrated: false, confidence: sim.modelCoverage.limits.length ? 'exploratory; simulator approximations' : 'exploratory; not a bracket', approximations: [...sim.modelCoverage.limits], commanderTurn, mana4, forge };
}
