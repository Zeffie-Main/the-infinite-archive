import { createHash, randomUUID } from 'node:crypto';
import { openSync, writeSync, closeSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { runForgeBatch } from './forge.mjs';

export async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(temporary, file);
}

// One new directory per batch. Interrupted batches retain the planned manifest and whatever logs reached disk.
export async function runRecordedForgeBatch({ directory, batchId = path.basename(directory), provenance = {}, jarName, maxLogBytes = 2 * 1024 * 1024, maxRawBytes = 32 * 1024 ** 2, maxGameBytes = 1024 ** 2, runBatch = runForgeBatch, ...options }) {
  await mkdir(directory); // Deliberately refuses to overwrite a prior receipt.
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = { schema_version: 1, status: 'planned', created_at: new Date().toISOString(),
    requested_games: options.games, lineup: options.lineup, provenance, max_compressed_log_bytes: maxLogBytes,
    max_raw_log_bytes: maxRawBytes, max_parsed_game_bytes: maxGameBytes,
    invocation: { forge_directory: options.forgeDir, decks_directory: options.decksDir, deck_arguments: options.deckArgs,
      memory_mb: options.memory, clock_seconds: options.clockSeconds, watchdog_ms: options.timeoutMs,
      seed: options.seed, ai_profiles: options.aiProfiles, monte_carlo: options.monteCarlo, env: options.env } };
  const save = () => atomicJson(manifestPath, manifest);
  await save();
  const fds = {};
  const hashes = {};
  let logBytes = 0, rawBytes = 0, captureError = null;
  const captureAbort = new AbortController();
  try {
    for (const stream of ['stdout', 'stderr']) {
      fds[stream] = openSync(path.join(directory, `${stream}.gz`), 'wx');
      hashes[stream] = createHash('sha256');
    }
    const capture = stream => chunk => {
      if (captureError) return;
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const compressed = gzipSync(bytes);
        if (logBytes + compressed.length > maxLogBytes || rawBytes + bytes.length > maxRawBytes) {
          captureError = 'raw or compressed log limit exceeded'; captureAbort.abort(); return;
        }
        // Concatenated gzip members can be read with ordinary gunzip; no output is held in memory.
        let written = 0;
        while (written < compressed.length) written += writeSync(fds[stream], compressed, written);
        rawBytes += bytes.length;
        hashes[stream].update(bytes);
        logBytes += compressed.length;
      } catch (error) { captureError = `log capture failed: ${error.message}`; captureAbort.abort(); }
    };
    const signal = options.signal ? AbortSignal.any([options.signal, captureAbort.signal]) : captureAbort.signal;
    const run = await runBatch({ ...options, jarName, signal, onStdout: capture('stdout'), onStderr: capture('stderr') });
    // AI timeouts and eval-thread exceptions are notes only: they describe noise the engine recovered from and
    // never enter `reasons` or change quality.
    const rawNotes = run.notes ?? {};
    const notes = {
      ai_timeouts: Number.isInteger(rawNotes.ai_timeouts) ? rawNotes.ai_timeouts : 0,
      ai_eval_errors: [...new Set((Array.isArray(rawNotes.ai_eval_errors) ? rawNotes.ai_eval_errors : [])
        .map(value => String(value).slice(0, 300)))].slice(0, 10),
    };
    const reasons = (run.problems ?? []).slice(0, 10).map(p => String(p).slice(0, 2000));
    if (run.code !== 0) reasons.push(`process exit: ${run.code}`);
    if (run.signal) reasons.push(`process signal: ${run.signal}`);
    if (run.spawnError) reasons.push(`spawn error: ${run.spawnError}`);
    if (run.timedOut) reasons.push('watchdog timeout');
    if (run.cancelled) reasons.push('process cancelled');
    if (captureError) reasons.push(captureError);
    if (!rawBytes) reasons.push('no raw output retained');
    if (run.records.length !== options.games) reasons.push('requested/emitted game count mismatch');
    if (run.records.some(r => r.stopped || (!r.draw && r.winner == null))) reasons.push('stopped or unknown game');
    if (Buffer.byteLength(JSON.stringify(run.records)) + 32000 > maxGameBytes) reasons.push('parsed game limit exceeded');
    const quality = reasons.length ? 'excluded' : 'screen_passed';
    let records = run.records.map((record, index) => ({ ...record,
      batch_id: batchId, record_id: `${batchId}:${index + 1}`,
      run_id: provenance.run_id, attempt_id: provenance.attempt_id, job_id: provenance.job_id,
      quality, quality_reasons: reasons, quality_notes: notes, provenance_ref: 'manifest.json' }));
    let gameText = JSON.stringify(records, null, 2) + '\n';
    const parsedOmitted = Buffer.byteLength(gameText) > maxGameBytes;
    if (parsedOmitted) {
      reasons.push('parsed game limit exceeded'); records = []; gameText = '[]\n';
    }
    await writeFile(path.join(directory, 'games.json'), gameText);
    const finalQuality = parsedOmitted ? 'excluded' : quality;
    Object.assign(manifest, { status: 'complete', quality: finalQuality, reasons, notes,
      completed_at: new Date().toISOString(),
      emitted_games: run.records.length, retained_parsed_games: records.length, parsed_records_omitted: parsedOmitted, args: run.args, exit_code: run.code, signal: run.signal,
      timed_out: run.timedOut, wall_ms: run.wallMs, compressed_log_bytes: logBytes,
      captured_raw_bytes: rawBytes, logs_complete: !captureError,
      games_sha256: createHash('sha256').update(gameText).digest('hex'),
      stdout_sha256: hashes.stdout.digest('hex'), stderr_sha256: hashes.stderr.digest('hex') });
    await save();
    return { ...run, records, receipt: manifest };
  } catch (error) {
    Object.assign(manifest, { status: 'failed', quality: 'excluded', error: error.message, logs_complete: false });
    await save();
    throw error;
  } finally {
    for (const fd of Object.values(fds)) closeSync(fd);
  }
}

export async function fileSha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}
