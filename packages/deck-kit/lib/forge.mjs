import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { inflateRawSync } from 'node:zlib';
import { adjustedRate, winRateInterval } from './stats.mjs';
import { DATA_DIR, ROOT, isLand, normalizeName, requestHeaders } from './util.mjs';
import { mulberry32 } from './sim.mjs';
import { resolvePreconDeck } from './precon-deck.mjs';

export const DECK_LIST_URL = 'https://mtgjson.com/api/v5/DeckList.json';
export const DECK_URL = (fileName) => `https://mtgjson.com/api/v5/decks/${fileName}.json`;
export const PRECON_DIR = path.join(DATA_DIR, 'precons');
export const FORGE_DECKS_DIR = path.join(ROOT, 'my-games', 'forge', 'decks');
export const FORGE_RESULTS_FILE = path.join(ROOT, 'my-games', 'forge-results.jsonl');
export const FORGE_GAMES_FILE = path.join(ROOT, 'my-games', 'forge-games.jsonl');
export const FORGE_JAR = 'forge-gui-desktop-2.0.14-SNAPSHOT-jar-with-dependencies.jar';
export const DEFAULT_FORGE_DIR = path.join(os.homedir(), 'Desktop', 'Forge');

// The one Forge jar in the folder, else the newest version (printed). Plans without jar_name fall back to FORGE_JAR in campaign.mjs.
export async function forgeJarName(forgeDir) {
  const names = (await readdir(forgeDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter((name) => /^forge-gui-desktop-.*-jar-with-dependencies\.jar$/.test(name));
  if (!names.length) throw new Error(`Forge jar not found in ${forgeDir}`);
  if (names.length === 1) return names[0];
  const version = (name) => name.match(/^forge-gui-desktop-(\d+(?:\.\d+)*)/)?.[1] ?? '';
  const sorted = names.sort((a, b) => version(b).localeCompare(version(a), undefined, { numeric: true }));
  const newest = sorted.filter((name) => version(name) === version(sorted[0]));
  if (!version(sorted[0]) || newest.length > 1) throw new Error(`Forge jar is ambiguous in ${forgeDir}: ${newest.join(', ')}`);
  process.stderr.write(`Using the newest Forge jar of ${names.length}: ${sorted[0]}\n`);
  return sorted[0];
}
export const FORGE_CREDIT = 'Opponents: MTGJSON Commander precons.';

function asArray(value) {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

function entryName(entry) {
  return entry?.card?.name ?? entry?.name ?? '';
}

function entryCount(entry) {
  const count = entry?.count ?? entry?.quantity ?? 1;
  return Number.isInteger(count) && count > 0 ? count : 1;
}

export function forgeCardName(value) {
  return String(value ?? '').trim().split(/\s*\/\/\s*/, 1)[0].trim();
}

// renames maps a deck's card name to the Name Forge scripts it under (scanForgeAiFlags().renames).
export function deckToDck({ name, commanders = [], main = [], renames = {} }) {
  const lines = ['[metadata]', `Name=${String(name ?? 'deck').replace(/[\r\n]+/g, ' ')}`, '[Commander]'];
  for (const entry of commanders) {
    const card = forgeCardName(renames[entryName(entry)] ?? entryName(entry));
    if (card) lines.push(`${entryCount(entry)} ${card}`);
  }
  lines.push('[Main]');
  for (const entry of main) {
    const card = forgeCardName(renames[entryName(entry)] ?? entryName(entry));
    if (card) lines.push(`${entryCount(entry)} ${card}`);
  }
  return `${lines.join('\n')}\n`;
}

export function preconDeckToDck(data) {
  return deckToDck({
    name: data.name,
    commanders: asArray(data.commander),
    main: asArray(data.mainBoard),
  });
}

const FORGE_PROBLEM_RE =
  /Could not load deck|No deck found|Card not found|Unknown card|Invalid card|Error loading deck|failed to load|not a valid card|An unsupported card was requested|Forge could not find this card in the Database|OutOfMemoryError|Exception in thread|FLATMC-FAILURES[^\n]*Exception|missing[^\n]*SVar|SVar[^\n]*(?:missing|not found)/i;

// These SVar fallback warnings are benign; see README.md (Forge baseline rules). Any new pair needs the same source check.
// A null card means any card: 'ConvertedManaCost' stays literal only in `DB$ Play | PlayCost$` (Amped Raptor, Bismuth Mindrender,
// Anrakyr) and only in PlayAi's affordability check; PlayEffect.resolve and every other cost path substitute the real value.
const BENIGN_SVAR_FALLBACKS = [['Excess', 'Windswift Slice'], ['Double', 'Junk Jet'], ['Double', 'Unnatural Growth'],
  ['Double', 'Overclocked Electromancer'], ['Double', 'Devilish Valet'], ['Excess', 'Cramped Vents'],
  ['Excess', 'Cramped Vents // Access Maze'], ['ConvertedManaCost', null],
  ['Double', 'Choose Your Weapon'], ['Double', 'God-Eternal Rhonas'],
  ['Double', "Tifa's Limit Break"], ['Triple', "Tifa's Limit Break"],
  ['Double', 'Legion Leadership'], ['Double', 'Zopandrel, Hunger Dominus'],
  ['X', 'Strength-Testing Hammer']];
export function isBenignSvarFallback(svar, card) {
  return BENIGN_SVAR_FALLBACKS.some(([name, owner]) => name === svar && (owner == null || owner === card));
}
const regexEscape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BENIGN_SVAR_FALLBACK_RE = new RegExp(
  `^SVar '(?:${BENIGN_SVAR_FALLBACKS.map(([svar, card]) => `${regexEscape(svar)}' not found in ability, fallback to Card \\(${card == null ? '[^)]+' : regexEscape(card)}\\)`).join('|')})`,
);

// Case-sensitive on purpose: a package-qualified class anywhere in the line counts, a bare "Ignoring FooException" does not.
const JAVA_FAILURE_RE = /\b(?:[a-z_][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error)\b/;
const isForgeProblem = (line) =>
  (!BENIGN_SVAR_FALLBACK_RE.test(line) && FORGE_PROBLEM_RE.test(line)) || JAVA_FAILURE_RE.test(line);

// Forge's sim AI gives each decision a fixed wall-clock budget. A miss prints a TimeoutException trace on stderr
// and an "AI eval thread at timeout:" profiler sample on stdout; an exception inside the eval thread is wrapped in
// an ExecutionException. Forge catches both and continues, so they are notes, not screen failures. An exception on
// the game thread (the CardView NullPointerException, for example) still aborts the game and stays a problem.
const AI_TIMEOUT_MARKER_RE = /^\s*AI eval thread at timeout:/;
const AI_CONTAINED_HEADERS = new Set(['java.util.concurrent.TimeoutException', 'java.util.concurrent.ExecutionException']);
const AI_EVAL_FRAME = 'forge.ai.AiController.chooseSpellAbilitiesToPlayFromList';
const TRACE_HEADER_RE = /^\s*(?:Exception in thread "[^"]*" )?((?:[a-z_][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error))\b/;
const TRACE_FRAME_RE = /^\s*at\s+\S/;
const TRACE_CAUSED_RE = /^\s*Caused by:/;
const TRACE_MORE_RE = /^\s*\.\.\.\s+\d+\s+more\s*$/;
const TRACE_DOTTED_FRAME_RE = /^\s*at\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)/;
// Errors and InterruptedException are fatal even when the header says ExecutionException: the AI thread wrapping
// a StackOverflowError is not a decision it recovered from.
const TRACE_FATAL_RE = /\b(?:[a-z_][\w$]*\.)+[A-Z][\w$]*Error\b|\bInterruptedException\b/;

// A streaming scanner shared by stdout (inside the parser) and stderr. It groups an exception header, its frames,
// "... N more" lines and "Caused by:" sections into one trace and decides as soon as the top section's first
// `forge.` frame is known. Everything outside a trace keeps the old per-line rules.
export function createForgeProblemScanner() {
  const problems = new Set();
  const notes = { ai_timeouts: 0, ai_eval_errors: [] };
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let trace = null;
  let profilerSample = false;

  const addProblem = (line) => {
    if (problems.size < 50 && isForgeProblem(line)) problems.add(line.trim());
  };
  const addAiEvalError = (line) => {
    const text = line.trim().slice(0, 300);
    if (!text || notes.ai_eval_errors.includes(text) || notes.ai_eval_errors.length >= 10) return;
    notes.ai_eval_errors.push(text);
  };
  // A pending trace has not met its first top-section `forge.` frame yet. Once it is known to be a problem, its
  // matching lines are emitted and later lines can be judged as they arrive.
  const markProblem = (active) => {
    if (active.status === 'problem') return;
    active.status = 'problem';
    for (const line of active.problemLines) addProblem(line);
    active.problemLines.clear();
  };
  const addTraceLine = (line) => {
    if (TRACE_FATAL_RE.test(line)) trace.fatal = true;
    if (isForgeProblem(line)) {
      if (trace.status === 'problem') addProblem(line);
      else if (trace.problemLines.size < 50) trace.problemLines.add(line.trim());
    }
    if (TRACE_CAUSED_RE.test(line)) {
      trace.section = 'caused';
      trace.firstCausedBy ??= line.trim();
      // A "Caused by:" section ends the top section: no top forge frame can appear after it.
      if (trace.status === 'pending') markProblem(trace);
    } else if (trace.section === 'top' && trace.topForgeFrame == null) {
      const frame = TRACE_DOTTED_FRAME_RE.exec(line)?.[1];
      if (frame?.startsWith('forge.')) {
        trace.topForgeFrame = frame;
        if (trace.status === 'pending') {
          if (AI_CONTAINED_HEADERS.has(trace.headerClass) && frame === AI_EVAL_FRAME) trace.status = 'ai';
          else markProblem(trace);
        }
      }
    }
    if (trace.status === 'ai' && trace.fatal) markProblem(trace);
  };
  const flushTrace = () => {
    if (!trace) return;
    const finished = trace;
    trace = null;
    if (finished.status === 'pending') markProblem(finished);
    if (finished.status === 'problem') return;
    if (finished.headerClass === 'java.util.concurrent.ExecutionException' && finished.firstCausedBy) {
      addAiEvalError(finished.firstCausedBy);
    }
  };
  const line = (raw) => {
    const text = raw.trimEnd();
    if (!text) { flushTrace(); profilerSample = false; return; }
    if (AI_TIMEOUT_MARKER_RE.test(text)) {
      flushTrace();
      notes.ai_timeouts += 1;
      profilerSample = true;
      return;
    }
    if (profilerSample && TRACE_FRAME_RE.test(text)) return;
    const continuation = TRACE_FRAME_RE.test(text) || TRACE_MORE_RE.test(text) || TRACE_CAUSED_RE.test(text);
    if (continuation) {
      if (trace) { addTraceLine(text); return; }
      profilerSample = false;
      addProblem(text);
      return;
    }
    flushTrace();
    profilerSample = false;
    const header = TRACE_HEADER_RE.exec(text)?.[1];
    if (header) {
      trace = { headerClass: header, section: 'top', topForgeFrame: null, firstCausedBy: null,
        fatal: TRACE_FATAL_RE.test(text), problemLines: new Set(), status: 'pending' };
      if (isForgeProblem(text)) trace.problemLines.add(text.trim());
      if (trace.fatal || !AI_CONTAINED_HEADERS.has(header)) markProblem(trace);
      return;
    }
    addProblem(text);
  };

  return {
    problems,
    notes,
    line,
    push(chunk) {
      buffered += decoder.write(chunk);
      let index = buffered.indexOf('\n');
      while (index >= 0) {
        line(buffered.slice(0, index).replace(/\r$/, ''));
        buffered = buffered.slice(index + 1);
        index = buffered.indexOf('\n');
      }
    },
    end() {
      buffered += decoder.end();
      if (buffered) line(buffered.replace(/\r$/, ''));
      buffered = '';
      flushTrace();
      return { problems: [...problems], notes: { ai_timeouts: notes.ai_timeouts, ai_eval_errors: [...notes.ai_eval_errors] } };
    },
  };
}

// Both streams at once, for callers that only have the captured text (tests, receipt analysis, the runner's own
// stdout parser keeps its own scanner because the two streams arrive independently).
export function scanForgeProblems(batch) {
  const scanner = createForgeProblemScanner();
  scanner.push(`${batch.stdout ?? ''}\n${batch.stderr ?? ''}`);
  return scanner.end();
}

// `-a` appends ` [Profile]` to header and winner names; only these known profile names are suffixes.
const AI_PROFILE_SUFFIX_RE = /\s+\[(?:Default|Cautious|Reckless|Experimental|Hard|Hardest)\]$/;
const stripProfileSuffix = (name, aiProfiles) => (aiProfiles ? String(name).replace(AI_PROFILE_SUFFIX_RE, '') : String(name));

function forgeSeat(value) {
  const match = /^\s*Ai\((\d+)\)-(.+)$/i.exec(String(value ?? ''));
  return match ? { seat: Number.parseInt(match[1], 10), name: match[2].trim() } : null;
}

function stripCardId(value) {
  return String(value ?? '').replace(/\s*\(\d+\)\s*$/, '').trim();
}

// A log's `Turn: Turn N (player)` N is Forge's global turn counter (one increment per player turn, resets each game),
// so a round is a full trip around the table: the highest own-turn count any player has reached. `Game Outcome: Turn R`
// is Forge's ceil(lastGlobalTurn / 2), which only matches rounds in 1v1; it is kept for the old summary, not for records.
// A loser's round is their observed life-reaching-0 round; Forge prints every loss at game end, so an unobserved
// elimination (poison, commander damage) stays null instead of borrowing the final round.
export function createForgeParser({ lineup = [], onRecord = null, aiProfiles = null } = {}) {
  const results = [];
  const records = [];
  const scanner = createForgeProblemScanner();
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let game = null;

  const entryFor = (seat, name) => lineup[seat - 1] ?? { key: name, name };
  const note = (state, seat, name) => {
    if (!state.names.has(seat)) state.names.set(seat, name);
    return entryFor(seat, state.names.get(seat)).key;
  };
  const roundOf = (state) => {
    let round = 0;
    for (const turns of state.turns.values()) if (turns > round) round = turns;
    return round;
  };
  const newGame = () => ({
    number: records.length + 1,
    active: false,
    logged: false,
    names: new Map(),
    turns: new Map(),
    lastGlobalTurn: null,
    activeSeat: null,
    telemetry: { schema_version: 2, starting_player: null,
      turn_log: { starts_at_one: null, contiguous: null, ended_with_result: false }, turns: [], lands: [], casts: [] },
    lands: new Map(),
    spells: new Map(),
    damage: new Map(),
    mulligans: new Map(),
    kept: new Set(),
    commander: new Map(),
    dead: new Map(),
    losers: new Map(),
    winnerSeat: null,
    draw: false,
    clocked: false,
    duration: null,
    outcomeTurn: null,
    result: false,
  });
  const current = () => (game ??= newGame());
  const turnContext = (state, seat) => ({
    global_turn: state.lastGlobalTurn,
    own_turn: state.telemetry.turn_log.starts_at_one && state.telemetry.turn_log.contiguous ? state.turns.get(seat) ?? 0 : null,
    active_player: state.activeSeat == null ? null : entryFor(state.activeSeat, state.names.get(state.activeSeat)).key,
  });

  const finishGame = () => {
    const state = game;
    game = null;
    if (!state?.active) return;
    const players = {};
    const stats = {};
    for (const [seat, name] of [...state.names].sort(([a], [b]) => a - b)) {
      players[`Ai(${seat})-${name}`] = entryFor(seat, name).key;
      const key = entryFor(seat, name).key;
      if (stats[key]) continue;
      stats[key] = {
        rounds: state.turns.get(seat) ?? (state.logged && state.turns.size ? 0 : null),
        commander_round: state.commander.get(seat) ?? null,
        mulligans: state.kept.has(seat) ? (state.mulligans.get(seat) ?? 0) : null,
        lands: state.logged ? (state.lands.get(seat) ?? []) : null,
        spells: state.logged ? (state.spells.get(seat) ?? []) : null,
        damage_taken: state.logged ? Object.fromEntries(state.damage.get(seat) ?? []) : null,
      };
    }
    const losers = {};
    for (const [seat, loss] of state.losers) losers[entryFor(seat, state.names.get(seat)).key] = loss;
    const won = state.result && !state.draw && !state.clocked && state.winnerSeat != null;
    state.telemetry.turn_log.ended_with_result = state.result;
    const record = {
      game: state.number,
      players,
      winner: won ? entryFor(state.winnerSeat, state.names.get(state.winnerSeat)).key : null,
      win_round: won ? roundOf(state) || null : null,
      losers: state.result ? losers : null,
      duration_ms: state.duration,
      draw: state.draw && !state.clocked,
      // A clock cut is not a real draw: leave it out of win rates like any other stopped game.
      stopped: !state.result || state.clocked,
      stats,
      telemetry: state.telemetry,
    };
    records.push(record);
    onRecord?.(record);
  };

  const handleLine = (raw) => {
    const line = raw.trimEnd();
    if (!line) return;
    scanner.line(line);
    if (/Stopping slow match as draw/i.test(line)) {
      const state = current();
      state.active = true;
      state.clocked = true;
      return;
    }

    const start = line.indexOf('Game Result:');
    if (start >= 0) {
      const state = current();
      state.active = true;
      let match = line.slice(start).match(/^Game Result:\s*Game\s+(\d+)\s+ended in a Draw!\s*Took\s+(\d+)\s*ms\./i);
      if (match) {
        state.result = true;
        state.draw = true;
        state.duration = Number.parseInt(match[2], 10);
        state.number = Number.parseInt(match[1], 10);
        if (!state.clocked) results.push({ game: state.number, winner: null, seat: null, draw: true, turn: state.outcomeTurn, ms: state.duration });
        finishGame();
        return;
      }
      match = line
        .slice(start)
        .match(/^Game Result:\s*Game\s+(\d+)\s+ended in\s+(\d+)\s*ms\.\s+(.+?)\s+has won!/i);
      if (match) {
        const seat = match[3].match(/^\s*Ai\((\d+)\)-/i);
        state.result = true;
        state.duration = Number.parseInt(match[2], 10);
        state.number = Number.parseInt(match[1], 10);
        state.winnerSeat = seat ? Number.parseInt(seat[1], 10) : null;
        const winner = stripProfileSuffix(match[3].replace(/^\s*Ai\(\d+\)-\s*/i, '').trim(), aiProfiles);
        if (state.winnerSeat != null) note(state, state.winnerSeat, winner);
        results.push({
          game: state.number,
          winner,
          seat: state.winnerSeat,
          draw: false,
          turn: state.outcomeTurn,
          ms: state.duration,
        });
        finishGame();
        return;
      }
    }

    const outcomeTurn = line.match(/^Game Outcome:\s*Turn\s+(\d+)/i);
    if (outcomeTurn) {
      const state = current();
      state.active = true;
      state.outcomeTurn = Number.parseInt(outcomeTurn[1], 10);
      return;
    }
    const outcome = line.match(/^Game Outcome:\s*(Ai\(\d+\)-.+?) has (won|lost) because (.+)$/i);
    if (outcome) {
      const who = forgeSeat(outcome[1]);
      if (!who) return;
      const state = current();
      state.active = true;
      note(state, who.seat, who.name);
      if (outcome[2].toLowerCase() === 'won') state.winnerSeat = who.seat;
      else state.losers.set(who.seat, { reason: outcome[3].trim(), round: state.dead.get(who.seat) ?? null });
      return;
    }

    if (/^Ai\(\d+\)-.* vs .* - .* of Commander/.test(line)) {
      if (game?.active) finishGame();
      const state = current();
      state.active = true;
      for (const part of line.replace(/ - .*$/, '').split(' vs ')) {
        const who = forgeSeat(part);
        // `-a` adds ` [Profile]` to header names only; in-game lines use the bare name.
        if (who) note(state, who.seat, stripProfileSuffix(who.name, aiProfiles));
      }
      return;
    }

    let match = line.match(/^Mulligan:\s*(Ai\(\d+\)-.+?) has (mulliganed down to \d+ cards|kept a hand of \d+ cards)/i);
    if (match) {
      const who = forgeSeat(match[1]);
      if (!who) return;
      if (game?.kept.has(who.seat)) finishGame();
      const state = current();
      state.active = true;
      note(state, who.seat, who.name);
      if (match[2].toLowerCase().startsWith('kept')) state.kept.add(who.seat);
      else state.mulligans.set(who.seat, (state.mulligans.get(who.seat) ?? 0) + 1);
      return;
    }

    match = line.match(/^Turn:\s*Turn\s+(\d+)\s+\((Ai\(\d+\)-.+)\)$/);
    if (match) {
      const who = forgeSeat(match[2]);
      if (!who) return;
      if (match[1] === '1' && game?.turns.size) finishGame();
      const state = current();
      state.active = true;
      state.logged = true;
      note(state, who.seat, who.name);
      state.turns.set(who.seat, (state.turns.get(who.seat) ?? 0) + 1);
      const globalTurn = Number(match[1]);
      const trace = state.telemetry;
      if (!trace.turns.length) {
        trace.turn_log.starts_at_one = globalTurn === 1;
        trace.turn_log.contiguous = globalTurn === 1;
        if (globalTurn === 1) trace.starting_player = entryFor(who.seat, who.name).key;
      } else if (globalTurn !== state.lastGlobalTurn + 1) trace.turn_log.contiguous = false;
      state.lastGlobalTurn = globalTurn;
      state.activeSeat = who.seat;
      trace.turns.push({ global_turn: globalTurn, player: entryFor(who.seat, who.name).key,
        own_turn: turnContext(state, who.seat).own_turn, own_turns_seen: state.turns.get(who.seat) });
      return;
    }

    match = line.match(/^Land:\s*(Ai\(\d+\)-.+?) played (.+)$/);
    if (match) {
      const who = forgeSeat(match[1]);
      if (!who) return;
      const state = current();
      state.active = true;
      note(state, who.seat, who.name);
      state.telemetry.lands.push({ player: entryFor(who.seat, who.name).key, card: stripCardId(match[2]), ...turnContext(state, who.seat) });
      const round = roundOf(state);
      if (!round) return;
      state.logged = true;
      const lands = state.lands.get(who.seat) ?? [];
      while (lands.length < round) lands.push(0);
      lands[round - 1] += 1;
      state.lands.set(who.seat, lands);
      return;
    }

    match = line.match(/^Add To Stack:\s*(Ai\(\d+\)-.+?) cast (.+)$/);
    if (match) {
      const who = forgeSeat(match[1]);
      if (!who) return;
      const card = stripCardId(match[2].split(/\s+targeting\s+/i)[0]);
      if (!card) return;
      const state = current();
      state.active = true;
      note(state, who.seat, who.name);
      const commanders = entryFor(who.seat, who.name).commanders;
      state.telemetry.casts.push({ player: entryFor(who.seat, who.name).key, card, ...turnContext(state, who.seat),
        is_commander: Array.isArray(commanders) ? commanders.includes(card) : null });
      const round = roundOf(state);
      if (!round) return;
      state.logged = true;
      const spells = state.spells.get(who.seat) ?? [];
      spells.push([card, round]);
      state.spells.set(who.seat, spells);
      if (commanders?.includes(card) && !state.commander.has(who.seat)) state.commander.set(who.seat, round);
      return;
    }

    match = line.match(/^Damage:\s*(.+)\s+\(\d+\) deals (\d+)(?: non-combat| combat)? damage to (.+?)\.?$/i);
    if (match) {
      const target = forgeSeat(match[3]);
      if (!target) return;
      const state = current();
      state.active = true;
      state.logged = true;
      note(state, target.seat, target.name);
      const dealt = state.damage.get(target.seat) ?? new Map();
      const card = stripCardId(match[1]);
      dealt.set(card, (dealt.get(card) ?? 0) + Number.parseInt(match[2], 10));
      state.damage.set(target.seat, dealt);
      return;
    }

    match = line.match(/^Life:\s*Life:\s*(Ai\(\d+\)-.+?) (-?\d+) > (-?\d+)$/);
    if (match) {
      const who = forgeSeat(match[1]);
      if (!who) return;
      const state = current();
      state.active = true;
      state.logged = true;
      note(state, who.seat, who.name);
      if (Number.parseInt(match[2], 10) > 0 && Number.parseInt(match[3], 10) <= 0 && !state.dead.has(who.seat)) {
        state.dead.set(who.seat, roundOf(state));
      }
    }
  };

  return {
    push(chunk) {
      buffered += decoder.write(chunk);
      let index = buffered.indexOf('\n');
      while (index >= 0) {
        handleLine(buffered.slice(0, index).replace(/\r$/, ''));
        buffered = buffered.slice(index + 1);
        index = buffered.indexOf('\n');
      }
    },
    end() {
      buffered += decoder.end();
      if (buffered) handleLine(buffered.replace(/\r$/, ''));
      buffered = '';
      finishGame();
      const scanned = scanner.end();
      return { results, records, problems: scanned.problems, notes: scanned.notes };
    },
    results,
    records,
    problems: scanner.problems,
    notes: scanner.notes,
  };
}

export function parseForgeOutput(output) {
  const parser = createForgeParser();
  parser.push(output);
  return parser.end().results;
}

export function forgeProblems(batch) {
  return scanForgeProblems(batch).problems.slice(0, 10);
}

// Mask the only parts of a Forge stdout that vary between replays of the same seed on the same pins:
// the log4j startup timestamps, the three wall-clock durations (`\d+ ms` and `Match Duration`), and nothing
// else. Card instance ids `(N)` and the seed line are deterministic, so they are left alone (check-replay).
export function normalizeForgeLog(text) {
  return String(text)
    .replace(/^\d{2}:\d{2}:\d{2}(?=\s+\[INFO \])/gm, 'HH:MM:SS')
    .replace(/\d+\s+ms\b/g, '<ms>')
    .replace(/\bMatch Duration\s+\d+m\s*:\s*\d+s\b/g, 'Match Duration <duration>');
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The process may have already exited.
  }
}

// Forge's clock cuts a single stuck game; the process watchdog is the backstop, with one spare game's time for JVM startup.
export function forgeTimeouts(maxMinutes, games) {
  const timeoutMs = Math.round(maxMinutes * 60000 * (games + 1));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > 24 * 60 * 60 * 1000) throw new Error(`Forge batch watchdog cannot exceed 24 hours (${games} games per batch x ${maxMinutes} min); raise --pods or lower --max-minutes`);
  return {
    clockSeconds: Math.max(1, Math.round(maxMinutes * 60)),
    timeoutMs,
  };
}

