import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  bracketForTag,
  estimateBracket,
  loadSpellbookEstimate,
  normalizeBracketEstimate,
  SPELLBOOK_CACHE_FILE,
  spellbookDeckHash,
} from '../lib/combos.mjs';
import { analyzeDeck } from '../lib/analysis.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

const FETCHED_AT = '2026-11-10T10:00:00.000Z';

function tagsFile(tags = {}) {
  return {
    source: 'Scryfall Tagger oracle_tags',
    updated_at: '2026-11-10T10:00:00.000Z',
    tags: new Map(Object.entries(tags).map(([slug, ids]) => [slug, new Set(ids)])),
  };
}

function combo(overrides = {}) {
  return {
    id: 'combo-1',
    cards: ["Thassa's Oracle", 'Demonic Consultation'],
    relevant: true,
    borderlineRelevant: true,
    arguablyTwoCard: false,
    definitelyTwoCard: true,
    speed: 5,
    massLandDenial: false,
    extraTurn: false,
    lock: false,
    skipTurns: false,
    controlAllOpponents: false,
    controlSomeOpponents: false,
    ...overrides,
  };
}

function spellbook({ tag = 'R', combos = [], cards = {} } = {}) {
  return {
    tag,
    bracket: bracketForTag(tag),
    fetched_at: FETCHED_AT,
    combos,
    cards: {
      gameChanger: [],
      massLandDenial: [],
      extraTurn: [],
      banned: [],
      ...cards,
    },
  };
}

function knownCombos() {
  return { identity: 'W', included: [], almostIncluded: [] };
}

async function oracleDeck(main = ["Thassa's Oracle", 'Demonic Consultation']) {
  return makeDeck(await fixtureCards(), { commanders: ['Giada, Font of Hope'], main });
}

function ruleOf(bracket, id) {
  return bracket.rules.find((rule) => rule.id === id);
}

async function withFetch(stub, body) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'mtg-spellbook-'));
}

test('the Spellbook deck tag maps to a bracket and unknown tags stay unknown', () => {
  assert.deepEqual(
    ['R', 'S', 'P', 'O', 'C', 'E', 'B', 'X', null].map((tag) => bracketForTag(tag)),
    [4, 3, 3, 2, 2, 1, null, null, null],
  );
});

test('the Spellbook cache key distinguishes a commander from the same card in the main deck', () => {
  const a = { name: 'A', quantity: 1 };
  const b = { name: 'B', quantity: 1 };
  assert.notEqual(
    spellbookDeckHash({ commanders: [a], main: [b] }),
    spellbookDeckHash({ commanders: [b], main: [a] }),
  );
});

test('normalization drops image URIs and card metadata but keeps combo flags', () => {
  const normalized = normalizeBracketEstimate({
    bracketTag: 'R',
    cards: [
      {
        card: { id: 1, name: "Thassa's Oracle", imageUriFrontPng: 'https://example.test/a.png', typeLine: 'Creature' },
        quantity: 1,
        banned: false,
        gameChanger: true,
        massLandDenial: false,
        extraTurn: false,
      },
      {
        card: { id: 2, name: 'Demonic Consultation', imageUriFrontLarge: 'https://example.test/b.webp' },
        quantity: 1,
        banned: true,
        gameChanger: false,
        massLandDenial: true,
        extraTurn: true,
      },
    ],
    combos: [
      {
        combo: {
          id: '742-1295',
          uses: [{ card: { name: "Thassa's Oracle", imageUriFrontPng: 'https://example.test/c.png' } }, { card: { name: 'Demonic Consultation' } }],
          imageUriFrontPng: 'https://example.test/combo.png',
        },
        relevant: true,
        borderlineRelevant: true,
        arguablyTwoCard: true,
        definitelyTwoCard: true,
        speed: 5,
        massLandDenial: false,
        extraTurn: false,
        lock: true,
        skipTurns: true,
        controlAllOpponents: false,
        controlSomeOpponents: true,
      },
    ],
  });
  assert.deepEqual(normalized, {
    tag: 'R',
    bracket: 4,
    combos: [{
      id: '742-1295',
      cards: ["Thassa's Oracle", 'Demonic Consultation'],
      relevant: true,
      borderlineRelevant: true,
      arguablyTwoCard: true,
      definitelyTwoCard: true,
      speed: 5,
      massLandDenial: false,
      extraTurn: false,
      lock: true,
      skipTurns: true,
      controlAllOpponents: false,
      controlSomeOpponents: true,
    }],
    cards: {
      checked: ["Thassa's Oracle", 'Demonic Consultation'],
      gameChanger: ["Thassa's Oracle"],
      massLandDenial: ['Demonic Consultation'],
      extraTurn: ['Demonic Consultation'],
      banned: ['Demonic Consultation'],
    },
  });
  assert.doesNotMatch(JSON.stringify(normalized), /image|oracleId|typeLine/i);
});

