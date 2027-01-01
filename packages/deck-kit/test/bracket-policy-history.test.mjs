import test from 'node:test';
import assert from 'node:assert/strict';
import { BRACKET_RULES_VERSION, bracketFit } from '../lib/analysis.mjs';

// #1666: floors measured on 34e964cf (Feb 9 policy) compared with the active Dec 14 policy.
const FEBRUARY = 'wotc-brackets-2026-02-09';
const DECEMBER = 'wotc-brackets-2026-12-14';
const cleanTags = (overrides = {}) => ({
  massLandDenial: 0,
  massLandDenialCards: [],
  extraTurns: 0,
  extraTurnCards: [],
  warpInfo: null,
  updatedAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});
const cleanSpellbook = { tag: 'E', bracket: 1, fetched_at: '2026-11-10T10:00:00.000Z', combos: [], cards: {} };
const base = { tagData: cleanTags(), spellbook: cleanSpellbook, combosKnown: true };
const latePair = { cards: ['Fixture A', 'Fixture B'], relevant: true, definitelyTwoCard: true, speed: 2 };

// [case, inputs, February low/warp floor, December low/warp floor]
const rows = [
  ['1 Game Changer + 1 Permanent Fast Mana', { gameChangerCount: 1, permanentFastManaCount: 1 }, 3, 4],
  ['3 Game Changers / 1 Permanent Fast Mana', { gameChangerCount: 3, permanentFastManaCount: 1 }, 3, 4],
  ['6 Game Changers / 3 Permanent Fast Mana', { gameChangerCount: 6, permanentFastManaCount: 3 }, 4, 4],
  ['6 Game Changers / 4 Permanent Fast Mana', { gameChangerCount: 6, permanentFastManaCount: 4 }, 4, 5],
  ['7 Game Changers / 3 Permanent Fast Mana', { gameChangerCount: 7, permanentFastManaCount: 3 }, 4, 5],
  ['relevant definite late combo, Spellbook speed 2', {
    spellbook: { ...cleanSpellbook, bracket: 3, combos: [latePair] },
    twoCardCombos: [{ cards: latePair.cards, count: 2 }],
  }, 3, 4],
  ['mass land denial via tags', { tagData: cleanTags({ massLandDenial: 1 }) }, 4, 5],
  ['1 extra turn via tags', { tagData: cleanTags({ extraTurns: 1 }) }, 2, 1],
  ['2 extra turns via tags', { tagData: cleanTags({ extraTurns: 2 }) }, 3, 4],
];

test('bracket floors follow the dated policy history', () => {
  assert.equal(BRACKET_RULES_VERSION, DECEMBER);
  for (const [name, input, february, december] of rows) {
    const { estimate } = bracketFit({ ...base, ...input });
    assert.equal(estimate.rules_version, DECEMBER, name);
    assert.deepEqual([estimate.low, estimate.axes.warp.min], [december, december],
      `${name}: ${FEBRUARY} expected ${february}, ${DECEMBER} expected ${december}`);
  }
});