// The same default as forge-baseline: 1v1 games are quick, 4-player games are not.
export function forgeDefaultMaxMinutes(players) {
  if (![2, 4].includes(players)) throw new Error('--players must be 2 or 4');
  return players === 2 ? 15 : 60;
}

export function forgeChildEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name)));
}

export async function runForgeBatch({
  forgeDir,
  jarName = FORGE_JAR,
  decksDir,
  deckArgs,
  games,
  timeoutMs,
  clockSeconds = 2147483647,
  memory = 4096,
  lineup = [],
  onRecord = null,
  onStdout = null,
  onStderr = null,
  onSpawn = null,
  javaBin = 'java',
  signal: abortSignal = null,
  spawnImpl = spawn,
  killTree = killProcessTree,
  seed = null,
  aiProfiles = null,
  monteCarlo = null,
  env = null,
}) {
  const simFlags = [];
  if (seed != null) {
    if (!Number.isInteger(seed) || seed < 1 || seed > 2147483647) throw new Error(`Forge seed must be an integer from 1 to 2147483647: ${seed}`);
    simFlags.push('-s', String(seed));
  }
  if (aiProfiles != null) {
    if (!Array.isArray(aiProfiles) || aiProfiles.length !== deckArgs.length) throw new Error('aiProfiles needs one profile per deck, in deck order');
    const known = await forgeAiProfiles(forgeDir);
    const bad = aiProfiles.find((name) => !known.includes(name));
    if (bad !== undefined) throw new Error(`unknown Forge AI profile: ${bad} (known: ${known.join(', ')})`);
    simFlags.push('-a', ...aiProfiles);
  }
  if (monteCarlo != null) {
    if (!['on', 'max', 'off'].includes(monteCarlo)) throw new Error(`Forge monteCarlo must be on, max or off: ${monteCarlo}`);
    simFlags.push('-mc', monteCarlo);
  }
  if (env != null && (typeof env !== 'object' || Object.values(env).some((value) => typeof value !== 'string'))) throw new Error('Forge env must map names to strings');
  const args = [
    `-Xmx${memory}m`,
    '-Dfile.encoding=UTF-8',
    '-jar',
    path.join(forgeDir, jarName),
    'sim',
    '-d',
    ...deckArgs,
    '-D',
    decksDir,
    '-f',
    'Commander',
    '-n',
    String(games),
    // Forge's own per-game clock ends a stuck AI loop as a draw, which the parser records as stopped.
    '-c',
    String(clockSeconds),
    ...simFlags,
  ];
  const started = Date.now();
  return new Promise((resolve) => {
    const parser = createForgeParser({ lineup, onRecord, aiProfiles });
    const stderrScanner = createForgeProblemScanner();
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;
    let killTimer;
    let child;
    let spawnReceiptError = null;
    let cancelled = false;
    const abort = () => {
      cancelled = true;
      if (child?.pid) {
        try { killTree(child.pid); } catch { /* The watchdog remains the backstop. */ }
        killTimer = setTimeout(() => finish(null, null), 10000);
      }
    };
    const finish = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      abortSignal?.removeEventListener('abort', abort);
      const parsed = parser.end();
      const scanned = stderrScanner.end();
      const aiEvalErrors = [...new Set([...parsed.notes.ai_eval_errors, ...scanned.notes.ai_eval_errors])].slice(0, 10);
      resolve({
        results: parsed.results,
        records: parsed.records,
        stopped: Math.max(0, games - parsed.results.length),
        timedOut,
        code,
        signal,
        spawnError: spawnError ?? spawnReceiptError,
        cancelled,
        problems: [...new Set([...parsed.problems, ...scanned.problems])].slice(0, 10),
        notes: { ai_timeouts: parsed.notes.ai_timeouts + scanned.notes.ai_timeouts, ai_eval_errors: aiEvalErrors },
        stderr,
        wallMs: Date.now() - started,
        args: [javaBin, ...args],
        ...(env && { env }),
      });
    };
    if (abortSignal?.aborted) { cancelled = true; finish(null, null, 'cancelled before launch'); return; }
    try {
      // Forge's user dir is userDir= in <forgeDir>\forge.profile.properties, else %APPDATA%\Forge, so env.APPDATA isolates it; %LOCALAPPDATA% and Forge's cache stay shared.
      child = spawnImpl(javaBin, args, { cwd: forgeDir, windowsHide: true, env: forgeChildEnv({ ...process.env, ...env }) });
    } catch (error) {
      finish(null, null, error.message);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        killTree(child.pid);
      } catch {
        // A failed kill still falls through to the close/fallback path.
      }
      killTimer = setTimeout(() => finish(null, null), 10000);
    }, timeoutMs);
    abortSignal?.addEventListener('abort', abort, { once: true });
    // A throwing caller callback must not escape the stream handler and leave Java running.
    const callback = (fn, chunk) => {
      if (!fn) return;
      try { fn(chunk); }
      catch (error) {
        spawnReceiptError ??= `output callback failed: ${error.message}`;
        try { killTree(child.pid); } catch { /* Retain the timeout backstop. */ }
        killTimer ??= setTimeout(() => finish(null, null), 10000);
      }
    };
    child.stdout?.on('data', (chunk) => {
      callback(onStdout, chunk);
      parser.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      callback(onStderr, chunk);
      stderr += chunk;
      stderrScanner.push(chunk);
    });
    child.once('spawn', () => {
      try { onSpawn?.({ pid: child.pid, args: [javaBin, ...args] }); }
      catch (error) {
        spawnReceiptError = `process receipt failed: ${error.message}`;
        try { killTree(child.pid); } catch { /* Retain the timeout backstop. */ }
        killTimer = setTimeout(() => finish(null, null), 10000);
      }
    });
    child.once('error', (error) => finish(null, null, error.message));
    child.once('close', (code, signal) => finish(code, signal));
  });
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, { headers: requestHeaders() });
  if (!response.ok) throw new Error(`MTGJSON request failed (HTTP ${response.status}) for ${url}`);
  return response.json();
}

