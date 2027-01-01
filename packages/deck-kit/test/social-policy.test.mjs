import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeDeck } from '../lib/analysis.mjs';
import {
  assessSocialPolicy,
  formatSocialFlagSection,
  loadReviewedSocialFlags,
  normalizeLegacySocialPreferences,
  normalizeSocialPolicy,
  SOCIAL_FLAGS,
  socialExclusionConflicts,
  socialFlagReport,
  socialPolicyEvidence,
  socialPolicyReport,
  tableNoGoCheck,
  validateReviewedSocialFlags,
} from '../lib/social-policy.mjs';
import { noGoCheck } from '../lib/suggestions.mjs';
import { makeDeck } from '../test-support/helpers.mjs';

function analysis({ mld = 0, extra = 0, mldRule = 'clear', extraRule = 'clear', warp = null, combos = null } = {}) {
  return {
    roles: { massLandDenial: { count: mld }, extraTurns: { count: extra } },
    bracket: {
      brackets: [{ rules: [
        { id: 'mass_land_denial', status: mldRule },
        { id: 'extra_turns', status: extraRule },
      ] }],
      warp_info: warp,
    },
    combos,
  };
}

function realCard(name, oracleId, type = 'Artifact', oracleText = '') {
  return {
    oracle_id: oracleId, name, layout: 'normal', mana_cost: '{2}', cmc: 2, type_line: type,
    oracle_text: oracleText, colors: [], color_identity: [], keywords: [], legalities: { commander: 'legal' },
    game_changer: false, prices: { usd: '1.00', usd_foil: null }, produced_mana: null,
    set: 'TST', released_at: '2020-01-01', faces: null,
  };
}

function realAnalysis(main, inputs) {
  const commander = realCard('Test Commander', 'commander-1', 'Legendary Creature — Human');
  const cards = [commander, ...main];
  return analyzeDeck(makeDeck(cards, { commanders: ['Test Commander'], main: main.map((card) => card.name) }), inputs);
}

function tagFile(entries) {
  return { tags: new Map(entries), updated_at: '2026-11-16T00:00:00.000Z' };
}

test('unset and empty policies are neutral and change no order', () => {
  for (const input of [undefined, null, {}, { massLandDenial: null, saltFlags: null, excludedCards: null }]) {
    const policy = normalizeSocialPolicy(input);
    assert.equal(policy.state, 'neutral');
    assert.deepEqual(policy.excludedCards, []);
    const score = assessSocialPolicy(analysis(), policy);
    assert.equal(score.known, false);
    assert.equal(score.value, null);
    assert.deepEqual(score.areas, []);
  }
});

test('strict validation rejects unknown fields, invalid enums and malformed lists', () => {
  assert.throws(() => normalizeSocialPolicy({ mld: 'avoid' }), /unknown field/);
  assert.throws(() => normalizeSocialPolicy({ massLandDenial: 'ban' }), /must be one of/);
  assert.throws(() => normalizeSocialPolicy({ saltFlags: [] }), /saltFlags must be a JSON object/);
  assert.throws(() => normalizeSocialPolicy({ saltFlags: { salt: 'avoid' } }), /unknown field/);
  assert.throws(() => normalizeSocialPolicy({ saltFlags: { stax: 'always' } }), /must be one of/);
  assert.throws(() => normalizeSocialPolicy({ excludedCards: 'Sol Ring' }), /list of non-empty/);
  assert.throws(() => normalizeSocialPolicy({ excludedCards: [''] }), /list of non-empty/);
  assert.throws(() => normalizeSocialPolicy([]), /must be a JSON object/);
});

