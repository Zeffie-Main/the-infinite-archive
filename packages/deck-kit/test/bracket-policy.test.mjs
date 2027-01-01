import test from 'node:test';
import assert from 'node:assert/strict';
import { bracketCaps, gameChangerStatus, isPermanentFastMana } from '../lib/bracket-policy.mjs';

const FAST_MANA = [
  ['Ancient Tomb', '23467047-6dba-4498-b783-1ebc4f74b8c2'],
  ['Chrome Mox', 'ec3d4466-547c-4e02-b1b5-a156ec4637e9'],
  ["Gaea's Cradle", '7c427c3d-ecd8-45ef-bebd-8f10f4a311db'],
  ['Gemstone Caverns', 'c0adbddc-b070-4c5f-afe0-0474c72a9251'],
  ['Grim Monolith', '229d6627-1292-4ae1-8849-b0f956fa6540'],
  ["Lion's Eye Diamond", 'ee6099b0-fb1f-42f1-b862-7708c6e36d05'],
  ['Mana Vault', '736892cb-a34b-4bb9-b56c-e26e3db207a2'],
  ["Mishra's Workshop", 'ba284fe6-bb29-455c-8321-9714a0cdc05e'],
  ['Mox Amber', '7a43bd27-fdd8-41f0-9bc4-92568f3408f1'],
  ['Mox Diamond', 'f3c5978a-70fa-431f-933b-b954bd0db0ea'],
  ['Mox Opal', 'de2440de-e948-4811-903c-0bbe376ff64d'],
  ["Serra's Sanctum", '34187c71-6033-4058-aadc-2bc266f762be'],
];

test('bracketCaps returns the December 14, 2026 caps', () => {
  assert.deepEqual(bracketCaps(1), { total: 0, permanent: 0 });
  assert.deepEqual(bracketCaps(2), { total: 0, permanent: 0 });
  assert.deepEqual(bracketCaps(3), { total: 3, permanent: 0 });
  assert.deepEqual(bracketCaps(4), { total: 6, permanent: 3 });
  assert.deepEqual(bracketCaps(5), { total: Infinity, permanent: Infinity });
  assert.deepEqual(bracketCaps(), { total: Infinity, permanent: Infinity });
  assert.deepEqual(bracketCaps(null), { total: Infinity, permanent: Infinity });
});

test('pinned Game Changer identities win over stale false flags', () => {
  for (const card of [
    { name: 'Ancient Tomb', game_changer: false },
    { name: 'Ancient Tomb', oracle_id: 'renamed-fixture', game_changer: false },
    { name: 'Some Alias', oracle_id: '23467047-6dba-4498-b783-1ebc4f74b8c2', game_changer: false },
    { name: 'Tergrid, God of Fright', game_changer: false },
    { name: "Tergrid, God of Fright // Tergrid's Lantern", game_changer: false },
  ]) {
    assert.equal(gameChangerStatus(card), true, JSON.stringify(card));
  }
});

test('identity changes do not match faces or art-series duplicates', () => {
  assert.equal(gameChangerStatus({ name: "Tergrid's Lantern", game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Tergrid, God of Fright // Tergrid, God of Fright', layout: 'art_series', oracle_id: 'art-series-id', game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Ancient Tomb // Ancient Tomb', layout: 'art_series', oracle_id: 'art-series-id', game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Ancient Tomb', layout: 'art_series', oracle_id: 'art-series-id', game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Other Card', faces: [{ name: 'Ancient Tomb' }], game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Other Card', faces: [{ name: 'Ancient Tomb' }] }), null);
  assert.equal(gameChangerStatus({ name: 'ancient tomb', game_changer: false }), false);
});

test('stale true flags on non-listed names cannot count and missing flags stay unknown', () => {
  for (const name of ['Biorhythm', 'Coalition Victory', 'Consecrated Sphinx', 'Panoptic Mirror', 'Sol Ring']) {
    assert.equal(gameChangerStatus({ name, game_changer: true }), false, name);
    assert.equal(gameChangerStatus({ name, game_changer: false }), false, name);
    assert.equal(gameChangerStatus({ name }), null, name);
  }
  assert.equal(gameChangerStatus({ name: 'Fixture Card', game_changer: true }), true);
  assert.equal(gameChangerStatus({ name: 'Fixture Card', game_changer: false }), false);
  assert.equal(gameChangerStatus({ name: 'Fixture Card' }), null);
  assert.equal(gameChangerStatus({ name: 'Fixture Card', game_changer: 'yes' }), null);
});

test('isPermanentFastMana recognizes the 12 listed cards by name or Oracle ID only', () => {
  for (const [name, oracleId] of FAST_MANA) {
    assert.equal(isPermanentFastMana({ name, game_changer: false }), true, name);
    assert.equal(isPermanentFastMana({ name: 'Alias', oracle_id: oracleId, game_changer: false }), true, oracleId);
    assert.equal(gameChangerStatus({ name, game_changer: false }), true, name);
    assert.equal(gameChangerStatus({ name: 'Alias', oracle_id: oracleId, game_changer: false }), true, oracleId);
  }
  for (const card of [
    { name: 'Sol Ring', game_changer: false },
    { name: 'Mana Crypt', game_changer: true },
    { name: 'Demonic Tutor', game_changer: true },
    { name: "Tergrid's Lantern", game_changer: false },
    { name: 'Chrome Mox // Chrome Mox', layout: 'art_series', oracle_id: 'art-series-id' },
    null,
  ]) {
    assert.equal(isPermanentFastMana(card), false, JSON.stringify(card));
  }
});