async function cachedJson(file, url, fetchImpl) {
  const cached = await readJson(file);
  if (cached) return cached;
  const data = await fetchJson(url, fetchImpl);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data), 'utf8');
  return data;
}

// The pinned DeckList.json is cached forever by cachedJson. The explicit refresh
// uses this one-shot fetch instead, so it validates the whole catalog before
// anything writes a new pin and never replaces the live file.
export async function fetchPreconCatalog({ fetchImpl = fetch } = {}) {
  const list = await fetchJson(DECK_LIST_URL, fetchImpl);
  const decks = commanderPrecons(list);
  if (!decks.length) throw new Error('MTGJSON returned no Commander precons from 2023 on');
  return { list, decks, count: Array.isArray(list?.data) ? list.data.length : 0 };
}

export function preconAgeNotice(storedDate, mtime, now) {
  const stored = storedDate && Number.isFinite(Date.parse(storedDate));
  const date = new Date(stored ? storedDate : mtime);
  if (!Number.isFinite(date.getTime())) return 'Precon list: MTGJSON, date unknown, pinned so results stay repeatable; refresh with node kit.mjs forge-baseline --refresh-catalog.';
  const days = Math.max(0, Math.floor((new Date(now) - date) / 86400000));
  return `Precon list: MTGJSON, dated ${date.toISOString().slice(0, 10)}${stored ? '' : ' (file mtime)'} (${days} day${days === 1 ? '' : 's'} old), pinned so results stay repeatable; refresh with node kit.mjs forge-baseline --refresh-catalog.`;
}

