import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDeck } from '../lib/analysis.mjs';
import { loadCommanderCards, manaLimitFor } from '../lib/commander-cards.mjs';
import { parseDeckText, resolveDeck } from '../lib/deck.mjs';
import { buildBuySuggestions, buildCutSuggestions, bracketCheck, BRACKET_EVIDENCE_CEDH_NEAR_ZERO, buildSuggestions, compareObjectiveScores, landPackageCheck, landPackageRejectionReason, planRatioLine, proposalReasonSummary, selectSuggestionTargets } from '../lib/suggestions.mjs';
import { applySwaps, colourAccessChanges } from '../lib/swaps.mjs';
import { themeContext } from '../lib/theme-playbooks.mjs';
import { writePlaybookStore } from '../test-support/helpers.mjs';

// #1023: a theme context for the world. `lists` maps producers/payoffs/enablers/wincons to card names, written as
// reviewed entries in a temp playbook store; a `type:<Type>` id needs no entries. Build it after any card edit, since
// an edited card's entry is stale.
function themeFor(world, lists = {}, id = 'tokens') {
  const rows = Object.entries(lists).flatMap(([bucket, names]) => names.map((name) => ({ playbook: id, card: world.cards.find((card) => card.name === name), roles: [bucket.slice(0, -1)] })));
  return themeContext({ playbooks: [id], reviewer: 'Suggestions test', date: '2026-11-27' }, world.cards, writePlaybookStore(id.startsWith('type:') ? [] : [id], rows));
}

