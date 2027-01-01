import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOracleTagData, expandOracleTags, ORACLE_TAG_SOURCE, WANTED_ORACLE_TAGS } from '../lib/data.mjs';
import { analyzeDeck, BLOOD_MOON_ORACLE_ID, bracketFit } from '../lib/analysis.mjs';
import { makeDeck } from '../test-support/helpers.mjs';

function syntheticCard(name, oracleId, { text = '', type = 'Artifact' } = {}) {
  return {
    oracle_id: oracleId,
    name,
    layout: 'normal',
    mana_cost: '{2}',
    cmc: 2,
    type_line: type,
    oracle_text: text,
    colors: [],
    color_identity: [],
    keywords: [],
    legalities: { commander: 'legal' },
    game_changer: false,
    prices: { usd: '1.00', usd_foil: null },
    produced_mana: null,
    set: 'TST',
    released_at: '2020-01-01',
    faces: null,
  };
}

function tagsFile(tags, updatedAt = '2026-11-10T10:00:00.000Z', unreviewedTutors = []) {
  return {
    source: ORACLE_TAG_SOURCE,
    updated_at: updatedAt,
    tags: new Map(Object.entries(tags).map(([slug, ids]) => [slug, new Set(ids)])),
    unreviewedTutors: new Set(unreviewedTutors),
  };
}

function reviewOf(cards) {
  return { reviewer: 'test', date: '2026-11-13', source_note: 'test fixture', cards };
}

function testCommander() {
  return syntheticCard('Test Commander', 'commander-1', { type: 'Legendary Creature — Human' });
}

function deckOf(main, extraCards = []) {
  const cards = [testCommander(), ...extraCards];
  return makeDeck(cards, { commanders: ['Test Commander'], main });
}

test('child tags expand recursively and a child cycle terminates', () => {
  const rows = [
    { id: 'a', slug: 'tutor', child_ids: ['b'], taggings: [{ oracle_id: 'o1' }] },
    { id: 'b', slug: 'tutor-child', child_ids: ['c'], taggings: [{ oracle_id: 'o2' }] },
    { id: 'c', slug: 'tutor-grandchild', child_ids: ['a'], taggings: [{ oracle_id: 'o1' }, { oracle_id: 'o3' }] },
  ];
  assert.deepEqual(expandOracleTags(rows, ['tutor']), { tutor: ['o1', 'o2', 'o3'] });
  assert.deepEqual(expandOracleTags(rows, ['extra-turn']), { 'extra-turn': [] });
});

test('slim tag file keeps only wanted slugs, sorted oracle ids and the bulk date', () => {
  const rows = [
    { id: 'a', slug: 'tutor', child_ids: [], taggings: [{ oracle_id: 'z' }, { oracle_id: 'a' }] },
    { id: 'b', slug: 'extra-turn', child_ids: [], taggings: [{ oracle_id: 'e' }] },
  ];
  const built = buildOracleTagData(rows, { updatedAt: '2026-11-10T00:00:00.000Z' });
  assert.equal(built.source, ORACLE_TAG_SOURCE);
  assert.equal(built.updated_at, '2026-11-10T00:00:00.000Z');
  assert.deepEqual(Object.keys(built.tags), WANTED_ORACLE_TAGS);
  assert.deepEqual(built.tags.tutor, ['a', 'z']);
  assert.deepEqual(built.tags['extra-turn'], ['e']);
  assert.deepEqual(built.tags['mass-land-denial'], []);
  assert.ok(JSON.stringify(built).length < 1024 * 1024);
});

test('a tagged mass-land-denial card flags brackets 1-4 even without a text seed', () => {
  const mld = syntheticCard('Tagged Land Wipe', 'mld-1');
  const analysis = analyzeDeck(deckOf(['Tagged Land Wipe'], [mld]), { tags: tagsFile({ 'mass-land-denial': ['mld-1'] }) });
  // 2026-12-14: mass land denial is also outside bracket 4; bracket 5 is unrestricted.
  for (const bracket of analysis.bracket.brackets.slice(0, 4)) {
    assert.equal(bracket.rules.find((rule) => rule.id === 'mass_land_denial').status, 'flagged');
  }
  assert.equal(analysis.bracket.brackets[4].rules.find((rule) => rule.id === 'mass_land_denial').status, 'unrestricted');
});