export async function preconCatalogNotice(cacheDir = PRECON_DIR) {
  const file = path.join(cacheDir, 'DeckList.json');
  const list = await readJson(file);
  const mtime = (await stat(file).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }))?.mtime;
  return preconAgeNotice(list?.meta?.date, mtime ?? NaN, new Date());
}

// Collector's Editions repeat a regular precon's list.
function commanderPrecons(list) {
  return asArray(list?.data).filter((deck) => deck.type === 'Commander Deck' && deck.releaseDate >= '2023-01-01' && !/Collector/i.test(deck.name));
}

export async function loadPreconCatalog({ cacheDir = PRECON_DIR, fetchImpl = fetch } = {}) {
  const list = await cachedJson(path.join(cacheDir, 'DeckList.json'), DECK_LIST_URL, fetchImpl);
  const decks = commanderPrecons(list);
  if (!decks.length) throw new Error('MTGJSON returned no Commander precons from 2023 on');
  return decks;
}

export async function loadPrecon(fileName, { cacheDir = PRECON_DIR, fetchImpl = fetch } = {}) {
  const clean = String(fileName ?? '').trim().replace(/\.json$/i, '');
  if (!/^[A-Za-z0-9._-]+$/.test(clean)) throw new Error(`invalid precon file name: ${fileName}`);
  const json = await cachedJson(path.join(cacheDir, `${clean}.json`), DECK_URL(clean), fetchImpl);
  if (!json.data) throw new Error(`MTGJSON deck ${clean} has no data`);
  return { ...json.data, fileName: clean };
}

