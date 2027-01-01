import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_FORMAT_IDS,
  COMMANDER_PROFILE,
  MODERN_PROFILE,
  STANDARD_PROFILE,
  canonicalHash,
  canonicalJson,
  compileFormatProfile,
  formatProfileIdentity,
  getFormatProfile,
  isCommanderProfile,
  unsupportedFloorProfile,
} from '../lib/format-profile.mjs';

function deepFreezeProbe(value, path = 'profile') {
  if (value && typeof value === 'object') {
    assert.equal(Object.isFrozen(value), true, `${path} is not frozen`);
    for (const [key, child] of Object.entries(value)) deepFreezeProbe(child, `${path}.${key}`);
  }
}

test('built-in Commander, Modern and Standard profiles are deeply immutable and pinned', () => {
  assert.deepEqual(BUILTIN_FORMAT_IDS, ['commander', 'modern', 'standard']);
  assert.equal(getFormatProfile('commander'), COMMANDER_PROFILE);
  assert.equal(getFormatProfile('modern'), MODERN_PROFILE);
  assert.equal(getFormatProfile('standard'), STANDARD_PROFILE);
  for (const profile of [COMMANDER_PROFILE, MODERN_PROFILE, STANDARD_PROFILE]) {
    deepFreezeProbe(profile);
    assert.match(profile.hash, /^sha256:[0-9a-f]{64}$/);
    assert.match(profile.sourceHash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(profile.version);
    assert.match(profile.effectiveDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(profile.provenance.sources.length >= 3);
    for (const source of profile.provenance.sources) {
      assert.match(source.url, /^https:\/\//);
      assert.match(source.contentHash, /^sha256:[0-9a-f]{64}$/);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
      if (source.effectiveDate != null) assert.match(source.effectiveDate, /^\d{4}-\d{2}-\d{2}$/);
    }
    const { hash, ...payload } = profile;
    assert.equal(hash, canonicalHash(payload), 'profile hash must cover the canonical object');
    assert.throws(() => {
      profile.rules.deck.size.min = 1;
    }, TypeError);
    assert.throws(() => {
      profile.provenance.sources.push({});
    }, TypeError);
  }
});

test('built-in profile hashes are stable identity, not regenerated per call', () => {
  assert.equal(
    COMMANDER_PROFILE.hash,
    'sha256:8cbec9ec765ae6de941c9a7d2fea19768e4122b132ddbcbd374a1de8001fda1d',
  );
  assert.equal(
    MODERN_PROFILE.hash,
    'sha256:13a8dc45bd1f575f13febb58896ebe85b2f5270562047999c8f6b223feca80da',
  );
  assert.equal(
    STANDARD_PROFILE.hash,
    'sha256:44656466f1b0698ada531f85607849a9219049856632858569089db19b1cb7c8',
  );
  assert.equal(getFormatProfile('modern').hash, MODERN_PROFILE.hash);
  assert.equal(getFormatProfile('standard').hash, STANDARD_PROFILE.hash);
});

test('Standard profile carries the sourced deck, copy, sideboard and legality rules', () => {
  assert.equal(STANDARD_PROFILE.version, '2026-11-18.1');
  assert.equal(STANDARD_PROFILE.effectiveDate, '2026-11-18');
  assert.deepEqual(STANDARD_PROFILE.rules.deck.size, {
    min: 60,
    max: null,
    scope: ['main'],
    label: 'at least 60 main deck cards',
  });
  assert.equal(STANDARD_PROFILE.rules.deck.copies.default, 4);
  assert.deepEqual(STANDARD_PROFILE.rules.deck.copies.scope, ['main', 'sideboard']);
  assert.equal(STANDARD_PROFILE.rules.deck.copies.basicsUnlimited, true);
  assert.equal(STANDARD_PROFILE.rules.deck.copies.cardTextCaps, true);
  assert.equal(STANDARD_PROFILE.rules.deck.sideboard.max, 15);
  assert.equal(STANDARD_PROFILE.rules.deck.sideboard.mode, 'bounded');
  assert.equal(STANDARD_PROFILE.rules.deck.legality.formatKey, 'standard');
  assert.equal(STANDARD_PROFILE.rules.deck.legality.source, 'scryfall-current');
  assert.deepEqual(STANDARD_PROFILE.rules.deck.legality.scope, ['main', 'sideboard', 'companion']);
  const standardSource = STANDARD_PROFILE.provenance.sources.find((source) => source.id === 'standard-format');
  assert.equal(standardSource.url, 'https://magic.wizards.com/en/formats/standard');
  assert.equal(standardSource.retrievedAt, '2026-11-18');
  assert.equal(standardSource.effectiveDate, null);
  assert.match(standardSource.contentHash, /^sha256:[0-9a-f]{64}$/);
});

test('Modern and Standard pin a sourced baseline; Commander keeps none', () => {
  assert.equal(COMMANDER_PROFILE.baseline, undefined);
  for (const profile of [MODERN_PROFILE, STANDARD_PROFILE]) {
    assert.equal(profile.baseline.source, 'MTGTop8');
    assert.equal(profile.baseline.url, 'https://mtgtop8.com');
    assert.match(profile.baseline.credit, /MTGTop8/);
    assert.ok(profile.baseline.decks > 0);
    assert.match(profile.baseline.deckUrlsSha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(profile.baseline.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    if (profile.baseline.dateRange != null) {
      assert.match(profile.baseline.dateRange.from, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(profile.baseline.dateRange.to, /^\d{4}-\d{2}-\d{2}$/);
    }
    for (const metric of ['lands', 'nonlandAverageMv', 'interaction']) {
      const block = profile.baseline.metrics[metric];
      assert.ok(block, `${profile.id} ${metric}`);
      assert.equal(block.n + block.unknown, profile.baseline.decks);
      if (block.median == null) assert.ok(block.reason, `${profile.id} ${metric} needs a reason`);
    }
  }
  assert.equal(MODERN_PROFILE.baseline.metrics.interaction.median, 6);
  assert.equal(STANDARD_PROFILE.baseline.metrics.interaction.median, 8);
});

test('baseline validation rejects a count mismatch and a null median without a reason', () => {
  const baseline = MODERN_PROFILE.baseline;
  assert.throws(
    () => compileFormatProfile({ id: 'bad-baseline', rules: {}, baseline: { ...baseline, decks: baseline.decks + 1 } }),
    /n \+ unknown/,
  );
  assert.throws(
    () => compileFormatProfile({
      id: 'bad-baseline',
      rules: {},
      baseline: { ...baseline, metrics: { ...baseline.metrics, lands: { ...baseline.metrics.lands, median: null, reason: null } } },
    }),
    /needs a reason/,
  );
});

test('Commander-only guidance is selected by profile identity, not deck size', () => {
  assert.equal(isCommanderProfile(COMMANDER_PROFILE), true);
  assert.equal(isCommanderProfile(MODERN_PROFILE), false);
  const custom = compileFormatProfile({ id: 'custom-100', rules: { deck: { size: { min: 100, max: 100 } } } });
  assert.equal(isCommanderProfile(custom), false);
  assert.equal(isCommanderProfile(null), false);
});

test('unsupported floors name the format and pinned profile source, or stay unknown', () => {
  const modern = unsupportedFloorProfile(MODERN_PROFILE);
  assert.equal(modern.supported, false);
  assert.match(modern.reason, /^floor analysis is unsupported for Modern 2026-11-16\.1 \(profile modern; source sha256:[0-9a-f]{64}\); no floors defined for modern$/);
  assert.deepEqual(modern.format, { id: 'modern', name: 'Modern', version: MODERN_PROFILE.version });
  assert.equal(modern.profile.id, 'modern');
  assert.equal(modern.profile.sourceHash, MODERN_PROFILE.sourceHash);
  assert.equal(modern.profileSource, MODERN_PROFILE.sourceHash);
  assert.match(modern.detail, /^floor analysis is unsupported for Modern 2026-11-16\.1 \(profile modern; /);
  assert.match(modern.detail, new RegExp(MODERN_PROFILE.sourceHash));

  const custom = unsupportedFloorProfile(compileFormatProfile({ id: 'custom-no-floors', rules: {} }));
  assert.equal(custom.profile.sourceHash, null);
  assert.equal(custom.profileSource, null);
  assert.match(custom.detail, /\(profile custom-no-floors; source unknown \(no pinned source content hash\)\)$/);
  assert.match(custom.reason, /; no floors defined for custom-no-floors$/);

  const none = unsupportedFloorProfile(null);
  assert.equal(none.format.id, null);
  assert.equal(none.profile, null);
  assert.equal(none.profileSource, null);
  assert.equal(none.reason, 'floor analysis is unsupported for this format (profile unknown; source unknown (no pinned source content hash)); no floors defined for this format');
  assert.match(none.detail, /^floor analysis is unsupported for this format \(profile unknown; /);
});

test('source hashes are computed from the supplied source content and stay null when any is unknown', () => {
  const hashed = compileFormatProfile({
    id: 'hashed-custom',
    rules: {},
    provenance: {
      sources: [
        { url: 'https://example.test/a', contentHash: `sha256:${'a'.repeat(64)}` },
        { url: 'https://example.test/b', contentHash: `sha256:${'b'.repeat(64)}` },
      ],
    },
  });
  assert.match(hashed.sourceHash, /^sha256:[0-9a-f]{64}$/);
  const unknown = compileFormatProfile({
    id: 'unknown-source',
    rules: {},
    provenance: { sources: [{ url: 'https://example.test/a', contentHash: null }] },
  });
  assert.equal(unknown.sourceHash, null);
  const noSources = compileFormatProfile({ id: 'no-sources', rules: {} });
  assert.equal(noSources.sourceHash, null);
});

test('custom profile identity is deterministic across key order and is hash-verified', () => {
  const first = {
    id: 'custom-modern',
    version: '1.0.0',
    rules: { deck: { size: { min: 60, max: null }, commanders: { min: 0, max: 0 } } },
  };
  const second = {
    rules: { deck: { commanders: { max: 0, min: 0 }, size: { max: null, min: 60 } } },
    version: '1.0.0',
    id: 'custom-modern',
  };
  const a = compileFormatProfile(first);
  const b = compileFormatProfile(second);
  assert.equal(a.hash, b.hash);
  assert.equal(a.sourceHash, b.sourceHash);
  assert.deepEqual(formatProfileIdentity(a), formatProfileIdentity(b));
  const accepted = compileFormatProfile({ ...first, hash: a.hash });
  assert.equal(accepted.hash, a.hash);
  assert.throws(
    () => compileFormatProfile({ ...first, hash: `sha256:${'0'.repeat(64)}` }),
    /hash does not match/,
  );
  const sourceMismatch = compileFormatProfile({
    ...first,
    provenance: { sources: [{ url: 'https://example.test/a', contentHash: `sha256:${'a'.repeat(64)}` }] },
  });
  assert.throws(
    () => compileFormatProfile({ ...sourceMismatch, sourceHash: `sha256:${'0'.repeat(64)}` }),
    /sourceHash does not match/,
  );
});

test('partial custom profiles keep missing rules missing instead of passing defaults', () => {
  const profile = compileFormatProfile({
    id: 'partial',
    name: 'Partial',
    rules: { deck: { size: { min: 60 } } },
  });
  assert.equal(profile.rules.deck.size.max, undefined);
  assert.equal(profile.rules.deck.copies, undefined);
  assert.equal(profile.rules.deck.legality, undefined);
  assert.equal(profile.effectiveDate, undefined);
  assert.equal(profile.version, undefined);
  assert.equal(profile.sourceHash, null);
  deepFreezeProbe(profile);
});

test('an explicit null size bound is unbounded while an omitted bound stays missing', () => {
  const unbounded = compileFormatProfile({
    id: 'unbounded',
    rules: { deck: { size: { min: 60, max: null, scope: ['main'] } } },
  });
  assert.equal(unbounded.rules.deck.size.max, null);
  const omitted = compileFormatProfile({
    id: 'omitted-max',
    rules: { deck: { size: { min: 60, scope: ['main'] } } },
  });
  assert.equal(omitted.rules.deck.size.max, undefined);
});

test('firstDraw accepts typed fields and keeps them pinned', () => {
  const firstDraw = {
    startingPlayerSkips: true,
    skipOnlyInTwoPlayer: false,
    multiplayerSkips: false,
    drawPerTurn: 1,
    rule: 'test rule',
  };
  const profile = compileFormatProfile({ id: 'typed-draw', rules: { play: { firstDraw } } });
  assert.deepEqual(profile.rules.play.firstDraw, firstDraw);
});

test('malformed custom profiles are rejected', () => {
  const valid = { id: 'custom', rules: { deck: { size: { min: 60, max: null } } } };
  const cases = [
    [null, /must be an object/],
    [{ rules: {} }, /id must be/],
    [{ id: ' ', rules: {} }, /id must be/],
    [{ id: 'x' }, /rules must be/],
    [{ id: 'x', rules: [] }, /rules must be/],
    [{ id: 'x', rules: { deck: { size: { min: 61, max: 60 } } } }, /min cannot exceed max/],
    [{ id: 'x', rules: { deck: { size: { min: 60, max: null, scope: ['main', 'main'] } } } }, /same section twice/],
    [{ id: 'x', rules: { deck: { size: { min: null, max: null } } } }, /needs min or max/],
    [{ id: 'x', rules: { deck: { copies: { default: 0 } } } }, /copies.default/],
    [{ id: 'x', rules: { deck: { copies: { default: 4, scope: ['graveyard'] } } } }, /copies.scope/],
    [{ id: 'x', rules: { deck: { copies: { default: 4, scope: ['main', 'main'] } } } }, /same section twice/],
    [{ id: 'x', rules: { deck: { sideboard: { mode: 'unlimited' } } } }, /sideboard.mode/],
    [{ id: 'x', rules: { deck: { legality: { source: 'guess' } } } }, /legality.source/],
    [
      { id: 'x', rules: { deck: { legality: { formatKey: 'modern', scope: ['main', 'main'] } } } },
      /same section twice/,
    ],
    [{ id: 'x', effectiveDate: '2026-02-31', rules: {} }, /effectiveDate/],
    [{ id: 'x', rules: {}, provenance: { sources: [{ url: 'https://x', contentHash: 'md5:abc' }] } }, /contentHash/],
    [{ id: 'x', rules: {}, schemaVersion: 2 }, /schemaVersion/],
    [{ id: 'x', rules: { play: { startingHandSize: -1 } } }, /startingHandSize/],
    [{ id: 'x', rules: { play: { firstDraw: { startingPlayerSkips: 'true' } } } }, /firstDraw.startingPlayerSkips/],
    [{ id: 'x', rules: { play: { firstDraw: { skipOnlyInTwoPlayer: 1 } } } }, /firstDraw.skipOnlyInTwoPlayer/],
    [{ id: 'x', rules: { play: { firstDraw: { multiplayerSkips: 'false' } } } }, /firstDraw.multiplayerSkips/],
    [{ id: 'x', rules: { play: { firstDraw: { drawPerTurn: 1.5 } } } }, /firstDraw.drawPerTurn/],
    [{ id: 'x', rules: { play: { firstDraw: { drawPerTurn: -1 } } } }, /firstDraw.drawPerTurn/],
    [{ id: 'x', rules: { play: { firstDraw: { rule: 1 } } } }, /firstDraw.rule/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(() => compileFormatProfile(input), pattern, JSON.stringify(input));
  }
  assert.doesNotThrow(() => compileFormatProfile(valid));
});

test('compiled custom profiles are frozen and cannot be mutated through nested rules', () => {
  const profile = compileFormatProfile({
    id: 'frozen',
    rules: { deck: { size: { min: 60 }, copies: { default: 4, scope: ['main'] } } },
  });
  deepFreezeProbe(profile);
  assert.throws(() => {
    profile.rules.deck.copies.default = 5;
  }, TypeError);
  assert.throws(() => {
    profile.rules.deck.copies.scope.push('sideboard');
  }, TypeError);
});

test('canonical JSON sorts keys and rejects non-JSON values', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.throws(() => canonicalJson({ value: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ value: 1n }), /bigint/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), /cycle/);
});
