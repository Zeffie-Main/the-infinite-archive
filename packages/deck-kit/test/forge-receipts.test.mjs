import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { runRecordedForgeBatch } from '../lib/forge-receipts.mjs';
import { createForgeParser, forgeProblems } from '../lib/forge.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const twoPlayers = [
  { key: 'animated', name: 'Animated Army', commanders: ['Bello, Bard of the Brambles'] },
  { key: 'peace', name: 'Peace Offering', commanders: ['Ms. Bumbleflower'] },
];

test('recognizes engine exceptions and missing script variables, but not a bare AI timeout marker', () => {
  for (const text of ['java.util.concurrent.TimeoutException', 'java.lang.NullPointerException', 'Missing SVar for card']) {
    assert.equal(forgeProblems({ stderr: text }).length, 1, text);
  }
  assert.deepEqual(forgeProblems({ stdout: 'AI eval thread at timeout:\n\tat forge.ai.AiController.chooseSpellAbilitiesToPlayFromList(AiController.java:2831)', stderr: '' }), []);
});

test('quality notes ride along on a screen-passed manifest and its records without changing quality', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'forge-receipt-notes-'));
  try {
    const directory = path.join(root, 'batch-1');
    const notes = { ai_timeouts: 2, ai_eval_errors: ['Caused by: java.lang.NullPointerException: boom'] };
    const result = await runRecordedForgeBatch({ directory, games: 1, lineup: [],
      runBatch: async ({ onStdout, onStderr }) => {
        onStdout('recovered game log\n');
        onStderr('AI noise\n');
        return { code: 0, records: [{ winner: 'A' }], problems: [], notes };
      } });
    assert.equal(result.receipt.quality, 'screen_passed');
    assert.deepEqual(result.receipt.notes, notes);
    assert.equal(result.records[0].quality, 'screen_passed');
    assert.deepEqual(result.records[0].quality_notes, notes);
    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.notes, notes);
    const games = JSON.parse(await readFile(path.join(directory, 'games.json'), 'utf8'));
    assert.deepEqual(games[0].quality_notes, notes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('receipts retain raw chunks, reject errored winners, and refuse overwrite', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'forge-receipt-'));
  try {
    const directory = path.join(root, 'batch-1');
    const result = await runRecordedForgeBatch({ directory, games: 1, lineup: [],
      runBatch: async ({ onStdout, onStderr }) => {
        onStdout(Buffer.from('winner\n')); onStdout(Buffer.from('second chunk\n'));
        onStderr(Buffer.from('java.lang.NullPointerException\n'));
        return { code: 0, records: [{ winner: 'A' }], problems: ['java.lang.NullPointerException'] };
      } });
    assert.equal(result.records[0].quality, 'excluded');
    assert.equal(gunzipSync(await readFile(path.join(directory, 'stdout.gz'))).toString(), 'winner\nsecond chunk\n');
    assert.equal(result.receipt.logs_complete, true);
    await assert.rejects(runRecordedForgeBatch({ directory, games: 1 }), /EEXIST/);
    const capped = await runRecordedForgeBatch({ directory: path.join(root, 'capped'), maxLogBytes: 1, games: 1,
      runBatch: async ({ onStdout }) => { onStdout('too long'); return { code: 0, records: [{ winner: 'A' }] }; } });
    assert.equal(capped.records[0].quality, 'excluded');
    assert.equal(capped.receipt.logs_complete, false);
    assert.ok(capped.receipt.reasons.includes('raw or compressed log limit exceeded'));
    const rawCap = await runRecordedForgeBatch({ directory: path.join(root, 'raw-cap'), maxRawBytes: 1, games: 1,
      runBatch: async ({ onStdout, signal }) => { onStdout('too long'); assert.equal(signal.aborted, true); return { code: 0, records: [{ winner: 'A' }] }; } });
    assert.equal(rawCap.receipt.quality, 'excluded');
    const parsedCap = await runRecordedForgeBatch({ directory: path.join(root, 'parsed-cap'), maxGameBytes: 100, games: 1,
      runBatch: async ({ onStdout }) => { onStdout('raw'); return { code: 0, records: [{ winner: 'A', extra: 'x'.repeat(1000) }] }; } });
    assert.equal(parsedCap.receipt.quality, 'excluded');
    assert.equal(parsedCap.receipt.parsed_records_omitted, true);
    assert.ok((await readFile(path.join(root, 'parsed-cap', 'games.json'))).length <= 100);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a recorded unsupported-card run is excluded despite intact winners', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'forge-receipt-unsupported-'));
  try {
    const directory = path.join(root, 'batch-1');
    const stdout = fixture('forge-1v1.txt');
    const stderr = fixture('forge-unsupported-multi.txt');
    const result = await runRecordedForgeBatch({ directory, games: 2, lineup: twoPlayers,
      runBatch: async ({ onStdout, onStderr }) => {
        onStdout(Buffer.from(stdout));
        onStderr(Buffer.from(stderr));
        const parser = createForgeParser({ lineup: twoPlayers });
        parser.push(stdout);
        const parsed = parser.end();
        return { code: 0, records: parsed.records, problems: forgeProblems({ stdout, stderr }) };
      } });
    assert.equal(result.receipt.quality, 'excluded');
    assert.equal(result.records.length, 2);
    assert.ok(result.records.every((record) => record.quality === 'excluded'));
    assert.ok(result.records.every((record) => record.winner === 'animated'));
    assert.match(result.receipt.reasons[0], /^An unsupported card was requested: "Jace, Multiverse Architect"/);
    assert.equal(gunzipSync(await readFile(path.join(directory, 'stdout.gz'))).toString(), stdout);
    assert.equal(gunzipSync(await readFile(path.join(directory, 'stderr.gz'))).toString(), stderr);
  } finally { await rm(root, { recursive: true, force: true }); }
});