export function forgeCommanderDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Forge', 'decks', 'commander');
}

const DEFAULT_AI_PROFILES = ['Default', 'Cautious', 'Reckless', 'Experimental'];
// The profiles Forge ships in res\ai, else the four standard ones (test or unreadable installs).
export async function forgeAiProfiles(forgeDir) {
  const names = (await readdir(path.join(forgeDir, 'res', 'ai')).catch(() => [])).filter((n) => n.endsWith('.ai')).map((n) => n.slice(0, -3));
  return names.length ? names : DEFAULT_AI_PROFILES;
}

const jarVersions = new Map();
const warnedUnknownJarVersions = new Set();
// Implementation-Version from the jar manifest (Forge stores it as the first zip entry); null when unreadable.
export function forgeJarVersion(jarFile) {
  if (jarVersions.has(jarFile)) return jarVersions.get(jarFile);
  let version = null;
  try {
    const fd = openSync(jarFile, 'r');
    try {
      const head = Buffer.alloc(65536);
      const read = readSync(fd, head, 0, head.length, 0);
      const nameLength = head.readUInt16LE(26), extraLength = head.readUInt16LE(28), size = head.readUInt32LE(18), start = 30 + nameLength + extraLength;
      if (head.readUInt32LE(0) === 0x04034b50 && head.toString('latin1', 30, 30 + nameLength) === 'META-INF/MANIFEST.MF' && start + size <= read) {
        const body = head.subarray(start, start + size);
        const text = (head.readUInt16LE(8) === 8 ? inflateRawSync(body) : body).toString('utf8');
        version = /^Implementation-Version:\s*(\S+)/m.exec(text)?.[1] ?? null;
      }
    } finally { closeSync(fd); }
  } catch { /* Unknown version: treated as current Forge. */ }
  jarVersions.set(jarFile, version);
  return version;
}