test('estimate-bracket sends card quantities and retries once after a 429', async () => {
  const deck = await oracleDeck([["Thassa's Oracle", 2]]);
  let calls = 0;
  let body = null;
  await withFetch(
    async (url, options) => {
      calls += 1;
      body = JSON.parse(options.body);
      if (calls === 1) {
        return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
      }
      return new Response(JSON.stringify({ bracketTag: 'C', cards: [], combos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    async () => {
      const result = await estimateBracket(deck, { timeoutMs: 1000 });
      assert.equal(calls, 2);
      assert.equal(result.tag, 'C');
      assert.equal(result.bracket, 2);
    },
  );
  assert.deepEqual(body.main, [{ card: "Thassa's Oracle", quantity: 2 }]);
  assert.deepEqual(body.commanders, [{ card: 'Giada, Font of Hope', quantity: 1 }]);
});

test('a confirmed relevant two-card combo puts the estimate at 4 irrespective speed', async () => {
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({ tag: 'R', combos: [combo()] }),
  });
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high], [4, 4]);
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    assert.equal(ruleOf(bracket, 'two_card_combos').status, 'flagged');
  }
  assert.match(ruleOf(analysis.bracket.brackets[2], 'two_card_combos').detail, /Thassa's Oracle \+ Demonic Consultation/);
  assert.equal(analysis.bracket.estimate.axes.warp.min, 4);
  assert.ok(analysis.bracket.estimate.axes.warp.reasons.some((reason) => /two-card combo/.test(reason)));
});

test('2026-12-14 an expensive two-card combo (speed 3) also puts the estimate at 4', async () => {
  const pair = ["Thassa's Oracle", 'Demonic Consultation'];
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: { identity: 'W', included: [{ id: '1-2', count: 2, cards: pair }], almostIncluded: [] },
    tags: tagsFile(),
    spellbook: spellbook({ tag: 'P', combos: [combo({ speed: 3 })] }),
  });
  // Pre-2026-12-14 a late speed-3 pair stopped at bracket 3; timing is now descriptive only.
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high], [4, 4]);
  assert.equal(ruleOf(analysis.bracket.brackets[0], 'two_card_combos').status, 'flagged');
  assert.equal(ruleOf(analysis.bracket.brackets[1], 'two_card_combos').status, 'flagged');
  assert.equal(ruleOf(analysis.bracket.brackets[2], 'two_card_combos').status, 'flagged');
  assert.ok(analysis.bracket.combo_timing.some((entry) => entry.verdict === 'late'));
});

test('2026-12-14 a Spellbook mass-land-denial combo floors at 5 and flags bracket 4', async () => {
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({
      tag: 'R',
      combos: [combo({ definitelyTwoCard: false, arguablyTwoCard: false, massLandDenial: true })],
    }),
  });
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high], [5, 5]);
  for (const bracket of analysis.bracket.brackets.slice(0, 4)) {
    assert.equal(ruleOf(bracket, 'combo_warp').status, 'flagged');
    assert.equal(ruleOf(bracket, 'mass_land_denial').status, 'flagged');
  }
  assert.equal(ruleOf(analysis.bracket.brackets[4], 'combo_warp').status, 'unrestricted');
  assert.equal(analysis.bracket.estimate.axes.warp.min, 5);
});

test('a relevant lock combo puts the estimate at 3 through combo_warp', async () => {
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({
      tag: 'S',
      combos: [combo({ definitelyTwoCard: false, arguablyTwoCard: false, speed: 3, lock: true })],
    }),
  });
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high], [3, 3]);
  assert.equal(ruleOf(analysis.bracket.brackets[0], 'combo_warp').status, 'flagged');
  assert.equal(ruleOf(analysis.bracket.brackets[2], 'combo_warp').status, 'clear');
});