test('legacy notes survive verbatim, including whitespace, and infer no flags', () => {
  const raw = '  friends dislike land destruction and long turns\n';
  assert.deepEqual(normalizeLegacySocialPreferences(raw), [raw]);
  assert.deepEqual(normalizeLegacySocialPreferences(['a', ' b ']), ['a', ' b ']);
  assert.throws(() => normalizeLegacySocialPreferences([1]), /string or a list of strings/);
  const policy = normalizeSocialPolicy({ massLandDenial: 'avoid' });
  const report = socialPolicyReport(policy, { legacyNotes: [raw] });
  assert.deepEqual(report.legacy_notes, [raw]);
  assert.equal(report.legacy_parsed, false);
  assert.equal(report.mass_land_denial, 'avoid');
  assert.equal(report.chained_extra_turns, 'neutral');
});

test('evidence-aware ranking uses known detection counts and leaves missing facts unknown', () => {
  const avoidMld = normalizeSocialPolicy({ massLandDenial: 'avoid' });
  const present = assessSocialPolicy(analysis({ mld: 1, mldRule: 'flagged' }), avoidMld);
  assert.equal(present.known, true);
  assert.equal(present.value, 0.5);
  assert.equal(present.areas.find((entry) => entry.area === 'mass_land_denial').score, 0.5);

  const absent = assessSocialPolicy(analysis({ mld: 0, mldRule: 'clear' }), avoidMld);
  assert.equal(absent.known, true);
  assert.equal(absent.value, 1);

  const unknown = assessSocialPolicy(analysis({ mld: 0, mldRule: 'unknown' }), avoidMld);
  assert.equal(unknown.known, false);
  assert.deepEqual(unknown.unknown_areas, ['mass_land_denial']);

  const extra = assessSocialPolicy(analysis({ extra: 2, extraRule: 'flagged' }), normalizeSocialPolicy({ chainedExtraTurns: 'avoid' }));
  assert.equal(extra.known, true);
  assert.equal(extra.areas.find((entry) => entry.area === 'chained_extra_turns').score, 1 / 3);

  const combosUnknown = assessSocialPolicy(analysis({ mld: 0, mldRule: 'clear' }), normalizeSocialPolicy({ comboTolerance: 'avoid' }), { combosKnown: false });
  assert.equal(combosUnknown.known, false);
  assert.ok(combosUnknown.unknown_areas.includes('combo_tolerance'));
  const combosKnown = assessSocialPolicy(
    analysis({ combos: { included: [], twoCardCombos: [] } }),
    normalizeSocialPolicy({ comboTolerance: 'avoid' }),
    { combosKnown: true },
  );
  assert.equal(combosKnown.known, true);
  assert.equal(combosKnown.value, 1);
});

test('tag-only evidence without a numeric count stays unknown, not a best avoid score', () => {
  const mld = realAnalysis(
    [realCard('Tagged Land Wipe', 'mld-tag')],
    { tags: tagFile([['mass-land-denial', new Set(['mld-tag'])]]) },
  );
  assert.equal(mld.roles.massLandDenial.count, 0);
  assert.equal(mld.bracket.brackets[0].rules.find((rule) => rule.id === 'mass_land_denial').status, 'flagged');
  const mldEvidence = socialPolicyEvidence(mld).massLandDenial;
  assert.equal(mldEvidence.count, null);
  assert.equal(mldEvidence.known, false);
  const mldScore = assessSocialPolicy(mld, normalizeSocialPolicy({ massLandDenial: 'avoid' }));
  assert.equal(mldScore.known, false);
  assert.deepEqual(mldScore.unknown_areas, ['mass_land_denial']);

  const extra = realAnalysis(
    [realCard('Tagged Extra Turn', 'extra-tag')],
    { tags: tagFile([['extra-turn', new Set(['extra-tag'])]]) },
  );
  assert.equal(extra.roles.extraTurns.count, 0);
  assert.equal(extra.bracket.brackets[0].rules.find((rule) => rule.id === 'extra_turns').status, 'unknown');
  assert.equal(noGoCheck(extra, ['extra-turns'], false).status, 'fail');
  const extraScore = assessSocialPolicy(extra, normalizeSocialPolicy({ chainedExtraTurns: 'avoid' }));
  assert.equal(extraScore.known, false);
  assert.deepEqual(extraScore.unknown_areas, ['chained_extra_turns']);
});

