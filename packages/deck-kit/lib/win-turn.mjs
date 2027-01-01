// #1099: a deterministic estimated win turn from signals `analyze` already computes.
// Model win-turn-v1 is a static additive heuristic, not a measurement: its constants are uncalibrated
// (see docs/BRACKET_METHOD.md, "Estimated win turn"). Unknown inputs widen the range and lower
// `confidence`; the turn itself is always a number.
export const WIN_TURN_MODEL = 'win-turn-v1';

const BASE_TURN = 9.5; // a deck at nonland average MV 3.0 with no acceleration, tutors, extra turns or combos
const MIN_TURN = 3;
const MAX_TURN = 12;
const SPREAD = { high: 1, medium: 2, low: 3 };
// Wizards' Bracket 3 text: no cheap two-card combo in "about the first six or so turns".
const EARLY_COMBO_TURN = 6;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// averageMv: nonland average mana value (null when no card has one). fastMana: non-land ramp with MV <= 1.
// rampCount: all ramp cards. comboTurns: the turn each known two-card combo can go off (numbers only).
export function estimateWinTurn({
  averageMv = null,
  unknownMv = 0,
  fastMana = 0,
  rampCount = 0,
  tutors = 0,
  extraTurns = 0,
  comboTurns = [],
  comboChecked = false,
  unknownCards = 0,
} = {}) {
  const components = [];
  const add = (signal, turns, detail) => {
    if (turns !== 0) components.push({ signal, turns: Math.round(turns * 100) / 100, detail });
  };
  add('curve', clamp((averageMv ?? 3) - 3, -1.5, 1.5), `nonland average MV ${averageMv == null ? 'unknown, 3.0 assumed' : averageMv.toFixed(2)}`);
  add('fast mana', -clamp(fastMana * 0.75, 0, 3), `${fastMana} non-land ramp card(s) with MV 1 or less`);
  add('ramp', -clamp((rampCount - fastMana - 8) * 0.1, 0, 1), `${rampCount} ramp card(s), counted above 8`);
  add('tutors', -clamp(tutors * 0.2, 0, 1.5), `${tutors} tutor(s)`);
  add('extra turns', -clamp(extraTurns * 0.3, 0, 1.2), `${extraTurns} extra-turn card(s)`);
  let raw = BASE_TURN + components.reduce((sum, entry) => sum + entry.turns, 0);
  const combo = comboTurns.length ? Math.min(...comboTurns) : null;
  if (combo != null && combo < raw) {
    add('combo', combo - raw, `a two-card combo can go off by turn ${combo}`);
    raw = combo;
  }
  const missing = [
    ...(unknownCards ? [`${unknownCards} unresolved card(s)`] : []),
    ...(unknownMv ? [`${unknownMv} card(s) without a mana value`] : []),
    ...(comboChecked ? [] : ['combos not looked up']),
  ];
  const confidence = missing.length === 0 ? 'high' : missing.length === 1 ? 'medium' : 'low';
  const turn = Math.round(clamp(raw, MIN_TURN, MAX_TURN));
  return {
    model: WIN_TURN_MODEL,
    calibrated: false,
    turn,
    early: Math.max(MIN_TURN, turn - SPREAD[confidence]),
    late: Math.min(MAX_TURN, turn + SPREAD[confidence]),
    confidence,
    missing,
    components,
  };
}

// A combo's turn: the goldfish turn when the kit has one, else Spellbook/Forge's early verdict;
// a late or unknown verdict gives no turn, so it never speeds the estimate up.
export function comboTurn(record) {
  if (typeof record.earliestTurn === 'number') return record.earliestTurn;
  return record.verdict === 'early' || record.verdict === 'conflict' ? EARLY_COMBO_TURN : null;
}