test('Blood Moon still counts as mass land denial when the tags do not include it', () => {
  const bloodMoon = syntheticCard('Blood Moon', BLOOD_MOON_ORACLE_ID);
  const untagged = analyzeDeck(deckOf(['Blood Moon'], [bloodMoon]), { tags: tagsFile({}) });
  assert.equal(untagged.bracket.brackets[0].rules.find((rule) => rule.id === 'mass_land_denial').status, 'flagged');
  const tagged = analyzeDeck(deckOf(['Blood Moon'], [bloodMoon]), { tags: tagsFile({ 'freeze-land': [BLOOD_MOON_ORACLE_ID] }) });
  const rule = tagged.bracket.brackets[0].rules.find((entry) => entry.id === 'mass_land_denial');
  assert.equal(rule.status, 'flagged');
  assert.match(rule.detail, /^1 tagged/);
});

test('tags are the authority: zero tagged extra turns are clear; a seed-only land wipe is unknown', () => {
  const extra = syntheticCard('Seed Extra Turn', 'extra-seed', { text: 'Take an extra turn after this one.' });
  const mld = syntheticCard('Seed Land Wipe', 'mld-seed', { text: 'Destroy all lands.' });
  const analysis = analyzeDeck(deckOf(['Seed Extra Turn', 'Seed Land Wipe'], [extra, mld]), { tags: tagsFile({}) });
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    const mldRule = bracket.rules.find((rule) => rule.id === 'mass_land_denial');
    const extraRule = bracket.rules.find((rule) => rule.id === 'extra_turns');
    assert.equal(mldRule.status, 'unknown');
    assert.equal(extraRule.status, 'clear');
    assert.match(mldRule.detail, /1 seed detection/);
    assert.match(extraRule.detail, /regex seed 1/);
  }
});

test('2026-12-14 one tagged extra-turn card stays unknown without a deliberate-combo check and clears with one', () => {
  const extra = syntheticCard('Tagged Extra Turn', 'extra-1');
  const analysis = analyzeDeck(deckOf(['Tagged Extra Turn'], [extra]), { tags: tagsFile({ 'extra-turn': ['extra-1'] }) });
  // Pre-2026-12-14 one extra-turn card flagged bracket 1; one direct effect is now allowed but chain intent stays unknown.
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    const rule = bracket.rules.find((entry) => entry.id === 'extra_turns');
    assert.equal(rule.status, 'unknown');
    assert.match(rule.detail, /deliberate extra-turn combo is not checked/);
  }
  const checked = analyzeDeck(deckOf(['Tagged Extra Turn'], [extra]), {
    tags: tagsFile({ 'extra-turn': ['extra-1'] }),
    spellbook: { tag: 'E', bracket: 1, combos: [] },
  });
  for (const bracket of checked.bracket.brackets.slice(0, 3)) {
    assert.equal(bracket.rules.find((entry) => entry.id === 'extra_turns').status, 'clear');
  }
});

test('2026-12-14 two tagged extra-turn copies floor at bracket 4', () => {
  const extra = syntheticCard('Tagged Extra Turn', 'extra-1');
  const analysis = analyzeDeck(deckOf([['Tagged Extra Turn', 2]], [extra]), { tags: tagsFile({ 'extra-turn': ['extra-1'] }) });
  // Pre-2026-12-14 two copies flagged bracket 2; multiple direct extra-turn effects now floor at 4.
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    assert.equal(bracket.rules.find((rule) => rule.id === 'extra_turns').status, 'flagged');
  }
  assert.equal(analysis.bracket.brackets[3].rules.find((rule) => rule.id === 'extra_turns').status, 'unrestricted');
  assert.equal(analysis.bracket.estimate.axes.warp.min, 4);
});

