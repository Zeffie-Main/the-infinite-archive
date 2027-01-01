import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeDeck, bracketFit, BRACKET_RULES_VERSION } from '../lib/analysis.mjs';
import { estimateWinTurn, comboTurn, WIN_TURN_MODEL } from '../lib/win-turn.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';

// #1099: one firm bracket per deck, from Wizards' Commander Brackets as of the Dec 14, 2026 update.
// Pre-2026-12-14 fixture: B1/2 0 GCs, B3 3 GCs, B4+ up to 3 GCs; the current policy adds B4 6/3 caps and B5.
const clean = { massLandDenial: 0, extraTurns: 0, updatedAt: '2026-11-16' };
const noCombos = { tag: 'E', bracket: 1, combos: [] };
// Every source present and clean, so the number is confirmed (confidence high) rather than unchecked.
const firm = (facts = {}) => bracketFit({ tagData: clean, spellbook: noCombos, combosKnown: true, ...facts }).estimate.firm;
const combo = (extra) => ({ cards: ['A', 'B'], relevant: true, definitelyTwoCard: true, speed: 5, ...extra });

test('2026-12-14 firm bracket follows the Game Changer caps: 0 -> 1, 1-3 -> 3, 4-6 -> 4, 7+ -> 5', () => {
  for (const [count, bracket] of [[0, 1], [1, 3], [2, 3], [3, 3], [4, 4], [6, 4], [7, 5], [9, 5]]) {
    assert.equal(firm({ gameChangerCount: count }).bracket, bracket, `${count} Game Changers`);
  }
});

test('2026-12-14 Permanent Fast Mana: B3 allows none, B4 allows 3 of 6, B5 is unrestricted', () => {
  assert.equal(firm({ gameChangerCount: 1, permanentFastManaCount: 1 }).bracket, 4);
  assert.equal(firm({ gameChangerCount: 3, permanentFastManaCount: 1 }).bracket, 4);
  assert.equal(firm({ gameChangerCount: 6, permanentFastManaCount: 3 }).bracket, 4);
  assert.equal(firm({ gameChangerCount: 7, permanentFastManaCount: 3 }).bracket, 5);
  assert.equal(firm({ gameChangerCount: 6, permanentFastManaCount: 4 }).bracket, 5);
  assert.equal(firm({ gameChangerCount: 3, permanentFastManaCount: 0 }).bracket, 3);
  assert.match(firm({ gameChangerCount: 1, permanentFastManaCount: 1 }).reasons.join('; '), /Permanent Fast Mana/);
});

test('2026-12-14 unknown Game Changers keep B1-4 unknown unless a known violation flags', () => {
  const unknown = firm({ unknownGameChangerCount: 1 });
  assert.equal(unknown.bracket, 1);
  assert.equal(unknown.confidence, 'low');
  assert.ok(unknown.unchecked.includes('Game Changers ≤ 0'));
  const over = firm({ gameChangerCount: 7, unknownGameChangerCount: 1 });
  assert.equal(over.bracket, 5);
  assert.equal(over.confidence, 'low');
});

test('2026-12-14 extra turns: one direct effect allowed, two or more or declared intent floor at 4', () => {
  assert.equal(firm({ tagData: { ...clean, extraTurns: 1 } }).bracket, 1);
  assert.equal(firm({ tagData: { ...clean, extraTurns: 2 } }).bracket, 4);
  assert.match(firm({ tagData: { ...clean, extraTurns: 2 } }).reasons.join('; '), /extra-turn/);
  assert.equal(firm({ tagData: { ...clean, extraTurns: 1 }, multipleExtraTurns: false }).bracket, 1);
  const declared = firm({ multipleExtraTurns: true });
  assert.equal(declared.bracket, 4);
  assert.match(declared.reasons.join('; '), /multiple extra turns declared/);
});

test('2026-12-14 mass land denial floors at 5', () => {
  const result = firm({ tagData: { ...clean, massLandDenial: 1 } });
  assert.equal(result.bracket, 5);
  assert.match(result.reasons.join('; '), /mass land denial/);
});

test('2026-12-14 two-card combos: confirmed relevant pairs floor at 4 irrespective speed; arguable only unknown', () => {
  assert.equal(firm({ spellbook: { ...noCombos, combos: [combo({ speed: 5 })] } }).bracket, 4);
  assert.equal(firm({ spellbook: { ...noCombos, combos: [combo({ speed: 3 })] } }).bracket, 4);
  const arguable = firm({ spellbook: { ...noCombos, combos: [combo({ definitelyTwoCard: false, arguablyTwoCard: true })] } });
  assert.equal(arguable.bracket, 1);
  assert.equal(arguable.confidence, 'medium');
  assert.ok(arguable.unchecked.includes('two-card combos'));
});

test('a lock combo floors at 3', () => {
  assert.equal(firm({ spellbook: { ...noCombos, combos: [combo({ definitelyTwoCard: false, speed: 1, lock: true })] } }).bracket, 3);
});

test('the cEDH lean gives 5 only on a rule floor of 4', () => {
  const cedh = { score: 0.6, threshold: 0.5, lean: 'cEDH', source: 'cEDH Decklist Database', date: '2026-11-15' };
  const five = firm({ gameChangerCount: 5, cedh });
  assert.equal(five.bracket, 5);
  assert.match(five.reasons[0], /cEDH decklist overlap 60%/);
  assert.equal(firm({ gameChangerCount: 1, cedh }).bracket, 3, 'a lean below floor 4 never reaches 5');
});