// Forge resolves a .dck arg as <dir>\<arg>: 2.0.16 uses -D as <dir>; 2.0.14 ignored -D and used its commander folder.
// Pass decksDir (the -D value) and the jar to pick the right base; jar names are unreliable because research homes alias 2.0.16 as 2.0.14.
// An unreadable jar version counts as current Forge. shortcut: 2.0.15 is untested and treated as legacy; check it before using that build.
export function forgeDeckArg(deckFile, decksDir = null, forgeDir = null, jarName = FORGE_JAR) {
  const jarFile = forgeDir ? path.join(forgeDir, jarName ?? FORGE_JAR) : null;
  const version = jarFile ? forgeJarVersion(jarFile) : null;
  if (jarFile && version == null && !warnedUnknownJarVersions.has(jarFile)) {
    warnedUnknownJarVersions.add(jarFile);
    process.stderr.write(`warning: unknown Forge jar version in ${jarFile}; assuming a modern build and the -D deck path\n`);
  }
  const [major, minor, patch] = (version ?? '').split(/[.-]/).map(Number);
  const legacy = !decksDir || (major === 2 && minor === 0 && patch < 16);
  const relative = path.relative(legacy ? forgeCommanderDir() : decksDir, deckFile);
  if (path.isAbsolute(relative)) throw new Error(`Forge deck ${deckFile} is on a different drive than its deck folder`);
  return relative;
}

// Games per opponent pod when no pod count is given: more pods mean intervals that reflect the opponent mix.
export const GAMES_PER_POD = 20;

// How far into a run opponents and seats vary. per-pod is the default and the old behaviour.
export const FORGE_VARY_MODES = ['per-pod', 'per-game'];

// Seed-stream constants; rationale in docs/BASELINE_RESEARCH.md, retired in #639 (see git history).
const FORGE_SEED_XOR = 0x9e3779b9;
const SEAT_SEED_XOR = 0x85ebca6b;

export function parseForgeVary(value = 'per-pod') {
  if (!FORGE_VARY_MODES.includes(value)) throw new Error(`--vary must be per-pod or per-game: ${value}`);
  return value;
}

// One Forge seed (1 to 2^31-1) per process, from its own stream so the opponent shuffle stays as before.
function podSeeds(seed, count) {
  const rng = mulberry32((seed ^ FORGE_SEED_XOR) >>> 0);
  return Array.from({ length: count }, () => 1 + Math.floor(rng() * 2147483646));
}

function shuffleInPlace(entries, rng) {
  for (let swap = entries.length - 1; swap > 0; swap -= 1) {
    const pick = Math.floor(rng() * (swap + 1));
    [entries[swap], entries[pick]] = [entries[pick], entries[swap]];
  }
  return entries;
}

// One Forge process per game. Pod numbers and pod sizes stay the same as per-pod, so the pod bootstrap is unchanged.
function perGameBatches(pool, { games, players, seed, ownDeck, podSizes }) {
  const needed = players - 1;
  const forgeSeeds = podSeeds(seed, games);
  const opponentRng = mulberry32(seed);
  const seatRng = mulberry32((seed ^ SEAT_SEED_XOR) >>> 0);
  // Seat stream: shuffle every block of `players` games, so each full block covers every seat once.
  const seats = [];
  for (let start = 0; start < games; start += players) {
    const block = shuffleInPlace(Array.from({ length: players }, (_, seat) => seat), seatRng);
    seats.push(...block.slice(0, Math.min(players, games - start)));
  }
  const batches = [];
  let game = 0;
  for (let pod = 0; pod < podSizes.length; pod += 1) {
    for (let offset = 0; offset < podSizes[pod]; offset += 1) {
      // Opponent stream: a fresh shuffle of the whole pool before each game.
      const opponents = [];
      for (const candidate of shuffleInPlace(pool.map((entry) => entry), opponentRng)) {
        if (opponents.some((entry) => entry.key === candidate.key)) continue;
        opponents.push(candidate);
        if (opponents.length === needed) break;
      }
      const lineup = [ownDeck, ...opponents];
      lineup.splice(lineup.indexOf(ownDeck), 1);
      lineup.splice(seats[game], 0, ownDeck);
      batches.push({ games: 1, lineup, pod, forgeSeed: forgeSeeds[game] });
      game += 1;
    }
  }
  return batches;
}

// The tested deck's own precon in the pool would be a mirror match, not an opponent.
// A missing fingerprint stays unknown: it never matches another missing fingerprint.
function isTestedDeckEntry(entry, ownDecks) {
  return ownDecks.some((own) => {
    const name = normalizeName(entry?.name);
    if (name && name === normalizeName(own?.name)) return true;
    return own?.fingerprint != null && entry?.fingerprint != null && entry.fingerprint === own.fingerprint;
  });
}

function withExcludedOwnDeck(batches, excluded) {
  if (excluded) batches.excluded_own_deck = excluded;
  return batches;
}