test('missing tags keep the seed behaviour unknown for one extra turn and report the source as missing', () => {
  const extra = syntheticCard('Seed Extra Turn', 'extra-seed', { text: 'Take an extra turn after this one.' });
  const analysis = analyzeDeck(deckOf(['Seed Extra Turn'], [extra]));
  // Pre-2026-12-14 a seed-only extra-turn card flagged bracket 1; one direct effect without chain evidence is now unknown.
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    assert.equal(bracket.rules.find((rule) => rule.id === 'extra_turns').status, 'unknown');
  }
  assert.equal(analysis.bracket.brackets[0].rules.find((rule) => rule.id === 'mass_land_denial').status, 'unknown');
  assert.equal(analysis.bracket.warp_info, null);
  assert.deepEqual(analysis.bracket.sources, [
    { name: ORACLE_TAG_SOURCE, date: null },
    { name: 'Commander Spellbook estimate-bracket', date: null },
  ]);
  assert.ok(analysis.bracket.estimate.unknowns.some((entry) => entry.includes('oracle_tags not found')));
});

test('warp_info counts copies without double-counting and ignores the hatebear tag (#719)', () => {
  const tutor = syntheticCard('Demonic Tutor', 'tutor-1');
  const ruleOfLaw = syntheticCard('Rule of Law', 'rol-1');
  const hatebear = syntheticCard('Thalia', 'hate-1');
  const freeCounter = syntheticCard('Force of Will', 'free-1');
  const potentialFree = syntheticCard('Daze', 'free-2');
  const analysis = analyzeDeck(
    deckOf(
      [['Demonic Tutor', 2], 'Rule of Law', ['Thalia', 2], 'Force of Will', 'Daze'],
      [tutor, ruleOfLaw, hatebear, freeCounter, potentialFree],
    ),
    {
      tags: tagsFile({
        tutor: ['tutor-1'],
        'rule-of-law': ['rol-1'],
        hatebear: ['hate-1', 'rol-1'],
        'counterspell-free': ['free-1'],
        'potentially-free': ['free-2'],
      }),
    },
  );
  const info = analysis.bracket.warp_info;
  assert.equal(info.tutors.count, 2);
  assert.deepEqual(info.tutors.cards, [{ name: 'Demonic Tutor', quantity: 2 }]);
  assert.equal(info.stax.count, 1);
  assert.deepEqual(info.stax.cards, [{ name: 'Rule of Law', quantity: 1 }]);
  assert.equal(info.free_interaction.count, 2);
  assert.deepEqual(info.free_interaction.cards, [{ name: 'Daze', quantity: 1 }, { name: 'Force of Will', quantity: 1 }]);
});

test('a hatebear-only card such as Archivist of Oghma no longer counts as stax (#719)', () => {
  const archivist = syntheticCard('Archivist of Oghma', 'archivist-719', {
    text: 'Flash\nWhenever an opponent searches their library, you gain 1 life and draw a card.',
    type: 'Creature — Halfling Cleric',
  });
  const analysis = analyzeDeck(deckOf(['Archivist of Oghma'], [archivist]), {
    tags: tagsFile({ hatebear: ['archivist-719'] }),
  });
  assert.equal(analysis.bracket.warp_info.stax.count, 0);
  assert.equal(analysis.bracket.warp_info.stax.seeds, 0);
  assert.deepEqual(analysis.bracket.warp_info.stax.cards, []);
});

test('clear rules count toward a confirmed bracket', () => {
  const fit = bracketFit({
    combosKnown: true,
    spellbook: { tag: 'E', bracket: 1, fetched_at: '2026-11-10T10:00:00.000Z', combos: [], cards: {} },
    tagData: { massLandDenial: 0, extraTurns: 0, warpInfo: null, updatedAt: '2026-11-10T10:00:00.000Z' },
  });
  assert.deepEqual(fit.brackets[0].rules.map((rule) => rule.status), ['within_cap', 'clear', 'clear', 'clear', 'clear']);
  assert.equal(fit.brackets[0].status, 'confirmed');
  assert.deepEqual([fit.estimate.low, fit.estimate.high, fit.estimate.text], [1, 1, '1']);
});