test('Forge-only land-denial and extra-turn evidence without a numeric count stays unknown', () => {
  const lists = {
    source: 'Forge res/lists', forge_build: 'test', game_changers: [],
    mass_land_denial: ['Forge Land Wipe'], extra_turns: ['Forge Extra Turn'],
    chained_extra_turns: [], combos: [],
  };
  const analysis = realAnalysis(
    [realCard('Forge Land Wipe', 'forge-mld'), realCard('Forge Extra Turn', 'forge-extra')],
    { forgeLists: lists },
  );
  assert.equal(analysis.roles.massLandDenial.count, 0);
  assert.equal(analysis.roles.extraTurns.count, 0);
  assert.equal(analysis.bracket.brackets[0].rules.find((rule) => rule.id === 'mass_land_denial').status, 'flagged');
  assert.equal(analysis.bracket.brackets[0].rules.find((rule) => rule.id === 'extra_turns').status, 'unknown');
  const mldScore = assessSocialPolicy(analysis, normalizeSocialPolicy({ massLandDenial: 'avoid' }));
  assert.equal(mldScore.known, false);
  assert.deepEqual(mldScore.unknown_areas, ['mass_land_denial']);
  assert.equal(noGoCheck(analysis, ['extra-turns'], false).status, 'fail');
  const extraScore = assessSocialPolicy(analysis, normalizeSocialPolicy({ chainedExtraTurns: 'avoid' }));
  assert.equal(extraScore.known, false);
  assert.deepEqual(extraScore.unknown_areas, ['chained_extra_turns']);
});

test('salt flags read only the existing tag groups; absent tag data stays unknown', () => {
  const policy = normalizeSocialPolicy({ saltFlags: { stax: 'avoid', freeInteraction: 'avoid' } });
  const missing = assessSocialPolicy(analysis(), policy);
  assert.equal(missing.known, false);
  assert.deepEqual(missing.unknown_areas.sort(), ['free_interaction', 'stax']);

  const tagged = assessSocialPolicy(analysis({ warp: { stax: { count: 1 }, free_interaction: { count: 0 } } }), policy);
  assert.equal(tagged.known, true);
  assert.equal(tagged.value, (0.5 + 1) / 2);
  assert.deepEqual(socialPolicyEvidence(analysis()).saltFlags.stax, {
    count: null, known: false, detail: 'no existing stax tag evidence',
  });
});

test('preference can rank up a feature while explicit exclusions stay separate', () => {
  const prefer = normalizeSocialPolicy({ massLandDenial: 'prefer' });
  const score = assessSocialPolicy(analysis({ mld: 1, mldRule: 'flagged' }), prefer);
  assert.equal(score.value, 0.5);
  assert.equal(score.note, 'Social preferences rank only; they never reject a card or deck.');
  assert.deepEqual(socialPolicyReport(prefer).excluded_cards, []);
  const exclusionsOnly = socialPolicyReport(normalizeSocialPolicy({ excludedCards: ['Sol Ring'] }));
  assert.equal(exclusionsOnly.state, 'set');
  assert.equal(exclusionsOnly.ranking, 'exclusions only; no ranking effect');
});

test('excluded card names match case-insensitively and report fixed/protected conflicts', () => {
  const policy = normalizeSocialPolicy({ excludedCards: ['Sol Ring', 'sol ring'] });
  assert.deepEqual(policy.excludedCards, ['Sol Ring']);
  assert.deepEqual(socialExclusionConflicts(policy, ['sol ring', 'Arcane Signet']), ['sol ring']);
  assert.deepEqual(socialExclusionConflicts(policy, ['Arcane Signet']), []);
});

