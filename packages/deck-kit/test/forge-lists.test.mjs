import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readForgeLists, writeForgeListsFile, loadForgeLists, forgeFacts } from '../lib/forge-lists.mjs';
import { analyzeDeck, bracketFit } from '../lib/analysis.mjs';

const lists = { source: 'Forge res/lists', forge_build: '2026-11-08', game_changers: ['Front'],
  mass_land_denial: ['Front'], extra_turns: ['Other'], chained_extra_turns: [],
  combos: [{ category: 'early_game', cards: ['Front', 'Other'] }] };
const entry = (name, game_changer = false, faces = []) => ({ quantity: 1, card: { name, game_changer, faces,
  type_line: 'Creature', color_identity: [], mana_cost: '{1}', cmc: 1, oracle_text: '' } });

test('one-turn extra-turn cards stay out of Forge chained_extra_turns', () => {
  for (const name of ['Time Warp', 'Temporal Manipulation', 'Capture of Jingzhou', 'Timestream Navigator']) {
    const facts = forgeFacts([entry(name)], { ...lists, extra_turns: [name], chained_extra_turns: [name] });
    assert.deepEqual(facts.chained_extra_turns, [], name);
    assert.deepEqual(facts.extra_turns.map((card) => card.name), [name]);
  }
  for (const name of ['Lighthouse Chronologist', 'Time Stretch']) {
    const facts = forgeFacts([entry(name)], { ...lists, extra_turns: [name], chained_extra_turns: [name] });
    assert.deepEqual(facts.chained_extra_turns.map((card) => card.name), [name]);
    assert.deepEqual(facts.extra_turns.map((card) => card.name), [name]);
  }
});

test('reads Forge list files, persists them, and matches front faces', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'forge-lists-'));
  try {
    const listDir = path.join(dir, 'res', 'lists'); mkdirSync(listDir, { recursive: true });
    writeFileSync(path.join(dir, 'build.txt'), '2026-11-08\nmore\n');
    for (const [file, value] of Object.entries({ 'gamechangers.txt': 'Front', 'mass-land-denial.txt': 'Front',
      'extra-turns.txt': 'Other', 'chained-extra-turns.txt': '',
      'commander-bracket-combos.txt': '# comment\nearly_game | Front | Other' })) writeFileSync(path.join(listDir, file), value);
    const result = readForgeLists(dir);
    assert.deepEqual(result, lists);
    assert.equal(loadForgeLists(dir), null);
    writeForgeListsFile(dir, result);
    assert.deepEqual(loadForgeLists(dir), result);
    const facts = forgeFacts([entry('Front // Back', false, [{ name: 'Front' }]), entry('Other')], result);
    assert.deepEqual(facts.combos, lists.combos);
    assert.equal(facts.game_changers[0].name, 'Front // Back');
    rmSync(path.join(listDir, 'extra-turns.txt'));
    assert.throws(() => readForgeLists(dir), /extra-turns\.txt/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('analysis reports list disagreement, positive list hits and cEDH reference', () => {
  const deck = { commanders: [entry('Front // Back', false, [{ name: 'Front' }])], main: [entry('Other')], unknown: [] };
  const cedhEntries = [{ title: 'Sample', section: 'Decks', recommended: true }];
  const bracket = analyzeDeck(deck, { forgeLists: lists, cedhEntries }).bracket;
  assert.deepEqual(bracket.forge_lists.game_changer_disagreements, ['Front // Back']);
  assert.ok(bracket.estimate.unknowns.some((value) => value.includes('Game Changer lists disagree: Front // Back')));
  assert.equal(bracket.brackets[0].rules.find((rule) => rule.id === 'mass_land_denial').status, 'flagged');
  // Pre-2026-12-14 one Forge extra-turn card flagged bracket 1; one direct effect alone is now allowed,
  // and without a deliberate-combo check its status stays unknown rather than flagged.
  assert.equal(bracket.brackets[0].rules.find((rule) => rule.id === 'extra_turns').status, 'unknown');
  assert.equal(bracket.estimate.axes.warp.min, 5);
  const twoExtra = bracketFit({
    forgeFacts: {
      build: '2026-11-08', combos: [], game_changers: [], mass_land_denial: [],
      extra_turns: [{ name: 'Other', quantity: 2 }], chained_extra_turns: [],
    },
  });
  assert.equal(twoExtra.brackets[0].rules.find((rule) => rule.id === 'extra_turns').status, 'flagged');
  assert.equal(twoExtra.estimate.axes.warp.min, 4);
  assert.deepEqual(bracket.cedh_reference, { source: 'cEDH Decklist Database', entries: cedhEntries });
  assert.ok(bracket.sources.some((source) => source.name === 'Forge res/lists' && source.date === lists.forge_build));
});