export function buildForgeBatches(pool, { games, parallel, players, seed, ownDeck, pods = null, vary = 'per-pod', excludeOwnDecks = [] }) {
  parseForgeVary(vary);
  const needed = players - 1;
  // Exclude once, before any seeded draw, so both vary modes and replays start from the same pool.
  // forge-ab passes deck B as well, so neither arm can draw its own list.
  const ownDecks = [ownDeck, ...excludeOwnDecks].filter(Boolean);
  const opponentPool = pool.filter((entry) => !isTestedDeckEntry(entry, ownDecks));
  const excluded = pool.length - opponentPool.length;
  if (new Set(opponentPool.map((entry) => entry.key)).size < needed) {
    throw new Error(`need at least ${needed} opponent deck(s) for ${players} players${excluded ? ` after excluding ${excluded} pool deck(s) as the tested deck's own list` : ''}`);
  }
  const batchCount = Math.min(games, pods ?? Math.max(parallel, Math.ceil(games / GAMES_PER_POD)));
  const perBatch = Math.floor(games / batchCount);
  const extra = games % batchCount;
  const podSizes = Array.from({ length: batchCount }, (_, index) => perBatch + (index < extra ? 1 : 0));
  if (vary === 'per-game') return withExcludedOwnDeck(perGameBatches(opponentPool, { games, players, seed, ownDeck, podSizes }), excluded);
  const forgeSeeds = podSeeds(seed, batchCount);
  const rng = mulberry32(seed);
  let available = [];
  let cursor = 0;
  const batches = [];
  for (let index = 0; index < batchCount; index += 1) {
    const opponents = [];
    while (opponents.length < needed) {
      if (cursor >= available.length) {
        available = shuffleInPlace(opponentPool.map((entry) => entry), rng);
        cursor = 0;
      }
      const candidate = available[cursor];
      cursor += 1;
      // One copy of a deck per pod, or its games count twice.
      if (!opponents.some((entry) => entry.key === candidate.key)) opponents.push(candidate);
    }
    const lineup = [ownDeck, ...opponents];
    const ownSeat = index % players;
    lineup.splice(lineup.indexOf(ownDeck), 1);
    lineup.splice(ownSeat, 0, ownDeck);
    batches.push({ games: podSizes[index], lineup, pod: index, forgeSeed: forgeSeeds[index] });
  }
  return withExcludedOwnDeck(batches, excluded);
}

// One Forge process per batch, and each process loads every deck in its lineup once.
export function forgeProcessPlan(batches) {
  const processLaunches = batches.length;
  const decksPerLaunch = batches[0]?.lineup?.length ?? 0;
  return {
    pods: new Set(batches.map((batch) => batch.pod)).size,
    games: batches.reduce((total, batch) => total + (batch.games ?? 0), 0),
    process_launches: processLaunches,
    decks_per_launch: decksPerLaunch,
    deck_reloads: processLaunches * decksPerLaunch,
    ...(batches.excluded_own_deck ? { excluded_own_deck: batches.excluded_own_deck } : {}),
  };
}

export function excludedOwnDeckSuffix(count, label = "the tested deck's own list") {
  return count ? `; ${count} pool deck${count === 1 ? '' : 's'} excluded as ${label}` : '';
}

export function forgeProcessPlanLine(plan) {
  const games = `${plan.games} game${plan.games === 1 ? '' : 's'}`;
  const pods = `${plan.pods} pod${plan.pods === 1 ? '' : 's'}`;
  const excluded = excludedOwnDeckSuffix(plan.excluded_own_deck);
  return `${plan.process_launches} Forge launch${plan.process_launches === 1 ? '' : 'es'} (${pods}, ${games}); ${plan.decks_per_launch} decks loaded per launch, ${plan.deck_reloads} deck reloads${excluded}.`;
}

// Run at most `limit` Forge processes at once, keeping results in input order.
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Pair each A batch with an identical B batch: same opponents, seats, pod and Forge seed; only the tested deck changes.
export function pairForgeBatches(batches, b) {
  return batches.map((a) => ({
    a,
    b: { ...a, lineup: a.lineup.map((entry) => (entry.isOwnDeck ? b : entry)) },
  }));
}

export function forgeWinTally(records, key) {
  let wins = 0;
  let games = 0;
  let stopped = 0;
  let draws = 0;
  let unknown = 0;
  for (const record of records) {
    if (!Object.values(record.players ?? {}).includes(key)) continue;
    if (record.stopped) {
      stopped += 1;
      continue;
    }
    if (record.draw) {
      draws += 1;
      continue;
    }
    if (record.winner == null) {
      unknown += 1;
      continue;
    }
    games += 1;
    if (record.winner === key) wins += 1;
  }
  return { wins, games, stopped, draws, unknown };
}

function resultWinner(result, lineup) {
  if (result.winner == null) return null;
  if (result.seat != null) {
    const seatEntry = lineup[result.seat - 1];
    if (seatEntry && normalizeName(seatEntry.name) === normalizeName(result.winner)) return seatEntry;
  }
  return lineup.find((entry) => normalizeName(entry.name) === normalizeName(result.winner)) ?? null;
}

export function forgeRunTally(batches, runs) {
  const stats = new Map();
  for (const batch of batches) {
    for (const entry of batch.lineup) {
      if (!stats.has(entry.key)) stats.set(entry.key, { key: entry.key, name: entry.name, wins: 0, games: 0 });
    }
  }
  const turns = [];
  const unknownWinners = [];
  let completed = 0;
  let draws = 0;
  let stopped = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const batch = batches[index];
    const run = runs[index];
    completed += run.results.length;
    stopped += run.stopped;
    for (const result of run.results) {
      if (result.turn != null) turns.push(result.turn);
      if (result.draw) {
        draws += 1;
        continue;
      }
      const winner = resultWinner(result, batch.lineup);
      if (!winner) {
        unknownWinners.push(result.winner);
        continue;
      }
      for (const entry of batch.lineup) stats.get(entry.key).games += 1;
      stats.get(winner.key).wins += 1;
    }
  }
  return { stats, turns, unknownWinners, completed, draws, stopped };
}

// Ten games keeps one lucky game from looking like a signal.
export const MIN_CARD_GAMES = 10;

export function forgeDeckFingerprint(deck) {
  const lines = [
    ...deck.commanders.map((entry) => `commander ${entry.quantity ?? 1} ${entry.card?.name ?? entry.name}`),
    ...deck.main.map((entry) => `main ${entry.quantity ?? 1} ${entry.card?.name ?? entry.name}`),
    ...(deck.unknown ?? []).map((entry) => `main ${entry.quantity ?? 1} ${entry.card?.name ?? entry.name}`),
  ];
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 16);
}

// The same hash as a resolved .txt list, so a precon in the opponent pool can match its copy.
// A precon that cannot be resolved has no fingerprint; unknown stays unknown.
export function forgePreconFingerprint(precon, cards) {
  if (!precon || !Array.isArray(cards) || !cards.length) return null;
  try {
    const deck = resolvePreconDeck(precon, cards);
    if (!deck.commanders.length && !deck.main.length) return null;
    return forgeDeckFingerprint(deck);
  } catch {
    return null;
  }
}

// Cards a player sees by their round r: a 7-card hand plus one draw a round (on the draw); 99 cards outside the command zone.
function seenByRound(rounds, library) {
  return Math.min(library, 7 + Math.max(0, rounds ?? 0));
}

// New records should set deck_key to the player's key from the lineup.
export function matchForgeRecords(records, { fingerprint, key }) {
  const matches = [];
  const seen = new Set();
  let excluded = 0, duplicates = 0, fallback = 0, raw = 0;
  const matched_by = { fingerprint: 0, name: 0 };
  for (const record of records) {
    const players = Object.values(record.players ?? {});
    let method, deckKey;
    if (fingerprint != null && record.deck_fingerprint === fingerprint) {
      method = 'fingerprint';
      const candidates = players.filter((value) => typeof value === 'string' && value.startsWith('deck-'));
      deckKey = record.deck_key ?? (candidates.length === 1 ? candidates[0] : key);
      if (record.deck_key == null && candidates.length !== 1) fallback++;
    } else if (record.deck_fingerprint == null && players.includes(key)) {
      method = 'name'; deckKey = key;
    } else {
      if (record.deck_fingerprint != null && fingerprint != null && record.deck_fingerprint !== fingerprint) excluded++;
      continue;
    }
    raw++;
    // Missing seed or lineup cannot establish that two records are replays.
    if (record.forge_seed != null && record.players != null) {
      const identity = JSON.stringify([record.forge_seed, Object.entries(record.players), record.game ?? record.game_number ?? null]);
      if (seen.has(identity)) { duplicates++; continue; }
      seen.add(identity);
    }
    matched_by[method]++;
    matches.push({ record, key: deckKey, matched_by: method });
  }
  return { matches, raw_count: raw, duplicates_removed: duplicates, effective_games: matches.length, matched_by, excluded, fallback_to_key: fallback };
}

