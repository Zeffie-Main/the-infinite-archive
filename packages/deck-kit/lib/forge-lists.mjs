import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeName } from './util.mjs';

// Each gives exactly one extra turn; Wizards (2026-12-14): "including a single Time Warp is still fine".
const ONE_EXTRA_TURN_CARDS = new Set(['Time Warp', 'Temporal Manipulation', 'Capture of Jingzhou', 'Timestream Navigator'].map(normalizeName));

export function readForgeLists(forgeDir) {
  const read = (file) => {
    const filename = path.join(forgeDir, file);
    try { return readFileSync(filename, 'utf8'); }
    catch (error) { throw new Error(`Cannot read Forge list file ${filename}: ${error.message}`, { cause: error }); }
  };
  const lines = (file) => read(path.join('res', 'lists', file)).split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const combos = lines('commander-bracket-combos.txt').map((line) => {
    const [category, ...cards] = line.split('|').map((part) => part.trim());
    if (!['early_game', 'late_game'].includes(category) || cards.length !== 2 || cards.some((card) => !card)) {
      throw new Error(`Invalid Forge bracket combo: ${line}`);
    }
    return { category, cards };
  });
  return {
    source: 'Forge res/lists', forge_build: read('build.txt').split(/\r?\n/)[0].trim(),
    game_changers: lines('gamechangers.txt'), mass_land_denial: lines('mass-land-denial.txt'),
    extra_turns: lines('extra-turns.txt'), chained_extra_turns: lines('chained-extra-turns.txt'), combos,
  };
}

export function writeForgeListsFile(dataDir, lists) {
  mkdirSync(dataDir, { recursive: true });
  const destination = path.join(dataDir, 'forge-lists.json');
  const temporary = `${destination}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(lists, null, 2)}\n`, { flag: 'wx' });
  renameSync(temporary, destination);
}

export function loadForgeLists(dataDir) {
  try { return JSON.parse(readFileSync(path.join(dataDir, 'forge-lists.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The lists never change after loading, and the builder asks about thousands of single cards.
const NAME_SETS = new WeakMap();
function nameSet(names) {
  if (!NAME_SETS.has(names)) NAME_SETS.set(names, new Set(names.map(normalizeName)));
  return NAME_SETS.get(names);
}

const COMBOS_BY_CARD = new WeakMap();
export function combosByCard(combos) {
  let index = COMBOS_BY_CARD.get(combos);
  if (!index) {
    index = new Map();
    for (const combo of combos) for (const name of new Set(combo.cards.map(normalizeName))) index.set(name, [...(index.get(name) ?? []), combo]);
    COMBOS_BY_CARD.set(combos, index);
  }
  return index;
}

export function forgeFacts(deckEntries, lists) {
  const names = (card) => [card.name, ...(card.faces ?? []).map((face) => face.name)].map(normalizeName);
  const deckNames = new Set(deckEntries.flatMap((entry) => names(entry.card)));
  const near = new Set([...deckNames].flatMap((name) => combosByCard(lists.combos).get(name) ?? []));
  const found = (list) => {
    const set = nameSet(list);
    return deckEntries.filter((entry) => names(entry.card).some((name) => set.has(name)))
      .map((entry) => ({ name: entry.card.name, quantity: entry.quantity }));
  };
  return {
    build: lists.forge_build,
    combos: near.size ? lists.combos.filter((combo) => near.has(combo) && combo.cards.every((card) => deckNames.has(normalizeName(card)))) : [],
    game_changers: found(lists.game_changers), mass_land_denial: found(lists.mass_land_denial),
    extra_turns: found(lists.extra_turns),
    chained_extra_turns: found(lists.chained_extra_turns).filter(({ name }) => !ONE_EXTRA_TURN_CARDS.has(normalizeName(name))),
  };
}