test('a clean, fully known deck with no combos is confirmed at bracket 1', async () => {
  const analysis = analyzeDeck(await oracleDeck(['Plains']), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({ tag: 'E', combos: [] }),
  });
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high, analysis.bracket.estimate.text], [1, 1, '1']);
  assert.equal(analysis.bracket.brackets[0].status, 'confirmed');
  assert.deepEqual(analysis.bracket.brackets[0].rules.map((rule) => rule.status),
    ['within_cap', 'clear', 'clear', 'clear', 'clear']);
  assert.equal(analysis.bracket.estimate.axes.warp.min, 1);
});

test('2026-12-14 one direct extra-turn card is allowed and confirmed at bracket 1 once combos show no deliberate combo', async () => {
  const cards = (await fixtureCards()).map((card) =>
    card.name === 'Sol Ring' ? { ...card, oracle_id: 'extra-turn-card' } : card,
  );
  const deck = makeDeck(cards, { commanders: ['Giada, Font of Hope'], main: ['Sol Ring'] });
  const analysis = analyzeDeck(deck, {
    combos: knownCombos(),
    tags: tagsFile({ 'extra-turn': ['extra-turn-card'] }),
    spellbook: spellbook({ tag: 'C', combos: [] }),
  });
  // Pre-2026-12-14 one extra-turn card floored at bracket 2; one direct effect is now allowed in brackets 1–3.
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high, analysis.bracket.estimate.text], [1, 1, '1']);
  assert.equal(analysis.bracket.brackets[0].status, 'confirmed');
  assert.equal(analysis.bracket.brackets[1].status, 'confirmed');
  assert.equal(ruleOf(analysis.bracket.brackets[0], 'extra_turns').status, 'clear');
  assert.equal(ruleOf(analysis.bracket.brackets[1], 'extra_turns').status, 'clear');
  assert.equal(analysis.bracket.estimate.axes.warp.min, 1);
});

test('an extra-turn combo puts the estimate at 4 through combo_warp', async () => {
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({
      tag: 'R',
      combos: [combo({ definitelyTwoCard: false, speed: 3, extraTurn: true })],
    }),
  });
  assert.deepEqual([analysis.bracket.estimate.low, analysis.bracket.estimate.high], [4, 4]);
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    assert.equal(ruleOf(bracket, 'combo_warp').status, 'flagged');
    assert.equal(ruleOf(bracket, 'extra_turns').status, 'flagged');
  }
  assert.equal(ruleOf(analysis.bracket.brackets[2], 'combo_warp').status, 'flagged');
  assert.equal(ruleOf(analysis.bracket.brackets[3], 'combo_warp').status, 'clear');
  assert.equal(ruleOf(analysis.bracket.brackets[3], 'extra_turns').status, 'unrestricted');
  assert.equal(analysis.bracket.brackets[3].status, 'confirmed');
  assert.equal(analysis.bracket.estimate.axes.warp.min, 4);
});

test('without a Spellbook result the combo rules are unknown and no second opinion is shown', async () => {
  const analysis = analyzeDeck(await oracleDeck(), { combos: knownCombos(), tags: tagsFile() });
  for (const bracket of analysis.bracket.brackets.slice(0, 3)) {
    for (const id of ['two_card_combos', 'combo_warp']) {
      const rule = ruleOf(bracket, id);
      assert.equal(rule.status, 'unknown');
      assert.match(rule.detail, /No current Commander Spellbook .*offline/);
    }
  }
  assert.equal(analysis.bracket.second_opinion, null);
  assert.deepEqual(analysis.bracket.sources.find((source) => source.name === 'Commander Spellbook estimate-bracket'),
    { name: 'Commander Spellbook estimate-bracket', date: null });
});

