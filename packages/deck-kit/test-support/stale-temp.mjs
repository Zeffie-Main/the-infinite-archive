// A test run killed part-way (Ctrl+C, timeout, crash) skips the tempDir() after() hook
// and leaves its temp folders behind (#885). The next run removes them at its start.
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// An hour is far longer than any one full run (about 6 minutes, longer on a busy PC),
// so a concurrent run's live folders are never touched.
export const STALE_AGE_MS = 60 * 60 * 1000;

const TEST_DIR = new URL('../test/', import.meta.url);
const PREFIX_CALL = /(?:mkdtemp(?:Sync)?|tempDir)\([^;\n]*?'([A-Za-z0-9-]+-)'/g;

// The suite's own prefixes: every literal passed to mkdtemp or tempDir in test/.
export function suitePrefixes(testDir = TEST_DIR) {
  const prefixes = new Set();
  for (const name of readdirSync(testDir)) {
    if (!name.endsWith('.mjs')) continue;
    const text = readFileSync(new URL(name, testDir), 'utf8');
    for (const match of text.matchAll(PREFIX_CALL)) prefixes.add(match[1]);
  }
  return prefixes;
}

export function sweepStaleTemp({ root = tmpdir(), prefixes = suitePrefixes(), now = Date.now() } = {}) {
  const removed = [];
  for (const name of readdirSync(root)) {
    if (![...prefixes].some((prefix) => name.startsWith(prefix))) continue;
    const dir = path.join(root, name);
    try {
      const stat = statSync(dir);
      if (!stat.isDirectory() || now - stat.mtimeMs < STALE_AGE_MS) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Gone already, or held open by another process: leave it for the next run.
    }
  }
  return removed;
}
