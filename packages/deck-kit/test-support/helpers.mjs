import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { parseDeckText, resolveDeck } from '../lib/deck.mjs';
import { cardFactsHash } from '../lib/card-properties.mjs';

const tempDirs = [];

// A temp folder this test file owns. node:test removes every one it made when the
// file's tests finish, passed or failed.
export function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

export async function fixtureCards() {
  return JSON.parse(await readFile(new URL('../test/fixtures/cards.json', import.meta.url), 'utf8'));
}

export function makeDeck(cards, { commanders = [], main = [] } = {}) {
  const lines = [];
  if (commanders.length) {
    lines.push('Commander');
    for (const name of commanders) lines.push(`1 ${name}`);
  }
  lines.push('Deck');
  for (const item of main) {
    if (Array.isArray(item)) lines.push(`${item[1]} ${item[0]}`);
    else lines.push(`1 ${item}`);
  }
  return resolveDeck(parseDeckText(lines.join('\n')), cards);
}

// A role store document (lib/reviewed-roles.json shape) built from a raw review object
// ({reviewer, date, cards: {name: [roles]}}) for the named fixture cards. Tests pass the
// written file explicitly so none of them reads the real lib/reviewed-roles.json (#1022).
export function roleStoreFor(cards, review, overrides = {}) {
  const byName = new Map(cards.map((card) => [card.name, card]));
  const entries = Object.entries(review.cards ?? {}).filter(([name]) => byName.has(name)).map(([name, roles]) => {
    const card = byName.get(name);
    return {
      oracle_id: card.oracle_id,
      name: card.name,
      facts_hash: cardFactsHash(card),
      roles: [...roles],
      reason: 'test fixture',
      reviewer: review.reviewer ?? 'Test reviewer',
      date: review.date ?? '2026-11-27',
      ...overrides,
    };
  }).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { schema_version: 1, conventions: 'test store', source: 'test fixture', cards: entries };
}

export function writeRoleStore(cards, review, { dir = tempDir('role-store-'), name = 'roles.json', ...overrides } = {}) {
  const file = path.join(dir, name);
  writeFileSync(file, `${JSON.stringify(roleStoreFor(cards, review, overrides), null, 2)}\n`, 'utf8');
  return file;
}

// A theme playbook store file (lib/theme-playbooks.json shape) with signed entries for the given cards:
// rows are {playbook, card, roles}. Tests pass the written file explicitly so none reads the real store (#1023).
export function writePlaybookStore(playbookIds, rows, { dir = tempDir('playbook-store-'), name = 'playbooks.json', reviewer = 'Test reviewer', date = '2026-11-27' } = {}) {
  const file = path.join(dir, name);
  const store = {
    schema_version: 1,
    conventions: 'test store',
    playbooks: playbookIds.map((id) => ({ id, kind: 'text', label: id, targets: { producers_per_payoff: 1.5, wincons: [2, 4] } })),
    cards: rows.map(({ playbook, card, roles }) => ({
      playbook,
      oracle_id: card.oracle_id,
      name: card.name,
      facts_hash: cardFactsHash(card),
      roles: [...roles],
      reason: 'test fixture',
      reviewer,
      date,
    })),
  };
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  return file;
}

// An empty store file: nothing reviewed, so every nonland card stays unreviewed.
export function emptyRoleStore(dir = tempDir('role-store-')) {
  return writeRoleStore([], { cards: {} }, { dir });
}

// A theme review document (what analyzeDeck's `plan` takes, lib/theme-playbooks.mjs themeReviewDocument) for one
// playbook, built by hand: rows are {name, quantity, seed, reviewed}. Unsigned unless told otherwise (#1023).
export function themeDocument(rows, { id = 'tokens', signed = false, needsReview = [] } = {}) {
  return {
    signed,
    store: null,
    playbooks: [{
      id,
      label: id,
      kind: 'text',
      targets: { producers_per_payoff: 1.5, wincons: [2, 4] },
      cards: rows.map(({ name, quantity = 1, seed = null, reviewed = null }) => ({ name, quantity, seed, reviewed })),
      needs_review: needsReview,
    }],
  };
}