test('a fresh cache entry is used without another fetch', async () => {
  const directory = await tempDir();
  const deck = await oracleDeck();
  try {
    let calls = 0;
    const stub = async () => {
      calls += 1;
      return new Response(JSON.stringify({ bracketTag: 'C', cards: [], combos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const first = await withFetch(stub, () => loadSpellbookEstimate(deck, { dataDir: directory, now: Date.parse(FETCHED_AT) }));
    assert.equal(first.tag, 'C');
    assert.equal(calls, 1);

    const second = await withFetch(
      async () => {
        throw new Error('cache hit must not fetch');
      },
      () => loadSpellbookEstimate(deck, { dataDir: directory, now: Date.parse(FETCHED_AT) + 60_000 }),
    );
    assert.equal(second.tag, 'C');
    assert.equal(second.fetched_at, FETCHED_AT);

    const cache = JSON.parse(await readFile(path.join(directory, SPELLBOOK_CACHE_FILE), 'utf8'));
    assert.ok(cache.entries[spellbookDeckHash(deck)]);
    assert.equal(cache.entries[spellbookDeckHash(deck)].fetched_at, FETCHED_AT);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a stale cache entry is ignored and the result is rewritten', async () => {
  const directory = await tempDir();
  const deck = await oracleDeck();
  const now = Date.parse('2026-11-20T10:00:00.000Z');
  try {
    const stale = {
      entries: {
        [spellbookDeckHash(deck)]: {
          fetched_at: '2026-11-10T10:00:00.000Z',
          result: { tag: 'E', bracket: 1, combos: [], cards: { gameChanger: [], massLandDenial: [], extraTurn: [], banned: [] } },
        },
      },
    };
    await writeFile(path.join(directory, SPELLBOOK_CACHE_FILE), JSON.stringify(stale), 'utf8');
    let calls = 0;
    const result = await withFetch(
      async () => {
        calls += 1;
        return new Response(JSON.stringify({ bracketTag: 'S', cards: [], combos: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      () => loadSpellbookEstimate(deck, { dataDir: directory, now }),
    );
    assert.equal(calls, 1);
    assert.equal(result.tag, 'S');
    assert.equal(result.bracket, 3);
    const cache = JSON.parse(await readFile(path.join(directory, SPELLBOOK_CACHE_FILE), 'utf8'));
    assert.equal(cache.entries[spellbookDeckHash(deck)].fetched_at, new Date(now).toISOString());
    assert.equal(cache.entries[spellbookDeckHash(deck)].result.tag, 'S');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the cache keeps 200 entries and drops the oldest', async () => {
  const directory = await tempDir();
  const deck = await oracleDeck();
  const now = Date.parse('2026-11-20T10:00:00.000Z');
  try {
    const entries = {};
    for (let index = 0; index < 200; index += 1) {
      entries[`old-${index}`] = {
        fetched_at: new Date(now - (200 - index) * 60_000).toISOString(),
        result: { tag: 'E', bracket: 1, combos: [], cards: { gameChanger: [], massLandDenial: [], extraTurn: [], banned: [] } },
      };
    }
    await writeFile(path.join(directory, SPELLBOOK_CACHE_FILE), JSON.stringify({ entries }), 'utf8');
    await withFetch(
      async () => new Response(JSON.stringify({ bracketTag: 'C', cards: [], combos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      () => loadSpellbookEstimate(deck, { dataDir: directory, now }),
    );
    const cache = JSON.parse(await readFile(path.join(directory, SPELLBOOK_CACHE_FILE), 'utf8'));
    assert.equal(Object.keys(cache.entries).length, 200);
    assert.equal('old-0' in cache.entries, false);
    assert.equal('old-1' in cache.entries, true);
    assert.ok(cache.entries[spellbookDeckHash(deck)]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('schema 5 exposes the warp and speed axes and a shown-only second opinion', async () => {
  const analysis = analyzeDeck(await oracleDeck(), {
    combos: knownCombos(),
    tags: tagsFile(),
    spellbook: spellbook({ tag: 'S', combos: [combo()] }),
  });
  const bracket = analysis.bracket;
  assert.equal(bracket.schema_version, 5);
  assert.deepEqual(bracket.estimate.axes.warp, {
    min: 4,
    reasons: [`two-card combo ${"Thassa's Oracle"} + Demonic Consultation → 4`, 'Game Changers 2 → 3'],
  });
  assert.equal(bracket.estimate.axes.speed.calibrated, false);
  assert.ok('lean' in bracket.estimate.axes.speed);
  assert.ok('forge' in bracket.estimate.axes.speed);
  assert.deepEqual(bracket.second_opinion, { source: 'Commander Spellbook', tag: 'S', bracket: 3 });
  assert.deepEqual(bracket.sources.find((source) => source.name === 'Commander Spellbook estimate-bracket'),
    { name: 'Commander Spellbook estimate-bracket', date: FETCHED_AT });
  assert.ok(bracket.estimate.low >= bracket.estimate.axes.warp.min);
});