test('land-sacrifice evidence is named and scored; missing text stays unknown', () => {
  const braids = realCard(
    'Braids, Cabal Minion', 'braids-435', 'Legendary Creature — Human Minion',
    "At the beginning of each player's upkeep, that player sacrifices an artifact, creature, or land of their choice.",
  );
  const analysis = realAnalysis([braids], { tags: tagFile([]) });
  const evidence = socialPolicyEvidence(analysis).massLandDenial;
  assert.equal(evidence.known, true);
  assert.equal(evidence.count, 1);
  assert.equal(evidence.land_interference.count, 1);
  assert.match(evidence.detail, /land sacrifice: Braids, Cabal Minion/);
  const score = assessSocialPolicy(analysis, normalizeSocialPolicy({ massLandDenial: 'avoid' }));
  assert.equal(score.known, true);
  assert.equal(score.areas.find((entry) => entry.area === 'mass_land_denial').score, 0.5);

  const winterOrb = realCard(
    'Winter Orb', '1dcbd583-3388-4b34-a7cd-131648aa6abd', 'Artifact',
    "As long as Winter Orb is untapped, players can't untap more than one land during their untap steps.",
  );
  const overlap = realAnalysis([winterOrb], { tags: tagFile([]) });
  assert.equal(overlap.roles.massLandDenial.count, 1);
  assert.equal(overlap.landInterference.count, 1);
  assert.equal(socialPolicyEvidence(overlap).massLandDenial.count, 1);

  const opaque = { ...realCard('Opaque Card', 'opaque-435', 'Sorcery'), oracle_text: undefined };
  const unknown = realAnalysis([opaque], { tags: null });
  const unknownEvidence = socialPolicyEvidence(unknown).massLandDenial;
  assert.equal(unknownEvidence.land_interference.known, false);
  assert.equal(unknownEvidence.known, false);
  assert.deepEqual(assessSocialPolicy(unknown, normalizeSocialPolicy({ massLandDenial: 'avoid' })).unknown_areas, ['mass_land_denial']);
});

function socialFlagDocument(rows = []) {
  return {
    schema_version: 1,
    rule_version: 'reviewed-social-flags-1',
    reviewer: 'test',
    date: '2026-11-18',
    source: 'test source',
    cards: rows,
  };
}

function flagRow(oracleId, flag, overrides = {}) {
  return {
    oracle_id: oracleId,
    flag,
    evidence: 'quoted evidence',
    source: 'public dated source',
    date: '2026-11-18',
    ...overrides,
  };
}