test('2026-12-14 an unresolved card keeps every B1-4 rule unknown, so nothing below 5 is confirmed', () => {
  const fit = bracketFit({
    combosKnown: true,
    spellbook: { tag: 'E', bracket: 1, fetched_at: '2026-11-10T10:00:00.000Z', combos: [], cards: {} },
    unknownCards: 1,
    tagData: { massLandDenial: 0, extraTurns: 0, warpInfo: null, updatedAt: '2026-11-10T10:00:00.000Z' },
  });
  // Pre-2026-12-14 the GC rule stayed within_cap from unknownCards alone; an unresolved card could be a Game Changer.
  assert.deepEqual(fit.brackets[0].rules.map((rule) => rule.status), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.equal(fit.brackets[3].status, 'possible');
  assert.deepEqual([fit.estimate.low, fit.estimate.high, fit.estimate.text], [1, 5, '1–5']);
});

test('a reviewed dual-tagged tutor still counts', () => {
  const rows = [
    { id: 't', slug: 'tutor', child_ids: ['l', 'c'], taggings: [] },
    { id: 'l', slug: 'tutor-land', child_ids: [], taggings: [{ oracle_id: 'both' }] },
    { id: 'c', slug: 'tutor-creature', child_ids: [], taggings: [{ oracle_id: 'both' }] },
  ];
  const built = buildOracleTagData(rows, {
    reviewedTutors: reviewOf([
      { oracle_id: 'both', name: 'Both Tutor', tutor: true, reason: 'searches a creature or land card' },
    ]),
  });
  assert.deepEqual(built.tags.tutor, ['both']);
  assert.deepEqual(built.unreviewed_tutors, []);
  const card = syntheticCard('Both Tutor', 'both');
  const analysis = analyzeDeck(deckOf(['Both Tutor'], [card]), { tags: tagsFile({ tutor: built.tags.tutor }) });
  assert.equal(analysis.bracket.warp_info.tutors.count, 1);
  assert.deepEqual(analysis.bracket.warp_info.tutors.cards, [{ name: 'Both Tutor', quantity: 1 }]);
});

test('a reviewed land-only tutor stays dropped', () => {
  const rows = [
    { id: 't', slug: 'tutor', child_ids: ['l'], taggings: [] },
    { id: 'l', slug: 'tutor-land', child_ids: [], taggings: [{ oracle_id: 'land' }] },
  ];
  const built = buildOracleTagData(rows, {
    reviewedTutors: reviewOf([
      { oracle_id: 'land', name: 'Land Fetch', tutor: false, reason: 'searches only for a land card' },
    ]),
  });
  assert.deepEqual(built.tags.tutor, []);
  assert.deepEqual(built.unreviewed_tutors, []);
});

test('an unlisted dual-tagged card is dropped from the count and stays visible as unreviewed', () => {
  const rows = [
    { id: 't', slug: 'tutor', child_ids: ['l'], taggings: [] },
    { id: 'l', slug: 'tutor-land', child_ids: [], taggings: [{ oracle_id: 'maybe' }] },
  ];
  const built = buildOracleTagData(rows, { reviewedTutors: reviewOf([]) });
  assert.deepEqual(built.tags.tutor, []);
  assert.deepEqual(built.unreviewed_tutors, ['maybe']);
  const card = syntheticCard('Maybe Tutor', 'maybe');
  const analysis = analyzeDeck(deckOf(['Maybe Tutor'], [card]), {
    tags: tagsFile({ tutor: built.tags.tutor }, undefined, built.unreviewed_tutors),
  });
  const tutors = analysis.bracket.warp_info.tutors;
  assert.equal(tutors.count, 0);
  assert.deepEqual(tutors.cards, []);
  assert.deepEqual(tutors.unreviewed, [{ name: 'Maybe Tutor', quantity: 1 }]);
});

test('land fetchers and seek effects are not counted as tutors', () => {
  const rows = [
    { id: 't', slug: 'tutor', child_ids: ['l', 's', 'c'], taggings: [] },
    { id: 'l', slug: 'tutor-land', child_ids: ['lb'], taggings: [] },
    { id: 'lb', slug: 'tutor-land-basic', child_ids: [], taggings: [{ oracle_id: 'wilds' }] },
    { id: 's', slug: 'tutor-seek', child_ids: [], taggings: [{ oracle_id: 'seek' }] },
    { id: 'c', slug: 'tutor-creature', child_ids: [], taggings: [{ oracle_id: 'worldly' }] },
  ];
  assert.deepEqual(buildOracleTagData(rows).tags.tutor, ['worldly']);
});