export function forgeCardScores({ deckCards, records, key, fingerprint, minGames = MIN_CARD_GAMES, flagged = [], library = 99 }) {
  const aiFlagged = new Set(flagged.map((name) => normalizeName(forgeCardName(name))));
  const matched = matchForgeRecords(records, { fingerprint, key });
  const matching = matched.matches;
  const excluded = matched.excluded;
  const stopped = matching.filter(({ record }) => record.stopped).length;
  const draws = matching.filter(({ record }) => !record.stopped && record.draw).length;
  const unknownOutcomes = matching.filter(({ record }) => !record.stopped && !record.draw && record.winner == null).length;
  const known = matching.filter(({ record, key: player }) => !record.stopped && record.winner != null && Array.isArray(record.stats?.[player]?.spells));
  const unknownSpells = matching.filter(({ record, key: player }) => !record.stopped && record.winner != null && !Array.isArray(record.stats?.[player]?.spells)).length;
  // A card's ten-game start is this deck's own win rate over the same eligible games.
  const deckRate = known.length ? known.filter(({ record, key: player }) => record.winner === player).length / known.length : null;
  const seen = new Set();
  const cards = [];
  for (const card of deckCards) {
    if (!card?.name || isLand(card)) continue;
    const cardKey = normalizeName(card.name);
    if (seen.has(cardKey)) continue;
    seen.add(cardKey);
    const name = normalizeName(forgeCardName(card.name));
    let cast = 0;
    let castWins = 0;
    let notCastWins = 0;
    let undrawn = 0;
    for (const { record, key: player } of known) {
      const didCast = record.stats[player].spells.some((spell) => normalizeName(forgeCardName(spell?.[0])) === name);
      if (didCast) {
        cast += 1;
        if (record.winner === player) castWins += 1;
      } else {
        // Forge logs don't show draws, so "not cast" mixes never-drawn and held cards; estimate the never-drawn share.
        undrawn += 1 - seenByRound(record.stats[player].rounds, library) / library;
        if (record.winner === player) notCastWins += 1;
      }
    }
    const notCast = known.length - cast;
    const castRate = winRateInterval(castWins, cast);
    const notCastRate = winRateInterval(notCastWins, notCast);
    const difference = castRate.rate == null || notCastRate.rate == null ? null : castRate.rate - notCastRate.rate;
    const separated =
      castRate.rate != null &&
      notCastRate.rate != null &&
      (castRate.low > notCastRate.high || castRate.high < notCastRate.low);
    const status = aiFlagged.has(name)
      ? 'ai-flagged'
      : known.length < minGames ? 'not enough games' : cast === 0 ? 'never cast' : separated ? 'clear' : 'unclear';
    cards.push({
      name: card.name,
      games: known.length,
      cast,
      not_cast: notCast,
      cast_rate: castRate.rate,
      cast_adjusted: adjustedRate(castWins, cast, deckRate),
      cast_low: castRate.low,
      cast_high: castRate.high,
      not_cast_rate: notCastRate.rate,
      not_cast_adjusted: adjustedRate(notCastWins, notCast, deckRate),
      not_cast_low: notCastRate.low,
      not_cast_high: notCastRate.high,
      difference,
      not_cast_undrawn_estimate: notCast ? undrawn / notCast : null,
      status,
    });
  }
  const separation = (card) =>
    card.cast_low != null && card.not_cast_high != null
      ? Math.max(card.cast_low - card.not_cast_high, card.not_cast_low - card.cast_high)
      : 0;
  const rank = { clear: 0, unclear: 1, 'never cast': 2, 'not enough games': 3, 'ai-flagged': 4 };
  cards.sort(
    (a, b) =>
      rank[a.status] - rank[b.status] ||
      separation(b) - separation(a) ||
      Math.min(b.cast, b.not_cast) - Math.min(a.cast, a.not_cast) ||
      Math.abs(b.difference ?? 0) - Math.abs(a.difference ?? 0) ||
      b.games - a.games ||
      a.name.localeCompare(b.name),
  );
  return { games: known.length, stopped, draws, unknownOutcomes, unknownSpells, excluded, cards, raw_count: matched.raw_count, duplicates_removed: matched.duplicates_removed, effective_games: matched.effective_games, matched_by: matched.matched_by, fallback_to_key: matched.fallback_to_key };
}

export function parseForgeDck(text) {
  let section = 'main';
  const entries = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^\[commander\]$/i.test(line)) {
      section = 'commander';
      continue;
    }
    if (/^\[main\]$/i.test(line)) {
      section = 'main';
      continue;
    }
    const match = line.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    entries.push({ inputName: match[2].trim(), section, quantity: Number.parseInt(match[1], 10) });
  }
  return { entries };
}

// Forge names the player from the deck's Name= line and never the file name; DeckBase also replaces every '/' with '_'.
// A .dck without Name= fails in Forge, so refuse it here; a lineup entry must use the same text to match a result.
export function forgeDckName(text, file) {
  const named = String(text).match(/^\s*Name=(.*)$/im);
  if (!named) throw new Error(`${file} has no Name= line, which Forge needs to name the player`);
  return named[1].trim().replace(/\//g, '_');
}

export function forgeDckKey(file) {
  const base = path
    .basename(file, path.extname(file))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base.startsWith('deck-') ? base : `deck-${base || 'deck'}`;
}

export function forgeAbNoUsableGames(aStats, bStats) {
  return [['A', aStats.games], ['B', bStats.games]].filter(([, games]) => !games).map(([label]) => label);
}

export function forgeAbSummary({ runId, games, players, a, b, stopped, draws, unknown, comparison, wallSeconds, reliability = null, monteCarlo = null, earlyStop = null }) {
  return {
    label: `A/B comparison: Forge AI, ${runId}`,
    kind: 'forge-ab',
    run_id: runId,
    players,
    games_per_version: games,
    a: { deck: a.deck, wins: a.wins, games: a.games },
    b: { deck: b.deck, wins: b.wins, games: b.games },
    stopped,
    draws,
    unknown,
    monte_carlo: monteCarlo ?? null,
    ...(reliability ? { reliability } : {}),
    difference: comparison.difference,
    low: comparison.low,
    high: comparison.high,
    verdict: comparison.verdict,
    early_stop: earlyStop,
    wall_seconds: wallSeconds,
  };
}

export async function writeForgeDeck(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
  return file;
}

// A custom --records file keeps its run summary beside it; --results overrides either choice.
export function forgeResultsFile(recordsFile = null, resultsFile = null) {
  if (resultsFile != null) return resultsFile;
  if (recordsFile == null) return FORGE_RESULTS_FILE;
  return path.join(path.dirname(path.resolve(recordsFile)), 'forge-results.jsonl');
}

export async function appendForgeResult(report, file = FORGE_RESULTS_FILE) {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(report)}\n`, 'utf8');
  return file;
}

export async function appendForgeGame(record, file = FORGE_GAMES_FILE) {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify({ ...record, forge_version: record.forge_version ?? null, opponents: record.opponents ?? null })}\n`, 'utf8');
  return file;
}
