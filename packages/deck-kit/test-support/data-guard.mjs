// Fails the test run when a test creates, changes or deletes anything under the
// kit's data/ directory. Node runs globalSetup before the first test file and
// globalTeardown after the last one; the snapshot lives in this module.
//
// Worker worktrees have no data/ directory. The guard then says it had nothing
// to check and passes.
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../lib/util.mjs';
import { sweepStaleTemp } from './stale-temp.mjs';

const LABEL = 'data guard:';

let before = null;

export async function globalSetup() {
  sweepStaleTemp();
  before = await snapshot(DATA_DIR);
}

export async function globalTeardown() {
  if (!before) return;
  const after = await snapshot(DATA_DIR);
  if (!before.present && !after.present) {
    console.log(`${LABEL} no data/ directory, nothing to check`);
    return;
  }

  const problems = compare(before, after);
  if (problems.length === 0) {
    console.log(`${LABEL} ${after.files.size} files under data/ unchanged`);
    return;
  }

  const message = [
    `${LABEL} ${problems.length} change(s) under data/ during the test run:`,
    ...problems.map((problem) => `  ${problem}`),
    "Tests must write only to temporary directories, never to the kit's data/.",
  ].join('\n');
  // Node's test runner suppresses a global teardown error, so print the paths
  // and fail the run through the exit code instead.
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function snapshot(root) {
  try {
    if (!statSync(root).isDirectory()) {
      throw new Error(`${LABEL} ${root} exists but is not a directory`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, files: new Map(), dirs: new Set() };
    throw error;
  }

  const files = new Map();
  const dirs = new Set();
  async function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        dirs.add(relative);
        await walk(full);
      } else if (entry.isFile()) {
        const info = statSync(full);
        files.set(relative, { size: info.size, mtimeMs: info.mtimeMs, sha256: await hashFile(full) });
      }
    }
  }
  await walk(root);
  return { present: true, files, dirs };
}

export function compare(before, after) {
  const problems = [];
  if (!before.present && after.present) problems.push('created data/');
  if (before.present && !after.present) problems.push('deleted data/');
  for (const [relative, info] of before.files) {
    const next = after.files.get(relative);
    if (!next) {
      problems.push(`deleted data/${relative}`);
    } else if (next.size !== info.size) {
      problems.push(`changed data/${relative} (size ${info.size} -> ${next.size})`);
    } else if (next.sha256 !== info.sha256) {
      problems.push(`changed data/${relative} (content)`);
    } else if (next.mtimeMs !== info.mtimeMs) {
      problems.push(`changed data/${relative} (modified time)`);
    }
  }
  for (const relative of after.files.keys()) {
    if (!before.files.has(relative)) problems.push(`created data/${relative}`);
  }
  for (const relative of before.dirs) {
    if (!after.dirs.has(relative)) problems.push(`deleted data/${relative}/`);
  }
  for (const relative of after.dirs) {
    if (!before.dirs.has(relative)) problems.push(`created data/${relative}/`);
  }
  return problems.sort();
}