test('a clean deck with every source present is bracket 1 with high confidence and a reason', () => {
  const result = firm();
  assert.deepEqual([result.bracket, result.confidence, result.unchecked], [1, 'high', []]);
  assert.deepEqual(result.reasons, ['no known card or combo breaks bracket 1']);
});

test('the reasons name the rules that stop the next lower bracket', () => {
  const result = firm({ gameChangerCount: 2 });
  assert.equal(result.bracket, 3);
  assert.ok(result.reasons.some((reason) => reason.startsWith('Game Changers ≤ 0: 2 known, cap 0')), result.reasons.join('; '));
});

test('failure case: unchecked sources and unknown cards still return a number, flagged as low confidence', () => {
  const none = bracketFit().estimate;
  assert.equal(none.verdict.status, 'unknown');
  assert.equal(none.firm.bracket, 1);
  assert.equal(none.firm.confidence, 'medium');
  assert.ok(none.firm.unchecked.length > 0);
  const unknown = bracketFit({ gameChangerCount: 4, unknownGameChangerCount: 3, unknownCards: 3 }).estimate.firm;
  assert.equal(unknown.bracket, 4, 'unknown cards never lower a known floor');
  assert.equal(unknown.confidence, 'low');
  assert.ok(unknown.unchecked.includes('3 unresolved card(s)'));
  assert.ok(Number.isInteger(unknown.bracket) && unknown.bracket >= 1 && unknown.bracket <= 5);
});

test('the estimate pins the rules version', () => {
  assert.equal(BRACKET_RULES_VERSION, 'wotc-brackets-2026-12-14');
  assert.equal(bracketFit().estimate.rules_version, BRACKET_RULES_VERSION);
});

test('analyze on a list with an unresolved card still returns a firm bracket and a win turn', async () => {
  const cards = await fixtureCards();
  const deck = makeDeck(cards, { commanders: ['Giada, Font of Hope'], main: ['Sol Ring', ['Plains', 5]] });
  deck.unknown.push({ name: 'Not A Real Card', quantity: 2 });
  const { estimate } = analyzeDeck(deck, { speed: false }).bracket;
  assert.ok(estimate.firm.bracket >= 1 && estimate.firm.bracket <= 5);
  assert.equal(estimate.firm.confidence, 'low');
  assert.equal(Number.isInteger(estimate.win_turn.turn), true);
  assert.ok(estimate.win_turn.missing.includes('2 unresolved card(s)'));
});

const win = (inputs = {}) => estimateWinTurn({ averageMv: 3, comboChecked: true, ...inputs });

test('win turn: a plain deck with every input known sits at the base turn with high confidence', () => {
  const result = win();
  assert.deepEqual([result.model, result.turn, result.confidence, result.calibrated], [WIN_TURN_MODEL, 10, 'high', false]);
  assert.deepEqual([result.early, result.late], [9, 11]);
});

test('win turn: each signal moves the turn the documented way', () => {
  assert.equal(win({ averageMv: 1.5 }).turn, 8);
  assert.equal(win({ averageMv: 4 }).turn, 11);
  assert.equal(win({ fastMana: 2 }).turn, 8, 'two fast-mana cards, -0.75 each');
  assert.equal(win({ fastMana: 10 }).turn, 7, 'fast mana caps at -3');
  assert.equal(win({ rampCount: 18 }).turn, 9, 'ramp above 8 counts 0.1 each, capped at -1');
  assert.equal(win({ tutors: 5 }).turn, 9);
  assert.equal(win({ extraTurns: 2 }).turn, 9);
});

test('win turn: a combo caps the turn, and a late or missing combo turn changes nothing', () => {
  const result = win({ comboTurns: [5, 8] });
  assert.equal(result.turn, 5);
  assert.ok(result.components.some((entry) => entry.signal === 'combo'));
  assert.equal(win({ comboTurns: [12] }).turn, win().turn);
  assert.equal(comboTurn({ earliestTurn: 4, verdict: 'unknown' }), 4);
  assert.equal(comboTurn({ earliestTurn: null, verdict: 'early' }), 6);
  assert.equal(comboTurn({ earliestTurn: null, verdict: 'late' }), null);
  assert.equal(comboTurn({ earliestTurn: 'unknown', verdict: 'unknown' }), null);
});

test('win turn: the turn stays between 3 and 12 for any inputs', () => {
  assert.equal(win({ averageMv: 0.5, fastMana: 9, tutors: 20, extraTurns: 9, comboTurns: [1] }).turn, 3);
  assert.equal(win({ averageMv: 9 }).turn, 11);
});

test('win turn: unknown inputs lower confidence and widen the range but always give a number', () => {
  const known = win();
  const unknown = estimateWinTurn({ unknownCards: 2, unknownMv: 4 });
  assert.equal(Number.isInteger(unknown.turn), true);
  assert.deepEqual(unknown.missing, ['2 unresolved card(s)', '4 card(s) without a mana value', 'combos not looked up']);
  assert.equal(unknown.confidence, 'low');
  assert.ok(unknown.late - unknown.early > known.late - known.early);
  assert.equal(estimateWinTurn({ averageMv: 3 }).confidence, 'medium');
});

test('win turn: the same inputs give the same answer', () => {
  const inputs = { averageMv: 2.7, fastMana: 3, rampCount: 14, tutors: 4, extraTurns: 1, comboTurns: [6] };
  assert.deepEqual(win(inputs), win(inputs));
});