test('reviewed social flags validate the five approved flags and reject malformed rows', async () => {
  assert.deepEqual(SOCIAL_FLAGS, ['stax_lock', 'fast_combo', 'long_turn', 'mass_land_denial', 'theft']);
  const valid = socialFlagDocument([flagRow('one', 'stax_lock'), flagRow('one', 'long_turn'), flagRow('two', 'theft')]);
  assert.deepEqual(validateReviewedSocialFlags(valid), valid);
  const committed = loadReviewedSocialFlags();
  assert.ok(committed.cards.some((row) => row.flag === 'mass_land_denial'));
  assert.ok(committed.cards.some((row) => row.flag === 'fast_combo' && /Commander Spellbook/.test(row.source)));
  assert.ok(committed.cards.some((row) => row.flag === 'theft' && /Card rules text \(Scryfall Oracle data\)/.test(row.source)));

  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [flagRow('one', 'salt')] }), /unknown flag "salt"/);
  const withoutSource = flagRow('one', 'stax_lock');
  delete withoutSource.source;
  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [withoutSource] }), /missing source/);
  const withoutDate = flagRow('one', 'stax_lock');
  delete withoutDate.date;
  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [withoutDate] }), /missing date/);
  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [flagRow('one', 'stax_lock', { date: '2026-02-30' })] }), /real YYYY-MM-DD/);
  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [{ ...flagRow('one', 'stax_lock'), name: 'Extra' }] }), /unknown field name/);
  assert.throws(() => validateReviewedSocialFlags({ ...valid, cards: [flagRow('one', 'stax_lock'), flagRow('one', 'stax_lock')] }), /duplicates/);
  assert.throws(() => validateReviewedSocialFlags({ ...valid, source: '' }), /document source/);

  const dir = await mkdtemp(path.join(tmpdir(), 'social-flags-'));
  try {
    const file = path.join(dir, 'flags.json');
    await writeFile(file, JSON.stringify(valid));
    assert.deepEqual(loadReviewedSocialFlags(file), valid);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('social flags match by oracle id, print one line per flag and keep missing rows unknown', () => {
  const deck = {
    commanders: [],
    main: [
      { card: { name: 'Two Flags', oracle_id: 'two-flags' }, quantity: 2 },
      { card: { name: 'One Flag', oracle_id: 'one-flag' }, quantity: 1 },
      { card: { name: 'No Record', oracle_id: 'no-record' }, quantity: 1 },
      { card: { name: 'No Oracle Id' }, quantity: 1 },
    ],
  };
  const document = socialFlagDocument([
    flagRow('two-flags', 'stax_lock', { evidence: 'Tagger rule-of-law', source: 'Scryfall Tagger', date: '2026-11-16' }),
    flagRow('two-flags', 'long_turn', { evidence: 'Forge extra-turns', source: 'Forge res/lists', date: '2026-11-11' }),
    flagRow('one-flag', 'mass_land_denial'),
  ]);
  const report = socialFlagReport(deck, { document });
  assert.equal(report.status, 'flagged');
  assert.deepEqual(report.rows.map((row) => `${row.name}:${row.flag}:${row.quantity}`), [
    'Two Flags:stax_lock:2',
    'Two Flags:long_turn:2',
    'One Flag:mass_land_denial:1',
  ]);
  assert.equal(report.cards_checked, 3);
  assert.equal(report.cards_flagged, 2);
  assert.equal(report.cards_without_record, 1);
  const text = formatSocialFlagSection(report);
  assert.match(text, /Two Flags x2 \[stax_lock\]: Tagger rule-of-law; source: Scryfall Tagger; date: 2026-11-16/);
  assert.match(text, /Two Flags x2 \[long_turn\]: Forge extra-turns; source: Forge res\/lists; date: 2026-11-11/);
  assert.doesNotMatch(text, /No Record/);
  assert.match(text, /No stored record is proof of safety: 1 card\(s\)/);
  assert.match(text, /advisory only; no effect on legality, bracket, floors, ranking or eligibility/);
});

test('an old cache with no flag data still runs and never prints safety', () => {
  const deck = { commanders: [], main: [{ card: { name: 'Any Card', oracle_id: 'any' }, quantity: 1 }] };
  const missing = socialFlagReport(deck, { document: null });
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.known, false);
  assert.deepEqual(missing.rows, []);
  assert.match(formatSocialFlagSection(missing), /unknown .*missing record is not proof of safety/);

  const empty = socialFlagReport(deck, { document: socialFlagDocument() });
  assert.equal(empty.status, 'none-stored');
  assert.deepEqual(empty.rows, []);
  assert.match(formatSocialFlagSection(empty), /none stored for 1 card\(s\) \(no record is unknown, not safe\)/);

  const noDeck = socialFlagReport(null, { document: socialFlagDocument([flagRow('any', 'stax_lock')]) });
  assert.equal(noDeck.status, 'unknown');
  assert.match(formatSocialFlagSection(noDeck), /no per-card flag data/);
});