function makeWorld({ ramp = 9, fillers = null, landName = 'Plains' } = {}) {
  const cards = [];
  const review = { reviewer: 'test reviewer', date: '2026-11-15', cards: {} };
  const add = (name, facts = {}) => {
    const card = {
      oracle_id: `oracle-${name}`,
      name,
      mana_cost: '{1}',
      cmc: 1,
      type_line: 'Artifact',
      oracle_text: '',
      produced_mana: null,
      color_identity: [],
      legalities: { commander: 'legal' },
      game_changer: false,
      prices: { usd: '1.00' },
      ...facts,
    };
    cards.push(card);
    return card;
  };
  add('Test Commander', {
    mana_cost: '{2}{W}', cmc: 3, type_line: 'Legendary Creature — Human Soldier',
    oracle_text: 'Flying', color_identity: ['W'],
  });
  review.cards['Test Commander'] = [];
  add('Plains', {
    mana_cost: null, cmc: 0, type_line: 'Basic Land — Plains', oracle_text: '({T}: Add {W}.)',
    color_identity: ['W'], produced_mana: ['W'], prices: { usd: '0.10' },
  });
  if (landName !== 'Plains') {
    add(landName, {
      mana_cost: null, cmc: 0, type_line: 'Basic Land', oracle_text: '',
      color_identity: [], produced_mana: [], prices: { usd: '0.10' },
    });
  }
  const main = [];
  for (let index = 0; index < ramp; index += 1) {
    const name = `Ramp ${index}`;
    add(name, { type_line: 'Artifact', oracle_text: '{T}: Add {W}.' });
    review.cards[name] = ['ramp'];
    main.push(name);
  }
  for (let index = 0; index < 11; index += 1) {
    const name = `Draw ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Draw a card.', color_identity: ['W'] });
    review.cards[name] = ['draw'];
    main.push(name);
  }
  for (let index = 0; index < 6; index += 1) {
    const name = `Removal ${index}`;
    add(name, { type_line: 'Instant', oracle_text: 'Exile target creature.', color_identity: ['W'] });
    review.cards[name] = ['removal'];
    main.push(name);
  }
  for (let index = 0; index < 2; index += 1) {
    const name = `Wipe ${index}`;
    add(name, { type_line: 'Sorcery', oracle_text: 'Destroy all creatures.', color_identity: ['W'], cmc: 4, mana_cost: '{3}{W}' });
    review.cards[name] = ['wipes'];
    main.push(name);
  }
  add('Vanilla Test', { mana_cost: '{1}{W}', cmc: 2, type_line: 'Creature — Human', color_identity: ['W'] });
  review.cards['Vanilla Test'] = [];
  main.push('Vanilla Test');
  const fillerCount = fillers ?? 62 - (ramp + 11 + 6 + 2 + 1);
  for (let index = 0; index < fillerCount; index += 1) {
    const name = `Filler ${index}`;
    add(name, { mana_cost: '{4}{W}', cmc: 5, type_line: 'Creature — Human', color_identity: ['W'] });
    review.cards[name] = [];
    main.push(name);
  }
  const lands = 99 - main.length;
  const deckLines = ['Commander', '1 Test Commander', 'Deck', ...main.map((name) => `1 ${name}`), ...Array.from({ length: lands }, () => `1 ${landName}`)];
  const deck = resolveDeck(parseDeckText(deckLines.join('\n')), cards);
  const addCandidate = (name, facts = {}, roles = ['ramp']) => {
    add(name, facts);
    review.cards[name] = roles;
  };
  addCandidate('Test Ramp Fix', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: '2.00' } });
  addCandidate('Test Fun Fix', { cmc: 2, mana_cost: '{2}', oracle_text: '{T}: Add {W}{W}.', prices: { usd: '1.00' } });
  addCandidate('Test Strength Fix', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: '1.00' } });
  addCandidate('Test Theme Fix', { cmc: 3, mana_cost: '{3}', oracle_text: '{T}: Add {W}{W}.', prices: { usd: '1.00' } });
  addCandidate('Test Draw Ramp Fix', { cmc: 2, mana_cost: '{2}', oracle_text: '{T}: Add {W}{W}.', prices: { usd: '1.00' } }, ['ramp', 'draw']);
  add('Test Unreviewed Ramp', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: '1.00' } });
  addCandidate('Test Blue Fix', { color_identity: ['U'], oracle_text: '{T}: Add {U}.' });
  addCandidate('Test Expensive Fix', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: '20.00' } });
  addCandidate('Test No Price Fix', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: null } });
  addCandidate('Test Owned Fix', { oracle_text: '{T}: Add {W}{W}.', prices: { usd: '5.00' } });
  addCandidate('Test GC Fix', { oracle_text: '{T}: Add {W}{W}.', game_changer: true });
  addCandidate('Test MLD Fix', { oracle_text: '{T}: Add {W}{W}.\nDestroy all lands.' });
  addCandidate('Test Extra Turn Fix', { oracle_text: '{T}: Add {W}{W}.\nTake an extra turn after this one.' });
  addCandidate('Test Banned Fix', { oracle_text: '{T}: Add {W}{W}.', legalities: { commander: 'banned' } });
  addCandidate('Test Sticker Fix', { type_line: 'Stickers', oracle_text: '{T}: Add {W}{W}.' });
  return { cards, review, deck, main };
}

function collectionFor(cards, names, { unmatched = [] } = {}) {
  return {
    matched: names.map((name) => ({ card: cards.find((card) => card.name === name), name, quantity: 1 })),
    basics: [],
    unmatched,
    tokens: [],
  };
}

function deckWithCards(world, rows) {
  const remove = rows.reduce((total, row) => total + row.quantity, 0);
  const main = [];
  let removed = 0;
  for (const entry of world.deck.main) {
    if (removed < remove && entry.card.name.startsWith('Filler ')) {
      removed += entry.quantity;
      continue;
    }
    main.push({ ...entry });
  }
  for (const row of rows) {
    main.push({
      inputName: row.card.name,
      card: row.card,
      quantity: row.quantity,
      section: 'main',
      setCode: null,
      collectorNumber: null,
      finish: null,
      raw: row.card.name,
    });
  }
  return { ...world.deck, main, entries: [...world.deck.commanders, ...main] };
}

function landFixture(name, oracleText, facts = {}) {
  return {
    oracle_id: `oracle-${name}`,
    name,
    mana_cost: null,
    cmc: 0,
    type_line: 'Land',
    oracle_text: oracleText,
    produced_mana: ['W'],
    color_identity: ['W'],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '0.10' },
    ...facts,
  };
}

function deckWithLands(world, lands) {
  const main = [];
  let replaced = 0;
  for (const entry of world.deck.main) {
    if (entry.card.name === 'Plains' && replaced < lands.length) {
      const card = lands[replaced];
      replaced += 1;
      main.push({ ...entry, card, inputName: card.name, raw: card.name });
    } else {
      main.push({ ...entry });
    }
  }
  return { ...world.deck, main, entries: [...world.deck.commanders, ...main] };
}

function poolFor(deck, { exclude = [], extra = [] } = {}) {
  const skip = new Set(exclude);
  const matched = [];
  const byName = new Map();
  for (const entry of [...deck.commanders, ...deck.main]) {
    if (/Basic\b.*\bLand\b/i.test(entry.card.type_line ?? '') || skip.has(entry.card.name)) continue;
    const existing = byName.get(entry.card.name);
    if (existing) existing.quantity += entry.quantity;
    else {
      const row = { card: entry.card, name: entry.card.name, quantity: entry.quantity };
      byName.set(entry.card.name, row);
      matched.push(row);
    }
  }
  for (const row of extra) matched.push(row);
  return { matched, basics: [], unmatched: [], tokens: [] };
}

function run(world, options = {}) {
  return buildSuggestions({
    deck: world.deck,
    cards: world.cards,
    review: world.review,
    combos: null,
    limit: 5,
    ...options,
  });
}

test('suggestions rank a swap preserving black sources above an otherwise equal regression', () => {
  const world = makeWorld();
  const commander = world.deck.commanders[0].card;
  Object.assign(commander, { mana_cost: '{B}{B}', cmc: 2, color_identity: ['W', 'B'] });
  const source = world.cards.find((card) => card.name === 'Filler 0');
  Object.assign(source, { mana_cost: '{1}', cmc: 1, type_line: 'Artifact', oracle_text: '{T}: Add {B}.', color_identity: ['B'] });
  const keepBlack = world.cards.find((card) => card.name === 'Test Strength Fix');
  const loseBlack = world.cards.find((card) => card.name === 'Test Ramp Fix');
  Object.assign(keepBlack, { oracle_text: '{T}: Add {B}.', color_identity: ['B'], prices: { usd: '1.00' } });
  Object.assign(loseBlack, { oracle_text: '{T}: Add {C}.', prices: { usd: '1.00' } });
  const keep = world.deck.main.filter((entry) => entry.card.name !== 'Filler 0').map((entry) => entry.card.name);
  const result = run(world, { candidates: [loseBlack.name, keepBlack.name], keep });
  assert.equal(result.proposals.length, 2);
  assert.equal(result.proposals[0].add.name, keepBlack.name);
  const regression = result.proposals[1].colour_access.changes.find((check) => check.color === 'B');
  assert.ok(regression.regression);
  assert.ok(regression.after < regression.before);
  assert.ok(result.proposals[1].provisional_reasons.some((reason) => /colour access regression/.test(reason)));
});

test('unknown ledger evidence stays unknown in colour access comparisons', () => {
  const check = { color: 'B', need: 1, turn: 2, probability: 0.8 };
  const result = colourAccessChanges({ checks: [check] }, { status: 'unknown', checks: [], target: 0.9 });
  assert.equal(result.status, 'unknown');
  assert.equal(result.changes[0].after, null);
  assert.equal(result.changes[0].regression, false);
});

// Oracle text of Agna Qel'a (TLA), Adventurer's Inn (FIN), and the common
// "enters tapped" land wording. Fixture names are local; the text is real.
const AGNA_TEXT = 'This land enters tapped unless you control a basic land.\n{T}: Add {U}.\n{2}{U}, {T}: Draw a card, then discard a card.';
const TAPPED_TEXT = 'This land enters tapped.\n{T}: Add {W}.';

function landWorld(tappedCount, landCount = 37) {
  const world = makeWorld();
  Object.assign(world.deck.commanders[0].card, { color_identity: ['W', 'U'], mana_cost: '{2}{W}{U}' });
  const agna = landFixture("Agna Qel'a", AGNA_TEXT, { color_identity: ['U'], produced_mana: ['U'] });
  const tapped = Array.from({ length: tappedCount }, (_, index) => landFixture(`Fixture Tapped Land ${index}`, TAPPED_TEXT));
  const plains = world.cards.find((card) => card.name === 'Plains');
  const lands = [agna, ...tapped, ...Array.from({ length: landCount - tappedCount - 1 }, () => plains)];
  if (landCount < 37) {
    // A shorter land list still replaces 37 Plains slots; fill the rest with a
    // plain nonland so the test deck stays at 99 cards.
    const spell = landFixture('Fixture Spell', '', {
      type_line: 'Artifact', mana_cost: '{1}', cmc: 1, produced_mana: null, color_identity: [],
    });
    world.cards.push(spell);
    lands.push(...Array.from({ length: 37 - landCount }, () => spell));
  }
  const add = landFixture("Adventurer's Inn", 'When this land enters, you gain 2 life.\n{T}: Add {C}.', {
    type_line: 'Land — Town', color_identity: [], produced_mana: ['C'],
  });
  world.cards.push(...lands, add);
  return { world, deck: deckWithLands(world, lands), add };
}

test('a smaller miss reports improved and still failing, never floors pass (#936)', () => {
  const { world, deck, add } = landWorld(14);
  const result = run({ ...world, deck }, { candidates: [add.name] });
  assert.equal(result.target.key, 'static:tappedAlwaysFetch');
  const [proposal] = result.proposals;
  assert.ok(proposal, result.no_valid_reason);
  assert.equal(proposal.target.before, 14);
  assert.equal(proposal.target.after, 13);
  assert.equal(proposal.target.floor, 8);
  assert.equal(proposal.target.pass, false);
  assert.equal(proposal.target.improved, true);
  assert.equal(proposal.floors.status, 'improved, still failing');
  assert.equal(proposal.floors.preservation_status, 'pass');
});

test('a land package that reaches the tapped count but not the first-three odds is not a fix', () => {
  const { world, deck, add } = landWorld(9);
  const result = run({ ...world, deck }, { candidates: [add.name] });
  assert.equal(result.target.key, 'static:tappedAlwaysFetch');
  const [proposal] = result.proposals;
  assert.ok(proposal, result.no_valid_reason);
  // A basic land supports Agna Qel'a, so it is conditional and not a tapped cut.
  // The card-only classifier still cut it as a tapped land.
  assert.notEqual(proposal.cut.name, "Agna Qel'a");
  assert.equal(proposal.land_package.tapped.after, 8);
  assert.ok(proposal.land_package.first_three.after > 0.52);
  assert.equal(proposal.status, 'provisional');
  assert.ok(proposal.provisional_reasons.some((reason) => /P\(tapped in first three lands\).*52\.97%/.test(reason)));
  assert.match(proposal.rationale, /land package: tapped lands \(always\+fetch\) 9 → 8/);
  assert.match(proposal.rationale, /P\(tapped in first three lands\)/);
});

test('a land package that clears both tapped floors reports both numbers as a pass', () => {
  const { world, deck, add } = landWorld(8);
  const result = run({ ...world, deck }, { candidates: [add.name] });
  assert.equal(result.target.key, 'static:tappedFirstThree');
  const [proposal] = result.proposals;
  assert.ok(proposal, result.no_valid_reason);
  assert.notEqual(proposal.cut.name, "Agna Qel'a");
  assert.equal(proposal.land_package.status, 'pass');
  assert.equal(proposal.land_package.tapped.after, 7);
  assert.ok(proposal.land_package.first_three.after < 0.52);
  assert.equal(proposal.status, 'checked');
  assert.match(proposal.rationale, /land package: tapped lands \(always\+fetch\) 8 → 7/);
  assert.match(proposal.rationale, /P\(tapped in first three lands\) 52\.97% → 47\.75%/);
});

test('a named nonland candidate still leaves an untapped land-for-land replacement (#935)', () => {
  const { world, deck } = landWorld(9);
  const named = world.cards.find((card) => card.name === 'Test Strength Fix');
  const pool = poolFor(deck, { extra: [{ card: named, name: named.name, quantity: 1 }] });
  const result = run({ ...world, deck }, { candidates: [named.name], pool });
  assert.equal(result.target.key, 'static:tappedAlwaysFetch');
  const land = result.proposals.find((proposal) => /Land/.test(proposal.add.type_line ?? ''));
  assert.ok(land, JSON.stringify({ proposals: result.proposals, rejected: result.rejected, no_valid_reason: result.no_valid_reason }));
  assert.equal(land.add.name, 'Plains', 'only a supplied basic is owned under this pool');
  assert.equal(land.target.before, 9);
  assert.equal(land.target.after, 8);
  assert.equal(land.target.pass, true);
  assert.equal(land.constraints.pool.status, 'pass');
  // #934 scores a named off-target card as a contribution instead of rejecting it.
  assert.ok(result.rejected.some((entry) => entry.name === named.name && entry.code === 'target-mismatch')
    || result.contributions.some((entry) => entry.name === named.name));
});

test('an empty untapped-land set explains the land-for-land result (#935)', () => {
  const world = makeWorld({ ramp: 11 });
  Object.assign(world.deck.commanders[0].card, { color_identity: ['W'], mana_cost: '{2}{W}' });
  const tapped = Array.from({ length: 37 }, (_, index) => landFixture(`Fixture Tapped Land ${index}`, TAPPED_TEXT));
  const deck = deckWithLands(world, tapped);
  const cards = world.cards.filter((card) => card.name !== 'Plains');
  const result = buildSuggestions({ deck, cards, review: world.review, combos: null, candidates: ['Test Strength Fix'] });
  assert.equal(result.proposals.length, 0);
  assert.match(result.no_valid_reason, /No eligible untapped land-for-land replacement/);
  assert.ok(result.rejected.some((entry) => entry.name === 'Test Strength Fix' && entry.code === 'target-mismatch')
    || result.contributions.some((entry) => entry.name === 'Test Strength Fix'));
});

test('a deck short on lands still gets an untapped land when the tapped count cannot improve', () => {
  const { world, deck, add } = landWorld(9, 36);
  // Keep the tapped lands fixed: add-land is then the only target with a cut,
  // and adding an untapped land leaves always+fetch at 9.
  const keep = Array.from({ length: 9 }, (_, index) => `Fixture Tapped Land ${index}`);
  const result = run({ ...world, deck }, { candidates: [add.name], keep });
  assert.equal(result.target.direction, 'add-land');
  const [proposal] = result.proposals;
  assert.ok(proposal, result.no_valid_reason);
  assert.equal(proposal.add.name, add.name);
  assert.equal(proposal.land_package.tapped.after, 9);
  assert.ok(proposal.land_package.first_three.after < proposal.land_package.first_three.before);
  assert.equal(result.rejected_by_reason['land-package-no-improvement'], undefined);
});

test('a land package that raises tapped odds is rejected as worse with both numbers', () => {
  const { world, deck } = landWorld(7, 36);
  const worse = landFixture('Fixture Worse Tapped Land', TAPPED_TEXT);
  world.cards.push(worse);
  const result = run({ ...world, deck }, { candidates: [worse.name] });
  const rejection = result.rejected.find((entry) => entry.code === 'land-package-no-improvement');
  assert.ok(rejection, JSON.stringify({ targets: result.targets, rejected: result.rejected }));
  assert.match(rejection.reason, /land package makes tapped lands \(always\+fetch\) worse \(7 → 8\)/);
  assert.match(rejection.reason, /P\(tapped in first three lands\) worse \(/);
  assert.equal(result.proposals.length, 0);
});

function tappedAnalysis(tapped, firstThree) {
  return {
    precon: {
      metrics: [
        { key: 'tappedAlwaysFetch', label: 'tapped lands (always+fetch)', value: tapped, pass: tapped <= 8 },
        { key: 'tappedFirstThree', label: 'P(tapped in first three lands)', value: firstThree, pass: firstThree == null ? null : firstThree <= 0.52 },
      ],
    },
  };
}

test('a land package that leaves a metric unchanged says it does not improve it', () => {
  const before = tappedAnalysis(9, 0.53);
  const after = tappedAnalysis(9, 0.53);
  const landPackage = landPackageCheck(before, after, 'replace-tapped');
  assert.deepEqual(landPackage.missed.map((metric) => metric.state), ['unchanged', 'unchanged']);
  const reason = landPackageRejectionReason(landPackage);
  assert.match(reason, /does not improve tapped lands \(always\+fetch\) \(9 → 9\)/);
  assert.doesNotMatch(reason, /worse/);
});

test('an unknown before or after value is worded as cannot be checked', () => {
  const before = tappedAnalysis(8, 0.6);
  const after = tappedAnalysis(8, null);
  const landPackage = landPackageCheck(before, after, 'replace-tapped');
  assert.deepEqual(landPackage.missed.map((metric) => metric.state), ['unknown']);
  const reason = landPackageRejectionReason(landPackage);
  assert.match(reason, /cannot be checked: P\(tapped in first three lands\) \(60\.00% → unknown\)/);
  assert.match(reason, /unknown/);
  assert.doesNotMatch(reason, /\b0\.00%/);
  assert.doesNotMatch(reason, /null/);
  assert.doesNotMatch(reason, /worse|does not improve/);
});

test('the weakest reviewed floor is the ramp gap, not a passing role', () => {
  const world = makeWorld();
  const analysis = analyzeDeck(world.deck, { review: world.review });
  const targets = selectSuggestionTargets(analysis);
  assert.equal(targets[0].key, 'role:ramp');
  assert.equal(targets[0].before, 9);
  assert.equal(targets[0].floor, 10);
  assert.equal(targets[0].reviewed, true);
});

const firmImprovement = { known: true, improved: true, pass: true };
for (const [key, direction, pass, expected] of [
  ['static:lands', 'add-land', false, 'Adds a land the deck needs.'],
  ['static:lands', 'cut-land', false, 'Trims the excess lands.'],
  ['static:tappedAlwaysFetch', 'replace-tapped', true, 'Leaves the deck with fewer tapped lands.'],
  ['static:tappedFirstThree', 'replace-tapped', true, 'Makes early tapped lands less likely.'],
  ['static:nonlandAverageMv', 'lower-curve', true, 'Lowers the average mana cost of spells.'],
  ...Object.entries({ ramp: 'ramp', draw: 'card draw', removal: 'removal', wipes: 'board wipes' }).flatMap(([role, gain]) => [
    [`role:${role}`, 'role', true, `Adds ${gain === 'ramp' ? 'the ramp' : gain} this deck is missing.`],
    [`role:${role}`, 'role', false, `Helps ${gain}, but not fully.`],
  ]),
]) {
  test(`proposal reason: ${expected}`, () => {
    const reason = proposalReasonSummary({ key, direction, reviewed: true }, { ...firmImprovement, pass });
    assert.equal(reason, expected);
    assert.match(reason, /^[^.]+\.$/);
    assert.doesNotMatch(reason, /[\d$%;]|\b(?:floors?|proxy|incremental|seeds?|roles?)\b/i);
    assert.ok(reason.length <= 90);
  });
}

test('a missing, unreviewed or unchanged target has no proposal reason', () => {
  const target = { key: 'role:ramp', reviewed: true };
  assert.equal(proposalReasonSummary(null, firmImprovement), null);
  assert.equal(proposalReasonSummary({ ...target, reviewed: false }, firmImprovement), null);
  assert.equal(proposalReasonSummary(target, { ...firmImprovement, known: false }), null);
  assert.equal(proposalReasonSummary(target, { ...firmImprovement, improved: false }), null);
  assert.equal(proposalReasonSummary(target), null);
  assert.equal(proposalReasonSummary({ key: 'role:tutors', reviewed: true }, firmImprovement), null);
});

test('a checked explicit repair fixes the weakest floor and never writes', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Test Ramp Fix'] });
  assert.equal(result.valid, true);
  assert.equal(result.writes, false);
  assert.equal(result.proposals.length, 1);
  const [proposal] = result.proposals;
  assert.equal(proposal.status, 'checked');
  assert.equal(proposal.full_constraint_status, 'partial');
  assert.ok(proposal.open_coverage.some((entry) => /combo check/.test(entry)));
  assert.equal(proposal.add.name, 'Test Ramp Fix');
  assert.equal(proposal.target.before, 9);
  assert.equal(proposal.target.after, 10);
  assert.equal(proposal.target.pass, true);
  assert.equal(proposal.reason_summary, 'Adds the ramp this deck is missing.');
  assert.equal(proposal.target.known, true);
  assert.equal(proposal.target.status, 'pass');
  assert.equal(proposal.target.basis, 'review');
  assert.equal(proposal.floors.status, 'pass');
  assert.equal(proposal.constraints.validation.after_failed, 0);
  assert.equal(proposal.constraints.commander_fixed, true);
  assert.equal(typeof proposal.cut.name, 'string');
  assert.ok(proposal.cut.name.length > 0);
  assert.deepEqual(proposal.swap, { out: proposal.cut.name, in: 'Test Ramp Fix', reason: proposal.rationale });
  assert.ok(!proposal.cut.roles.includes('ramp'));
  assert.equal(proposal.add.price.incremental_price, 2);
  assert.equal(result.coverage.combos, 'unknown');
});

test('wrong identity, banned, duplicate and commander candidates are rejected with reasons', () => {
  const world = makeWorld();
  const result = run(world, {
    candidates: ['Test Blue Fix', 'Test Banned Fix', 'Ramp 0', 'Test Commander', 'Test Sticker Fix'],
  });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected_by_reason['color-identity'], 1);
  assert.equal(result.rejected_by_reason.banned, 1);
  assert.equal(result.rejected_by_reason.duplicate, 1);
  assert.equal(result.rejected_by_reason['commander-card'], 1);
  assert.equal(result.rejected_by_reason['non-deck-card'], 1);
  assert.match(result.no_valid_reason, /No bounded candidate card addresses ramp/);
});

test('a target mismatch names that check and does not claim a budget test ran', () => {
  const world = makeWorld();
  world.cards.push({
    ...world.cards.find((card) => card.name === 'Test Ramp Fix'),
    oracle_id: 'oracle-Test Off Target',
    name: 'Test Off Target',
    oracle_text: '',
    prices: { usd: null },
  });
  const result = run(world, { candidates: ['Test Off Target'], budget: 0 });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.deepEqual(result.rejected[0], {
    name: 'Test Off Target',
    code: 'target-mismatch',
    reason: 'does not address the weakest floor',
  });
  assert.equal(result.rejected_by_reason['budget-price-unknown'], undefined);
  assert.equal(result.rejected_by_reason['over-budget'], undefined);
});

test('identity and price rejections name their actual first failure', () => {
  const world = makeWorld();
  const identity = run(world, { candidates: ['Test Blue Fix'], budget: 0 });
  assert.equal(identity.proposals.length, 0);
  assert.equal(identity.rejected.length, 1);
  assert.equal(identity.rejected[0].code, 'color-identity');
  assert.equal(identity.rejected_by_reason['over-budget'], undefined);
  const price = run(world, { candidates: ['Test Expensive Fix'], budget: 1 });
  assert.equal(price.proposals.length, 0);
  assert.equal(price.rejected.length, 1);
  assert.equal(price.rejected[0].code, 'over-budget');
  assert.match(price.rejected[0].reason, /\$20\.00 exceeds \$1\.00/);
  assert.equal(price.rejected_by_reason['target-mismatch'], undefined);
  world.cards.push({
    ...world.cards.find((card) => card.name === 'Test Blue Fix'),
    oracle_id: 'oracle-Test Unknown Identity',
    name: 'Test Unknown Identity',
    color_identity: undefined,
  });
  const unknownIdentity = run(world, { candidates: ['Test Unknown Identity'], budget: 0 });
  assert.equal(unknownIdentity.proposals.length, 0);
  assert.equal(unknownIdentity.rejected.length, 1);
  assert.equal(unknownIdentity.rejected[0].code, 'identity-unknown');
  assert.equal(unknownIdentity.rejected_by_reason['over-budget'], undefined);
});

test('an unknown explicit candidate reports resolution failure', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Definitely Not A Card'] });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'unknown-card');
  assert.match(result.rejected[0].reason, /no card found/);
});

test('a candidate proposed on a later cut is not also listed as rejected', () => {
  const world = makeWorld();
  const lands = [];
  const addLand = (name, oracleText) => {
    const card = {
      oracle_id: `oracle-${name}`,
      name,
      mana_cost: null,
      cmc: 0,
      type_line: 'Land',
      oracle_text: oracleText,
      produced_mana: ['W'],
      color_identity: ['W'],
      legalities: { commander: 'legal' },
      game_changer: false,
      prices: { usd: '0.10' },
    };
    world.cards.push(card);
    lands.push(card);
  };
  addLand('A Conditional Land', 'This land enters the battlefield tapped unless you control two or more other lands.');
  for (let index = 0; index < 9; index += 1) addLand(`Z Always Tapped Land ${index}`, 'This land enters the battlefield tapped.');
  let replaced = 0;
  const main = world.deck.main.map((entry) => {
    if (replaced >= lands.length || entry.card.name !== 'Plains') return entry;
    const card = lands[replaced];
    replaced += 1;
    return { ...entry, inputName: card.name, card, raw: card.name };
  });
  const result = run({ ...world, deck: { ...world.deck, main } }, { candidates: ['Plains'] });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].add.name, 'Plains');
  assert.equal(result.proposals[0].cut.name, 'Z Always Tapped Land 0');
  assert.equal(result.rejected_count, 0, JSON.stringify(result.rejected));
  assert.deepEqual(result.rejected, []);
});

test('an unknown price never passes a budget and is never shown as zero', () => {
  const world = makeWorld();
  const budgeted = run(world, { candidates: ['Test No Price Fix'], budget: 5 });
  assert.equal(budgeted.proposals.length, 0);
  assert.equal(budgeted.rejected_by_reason['budget-price-unknown'], 1);
  const unbudgeted = run(world, { candidates: ['Test No Price Fix'] });
  assert.equal(unbudgeted.proposals.length, 1);
  assert.equal(unbudgeted.proposals[0].add.price.incremental_price, null);
  assert.equal(unbudgeted.proposals[0].add.price.state, 'unknown');
  assert.equal(unbudgeted.proposals[0].status, 'provisional');
});

test('fun outranks strength, and theme outranks strength inside the higher objective', () => {
  const world = makeWorld();
  const fun = run(world, { candidates: ['Test Strength Fix', 'Test Fun Fix'], fun: ['Test Fun Fix'] });
  assert.equal(fun.proposals[0].add.name, 'Test Fun Fix');
  assert.equal(fun.proposals[0].preferences.fun.known, true);
  assert.equal(fun.proposals[0].preferences.fun.value, 1);
  const theme = themeFor(world, { producers: ['Test Theme Fix'], payoffs: ['Draw 0'], wincons: ['Removal 0', 'Wipe 0'] });
  const themed = run(world, { candidates: ['Test Strength Fix', 'Test Theme Fix'], theme });
  assert.equal(themed.proposals[0].add.name, 'Test Theme Fix');
  assert.equal(themed.proposals[0].preferences.theme.value, 1);
  assert.equal(themed.proposals[0].preferences.theme.source, 'theme plan:producers');
});

test('tolerance boundaries are exact: theme 10%, strength 5%, consistency 2 pp', () => {
  const base = (theme, strength, consistency) => ({
    fun: { known: false, value: null },
    theme: { known: true, value: theme },
    strength: { known: true, value: strength },
    consistency: { known: true, value: consistency },
  });
  assert.equal(compareObjectiveScores(base(1, 1, 0), base(0.95, 0.5, 0)), -1, 'theme difference 0.05 is tied, strength decides');
  assert.equal(compareObjectiveScores(base(1, 0.2, 0), base(0.85, 0.1, 0)), -1, 'theme difference 0.15 decides before strength');
  assert.equal(compareObjectiveScores(base(1, 0.15, 0), base(1, 0.1, 0)), 0, 'strength difference 0.05 is tied');
  assert.equal(compareObjectiveScores(base(1, 0.15, 2), base(1, 0.1, 0)), 0, 'consistency difference 2 pp is tied');
  assert.equal(compareObjectiveScores(base(1, 0.15, 2.1), base(1, 0.1, 0)), -1, 'consistency beyond 2 pp decides');
  const explicitFun = { ...base(0, 0, 0), fun: { known: true, value: 1 } };
  assert.equal(compareObjectiveScores(explicitFun, base(1, 1, 100)), -1, 'explicit fun is a higher known preference');
  const social = (known, value) => ({ ...base(0, 0, 0), social: { known, value } });
  assert.equal(compareObjectiveScores(social(true, 1), social(true, 0.5)), -1, 'known social values rank');
  assert.equal(compareObjectiveScores(social(true, 0.5), social(false, null)), 0, 'unknown social evidence is skipped, not scored as worse');
});

test('unreviewed roles are provisional, never certified floor passes', () => {
  const world = makeWorld();
  const result = buildSuggestions({ deck: world.deck, cards: world.cards, review: null, candidates: ['Test Ramp Fix'] });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].status, 'provisional');
  assert.ok(result.proposals[0].provisional_reasons.some((reason) => /seed role counts/.test(reason)));
  assert.equal(result.coverage.roles, 'unreviewed');
});

test('a card that would break a passing floor is rejected', () => {
  const world = makeWorld();
  const keep = [...world.main.filter((name) => name !== 'Wipe 0'), 'Plains'];
  const result = run(world, { candidates: ['Test Ramp Fix'], keep });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected_by_reason['floor-regression'], 1);
});

test('owned copies cost zero; an unowned candidate is rejected by --pool', () => {
  const world = makeWorld();
  const owned = collectionFor(world.cards, ['Test Owned Fix']);
  const ownedResult = run(world, { candidates: ['Test Owned Fix'], owned });
  assert.equal(ownedResult.proposals.length, 1);
  assert.equal(ownedResult.proposals[0].add.price.incremental_price, 0);
  assert.equal(ownedResult.proposals[0].add.price.state, 'owned');
  assert.equal(ownedResult.proposals[0].add.price.owned_copies, 1);
  assert.equal(ownedResult.proposals[0].constraints.pool.status, 'not-requested');
  const emptyPool = collectionFor(world.cards, []);
  const pooled = run(world, { candidates: ['Test Owned Fix'], pool: emptyPool });
  assert.equal(pooled.proposals.length, 0);
  assert.equal(pooled.rejected_by_reason['pool-unowned'], 1);
});

test('requested bracket and table no-gos reject Game Changer, land denial and extra turns', () => {
  const world = makeWorld();
  const gc = run(world, { candidates: ['Test GC Fix'], targetBracket: 2 });
  assert.equal(gc.proposals.length, 0);
  assert.equal(gc.rejected_by_reason.bracket, 1);
  const mld = run(world, { candidates: ['Test MLD Fix'], noGos: ['mass-land-denial'] });
  assert.equal(mld.proposals.length, 0);
  assert.equal(mld.rejected_by_reason['no-go'], 1);
  const turns = run(world, { candidates: ['Test Extra Turn Fix'], noGos: ['extra-turns'] });
  assert.equal(turns.proposals.length, 0);
  assert.equal(turns.rejected_by_reason['no-go'], 1);
});

test('all floors passing produces a theme/consistency proposal with no target', () => {
  const world = makeWorld({ ramp: 11 });
  const theme = themeFor(world, { producers: ['Test Theme Fix'], payoffs: ['Draw 0'], wincons: ['Removal 0', 'Wipe 0'] });
  const result = run(world, { candidates: ['Test Theme Fix'], theme });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.target, null);
  assert.equal(result.proposals[0].target, null);
  assert.equal(result.proposals[0].status, 'checked');
});

test('invalid and empty decks explain why they get no suggestions', () => {
  const world = makeWorld();
  const shortDeck = resolveDeck(parseDeckText(['Commander', '1 Test Commander', 'Deck', ...world.deck.main.slice(0, 90).map((entry) => `1 ${entry.card.name}`)].join('\n')), world.cards);
  const short = buildSuggestions({ deck: shortDeck, cards: world.cards, review: world.review });
  assert.equal(short.valid, false);
  assert.match(short.reason, /fails validation/);
  const empty = buildSuggestions({ deck: resolveDeck(parseDeckText(''), world.cards), cards: world.cards });
  assert.equal(empty.valid, false);
  assert.match(empty.reason, /fails validation/);
});

test('--limit is applied after every eligible add is scored', () => {
  const world = makeWorld();
  const fun = run(world, { candidates: ['Test Strength Fix', 'Test Fun Fix'], fun: ['Test Fun Fix'], limit: 1 });
  assert.equal(fun.proposals.length, 1);
  assert.equal(fun.proposals[0].add.name, 'Test Fun Fix');
  assert.equal(fun.omitted.evaluated_candidate_cards, 2);
  assert.ok(fun.omitted.evaluated_pairs >= 2);
  assert.equal(fun.coverage.bounds.evaluated_candidate_cards, 2);
  const theme = themeFor(world, { producers: ['Test Theme Fix'], payoffs: ['Draw 0'], wincons: ['Removal 0', 'Wipe 0'] });
  const themed = run(world, { candidates: ['Test Strength Fix', 'Test Theme Fix'], theme, limit: 1 });
  assert.equal(themed.proposals[0].add.name, 'Test Theme Fix');
});

test('the cut loss is scored: a fun card is kept before a higher strength proxy', () => {
  const world = makeWorld();
  const keep = world.main.filter((name) => !['Draw 0', 'Vanilla Test'].includes(name));
  keep.push('Plains');
  const result = run(world, {
    candidates: ['Test Strength Fix', 'Test Draw Ramp Fix'],
    keep,
    fun: ['Vanilla Test'],
    limit: 2,
  });
  assert.equal(result.proposals.length, 2);
  const strength = result.proposals.find((proposal) => proposal.add.name === 'Test Strength Fix');
  const drawing = result.proposals.find((proposal) => proposal.add.name === 'Test Draw Ramp Fix');
  assert.equal(strength.cut.name, 'Vanilla Test');
  assert.equal(strength.preferences.fun.value, -1);
  assert.equal(drawing.cut.name, 'Draw 0');
  assert.equal(drawing.preferences.fun.value, 0);
  const top = run(world, {
    candidates: ['Test Strength Fix', 'Test Draw Ramp Fix'],
    keep,
    fun: ['Vanilla Test'],
    limit: 1,
  });
  assert.equal(top.proposals[0].add.name, 'Test Draw Ramp Fix');
});

test('a theme producer is not cut without a same-bucket replacement', () => {
  const world = makeWorld();
  const theme = themeFor(world, { producers: ['Vanilla Test'], payoffs: ['Draw 0'], wincons: ['Removal 0', 'Wipe 0'] });
  const keep = world.main.filter((name) => name !== 'Vanilla Test');
  keep.push('Plains');
  const result = run(world, { candidates: ['Test Strength Fix'], keep, theme });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected_by_reason['theme-regression'], 1);
});

test('an unreviewed add keeps passing reviewed floors at their retained lower bound', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Test Unreviewed Ramp'] });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].floors.preservation_status, 'pass');
  assert.equal(result.proposals[0].floors.status, 'unknown');
  assert.equal(result.proposals[0].status, 'provisional');
  assert.ok(result.proposals[0].provisional_reasons.some((reason) => /target not verified/.test(reason)));
});

test('S8: a review-covered start and a seed-only swap-in never produce a passing floor', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Test Unreviewed Ramp'] });
  assert.equal(result.proposals.length, 1);
  const target = result.proposals[0].target;
  assert.equal(target.known, false);
  assert.equal(result.proposals[0].reason_summary, null);
  assert.equal(target.pass, false);
  assert.equal(target.status, 'unreviewed');
  assert.equal(target.basis, 'mixed');
  assert.equal(target.before, 9, 'start count uses the review');
  assert.equal(target.after, 10, 'after count uses the review plus the seed-only swap-in');
  assert.deepEqual(target.unreviewed, ['Test Unreviewed Ramp']);
  assert.ok(target.cards.some((card) => card.name === 'Test Unreviewed Ramp' && card.basis === 'seed'));
  assert.ok(target.cards.filter((card) => card.basis === 'review').every((card) => card.name.startsWith('Ramp ')));
});

test('owned copies already in the deck are used before an add is free, including any-number cards', () => {
  const world = makeWorld({ ramp: 8 });
  const rat = {
    oracle_id: 'oracle-Test Rat',
    name: 'Test Rat',
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Creature — Rat',
    oracle_text: '{T}: Add {W}.\nA deck can have any number of cards named Test Rat.',
    produced_mana: ['W'],
    color_identity: ['W'],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '3.00' },
  };
  world.cards.push(rat);
  const deck = deckWithCards(world, [{ card: rat, quantity: 2 }]);
  const ownedTwo = { matched: [{ card: rat, name: 'Test Rat', quantity: 2 }], basics: [], unmatched: [], tokens: [] };
  const paid = buildSuggestions({ deck, cards: world.cards, review: world.review, candidates: ['Test Rat'], owned: ownedTwo });
  assert.equal(paid.proposals.length, 1);
  assert.equal(paid.proposals[0].add.price.retained_copies, 2);
  assert.equal(paid.proposals[0].add.price.spare_copies, 0);
  assert.equal(paid.proposals[0].add.price.incremental_price, 3);
  const ownedThree = { ...ownedTwo, matched: [{ ...ownedTwo.matched[0], quantity: 3 }] };
  const free = buildSuggestions({ deck, cards: world.cards, review: world.review, candidates: ['Test Rat'], owned: ownedThree });
  assert.equal(free.proposals[0].add.price.spare_copies, 1);
  assert.equal(free.proposals[0].add.price.incremental_price, 0);
});

test('a pool per-card shortage cannot be offset by removing another short card', () => {
  const world = makeWorld({ ramp: 8 });
  const rat = {
    oracle_id: 'oracle-Test Rat',
    name: 'Test Rat',
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Creature — Rat',
    oracle_text: '{T}: Add {W}.\nA deck can have any number of cards named Test Rat.',
    produced_mana: ['W'],
    color_identity: ['W'],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '3.00' },
  };
  world.cards.push(rat);
  const deck = deckWithCards(world, [{ card: rat, quantity: 2 }]);
  const pool = poolFor(deck, { exclude: ['Filler 2'] });
  const keep = [...deck.commanders, ...deck.main]
    .map((entry) => entry.card.name)
    .filter((name) => name !== 'Filler 2');
  keep.push('Plains');
  const result = buildSuggestions({ deck, cards: world.cards, review: world.review, candidates: ['Test Rat'], pool, keep });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected_by_reason['pool-shortfall'], 1);
});

test('an unmatched pool name keeps the pool result unknown', () => {
  const world = makeWorld();
  const fix = world.cards.find((card) => card.name === 'Test Ramp Fix');
  const pool = poolFor(world.deck, { extra: [{ card: fix, name: fix.name, quantity: 1 }] });
  pool.unmatched = [{ name: 'Mystery Card' }];
  const result = run(world, { candidates: ['Test Ramp Fix'], pool });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].constraints.pool.status, 'unknown');
  assert.match(result.proposals[0].constraints.pool.reason, /unresolved pool name/);
});

test('a candidate that completes a baseline almost-included combo is rejected by the two-card no-go', () => {
  const world = makeWorld();
  const combos = {
    identity: 'W',
    included: [],
    almostIncluded: [{ id: 'combo-1', cards: ['Test Ramp Fix', 'Ramp 0'], count: 2 }],
  };
  const result = run(world, { candidates: ['Test Ramp Fix'], noGos: ['two-card-combos'], combos });
  assert.equal(result.proposals.length, 0);
  assert.equal(result.rejected_by_reason['no-go'], 1);
});

test('removing a combo card no longer blocks the two-card no-go', () => {
  const world = makeWorld();
  const cards = ['Combo Alpha', 'Combo Beta'].map((name) => ({
    oracle_id: `oracle-${name}`,
    name,
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Artifact',
    oracle_text: '',
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '1.00' },
  }));
  world.cards.push(...cards);
  const deck = deckWithCards(world, cards.map((card) => ({ card, quantity: 1 })));
  const combos = {
    identity: 'W',
    included: [{ id: 'combo-1', cards: ['Combo Alpha', 'Combo Beta'], count: 2 }],
    almostIncluded: [],
  };
  const result = buildSuggestions({
    deck,
    cards: world.cards,
    review: world.review,
    combos,
    noGos: ['two-card-combos'],
    candidates: ['Test Ramp Fix'],
  });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].constraints.no_gos.status, 'pass');
  assert.equal(result.proposals[0].constraints.combos.included_after, 0);
});

test('a baseline bracket estimate is not reused for the changed deck', () => {
  const world = makeWorld();
  const tags = { tags: new Map(), updated_at: '2026-11-15T00:00:00.000Z' };
  const spellbook = {
    tag: 'C',
    bracket: 2,
    fetched_at: '2026-11-15T00:00:00.000Z',
    combos: [],
    cards: { gameChanger: [], massLandDenial: [], extraTurn: [], banned: [] },
  };
  const result = run(world, { candidates: ['Test Ramp Fix'], targetBracket: 2, tags, spellbook });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].constraints.bracket.status, 'unknown');
  assert.ok(result.proposals[0].provisional_reasons.some((reason) => /bracket 2 not fully checked/.test(reason)));
});

test('an unrun combo check never passes the two-card no-go', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Test Ramp Fix'], noGos: ['two-card-combos'] });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].constraints.no_gos.status, 'unknown');
  assert.notEqual(result.proposals[0].status, 'checked');
});

function bracketEvidenceFixture({ speedLean = 'precon pace', cedhOverlap = 0, ruleStatus = 'within_cap' } = {}) {
  return {
    bracket: {
      brackets: [1, 2, 3, 4, 5].map((number) => ({
        number,
        status: ruleStatus === 'flagged' ? 'flagged' : ruleStatus === 'unknown' ? 'possible' : 'confirmed',
        rules: [{ id: 'game_changers', label: 'Game Changers', status: ruleStatus, detail: 'fixture' }],
      })),
      estimate: { axes: { speed: { lean: speedLean }, cedh: { score: cedhOverlap } } },
    },
  };
}

test('bracket 5 with near-zero cEDH and a precon-pace lean prints a conflict', () => {
  const check = bracketCheck(bracketEvidenceFixture({ speedLean: 'precon pace', cedhOverlap: 0 }), 5);
  assert.equal(check.status, 'pass');
  assert.deepEqual(check.evidence, { speed_lean: 'precon pace', cedh_overlap: 0, status: 'known' });
  assert.equal(check.conflict.code, 'bracket-evidence-conflict');
  assert.match(check.conflict.message, /rules: compatible/);
  assert.match(check.conflict.message, /play evidence: precon pace, cEDH overlap 0%/);
  assert.match(check.conflict.message, new RegExp(`near-zero threshold ${Math.round(BRACKET_EVIDENCE_CEDH_NEAR_ZERO * 100)}%`));
  assert.match(check.conflict.message, /bracket 5 includes non-cEDH decks/);
  assert.equal(check.readout.rules, 'rules: compatible');
  assert.equal(check.readout.play_evidence, 'play evidence: precon pace, cEDH overlap 0%');
});

test('bracket 2 with a faster goldfish lean prints a conflict', () => {
  for (const target of [1, 2]) {
    const check = bracketCheck(bracketEvidenceFixture({ speedLean: 'faster', cedhOverlap: 0.04 }), target);
    assert.equal(check.conflict.code, 'bracket-evidence-conflict');
    assert.match(check.conflict.message, new RegExp(`bracket ${target} expects ${target === 1 ? '9\\+' : '8\\+'} turn games`));
    assert.match(check.conflict.message, /play evidence: faster, cEDH overlap 4%/);
  }
  assert.equal(bracketCheck(bracketEvidenceFixture({ speedLean: 'much faster', cedhOverlap: 0.1 }), 1).conflict.code, 'bracket-evidence-conflict');
});

test('consistent bracket and play evidence prints no conflict', () => {
  for (const [target, speedLean, cedhOverlap] of [[3, 'faster', 0.2], [1, 'precon pace', 0], [5, 'precon pace', 0.11], [5, 'faster', 0.01]]) {
    const check = bracketCheck(bracketEvidenceFixture({ speedLean, cedhOverlap }), target);
    assert.equal(check.evidence.status, 'known');
    assert.equal(check.conflict, null);
    assert.equal(check.readout.rules, 'rules: compatible');
    assert.match(check.readout.play_evidence, new RegExp(`play evidence: ${speedLean}, cEDH overlap \\d+%`));
  }
});

test('missing speed or cEDH evidence is unknown, never compatible and never a conflict', () => {
  for (const input of [
    { speedLean: 'precon pace', cedhOverlap: null },
    { speedLean: null, cedhOverlap: 0 },
    { speedLean: 'unclear', cedhOverlap: 0 },
    { speedLean: 'faster', cedhOverlap: null },
  ]) {
    for (const target of [1, 2, 5]) {
      const check = bracketCheck(bracketEvidenceFixture(input), target);
      assert.equal(check.evidence.status, 'unknown');
      assert.equal(check.conflict, null);
      assert.equal(check.readout.play_evidence, 'play evidence: unknown');
    }
  }
});

test('a rule failure or unknown rule never becomes an evidence conflict', () => {
  for (const ruleStatus of ['flagged', 'unknown']) {
    const check = bracketCheck(bracketEvidenceFixture({ speedLean: 'precon pace', cedhOverlap: 0, ruleStatus }), 5);
    assert.notEqual(check.status, 'pass');
    assert.equal(check.conflict, null);
    assert.equal(check.evidence.status, 'known');
  }
});

test('a social avoidance preference ranks a flagged add lower without rejecting it', () => {
  const world = makeWorld();
  const policy = { massLandDenial: 'avoid' };
  // An empty-but-present tag file makes the zero-detection rule clear, so both
  // sides have known evidence; absent tags would stay unknown by design.
  const result = run(world, {
    candidates: ['Test MLD Fix', 'Test Ramp Fix'],
    socialPolicy: policy,
    tags: { tags: new Map(), updated_at: '2026-11-16T00:00:00.000Z' },
  });
  assert.equal(result.social_policy.state, 'set');
  assert.equal(result.proposals.length, 2);
  assert.equal(result.proposals[0].add.name, 'Test Ramp Fix');
  assert.equal(result.proposals[0].preferences.social.value, 1);
  assert.equal(result.proposals[1].add.name, 'Test MLD Fix');
  assert.equal(result.proposals[1].preferences.social.value, 0.5);
  assert.equal(result.proposals[1].constraints.social_policy.mode, 'ranking-only');
  assert.equal(result.rejected_by_reason['excluded-card'], undefined);
});

test('explicit policy exclusions remove candidates, and fixed/keep conflicts fail clearly', () => {
  const world = makeWorld();
  const excluded = run(world, { candidates: ['Test Ramp Fix'], socialPolicy: { excludedCards: ['Test Ramp Fix'] } });
  assert.equal(excluded.proposals.length, 0);
  assert.equal(excluded.rejected_by_reason['excluded-card'], 1);
  assert.equal(excluded.social_policy.excluded_cards[0], 'Test Ramp Fix');

  assert.throws(
    () => run(world, { candidates: ['Test Ramp Fix'], keep: ['test ramp fix'], socialPolicy: { excludedCards: ['Test Ramp Fix'] } }),
    (error) => error.code === 'social-exclusion-conflict' && /protected\/fixed/.test(error.message),
  );
});

test('legacy socialPreferences survive alongside a valid policy', () => {
  const world = makeWorld();
  const raw = 'They dislike land destruction, but I still want one extra turn.';
  const result = run(world, {
    candidates: ['Test Ramp Fix'],
    socialPolicy: { chainedExtraTurns: 'avoid' },
    socialPreferences: raw,
  });
  assert.equal(result.social_policy.legacy_parsed, false);
  assert.deepEqual(result.social_policy.legacy_notes, [raw]);
  assert.equal(result.social_policy.chained_extra_turns, 'avoid');
});

test('unknown combo evidence and pool modes stay visible and distinct', () => {
  const world = makeWorld();
  const unknown = run(world, { candidates: ['Test Ramp Fix'], socialPolicy: { comboTolerance: 'avoid' } });
  assert.equal(unknown.social_policy.evidence.known, false);
  assert.ok(unknown.social_policy.evidence.unknown_areas.includes('combo_tolerance'));
  assert.equal(unknown.coverage.pool.mode, 'not-requested');

  const any = run(world, { candidates: ['Test Ramp Fix'], poolMode: 'any' });
  assert.equal(any.coverage.pool.mode, 'any');
  assert.equal(any.coverage.pool.requested, false);
  assert.throws(() => run(world, { candidates: ['Test Ramp Fix'], poolMode: 'csv' }), /needs a resolved collection pool/);
  assert.throws(() => run(world, { candidates: ['Test Ramp Fix'], pool: poolFor(world.deck), poolMode: 'any' }), /pool mode "csv"/);
});

test('neutral social policy leaves existing ranking and output unchanged', () => {
  const world = makeWorld();
  const result = run(world, { candidates: ['Test Ramp Fix', 'Test Fun Fix'] });
  assert.equal(result.social_policy.state, 'neutral');
  assert.equal(result.proposals[0].preferences.social.known, false);
  assert.equal(result.proposals[0].preferences.social.value, null);
});

test('consistency reads real mana-check short and probability fields', () => {
  const world = makeWorld({ landName: 'Wastes' });
  const result = run(world, { candidates: ['Test Ramp Fix'] });
  assert.equal(result.proposals.length, 1);
  const components = result.proposals[0].preferences.consistency.components;
  assert.ok(components.short >= 1);
  assert.equal(components.unknown, 0);
});

test('a failed curve floor names the top contributors and the single-size cuts that meet it', () => {
  const world = makeWorld({ ramp: 0 });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 5 });
  const curve = result.curve;
  assert.equal(curve.status, 'fail');
  assert.ok(curve.average > curve.floor);
  assert.ok(curve.contributors.length > 0);
  const top = curve.contributors[0];
  assert.match(top.name, /^Filler /);
  assert.equal(top.mana_value, 5);
  assert.ok(Math.abs(top.effect - (5 - curve.average) / (curve.nonland_cards - 1)) < 1e-9);
  assert.ok(Math.abs(top.after - (curve.average - top.effect)) < 1e-9);
  assert.deepEqual(curve.cuts, [{ mana_value: 5, count: 13 }]);
});

test('a passing curve floor adds no curve contributors or cuts', () => {
  const world = makeWorld();
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 5 });
  assert.equal(result.curve.status, 'pass');
  assert.deepEqual(result.curve.contributors, []);
  assert.deepEqual(result.curve.cuts, []);
});

test('an unknown card keeps the curve average unknown, never a pass', () => {
  const world = makeWorld();
  const lines = [
    'Commander', '1 Test Commander', 'Deck',
    ...world.deck.main.map((entry) => `${entry.quantity} ${entry.card.name}`),
    '1 Mystery Card',
  ];
  const deck = resolveDeck(parseDeckText(lines.join('\n')), world.cards);
  const result = buildCutSuggestions({ deck, cards: world.cards, review: world.review, limit: 5 });
  assert.equal(result.curve.status, 'unknown');
  assert.deepEqual(result.curve.unknown_names, ['Mystery Card']);
  assert.deepEqual(result.curve.contributors, []);
  assert.deepEqual(result.curve.cuts, []);

  const noManaValue = makeWorld();
  noManaValue.cards.find((card) => card.name === 'Filler 0').cmc = undefined;
  const missing = buildCutSuggestions({ deck: noManaValue.deck, cards: noManaValue.cards, review: noManaValue.review, limit: 5 });
  assert.equal(missing.curve.status, 'unknown');
  assert.equal(missing.curve.unknown_mana_values, 1);
  assert.deepEqual(missing.curve.cuts, []);
});

test('cut ranking uses popularity and reference inclusion, and an unknown strength earns no credit', () => {
  const world = makeWorld({ ramp: 14 });
  world.cards.find((card) => card.name === 'Test Commander').type_line = 'Legendary Creature — Spirit';
  for (const card of world.cards) card.edhrec_rank = 1;
  const low = world.cards.find((card) => card.name === 'Filler 5');
  low.edhrec_rank = 999999;
  const refs = {
    decks: Array.from({ length: 20 }, (_, index) => ({
      commanders: ['Test Commander'],
      source: 'test refs',
      cards: index === 0 ? [{ name: 'Filler 5' }] : [],
    })),
  };
  const ranked = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, refs, limit: 1 });
  assert.equal(ranked.cuts[0].name, 'Filler 5');
  assert.match(ranked.cuts[0].reason, /low strength \(popularity 0\.01, in 1\/20 reference decks\)/);
  assert.equal(ranked.cuts[0].strength.reference_decks, 20);

  const unknownWorld = makeWorld({ ramp: 14 });
  const unknown = buildCutSuggestions({ deck: unknownWorld.deck, cards: unknownWorld.cards, review: unknownWorld.review, limit: 1 });
  assert.equal(unknown.cuts[0].strength.known, false);
  assert.match(unknown.cuts[0].reason, /strength unknown/);
});

test('a cut reason names theme, strength and role in one line', () => {
  const world = makeWorld({ ramp: 14 });
  world.cards.find((card) => card.name === 'Test Commander').type_line = 'Legendary Creature — Spirit';
  for (const card of world.cards) card.edhrec_rank = 1;
  world.cards.find((card) => card.name === 'Filler 5').edhrec_rank = 999999;
  const refs = {
    decks: Array.from({ length: 20 }, (_, index) => ({
      commanders: ['Test Commander'],
      source: 'test refs',
      cards: index === 0 ? [{ name: 'Filler 5' }] : [],
    })),
  };
  const theme = themeFor(world, { producers: world.main.filter((name) => name !== 'Filler 5') });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, refs, limit: 1 });
  assert.equal(result.cuts[0].name, 'Filler 5');
  assert.equal(result.cuts[0].reason, 'off-theme, low strength (popularity 0.01, in 1/20 reference decks), no counted role');
});

test('cut ranking puts the worst theme fit first, then a no-role card before a role card', () => {
  const world = makeWorld({ ramp: 14 });
  const theme = themeFor(world, { producers: ['Filler 0'], wincons: ['Filler 1'] });
  const themed = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 10 });
  assert.ok(themed.cuts.every((cut) => cut.theme.value === 0));
  assert.match(themed.cuts[0].reason, /off-theme/);
  assert.ok(!themed.cuts.some((cut) => ['Filler 0', 'Filler 1'].includes(cut.name)));

  const rolesWorld = makeWorld({ ramp: 14 });
  rolesWorld.cards.find((card) => card.name === 'Test Commander').type_line = 'Legendary Creature — Spirit';
  const roles = buildCutSuggestions({ deck: rolesWorld.deck, cards: rolesWorld.cards, review: rolesWorld.review, limit: 43 });
  const firstRole = roles.cuts.findIndex((cut) => cut.roles.length > 0);
  assert.ok(firstRole > 0);
  assert.ok(roles.cuts.slice(0, firstRole).every((cut) => cut.roles.length === 0));
  assert.ok(roles.cuts.slice(firstRole).every((cut) => cut.roles.length > 0));
});

test('a cut matching the plan theme pattern but not listed is on-theme, not off-theme', () => {
  const world = makeWorld({ ramp: 14 });
  const card = world.cards.find((entry) => entry.name === 'Filler 4');
  card.oracle_text = 'Landfall — Whenever a land enters, put a +1/+1 counter on this creature.';
  const theme = themeFor(world, { producers: ['Filler 0'] }, 'landfall');
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 100 });
  const cut = result.cuts.find((entry) => entry.name === 'Filler 4');
  assert.ok(cut);
  assert.equal(cut.theme.known, true);
  assert.equal(cut.theme.value, 1);
  assert.match(cut.reason, /on-theme theme payoffs/, 'the playbook seed rule flags the unlisted card');
  assert.doesNotMatch(cut.reason, /off-theme/);
});

test('a symbol theme like +1/+1 counters matches across line spacing', () => {
  const world = makeWorld({ ramp: 14 });
  const card = world.cards.find((entry) => entry.name === 'Filler 4');
  card.oracle_text = 'When this creature enters, put two +1/+1\ncounters on target creature.';
  const theme = themeFor(world, { producers: ['Filler 0'] }, 'counters');
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 100 });
  assert.equal(result.cuts.find((entry) => entry.name === 'Filler 4')?.theme.value, 1);
});

test('a cut matching the plan theme type but not listed is on-theme, not off-theme', () => {
  const world = makeWorld({ ramp: 14 });
  const card = world.cards.find((entry) => entry.name === 'Filler 4');
  card.type_line = 'Creature — Elf Druid';
  const theme = themeFor(world, {}, 'type:Elf');
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 100 });
  const cut = result.cuts.find((entry) => entry.name === 'Filler 4');
  assert.ok(cut);
  assert.equal(cut.theme.value, 1);
  assert.match(cut.reason, /on-theme theme enablers/, 'the type playbook seed rule counts the plain Elf as an enabler');
  assert.doesNotMatch(cut.reason, /off-theme/);
});

test('theme unknown ranks after known off-theme cuts', () => {
  const world = makeWorld({ ramp: 14 });
  world.cards.find((entry) => entry.name === 'Filler 4').oracle_text = undefined;
  const theme = themeFor(world, { producers: ['Filler 0'] }, 'landfall');
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 100 });
  const firstUnknown = result.cuts.findIndex((cut) => !cut.theme.known);
  assert.ok(firstUnknown > 0);
  assert.ok(result.cuts.slice(0, firstUnknown).every((cut) => cut.theme.known && cut.theme.value === 0));
  assert.equal(result.cuts[firstUnknown].name, 'Filler 4');
  assert.match(result.cuts[firstUnknown].reason, /theme unknown .*could not be checked/);
});

test('cuts with no plan say theme unknown', () => {
  const world = makeWorld({ ramp: 14 });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 1 });
  assert.equal(result.cuts[0].theme.known, false);
  assert.match(result.cuts[0].reason, /theme unknown \(no plan or reviewed hook evidence\)/);
});

test('the plan ratio line says pass or fail', () => {
  assert.equal(planRatioLine({ theme: 'test', ratio: 1.5, ratio_status: 'ok' }), 'Theme plan ratio (test): 1.50 pass; aim for about 1.5.');
  assert.equal(planRatioLine({ theme: 'test', ratio: 2.5, ratio_status: 'check' }), 'Theme plan ratio (test): 2.50 fail; aim for about 1.5.');
  assert.equal(planRatioLine({ theme: 'test', ratio: null, ratio_status: 'unknown' }), 'Theme plan ratio (test): unknown (no payoffs); aim for about 1.5.');
  const world = makeWorld({ ramp: 14 });
  const theme = themeFor(world, { producers: ['Filler 0', 'Filler 1', 'Filler 2'], payoffs: ['Filler 3', 'Filler 4'] });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, limit: 1 });
  assert.equal(result.plan.ratio_status, 'ok');
  assert.match(planRatioLine(result.plan), /pass/);
});

test('the plan ratio line names each playbook and says seed for unreviewed counts', () => {
  const playbooks = [
    { id: 'tokens', ratio: 3, ratio_status: 'check' },
    { id: 'type:Elf', ratio: 1, ratio_status: 'ok' },
  ];
  assert.equal(
    planRatioLine({ theme: 'tokens + type:Elf', state: 'seed', ratio: null, ratio_status: 'check', playbooks }),
    'Theme plan ratio (tokens + type:Elf; seed counts, not reviewed): tokens 3.00 seed, type:Elf 1.00 seed; aim for about 1.5.',
  );
  assert.equal(
    planRatioLine({ theme: 'tokens + type:Elf', state: 'reviewed', ratio: null, ratio_status: 'check', playbooks }),
    'Theme plan ratio (tokens + type:Elf): tokens 3.00 fail, type:Elf 1.00 pass; aim for about 1.5.',
  );
  assert.equal(
    planRatioLine({ theme: 'test', state: 'seed', ratio: 3, ratio_status: 'check' }),
    'Theme plan ratio (test; seed counts, not reviewed): 3.00 seed; aim for about 1.5.',
  );
});

test('floor protection is cumulative across the ranked cuts', () => {
  const world = makeWorld({ ramp: 12 });
  world.cards.find((card) => card.name === 'Test Commander').type_line = 'Legendary Creature — Spirit';
  // Keep the walk focused on ramp: the other role cards are legal no-role cuts here.
  for (const card of world.cards) {
    if (/^(Draw|Removal|Wipe) /.test(card.name)) world.review.cards[card.name] = [];
  }
  // 50 no-role cards rank first; the next two are Ramp 0 and Ramp 1.
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 53 });
  const rampCuts = result.cuts.filter((cut) => cut.roles.includes('ramp'));
  assert.equal(rampCuts.length, 2);
  assert.deepEqual(rampCuts.map((cut) => cut.name), ['Ramp 0', 'Ramp 1']);
  // Every later ramp card is protected too (12 ramp, floor 10), and the walk keeps
  // going past them so the list still fills up to the limit when it can.
  assert.equal(result.protected_count, 10);
  assert.equal(result.cuts.length, Math.min(53, result.total_candidates - result.protected_count));
  assert.equal(result.protection.floors.ramp.count, 10);
});

test('a deck at the land floor never lists a nonbasic land, with or without a review', () => {
  const world = makeWorld({ ramp: 11 });
  const land = {
    oracle_id: 'oracle-Test Nonbasic Land',
    name: 'Test Nonbasic Land',
    mana_cost: null,
    cmc: 0,
    type_line: 'Land',
    oracle_text: '',
    produced_mana: ['W'],
    color_identity: ['W'],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '1.00' },
  };
  world.cards.push(land);
  const index = world.deck.main.findIndex((entry) => entry.card.name === 'Plains');
  const main = world.deck.main.map((entry, position) => position === index
    ? { ...entry, inputName: land.name, raw: land.name, card: land }
    : entry);
  const deck = { ...world.deck, main, entries: [...world.deck.commanders, ...main] };
  const result = buildCutSuggestions({ deck, cards: world.cards, review: null, limit: 100 });
  assert.equal(result.protection.floors.lands.floor, 37);
  assert.equal(result.protection.floors.lands.count, 37);
  assert.ok(!result.cuts.some((cut) => cut.name === land.name));
  assert.ok(result.protected_count >= 1);
});

test('a signed review protects every card whose cut would drop a floor', () => {
  const world = makeWorld({ ramp: 11 });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 100 });
  assert.equal(result.protection.status, 'reviewed');
  assert.equal(result.protected_count, 10 + 11 + 6 + 2);
  const names = new Set(result.cuts.map((cut) => cut.name));
  // One ramp cut leaves exactly the floor of 10; every later ramp cut would drop it.
  assert.equal(result.cuts.filter((cut) => cut.roles.includes('ramp')).length, 1);
  for (const name of world.main) {
    if (/^(Draw|Removal|Wipe) /.test(name)) assert.ok(!names.has(name), `${name} would drop a reviewed floor`);
  }
  const analysis = analyzeDeck(world.deck, { review: world.review });
  for (const role of ['ramp', 'draw', 'removal', 'wipes']) {
    const expected = role === 'ramp' ? analysis.role_counts[role].count - 1 : analysis.role_counts[role].count;
    assert.equal(result.protection.floors[role].count, expected, role);
  }
});

test('the low-curve ramp exception moves the protected line from 10 to 9', () => {
  const world = makeWorld({ ramp: 10 });
  for (const card of world.cards) {
    if (card.name.startsWith('Filler ')) {
      card.cmc = 1;
      card.mana_cost = '{1}';
    }
  }
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 100 });
  assert.equal(result.protection.floors.ramp.floor, 9);
  assert.equal(result.protection.floors.lands.floor, 36);
  assert.equal(result.protection.floors.ramp.count, 9);
  assert.equal(result.protected_count, 11 + 6 + 2 + 9);
  assert.ok(result.cuts.some((cut) => cut.name === 'Ramp 0'));
});

test('without a complete review the floors are unknown protection and cuts are still ranked', () => {
  const world = makeWorld({ ramp: 10 });
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: null, limit: 10 });
  assert.equal(result.cuts.length, 10);
  assert.equal(result.protection.status, 'unknown');
  assert.equal(result.protection.reviewed, false);
  assert.match(result.protection.reason, /no role review/);
  assert.equal(result.protected_count, 0);
  assert.ok(result.cuts.every((cut) => cut.role_source === 'seed'));
  assert.ok(result.cuts.every((cut) => !/reviewed floor/.test(cut.reason)));
});

test('buys rank a cheap failing floor role above a stronger no-role card', () => {
  const world = makeWorld();
  const cheap = world.cards.find((card) => card.name === 'Test Ramp Fix');
  cheap.prices.usd = '0.10';
  cheap.edhrec_rank = 900000;
  const strong = world.cards.find((card) => card.name === 'Test Strength Fix');
  strong.prices.usd = '0.25';
  strong.edhrec_rank = 1;
  world.review.cards['Test Strength Fix'] = [];
  const pool = collectionFor(world.cards, ['Test Owned Fix']);
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool, limit: 50 });
  assert.equal(result.valid, true);
  assert.equal(result.writes, false);
  assert.equal(result.role_basis, 'reviewed');
  const names = result.buys.map((buy) => buy.name);
  assert.ok(!names.includes('Test Owned Fix'), 'an owned card never appears in buys');
  assert.ok(!names.includes('Test No Price Fix'), 'an unknown price is never ranked');
  assert.ok(result.unknown_price.some((entry) => entry.name === 'Test No Price Fix'));
  const cheapIndex = names.indexOf('Test Ramp Fix');
  const strongIndex = names.indexOf('Test Strength Fix');
  assert.ok(cheapIndex >= 0 && strongIndex >= 0);
  assert.ok(cheapIndex < strongIndex, 'the cheap floor role ranks above the stronger no-role card');
  assert.equal(result.buys[cheapIndex].floor_gain, 1);
  assert.equal(result.buys[strongIndex].floor_gain, 0);
  assert.match(result.buys[cheapIndex].reason, /^adds ramp \(ramp 9\/10\), /);
  assert.match(result.buys[cheapIndex].reason, /\$0\.10/);
});

test('buys report seed role counts as unreviewed when no signed review exists', () => {
  const world = makeWorld();
  const pool = collectionFor(world.cards, []);
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: null, pool, limit: 1 });
  assert.equal(result.role_basis, 'seed');
  assert.equal(result.buys.length, 1);
  assert.equal(result.buys[0].role_source, 'seed');
  assert.match(result.limits.join(' '), /seed counts are provisional/);
});

test('buys rank plan fit before strength and price when floor gain ties', () => {
  const world = makeWorld();
  const onPlan = world.cards.find((card) => card.name === 'Test Theme Fix');
  const cheap = world.cards.find((card) => card.name === 'Test Ramp Fix');
  onPlan.prices.usd = '9.00';
  onPlan.edhrec_rank = null;
  cheap.prices.usd = '0.03';
  cheap.edhrec_rank = 1;
  const theme = themeFor(world, { producers: ['Test Theme Fix'] });
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, pool: collectionFor(world.cards, []), limit: 50 });
  const names = result.buys.map((entry) => entry.name);
  assert.ok(names.indexOf(onPlan.name) < names.indexOf(cheap.name));
  const buy = result.buys.find((entry) => entry.name === onPlan.name);
  assert.match(buy.reason, /on-theme.*strength unknown.*\$9\.00/);
  assert.equal(buy.strength.value, null);
  assert.equal('strength_per_dollar' in buy, false);
});

test('buys rank equal strength by value per dollar; unknown price is not a value claim', () => {
  const world = makeWorld();
  const cheap = world.cards.find((card) => card.name === 'Test Strength Fix');
  cheap.prices.usd = '0.27';
  cheap.edhrec_rank = 1;
  world.review.cards['Test Strength Fix'] = [];
  const expensive = world.cards.find((card) => card.name === 'Test Expensive Fix');
  expensive.prices.usd = '52.00';
  expensive.edhrec_rank = 1;
  world.review.cards['Test Expensive Fix'] = [];
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool: collectionFor(world.cards, []), limit: 50 });
  const cheapBuy = result.buys.find((entry) => entry.name === 'Test Strength Fix');
  const expensiveBuy = result.buys.find((entry) => entry.name === 'Test Expensive Fix');
  assert.ok(cheapBuy && expensiveBuy);
  assert.equal(cheapBuy.value_per_dollar.known, true);
  assert.equal(expensiveBuy.value_per_dollar.known, true);
  assert.ok(cheapBuy.value_per_dollar.value > expensiveBuy.value_per_dollar.value);
  assert.ok(cheapBuy.rank < expensiveBuy.rank, 'the cheap equal-strength buy ranks above the $52 buy');
  assert.match(expensiveBuy.reason, /value per dollar \d+\.\d+ \(strength \d+\.\d+ \/ \$52\.00\)/);
  const unknown = result.unknown_price.find((entry) => entry.name === 'Test No Price Fix');
  assert.equal(unknown.value_per_dollar.known, false);
  assert.equal(unknown.value_per_dollar.value, null);
  // The fixture has no popularity rank, so its value is unknown for strength as
  // well; make strength known and the price the only missing input.
  const noPrice = world.cards.find((card) => card.name === 'Test No Price Fix');
  noPrice.edhrec_rank = 1;
  const pricedUnknown = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool: collectionFor(world.cards, []), limit: 50 });
  const unknownWithStrength = pricedUnknown.unknown_price.find((entry) => entry.name === 'Test No Price Fix');
  assert.equal(unknownWithStrength.value_per_dollar.known, false);
  assert.equal(unknownWithStrength.value_per_dollar.value, null);
  assert.match(unknownWithStrength.reason, /value per dollar unknown \(price unknown\)/);
});

test('buys report the nonland average before → after and flag a buy over the 3.52 floor', () => {
  const world = makeWorld({ ramp: 10 });
  for (let index = 0; index < 10; index += 1) {
    const filler = world.cards.find((card) => card.name === `Filler ${index}`);
    filler.cmc = 7;
    filler.mana_cost = '{6}{W}';
  }
  const risky = {
    oracle_id: 'oracle-Test Curve Risk Fix',
    name: 'Test Curve Risk Fix',
    mana_cost: '{8}',
    cmc: 9,
    type_line: 'Artifact',
    oracle_text: '',
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '11.00' },
    edhrec_rank: 1,
  };
  world.cards.push(risky);
  world.review.cards['Test Curve Risk Fix'] = [];
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool: collectionFor(world.cards, []), limit: 50 });
  const buy = result.buys.find((entry) => entry.name === 'Test Curve Risk Fix');
  assert.ok(buy);
  assert.equal(buy.curve.known, true);
  assert.ok(Math.abs(buy.curve.before - 220 / 63) < 1e-12);
  assert.ok(buy.curve.after > 3.52);
  assert.equal(buy.floor_risk, true);
  assert.equal(buy.curve.crossed_floor, true);
  assert.match(buy.reason, /nonland average MV 3\.49 → 3\.58 \(over floor 3\.52, floor risk\)/);

  const safe = result.buys.find((entry) => entry.name === 'Test Ramp Fix');
  assert.equal(safe.floor_risk, false);
  assert.ok(safe.curve.after < safe.curve.before);
  assert.match(safe.reason, /nonland average MV 3\.49 → 3\.45 \(within floor 3\.52\)/);
});

test('a low-MV buy on an already-over-floor deck lowers the average without floor risk', () => {
  const world = makeWorld();
  for (let index = 0; index < 20; index += 1) {
    const filler = world.cards.find((card) => card.name === `Filler ${index}`);
    filler.cmc = 7;
    filler.mana_cost = '{6}{W}';
  }
  world.cards.push({
    oracle_id: 'oracle-Test Overfloor Push',
    name: 'Test Overfloor Push',
    mana_cost: '{8}',
    cmc: 9,
    type_line: 'Artifact',
    oracle_text: '',
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '11.00' },
    edhrec_rank: 1,
  });
  world.review.cards['Test Overfloor Push'] = [];
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool: collectionFor(world.cards, []), limit: 50 });
  const low = result.buys.find((entry) => entry.name === 'Test Ramp Fix');
  assert.ok(low.curve.before > 3.52);
  assert.ok(low.curve.delta < 0);
  assert.equal(low.curve.status, 'fail');
  assert.equal(low.curve.crossed_floor, false);
  assert.equal(low.floor_risk, false);
  assert.match(low.reason, /still over floor 3\.52; lowers the average/);

  const high = result.buys.find((entry) => entry.name === 'Test Overfloor Push');
  assert.ok(high.curve.before > 3.52);
  assert.ok(high.curve.delta > 0);
  assert.equal(high.curve.status, 'fail');
  assert.equal(high.floor_risk, true);
  assert.match(high.reason, /over floor 3\.52, floor risk/);
});

// #1023: the creature-type-only warning is gone; a type playbook's seed rule counts a changeling as that type.
test('buys count a changeling and a printed Dragon as on-theme for the type:Dragon playbook', () => {
  const world = makeWorld();
  const base = {
    mana_cost: '{2}',
    cmc: 3,
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '1.00' },
    edhrec_rank: 5000,
  };
  world.cards.push({
    ...base,
    oracle_id: 'oracle-Test Changeling',
    name: 'Test Changeling',
    type_line: 'Creature — Shapeshifter',
    oracle_text: 'Changeling (This card is every creature type.)',
  });
  world.review.cards['Test Changeling'] = [];
  world.cards.push({
    ...base,
    oracle_id: 'oracle-Test Dragon',
    name: 'Test Dragon',
    type_line: 'Creature — Dragon',
    oracle_text: 'Flying.',
  });
  world.review.cards['Test Dragon'] = [];
  const theme = themeFor(world, {}, 'type:Dragon');
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, theme, pool: collectionFor(world.cards, []), limit: 50 });
  const changeling = result.buys.find((entry) => entry.name === 'Test Changeling');
  assert.equal(changeling.theme.value, 1);
  assert.match(changeling.reason, /on-theme/);
  const dragon = result.buys.find((entry) => entry.name === 'Test Dragon');
  assert.equal(dragon.theme.value, 1);
  assert.match(dragon.reason, /on-theme/);
});

test('buys return none, never a filler card, when every eligible card is owned', () => {
  const world = makeWorld();
  const owned = world.cards.filter((card) => card.name !== 'Plains').map((card) => card.name);
  const result = buildBuySuggestions({ deck: world.deck, cards: world.cards, review: world.review, pool: collectionFor(world.cards, owned), limit: 50 });
  assert.deepEqual(result.buys, []);
  assert.deepEqual(result.unknown_price, []);
  assert.equal(result.total_candidates, 0);
  assert.match(result.no_valid_reason, /No eligible upgrade/);
});

function passingWorld() {
  return makeWorld({ ramp: 11 });
}

function artifactCommander(world) {
  world.deck.commanders[0].card.oracle_text = 'Flying\nWhenever you cast an artifact spell, draw a card.';
  return world;
}

function setWorldRanks(world, deckRank, cardRanks = {}) {
  const deckNames = new Set([...world.deck.commanders, ...world.deck.main].map((entry) => entry.card.name));
  for (const card of world.cards) {
    if (deckNames.has(card.name)) card.edhrec_rank = deckRank;
    else delete card.edhrec_rank;
  }
  for (const [name, rank] of Object.entries(cardRanks)) {
    const card = world.cards.find((entry) => entry.name === name);
    if (!card) throw new Error(`missing fixture card ${name}`);
    if (rank == null) delete card.edhrec_rank;
    else card.edhrec_rank = rank;
  }
}

function addFixtureCard(world, name, facts = {}, roles = []) {
  const card = {
    oracle_id: `oracle-${name}`,
    name,
    mana_cost: '{1}',
    cmc: 1,
    type_line: 'Artifact',
    oracle_text: '',
    produced_mana: null,
    color_identity: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '1.00' },
    ...facts,
  };
  world.cards.push(card);
  world.review.cards[name] = roles;
  return card;
}

test('#1807 floors pass with only cheap less-played automatic candidates: no offer and the new reason', () => {
  const world = passingWorld();
  setWorldRanks(world, 100);
  addFixtureCard(world, 'Cheap Unplayed Human', {
    type_line: 'Creature — Human', prices: { usd: '0.01' }, edhrec_rank: 50000,
  });
  const result = run(world);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.no_valid_reason, 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.');
  assert.ok((result.rejected_by_reason['no-supported-benefit'] ?? 0) >= 1);
});

test('#1807 cheap well-played artifact replaces an unrelated less-played card for an artifact commander', () => {
  const world = artifactCommander(passingWorld());
  setWorldRanks(world, 100, { 'Filler 0': 90000 });
  Object.assign(world.cards.find((card) => card.name === 'Filler 0'), { type_line: 'Enchantment — Aura', oracle_text: '' });
  addFixtureCard(world, 'Cheap Artifact Engine', {
    cmc: 1, mana_cost: '{1}', type_line: 'Artifact', prices: { usd: '0.05' }, edhrec_rank: 50,
  });
  const result = run(world);
  assert.ok(result.proposals.length >= 1, result.no_valid_reason);
  const proposal = result.proposals.find((entry) => entry.add.name === 'Cheap Artifact Engine');
  assert.ok(proposal, JSON.stringify(result.rejected_by_reason));
  assert.equal(proposal.cut.name, 'Filler 0');
  assert.match(proposal.rationale, /commander fit: add fits the commander/);
  assert.match(proposal.rationale, /play rate comparison/);
  assert.doesNotMatch(proposal.rationale, /efficiency/);
  assert.match(proposal.preferences.strength.note, /play rate, a popularity signal; actual strength unknown/);
});

test('#1807 keeping the deck is best when every candidate is less played than the cards in it', () => {
  const world = artifactCommander(passingWorld());
  setWorldRanks(world, 100);
  addFixtureCard(world, 'Cheap Less-Played Artifact', {
    type_line: 'Artifact', prices: { usd: '0.01' }, edhrec_rank: 90000,
  });
  const result = run(world);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.no_valid_reason, 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.');
});

test('#1807 an unknown play rate on the add or on the cut never supports an offer', () => {
  const unknownAdd = artifactCommander(passingWorld());
  setWorldRanks(unknownAdd, 100);
  addFixtureCard(unknownAdd, 'Unknown Rate Artifact', { type_line: 'Artifact', prices: { usd: '0.01' } });
  const addResult = run(unknownAdd);
  assert.equal(addResult.proposals.length, 0);
  assert.equal(addResult.no_valid_reason, 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.');
  assert.ok((addResult.rejected_by_reason['no-supported-benefit'] ?? 0) >= 1);

  const unknownCut = artifactCommander(passingWorld());
  for (const card of unknownCut.cards) delete card.edhrec_rank;
  addFixtureCard(unknownCut, 'Known Rate Artifact', { type_line: 'Artifact', prices: { usd: '0.01' }, edhrec_rank: 10 });
  const cutResult = run(unknownCut);
  assert.equal(cutResult.proposals.length, 0);
  assert.equal(cutResult.no_valid_reason, 'All measured floors pass, and no candidate showed a supported benefit over the cards already in the deck.');
  assert.ok((cutResult.rejected_by_reason['no-supported-benefit'] ?? 0) >= 1);
});

test('#1807 cut order breaks a tie by commander fit then lower play rate, not alphabetically, for every target', () => {
  const nullWorld = artifactCommander(passingWorld());
  setWorldRanks(nullWorld, 100, { 'Filler 0': 50, 'Filler 1': 50000 });
  for (const name of ['Filler 0', 'Filler 1']) {
    Object.assign(nullWorld.cards.find((card) => card.name === name), { type_line: 'Enchantment — Aura', oracle_text: '' });
  }
  addFixtureCard(nullWorld, 'High Rate Artifact', { type_line: 'Artifact', prices: { usd: '0.50' }, edhrec_rank: 10 });
  const nullResult = run(nullWorld);
  assert.ok(nullResult.proposals.length >= 1, nullResult.no_valid_reason);
  assert.equal(nullResult.proposals[0].cut.name, 'Filler 1');

  const roleWorld = makeWorld();
  setWorldRanks(roleWorld, 100, { 'Filler 0': 50, 'Filler 1': 50000, 'Test Ramp Fix': 10 });
  for (const name of ['Filler 0', 'Filler 1']) {
    Object.assign(roleWorld.cards.find((card) => card.name === name), { type_line: 'Enchantment — Aura', oracle_text: '' });
  }
  const roleResult = run(roleWorld);
  assert.ok(roleResult.proposals.length >= 1, roleResult.no_valid_reason);
  assert.equal(roleResult.target.key, 'role:ramp');
  assert.equal(roleResult.proposals[0].cut.name, 'Filler 1');
});

test('#1807 candidate caps 5, 20 and 60 give the same first offer', () => {
  const world = artifactCommander(passingWorld());
  setWorldRanks(world, 10000);
  addFixtureCard(world, 'Zzz Top Artifact', { type_line: 'Artifact', prices: { usd: '1.00' }, edhrec_rank: 1 });
  for (let index = 0; index < 65; index += 1) {
    addFixtureCard(world, `Cap Artifact ${String(index).padStart(2, '0')}`, {
      type_line: 'Artifact', prices: { usd: '0.01' }, edhrec_rank: 20000,
    });
  }
  const firstOffers = [5, 20, 60].map((maxCandidates) => {
    const result = run(world, { maxCandidates });
    assert.ok(result.proposals.length >= 1, result.no_valid_reason);
    return { add: result.proposals[0].add.name, cut: result.proposals[0].cut.name };
  });
  for (const offer of firstOffers) assert.deepEqual(offer, { add: 'Zzz Top Artifact', cut: 'Filler 0' });
});

test('#1807 alternatives sharing a cut are marked, and different-cut offers combine to a legal 100-card deck', () => {
  const world = artifactCommander(passingWorld());
  setWorldRanks(world, 10000);
  const keep = [
    'Plains', 'Vanilla Test',
    ...world.deck.main.filter((entry) => entry.card.name.startsWith('Filler ')).map((entry) => entry.card.name),
    ...world.deck.main.filter((entry) => /^(?:Draw|Removal|Wipe) /.test(entry.card.name) && entry.card.name !== 'Draw 0').map((entry) => entry.card.name),
  ];
  addFixtureCard(world, 'Test Artifact Draw A', { type_line: 'Artifact', prices: { usd: '1.00' }, edhrec_rank: 10 }, ['draw']);
  addFixtureCard(world, 'Test Artifact Draw B', { type_line: 'Artifact', prices: { usd: '1.00' }, edhrec_rank: 20 }, ['draw']);
  addFixtureCard(world, 'Test Artifact Plain C', { type_line: 'Artifact', prices: { usd: '1.00' }, edhrec_rank: 30 }, []);
  const result = run(world, { keep });
  assert.ok(result.proposals.length >= 3, JSON.stringify({ reason: result.no_valid_reason, rejected: result.rejected }));
  assert.deepEqual(result.joint, { state: 'not-checked', note: 'Offers are alternatives; no combination was analysed together.' });
  for (const proposal of result.proposals) {
    const expected = result.proposals
      .filter((other) => other.rank !== proposal.rank && other.cut.name === proposal.cut.name)
      .map((other) => other.rank);
    assert.deepEqual(proposal.alternative_to, expected);
  }
  const alternatives = result.proposals.filter((proposal) => proposal.alternative_to.length > 0);
  assert.ok(alternatives.length >= 2);
  const differentCut = result.proposals.flatMap((left, index) => result.proposals.slice(index + 1)
    .filter((right) => right.cut.name !== left.cut.name)
    .map((right) => [left, right]))[0];
  assert.ok(differentCut, 'fixture should yield two offers with different cuts');
  const [first, second] = differentCut;
  const applied = applySwaps(world.deck, [
    { out: first.cut.name, in: first.add.name },
    { out: second.cut.name, in: second.add.name },
  ], world.cards);
  assert.equal(applied.deck.main.reduce((total, entry) => total + entry.quantity, 0) + applied.deck.commanders.length, 100);
  const analysis = analyzeDeck(applied.deck, { review: world.review });
  assert.deepEqual(analysis.precon.metrics.filter((metric) => metric.status === 'fail').map((metric) => metric.key), []);
});

test('#1807 no land is an automatic add for a null target unless it is a spell land', () => {
  const world = artifactCommander(passingWorld());
  setWorldRanks(world, 10000);
  addFixtureCard(world, 'Very Well Played Artifact Land', {
    type_line: 'Artifact Land', oracle_text: '', prices: { usd: '0.01' }, edhrec_rank: 1,
  });
  addFixtureCard(world, 'Slightly Less Played Artifact', {
    type_line: 'Artifact', oracle_text: '', prices: { usd: '0.01' }, edhrec_rank: 100,
  });
  const result = run(world);
  assert.ok(result.proposals.some((proposal) => proposal.add.name === 'Slightly Less Played Artifact'), result.no_valid_reason);
  assert.equal(result.proposals.some((proposal) => proposal.add.name === 'Very Well Played Artifact Land'), false);
});

test('#1807 a user-named card on a passing deck is still evaluated as before, with unknown or poor benefit', () => {
  const world = passingWorld();
  setWorldRanks(world, 100);
  const unknown = run(world, { candidates: ['Test Strength Fix'] });
  assert.equal(unknown.proposals.length, 1);
  assert.equal(unknown.proposals[0].add.name, 'Test Strength Fix');
  assert.equal(unknown.proposals[0].preferences.strength.known, false);
  assert.equal(unknown.rejected_by_reason['no-supported-benefit'], undefined);
  const low = world.cards.find((card) => card.name === 'Test Strength Fix');
  low.edhrec_rank = 90000;
  const known = run(world, { candidates: ['Test Strength Fix'] });
  assert.equal(known.proposals.length, 1);
  assert.equal(known.proposals[0].add.name, 'Test Strength Fix');
  assert.match(known.proposals[0].rationale, /commander fit:/);
  assert.match(known.proposals[0].rationale, /play rate comparison/);
  assert.doesNotMatch(known.proposals[0].rationale, /efficiency/);
});

test('curve cut mode surfaces high-MV cards and reports the package average change', () => {
  const world = makeWorld();
  const result = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 5, curve: true });
  assert.equal(result.curve_mode, true);
  assert.equal(result.curve.mode, true);
  assert.equal(result.cuts.length, 5);
  assert.ok(result.cuts.every((cut) => cut.mana_value === 5));
  assert.ok(result.cuts.every((cut) => cut.name.startsWith('Filler ')));
  assert.ok(result.cuts.every((cut) => cut.curve.known && cut.curve.delta < 0));
  const pkg = result.curve.package;
  assert.equal(pkg.known, true);
  assert.equal(pkg.cut_count, 5);
  assert.equal(pkg.floor, 3.52);
  assert.ok(pkg.after < pkg.before);
  assert.ok(pkg.delta < 0);
  const plain = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 5 });
  assert.equal(plain.curve_mode, false);
  assert.equal(plain.curve.package, null);
});

function shippedLimitWorld(fillerCmc) {
  const world = makeWorld();
  const commander = world.deck.commanders[0].card;
  const previous = commander.name;
  commander.name = 'Kozilek, the Great Distortion';
  world.review.cards[commander.name] = world.review.cards[previous];
  delete world.review.cards[previous];
  for (const entry of world.deck.main) {
    if (entry.card.name.startsWith('Filler ')) {
      entry.card.cmc = fillerCmc;
      entry.card.mana_cost = `{${fillerCmc}}`;
    }
  }
  return world;
}

test('a deck above 3.52 but under its own commander limit gets no lower-curve need', () => {
  const limit = manaLimitFor(loadCommanderCards(), ['Kozilek, the Great Distortion']);
  const target = `≤ ${limit.toFixed(2)}`;
  const world = shippedLimitWorld(7);
  const analysis = analyzeDeck(world.deck, { review: world.review });
  assert.equal(analysis.manaLimit, limit);
  assert.ok(analysis.nonlandAverageMv > 3.52 && analysis.nonlandAverageMv <= analysis.manaLimit, String(analysis.nonlandAverageMv));
  const metric = analysis.precon.metrics.find((entry) => entry.key === 'nonlandAverageMv');
  assert.equal(metric.target, target);
  assert.equal(metric.status, 'pass');
  const targets = selectSuggestionTargets(analysis);
  assert.equal(targets.some((target) => target.key === 'static:nonlandAverageMv'), false, JSON.stringify(targets));
  const cuts = buildCutSuggestions({ deck: world.deck, cards: world.cards, review: world.review, limit: 5, curve: true });
  assert.equal(cuts.curve.floor, limit);

  const overWorld = shippedLimitWorld(8);
  const over = analyzeDeck(overWorld.deck, { review: overWorld.review });
  assert.ok(over.nonlandAverageMv > over.manaLimit, String(over.nonlandAverageMv));
  const overMetric = over.precon.metrics.find((entry) => entry.key === 'nonlandAverageMv');
  assert.equal(overMetric.target, target);
  assert.equal(overMetric.status, 'fail');
  const overTarget = selectSuggestionTargets(over).find((target) => target.key === 'static:nonlandAverageMv');
  assert.ok(overTarget);
  assert.equal(overTarget.floor, limit);
  assert.ok(Math.abs(overTarget.severity - (over.nonlandAverageMv - limit) / limit) < 1e-12);
});