// #946: board wipes and theft are accepted table no-gos. A known match fails;
// an incomplete classification can never certify absence; no request means no check.
test('board-wipe and theft no-gos flag known matches and never certify absence', () => {
  const wipeAnalysis = {
    role_counts: {
      wipes: {
        count: 2,
        cards: [{ name: 'Wrath of God', quantity: 1 }, { name: 'Damnation', quantity: 1 }],
        source: 'seed',
        seed: 2,
        reviewed: null,
      },
    },
  };
  const wipe = tableNoGoCheck(wipeAnalysis, 'board-wipes');
  assert.equal(wipe.status, 'fail');
  assert.match(wipe.detail, /Wrath of God, Damnation/);
  const noWipesSeed = tableNoGoCheck({ role_counts: { wipes: { count: 0, cards: [], source: 'seed', seed: 0, reviewed: null } } }, 'board-wipes');
  assert.equal(noWipesSeed.status, 'unknown');
  assert.match(noWipesSeed.detail, /needs a complete role review/);
  const noWipesReviewed = tableNoGoCheck({ role_counts: { wipes: { count: 0, cards: [], source: 'reviewed', seed: 0, reviewed: 0 } } }, 'board-wipes');
  assert.equal(noWipesReviewed.status, 'pass');
  assert.equal(tableNoGoCheck({}, 'board-wipes').status, 'unknown');

  const theftDeck = { commanders: [], main: [{ card: { name: 'Insurrection', oracle_id: 'theft-1' }, quantity: 1 }] };
  const cleanDeck = { commanders: [], main: [{ card: { name: 'Sol Ring', oracle_id: 'ring-1' }, quantity: 1 }] };
  const document = socialFlagDocument([flagRow('theft-1', 'theft')]);
  const theft = tableNoGoCheck({}, 'theft', { socialFlags: socialFlagReport(theftDeck, { document }) });
  assert.equal(theft.status, 'fail');
  assert.match(theft.detail, /Insurrection/);
  const noTheft = tableNoGoCheck({}, 'theft', { socialFlags: socialFlagReport(cleanDeck, { document }) });
  assert.equal(noTheft.status, 'unknown');
  assert.match(noTheft.detail, /not certified/);
  assert.equal(tableNoGoCheck({}, 'theft').status, 'unknown');
});

test('the engine no-go check accepts both new values and checks only what was requested', () => {
  const analysis = {
    role_counts: { wipes: { count: 1, cards: [{ name: 'Wrath of God', quantity: 1 }], source: 'seed', seed: 1, reviewed: null } },
  };
  assert.equal(noGoCheck(analysis, [], false).status, 'not-requested');
  const wipes = noGoCheck(analysis, ['board-wipes'], false);
  assert.equal(wipes.status, 'fail');
  assert.equal(wipes.checks[0].label, 'board wipes');
  const theft = noGoCheck(analysis, ['theft'], false);
  assert.equal(theft.status, 'unknown');
  assert.match(theft.reason, /theft/i);
  assert.equal(noGoCheck({ ...analysis, role_counts: undefined }, ['board-wipes'], false).status, 'unknown');
});

// Main review round: the reviewed theft table must fail a real build/suggest
// analysis, which carries card rows rather than a socialFlags report.
test('a theft no-go fails on a real analysis holding a reviewed theft row', () => {
  const row = loadReviewedSocialFlags().cards.find((entry) => entry.flag === 'theft');
  assert.ok(row, 'committed theft row');
  const card = realCard('Reviewed Theft Card', row.oracle_id, 'Sorcery', 'Gain control of target creature until end of turn.');
  const analysis = realAnalysis([card], {});
  assert.ok(Array.isArray(analysis.card_rows), 'analysis carries card rows');
  const check = noGoCheck(analysis, ['theft'], false);
  assert.equal(check.status, 'fail', JSON.stringify(check));
  assert.match(check.reason, /theft/i);
  assert.match(check.checks[0].detail, /Reviewed Theft Card/);
});

test('a zero wipe count passes only on a complete review, never an incomplete one', () => {
  const incomplete = tableNoGoCheck({
    role_counts: { wipes: { count: 0, cards: [], source: 'seed', seed: 2, reviewed: 0 } },
  }, 'board-wipes');
  assert.equal(incomplete.status, 'unknown');
  assert.match(incomplete.detail, /needs a complete role review/);
  const complete = tableNoGoCheck({
    role_counts: { wipes: { count: 0, cards: [], source: 'reviewed', seed: 2, reviewed: 0 } },
  }, 'board-wipes');
  assert.equal(complete.status, 'pass');
});
